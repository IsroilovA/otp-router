import { lockProject } from "../projects/store.js";
import { intentEligible } from "./eligibility.js";
import type { Attempt } from "./records.js";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { RuntimeConfiguration } from "../config/config.js";
import { rows } from "../database/query.js";
import { enqueueDeliveries, enqueueDelivery } from "../queue/jobs.js";
import type { DeliveryJob } from "../queue/contracts.js";
import { AuthorizationDecision, AuthorizationRequest } from "./authorization-contracts.js";
import { deliveryTransaction } from "./transaction.js";
import { lockOperation } from "./store.js";
import { findIntent, routeFacts } from "./read.js";
import { lockQuotas } from "./quotas.js";
import {
  dispatchDeadline,
  requireAttempt,
  routeStep,
  transitionAttempt,
  updateAttempt,
  type LockedOperation,
} from "./work.js";

const leaseMs = 15000;
const retryMs = 5000;
// The project quota scope also serializes send blocks.
export const projectBlock = (projectId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* rows(
      Schema.Struct({ generation: Schema.Int, blocked_until: Schema.Date }),
      sql`SELECT generation,blocked_until FROM otp_router.project_send_blocks WHERE project_id = ${projectId}`,
    ))[0];
  });
const earlier = (a: Date, b: Date) => (a < b ? a : b);

export interface Claim {
  readonly request: AuthorizationRequest;
  readonly generation: number;
}
/**
 * Lease the pending decision to this worker. The lease is durable before the authority is called,
 * and a wakeup at its end resumes the attempt if this worker never reports back.
 */
export const claimAuthorization = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  attempt: Attempt,
  context: { readonly job: DeliveryJob; readonly projectGeneration: number },
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const waiting = [attempt.authorization_lease_until, attempt.authorization_retry_at];
    if (waiting.some((until) => until !== null && until > time)) return undefined;
    const step = routeStep(locked, attempt);
    const request = yield* Schema.decodeEffect(AuthorizationRequest)({
      deploymentId: config.settings.crypto.deploymentId,
      projectId: operation.project_id,
      attemptId: attempt.id,
      operationId: operation.id,
      ...(operation.integration_reference === null
        ? {}
        : { integrationReference: operation.integration_reference }),
      providerInstanceId: step.providerInstanceId,
      channel: step.channel,
      reason: attempt.reason,
      dispatchDeadline: dispatchDeadline(locked, attempt).toISOString(),
    });
    const generation = attempt.authorization_generation + 1;
    const leaseUntil = new Date(time.getTime() + leaseMs);
    updateAttempt(locked, attempt, {
      authorization_generation: generation,
      authorization_lease_until: leaseUntil,
      project_generation: context.projectGeneration,
    });
    yield* enqueueDelivery(context.job, leaseUntil);
    return { request, generation } satisfies Claim;
  });

const matchingDecision = ({ request }: Claim, value: AuthorizationDecision) =>
  value.attemptId === request.attemptId &&
  value.projectId === request.projectId &&
  value.deploymentId === request.deploymentId;

const waitForAuthorization = (locked: LockedOperation, attempt: Attempt, retryAt?: string) =>
  Effect.gen(function* () {
    if (attempt.authorization_state !== "pending") return;
    const retry = new Date(
      Math.max(locked.time.getTime() + retryMs, retryAt === undefined ? 0 : Date.parse(retryAt)),
    );
    transitionAttempt(locked, attempt, {
      authorization_lease_until: null,
      authorization_retry_at: retry,
      diagnostic_code: "authorization_pending",
    });
    if (attempt.state === "pending" && locked.operation.state === "active")
      yield* enqueueDelivery(
        { version: 1, attemptId: attempt.id, routingRevision: attempt.routing_revision },
        earlier(retry, dispatchDeadline(locked, attempt)),
      );
    locked.stale = true;
  });
const deny = (
  locked: LockedOperation,
  attempt: Attempt,
  decision: Extract<AuthorizationDecision, { decision: "denied" }>,
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    if (decision.scope === "project") {
      const until = new Date(Math.max(time.getTime() + 1000, Date.parse(decision.retryAt)));
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO otp_router.project_send_blocks(project_id,blocked_until) VALUES (${operation.project_id},${until}) ON CONFLICT (project_id) DO UPDATE SET blocked_until = GREATEST(project_send_blocks.blocked_until,EXCLUDED.blocked_until), generation = project_send_blocks.generation + 1`;
    }
    transitionAttempt(locked, attempt, {
      authorization_state: "denied",
      authorization_lease_until: null,
      invocation: "not_invoked",
      state: "suppressed",
      diagnostic_code: "authorization_denied",
    });
    locked.stale = true;
  });
const approve = (
  locked: LockedOperation,
  attempt: Attempt,
  decision: Extract<AuthorizationDecision, { decision: "approved" }>,
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const validUntil = earlier(new Date(decision.validUntil), dispatchDeadline(locked, attempt));
    const block = yield* projectBlock(operation.project_id);
    const usable =
      attempt.state === "pending" &&
      operation.state === "active" &&
      operation.routing_revision === attempt.routing_revision &&
      validUntil > time &&
      (block?.generation ?? 0) === attempt.project_generation &&
      intentEligible(yield* routeFacts(locked), yield* findIntent(attempt.intent_id));
    // Expiring a claim suppresses dispatch, but its matching late decision is still evidence.
    // A suppressed attempt cannot become usable again.
    transitionAttempt(locked, attempt, {
      authorization_state: "approved",
      approved_at: time,
      approval_expires_at: validUntil,
      authorization_lease_until: null,
      ...(usable
        ? { invocation: "not_started", state: "pending", diagnostic_code: null }
        : { invocation: "not_invoked", state: "suppressed", diagnostic_code: "approval_unused" }),
    });
    locked.stale = true;
    return usable;
  });

/** Record the authority's answer. True means the attempt can now pass the dispatch gate. */
const finishAuthorization = (
  config: RuntimeConfiguration,
  claim: Claim,
  decision: AuthorizationDecision | undefined,
) =>
  deliveryTransaction(
    config,
    Effect.gen(function* () {
      const { projectId, operationId, attemptId } = claim.request;
      yield* lockProject(projectId);
      yield* lockQuotas([{ scope: "project", scopeId: projectId }]);
      const locked = yield* lockOperation(operationId);
      const attempt = yield* requireAttempt(locked, attemptId);
      if (
        attempt.authorization_generation !== claim.generation ||
        (attempt.authorization_state !== "pending" && attempt.authorization_state !== "expired")
      )
        return false;
      if (decision === undefined || !matchingDecision(claim, decision)) {
        yield* waitForAuthorization(locked, attempt);
        return false;
      }
      switch (decision.decision) {
        case "pending":
          yield* waitForAuthorization(locked, attempt, decision.retryAt);
          return false;
        case "denied":
          yield* deny(locked, attempt, decision);
          return false;
        case "approved":
          return yield* approve(locked, attempt, decision);
      }
    }),
  );

/** Ask the authority about a claimed attempt, outside any transaction, and record its answer. */
export const authorizeAttempt = (config: RuntimeConfiguration, claim: Claim) =>
  Effect.gen(function* () {
    const { authorizer } = config;
    const decision =
      authorizer === undefined
        ? undefined
        : yield* authorizer.reserve(claim.request).pipe(
            Effect.timeout("5 seconds"),
            Effect.flatMap(
              Schema.decodeUnknownEffect(AuthorizationDecision, { onExcessProperty: "error" }),
            ),
            Effect.orElseSucceed(() => undefined),
          );
    return yield* finishAuthorization(config, claim, decision);
  });

// Recovery is independent of queue retry budgets and repairs missing jobs.
export const recoverAuthorizations = (config: RuntimeConfiguration) =>
  deliveryTransaction(
    config,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const due = yield* rows(
        Schema.Struct({ id: Schema.String, routing_revision: Schema.Int }),
        sql`SELECT a.id,a.routing_revision FROM otp_router.delivery_attempts a JOIN otp_router.delivery_operations o ON o.id = a.operation_id WHERE a.state = 'pending' AND o.authorization_required AND o.state = 'active' AND (a.authorization_retry_at IS NULL OR a.authorization_retry_at <= otp_router.now()) AND (a.authorization_lease_until IS NULL OR a.authorization_lease_until <= otp_router.now()) ORDER BY a.created_at LIMIT 1000`,
      );
      yield* enqueueDeliveries(
        due.map((attempt) => ({
          version: 1,
          attemptId: attempt.id,
          routingRevision: attempt.routing_revision,
        })),
      );
    }),
  );
