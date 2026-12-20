import {
  constructProvider,
  loadSendAccounts,
  providerConfiguration,
} from "../runtime/providers.js";
import { findStep, savedRoute } from "../runtime/route.js";
import { lockProject } from "../projects/store.js";
import { authorizeAttempt, claimAuthorization, projectBlock } from "./authorization.js";
import { deliveryTransaction } from "./transaction.js";
import { Cause, Effect, Exit, Schema } from "effect";
import { providerDiagnostic } from "../providers/diagnostics.js";
import type { RuntimeConfiguration } from "../config/config.js";
import {
  OperationIdSchema,
  AttemptIdSchema,
  IsoDateTimeSchema,
  LocaleSchema,
  NormalizedPhoneSchema,
  OtpCodeSchema,
  type ProviderSendError,
  type ReadyProvider,
} from "../providers/contract.js";
import { logEvent } from "../diagnostics/log.js";
import { count, duration } from "../diagnostics/metrics.js";
import { decrypt } from "../crypto.js";
import { cooldownEnd } from "./actions.js";
import {
  admissionLimit,
  commonSendLimits,
  countQuotas,
  lockQuotas,
  providerSendLimits,
  quotaRetryAt,
  type Limit,
} from "./quotas.js";
import { findSecrets, lockOperation } from "./store.js";
import { findAttemptReference, findIntent } from "./read.js";
import type { Operation, Attempt, Intent } from "./records.js";
import type { DeliveryJob } from "../queue/contracts.js";
import { enqueueDelivery } from "../queue/jobs.js";
import { availableProviders, intentEligible, loadSendFacts } from "./eligibility.js";
import { recordAccepted } from "./callbacks.js";
import { mergeOutcome, recordOutcome, type Outcome } from "./outcomes.js";
import { recoverDispatch } from "./recovery.js";
import {
  dispatchDeadline,
  requireAttempt,
  routeStep,
  sendCount,
  transitionAttempt,
  updateOperation,
  type LockedOperation,
} from "./work.js";

const stale = (operation: Operation, attempt: Attempt, job: DeliveryJob) =>
  operation.state !== "active" ||
  operation.routing_revision !== attempt.routing_revision ||
  job.routingRevision !== attempt.routing_revision ||
  (attempt.reason === "fallback" && operation.automatic_stopped);
const suppress = (
  locked: LockedOperation,
  attempt: Attempt,
  diagnosticCode: string | null,
  authorization: { readonly authorization_state?: "expired" } = {},
) => {
  transitionAttempt(locked, attempt, {
    ...authorization,
    authorization_lease_until: null,
    invocation: "not_invoked",
    state: "suppressed",
    diagnostic_code: diagnosticCode,
  });
  locked.stale = true;
};
const sendInput = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  attempt: Attempt,
  idempotent: boolean,
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const step = routeStep(locked, attempt);
    const secrets = yield* findSecrets(operation.id);
    if (secrets.code === null) return yield* Effect.die(new Error("Active operation has no code"));
    const subject = { projectId: operation.project_id, operationId: operation.id };
    const { crypto } = config.settings;
    return {
      operationId: yield* Schema.decodeUnknownEffect(OperationIdSchema)(operation.id),
      attemptId: yield* Schema.decodeUnknownEffect(AttemptIdSchema)(attempt.id),
      recipient: yield* Schema.decodeUnknownEffect(NormalizedPhoneSchema)(
        yield* decrypt(crypto, subject, "phone", secrets.phone),
      ),
      code: yield* Schema.decodeUnknownEffect(OtpCodeSchema)(
        yield* decrypt(crypto, subject, "code", secrets.code),
      ),
      expiresAt: yield* Schema.decodeEffect(IsoDateTimeSchema)(operation.expires_at.toISOString()),
      locale: yield* Schema.decodeUnknownEffect(LocaleSchema)(step.resolvedLocale),
      template: step.template,
      remainingDeliveryMs: Math.max(
        0,
        operation.expires_at.getTime() - time.getTime() - step.sendTimeoutMs,
      ),
      ...(idempotent ? { providerIdempotencyKey: attempt.id } : {}),
    };
  });
/** Commit the only invocation of this attempt. The provider is called after this is durable. */
const reserve = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  attempt: Attempt,
  limits: readonly Limit[],
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const step = routeStep(locked, attempt);
    const account = (yield* loadSendAccounts([step.accountId])).get(step.accountId);
    const prepared = yield* providerConfiguration(config, account, {
      instanceId: step.providerInstanceId,
      revision: step.instanceRevision,
      settings: step.executionSettings,
    });
    const input = yield* sendInput(
      config,
      locked,
      attempt,
      prepared.definition.idempotency.supported === true,
    );
    yield* countQuotas([...limits, admissionLimit(operation.recipient_token)], attempt.id, time);
    transitionAttempt(locked, attempt, {
      credential_version_id: account?.send_version ?? null,
      invocation: "committed",
      committed_at: time,
      // Allow outcome persistence time beyond the provider timeout before independent recovery.
      recovery_at: new Date(time.getTime() + step.sendTimeoutMs + 30000),
      state: "dispatching",
      acceptance: "unknown",
    });
    const cooldown = cooldownEnd(operation, time);
    if (cooldown > operation.next_user_send_at)
      updateOperation(locked, { next_user_send_at: cooldown });
    return {
      _tag: "Send",
      input,
      providerId: step.providerInstanceId,
      prepared,
      gateMonotonicTime: locked.readAt,
      approvalRemainingMs:
        attempt.approval_expires_at === null
          ? Infinity
          : attempt.approval_expires_at.getTime() - time.getTime(),
      minDeliveryWindowMs: step.minDeliveryWindowMs,
      timeoutMs: Math.min(step.sendTimeoutMs, operation.expires_at.getTime() - time.getTime()),
    } as const;
  });

const stop = { _tag: "Stop" } as const;
const lockDispatch = (config: RuntimeConfiguration, attemptId: string) =>
  Effect.gen(function* () {
    const reference = yield* findAttemptReference(attemptId);
    yield* lockProject(reference.project_id);
    // Administration cannot change route facts while the runtime and project locks are held.
    const route = yield* savedRoute(reference.id);
    const target = findStep(route, reference.provider_instance_id);
    const limits = [
      ...commonSendLimits(config.settings, reference.recipient_token, route.project),
      ...(target === undefined ? [] : providerSendLimits(target)),
    ];
    yield* lockQuotas(limits);
    const locked = yield* lockOperation(reference.id);
    locked.route = route;
    return {
      locked,
      attempt: yield* requireAttempt(locked, attemptId),
      // Only the target can be sent now. Alternatives matter after it fails.
      route: { ...route, steps: target === undefined ? [] : [target] },
      limits,
    };
  });
type Dispatch = Effect.Success<ReturnType<typeof lockDispatch>>;

/** Decide whether a pending attempt may send now, whatever its provider can currently accept. */
const permit = (config: RuntimeConfiguration, dispatch: Dispatch, job: DeliveryJob) =>
  Effect.gen(function* () {
    const { locked, attempt, route } = dispatch;
    const { operation, time } = locked;
    const awaiting = attempt.authorization_state === "pending";
    const deadline = dispatchDeadline(locked, attempt);
    const intent = yield* findIntent(attempt.intent_id);
    if (
      stale(operation, attempt, job) ||
      !intentEligible(route, intent) ||
      (awaiting && time >= deadline)
    ) {
      yield* count("suppressed", "ineligible");
      if (awaiting)
        suppress(locked, attempt, "authorization_expired", { authorization_state: "expired" });
      else suppress(locked, attempt, attempt.diagnostic_code);
      return stop;
    }
    const block = yield* projectBlock(operation.project_id);
    const projectGeneration = block?.generation ?? 0;
    if (block !== undefined && block.blocked_until > time) {
      yield* enqueueDelivery(job, block.blocked_until < deadline ? block.blocked_until : deadline);
      return stop;
    }
    if (awaiting) {
      const claim = yield* claimAuthorization(config, locked, attempt, { job, projectGeneration });
      return claim === undefined ? stop : ({ _tag: "Authorize", claim } as const);
    }
    if (!approvalHolds(attempt, time, projectGeneration)) {
      suppress(locked, attempt, "approval_unused");
      return stop;
    }
    return { _tag: "Permitted", intent } as const;
  });
const approvalHolds = (attempt: Attempt, time: Date, projectGeneration: number) =>
  attempt.authorization_state === "not_required" ||
  (attempt.approval_expires_at !== null &&
    attempt.approval_expires_at > time &&
    attempt.project_generation === projectGeneration);

/** Apply quotas and provider restrictions to a permitted attempt, then reserve it. */
const admitSend = (config: RuntimeConfiguration, dispatch: Dispatch, intent: Intent) =>
  Effect.gen(function* () {
    const { locked, attempt, route, limits } = dispatch;
    const { operation, time } = locked;
    yield* duration("queue", Math.max(0, time.getTime() - attempt.created_at.getTime()));
    updateOperation(locked, { processing_started: true });
    locked.stale = true;
    const facts = yield* loadSendFacts(config.settings, operation.recipient_token, { route, time });
    if (
      quotaRetryAt(facts.blocks, facts.common) !== undefined ||
      sendCount(locked) >= operation.snapshot.policy.maxSends
    ) {
      yield* count("suppressed", "rate_limited");
      suppress(locked, attempt, "rate_limited");
      return stop;
    }
    const available = availableProviders(facts, operation, intent)[0];
    if (available === undefined || available.retryAt !== undefined) {
      // No provider call occurred. Only this instance is blocked, so the route can advance.
      yield* mergeOutcome(config, locked, attempt.id, {
        state: "failed",
        acceptance: "not_accepted",
        diagnosticCode: available === undefined ? "provider_unavailable" : "rate_limited",
        notInvoked: true,
      });
      return stop;
    }
    return yield* reserve(config, locked, attempt, limits);
  });

/**
 * The single decision point for one delivery job: request a decision from the authority, send, or
 * stop. Send means the reservation commits with this transaction; nothing may repeat it.
 */
export const dispatchGate = (config: RuntimeConfiguration, job: DeliveryJob) =>
  deliveryTransaction(
    config,
    Effect.gen(function* () {
      const dispatch = yield* lockDispatch(config, job.attemptId);
      // Authorization wakeups and duplicate jobs can arrive during a live invocation.
      yield* recoverDispatch(dispatch.locked, dispatch.attempt);
      if (dispatch.attempt.state !== "pending") return stop;
      const decision = yield* permit(config, dispatch, job);
      return decision._tag === "Permitted"
        ? yield* admitSend(config, dispatch, decision.intent)
        : decision;
    }),
  );
/** Take the attempt through any required authorization to its reservation, or undefined to stop. */
export const reserveDispatch = (config: RuntimeConfiguration, job: DeliveryJob) =>
  Effect.gen(function* () {
    let gate = yield* dispatchGate(config, job);
    if (gate._tag === "Authorize") {
      if (!(yield* authorizeAttempt(config, gate.claim))) return undefined;
      gate = yield* dispatchGate(config, job);
    }
    return gate._tag === "Send" ? gate : undefined;
  });
const failureOutcome = (
  cause: Cause.Cause<ProviderSendError | Cause.TimeoutError>,
  provider: ReadyProvider,
): Outcome => {
  const failure = Cause.findErrorOption(cause);
  if (
    Cause.hasDies(cause) ||
    Cause.hasInterrupts(cause) ||
    failure._tag === "None" ||
    failure.value._tag === "TimeoutError"
  )
    return { state: "uncertain", acceptance: "unknown", diagnosticCode: "interrupted_or_timeout" };
  const error = failure.value;
  if (error._tag === "ProviderUncertain")
    return {
      state: "uncertain",
      acceptance: "unknown",
      diagnosticCode: providerDiagnostic(provider, error.diagnosticCode),
    };
  return {
    state: "failed",
    acceptance: "not_accepted",
    failureCategory: error.reason,
    diagnosticCode: providerDiagnostic(provider, error.diagnosticCode),
    ...(error.retryAt === undefined ? {} : { retryAt: new Date(error.retryAt) }),
    stop: error.reason === "invalid_recipient",
  };
};
export const dispatch = (config: RuntimeConfiguration, job: DeliveryJob) =>
  Effect.gen(function* () {
    const reserved = yield* reserveDispatch(config, job);
    if (reserved === undefined) return;
    yield* count("send", "reserved");
    const provider = yield* constructProvider(reserved.prepared).pipe(
      Effect.catchTag("DomainError", () =>
        recordOutcome(config, job.attemptId, {
          state: "failed",
          acceptance: "not_accepted",
          diagnosticCode: "provider_unavailable",
          notInvoked: true,
        }).pipe(Effect.as(undefined)),
      ),
    );
    if (provider === undefined) return;
    // This is the only send invocation for this durable record. A failed/unknown commit never reaches here.
    const started = performance.now();
    const remainingDeliveryMs =
      reserved.input.remainingDeliveryMs - (started - reserved.gateMonotonicTime);
    if (
      remainingDeliveryMs <= reserved.minDeliveryWindowMs ||
      started - reserved.gateMonotonicTime >= reserved.approvalRemainingMs
    ) {
      // The reservation remains counted after commit, even when local delay prevents transmission.
      yield* recordOutcome(config, job.attemptId, {
        state: "failed",
        acceptance: "not_accepted",
        diagnosticCode: "delivery_window_too_short",
        notInvoked: true,
      });
      return;
    }
    const exit = yield* provider
      .send({
        ...reserved.input,
        remainingDeliveryMs,
      })
      .pipe(Effect.timeout(reserved.timeoutMs), Effect.exit);
    yield* duration("provider", performance.now() - started);
    if (Exit.isSuccess(exit)) {
      yield* count("send", "accepted");
      yield* logEvent({
        event: "provider_send",
        attemptId: job.attemptId,
        providerInstanceId: reserved.providerId,
        outcome: "accepted",
        elapsedMilliseconds: performance.now() - started,
      });
      yield* recordAccepted(config, job.attemptId, exit.value);
      return;
    }
    const outcome = failureOutcome(exit.cause, provider);
    yield* count("send", outcome.state);
    yield* logEvent({
      event: "provider_send",
      attemptId: job.attemptId,
      providerInstanceId: reserved.providerId,
      outcome: outcome.state,
      elapsedMilliseconds: performance.now() - started,
    });
    yield* recordOutcome(config, job.attemptId, outcome);
    if (Cause.hasDies(exit.cause) || Cause.hasInterrupts(exit.cause))
      return yield* Effect.failCause(exit.cause);
  }).pipe(Effect.scoped);
