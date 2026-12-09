import { admissionLimit, quotaRetryAt } from "./quotas.js";
import { SqlClient } from "effect/sql";
import { rows } from "../database/query.js";
import { Effect, Schema } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import {
  availableProviders,
  chooseAvailable,
  nextProvider,
  userSendBlock,
  withAdmissionCooldown,
  type ProviderAvailability,
} from "./eligibility.js";
import type { Snapshot } from "./contracts.js";
import type { Attempt, Operation } from "./records.js";
import { findAttempt } from "./store.js";

type Action = Snapshot["actions"]["resend"];
const allow = (time: Date): Action => ({ allowed: true, availableAt: time.toISOString() });
const deny = (
  reason: NonNullable<Action["reason"]>,
  availableAt: string | null = null,
): Action => ({
  allowed: false,
  reason,
  availableAt,
});
// A forecast is useful only inside the operation lifetime; later or unknown times are null.
export const forecast = (expiresAt: Date, at: string | undefined) =>
  at !== undefined && Date.parse(at) < expiresAt.getTime() ? at : null;
// Allowed actions are available at the reader's server time, not the publication time.
export const atServerTime = (snapshot: Snapshot, serverTime: string): Snapshot => {
  const now = <A extends Action>(action: A): A =>
    action.allowed ? { ...action, availableAt: serverTime } : action;
  const { actions } = snapshot;
  return {
    ...snapshot,
    serverTime,
    actions: {
      submitCode: now(actions.submitCode),
      close: now(actions.close),
      resend: now(actions.resend),
      next: now(actions.next),
      select: now(actions.select),
    },
  };
};
const activeAction = (operation: Operation, time: Date): Action =>
  operation.state === "active"
    ? allow(time)
    : deny(operation.state === "prepared" ? "code_required" : "operation_unavailable");
const sendAction = (operation: Operation, time: Date, retryAt: string | undefined): Action => {
  const active = activeAction(operation, time);
  if (!active.allowed) return active;
  const blocked = userSendBlock(operation, time, retryAt);
  return blocked === undefined
    ? active
    : deny(blocked.code, forecast(operation.expires_at, blocked.retryAt));
};
const deliveryActions = (
  operation: Operation,
  delivery: Attempt,
  availability: {
    readonly options: readonly ProviderAvailability[];
    readonly stopped: boolean;
    readonly time: Date;
  },
) => {
  const { options, stopped, time } = availability;
  const common = stopped ? deny("delivery_unavailable") : activeAction(operation, time);
  const manual = options.filter((option) => option.provider.manualSelectionAllowed);
  const choices = manual.map(({ provider }) => ({
    providerInstanceId: provider.providerInstanceId,
    channel: provider.channel,
    label: provider.label,
  }));
  const current = options.find(
    (option) => option.provider.providerInstanceId === delivery.provider_instance_id,
  );
  const next = nextProvider(options, delivery.route_position);
  const selected = chooseAvailable(manual);
  const action = (
    option: ProviderAvailability | undefined,
    missing: NonNullable<Action["reason"]>,
  ) => (option === undefined ? deny(missing) : sendAction(operation, time, option.retryAt));
  return {
    resend: common.allowed ? action(current, "provider_unavailable") : common,
    next: common.allowed ? action(next, "no_next_provider") : common,
    select: {
      ...(common.allowed
        ? operation.snapshot.manualSelectionEnabled
          ? action(selected, "provider_unavailable")
          : deny("manual_selection_disabled")
        : common),
      choices,
    },
  };
};
export const buildSnapshot = (config: RuntimeConfiguration, operation: Operation, time: Date) =>
  Effect.gen(function* () {
    const delivery =
      operation.current_attempt_id === null
        ? undefined
        : yield* findAttempt(operation.current_attempt_id);
    if (delivery === undefined) return preparedSnapshot(operation, time);
    const stopped = operation.recipient_invalid;
    const admissionRetry = yield* quotaRetryAt([admissionLimit(operation.recipient_token)], time);
    const actions = deliveryActions(withAdmissionCooldown(operation, admissionRetry), delivery, {
      options: yield* availableProviders(config, operation, time),
      time,
      stopped,
    });
    const sql = yield* SqlClient.SqlClient;
    const evidence = yield* rows(
      Schema.Struct({ state: Schema.String, route_position: Schema.Int }),
      sql`SELECT a.state,a.route_position FROM otp_router.delivery_attempts a WHERE a.operation_id = ${operation.id} AND a.state IN ('accepted','delivered','uncertain') ORDER BY a.committed_at DESC NULLS LAST,a.id`,
    );
    const accepted = evidence.find(
      (entry) => entry.state === "accepted" || entry.state === "delivered",
    );
    const provider =
      accepted === undefined ? undefined : operation.snapshot.providers[accepted.route_position];
    return {
      projectId: operation.project_id,
      operationId: operation.id,
      ...(operation.integration_reference === null
        ? {}
        : { integrationReference: operation.integration_reference }),
      revision: operation.public_revision + 1,
      ...overallState(
        operation,
        {
          ...delivery,
          failure_category: stopped ? "invalid_recipient" : delivery.failure_category,
        },
        accepted !== undefined,
        evidence.some((entry) => entry.state === "uncertain"),
      ),
      channel: provider?.channel ?? null,
      provider:
        provider === undefined ? null : { id: provider.providerInstanceId, label: provider.label },
      expiresAt: operation.expires_at.toISOString(),
      serverTime: time.toISOString(),
      actions: {
        ...actions,
        submitCode: operation.state === "prepared" ? allow(time) : deny("operation_unavailable"),
        close: operation.state === "expired" ? deny("operation_unavailable") : allow(time),
      },
    } satisfies Snapshot;
  });
// Acceptance survives another delivery's failure or uncertainty. Only confirmed final
// failure of that accepted delivery invalidates its evidence.
export const overallState = (
  operation: Pick<Operation, "state" | "processing_started">,
  delivery: Pick<Attempt, "state" | "diagnostic_code" | "failure_category">,
  accepted: boolean,
  uncertain: boolean,
): Pick<Snapshot, "state" | "reason"> => {
  switch (operation.state) {
    case "prepared":
      return { state: "prepared", reason: null };
    case "closed":
      return { state: "closed", reason: null };
    case "expired":
      return { state: "expired", reason: null };
    case "active":
      break;
  }
  if (delivery.state === "pending" || delivery.state === "dispatching")
    return {
      state: operation.processing_started ? "sending" : "queued",
      reason: delivery.diagnostic_code === "authorization_pending" ? "authorization_pending" : null,
    };
  if (accepted) return { state: "accepted", reason: null };
  if (uncertain) return { state: "uncertain", reason: "delivery_uncertain" };
  if (delivery.diagnostic_code === "authorization_denied")
    return { state: "failed", reason: "authorization_denied" };
  if (
    delivery.diagnostic_code === "authorization_expired" ||
    delivery.diagnostic_code === "approval_unused"
  )
    return { state: "failed", reason: "authorization_expired" };
  const reason =
    delivery.failure_category === "invalid_recipient"
      ? "invalid_recipient"
      : delivery.diagnostic_code === "rate_limited"
        ? "rate_limited"
        : delivery.diagnostic_code === "provider_unavailable"
          ? "provider_unavailable"
          : "delivery_failed";
  return { state: "failed", reason };
};

const preparedSnapshot = (operation: Operation, time: Date) => {
  const unavailable = deny(
    operation.state === "prepared" ? "code_required" : "operation_unavailable",
  );
  return {
    projectId: operation.project_id,
    operationId: operation.id,
    ...(operation.integration_reference === null
      ? {}
      : { integrationReference: operation.integration_reference }),
    revision: operation.public_revision + 1,
    state:
      operation.state === "prepared"
        ? "prepared"
        : operation.state === "expired"
          ? "expired"
          : "closed",
    reason: null,
    channel: null,
    provider: null,
    expiresAt: operation.expires_at.toISOString(),
    serverTime: time.toISOString(),
    actions: {
      submitCode: operation.state === "prepared" ? allow(time) : deny("operation_unavailable"),
      close: allow(time),
      resend: unavailable,
      next: unavailable,
      select: { ...unavailable, choices: [] },
    },
  } satisfies Snapshot;
};
