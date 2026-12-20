import { policyUsable } from "../runtime/route.js";
import { admissionLimit, quotaRetryAt } from "./quotas.js";
import {
  availableProviders,
  chooseAvailable,
  resendTarget,
  userSendBlock,
  userSendWindow,
  withAdmissionCooldown,
  type ProviderAvailability,
  type SendFacts,
} from "./eligibility.js";
import type { Snapshot } from "./contracts.js";
import type { DeliveryInput } from "./input.js";
import type { Attempt, Operation } from "./records.js";
import { sendCount, type LockedOperation } from "./work.js";
import { deliveryWindowFits, type DeliveryTiming } from "../providers/timing.js";

type Action = Snapshot["actions"]["submitCode"];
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
interface Forecast {
  readonly allowed: boolean;
  readonly availableAt: string | null;
}
// Allowed actions are available at the reader's server time, not the publication time.
export const availableNow =
  (serverTime: string) =>
  <A extends Forecast>(action: A): A =>
    action.allowed ? { ...action, availableAt: serverTime } : action;
export const atServerTime = (snapshot: Snapshot, serverTime: string): Snapshot => {
  const now = availableNow(serverTime);
  const { actions } = snapshot;
  return {
    ...snapshot,
    serverTime,
    actions: {
      submitCode: now(actions.submitCode),
      close: now(actions.close),
      resend: now(actions.resend),
      select: {
        ...now(actions.select),
        choices: actions.select.choices.map((choice) => now(choice)),
      },
    },
  };
};
// A refusal's retry time comes from the requested choice: the matching choice available
// soonest, or none when no listed choice matches.
export const requestedForecast = (
  actions: {
    readonly resend: Forecast;
    readonly select: {
      readonly choices: ReadonlyArray<
        Forecast & { readonly providerInstanceId: string; readonly channel: string }
      >;
    };
  },
  input: DeliveryInput,
): Forecast => {
  if (input.action === "resend") return actions.resend;
  const { choice } = input;
  const matching = actions.select.choices.filter((option) =>
    choice.type === "channel"
      ? option.channel === choice.channel
      : option.providerInstanceId === choice.providerInstanceId,
  );
  return (
    matching.find((option) => option.allowed) ??
    matching
      .filter((option) => option.availableAt !== null)
      .toSorted((a, b) => (a.availableAt ?? "").localeCompare(b.availableAt ?? ""))[0] ?? {
      allowed: false,
      availableAt: null,
    }
  );
};
const activeAction = (operation: Operation, time: Date): Action =>
  operation.state === "active"
    ? allow(time)
    : deny(operation.state === "prepared" ? "code_required" : "operation_unavailable");
// A send forecast also leaves the target its request timeout and minimum delivery window.
const sendForecast = (operation: Operation, provider: DeliveryTiming, at: string | undefined) =>
  at !== undefined && deliveryWindowFits(provider, operation.expires_at.getTime() - Date.parse(at))
    ? forecast(operation.expires_at, at)
    : null;
interface SendSubject {
  readonly operation: Operation;
  readonly sends: number;
  readonly time: Date;
}
const sendAction = (
  { operation, sends, time }: SendSubject,
  option: ProviderAvailability,
): Action => {
  const active = activeAction(operation, time);
  if (!active.allowed) return active;
  const blocked = userSendBlock(operation, { sends, time, retryAt: option.retryAt });
  return blocked === undefined
    ? active
    : deny(blocked.code, sendForecast(operation, option.provider, blocked.retryAt));
};
const describe = ({ provider }: ProviderAvailability) => ({
  providerInstanceId: provider.providerInstanceId,
  channel: provider.channel,
  label: provider.label,
});
const deliveryActions = (
  subject: SendSubject,
  delivery: Attempt,
  availability: { readonly options: readonly ProviderAvailability[]; readonly stopped: boolean },
) => {
  const { operation, time } = subject;
  const { options, stopped } = availability;
  const active = activeAction(operation, time);
  const common = active.allowed && stopped ? deny("delivery_unavailable") : active;
  const send = (option: ProviderAvailability | undefined) =>
    !common.allowed
      ? common
      : option === undefined
        ? deny("provider_unavailable")
        : sendAction(subject, option);
  const select = (option: ProviderAvailability | undefined) =>
    common.allowed && !operation.snapshot.policy.manualSelectionEnabled
      ? deny("manual_selection_disabled")
      : send(option);
  const window = userSendWindow(operation, time);
  const target = common.allowed ? resendTarget(options, delivery, window) : undefined;
  const manual = options.filter((option) => option.provider.manualSelectionAllowed);
  return {
    resend: { ...send(target), target: target === undefined ? null : describe(target) },
    select: {
      ...select(chooseAvailable(manual, window)),
      choices: manual.map((option) => ({ ...describe(option), ...select(option) })),
    },
  };
};
export const buildSnapshot = (locked: LockedOperation, facts: SendFacts) => {
  const { operation, time } = locked;
  const delivery =
    operation.current_attempt_id === null
      ? undefined
      : locked.attempts.get(operation.current_attempt_id);
  // Code submission and every send need the policy that admitted the operation.
  const usable = policyUsable(facts.route);
  if (delivery === undefined) return preparedSnapshot(operation, time, usable);
  const cooled = withAdmissionCooldown(
    operation,
    quotaRetryAt(facts.blocks, [admissionLimit(operation.recipient_token)]),
  );
  const actions = deliveryActions({ operation: cooled, sends: sendCount(locked), time }, delivery, {
    options: availableProviders(facts, operation),
    stopped: operation.recipient_invalid || !usable,
  });
  const attempts = [...locked.attempts.values()];
  // The latest committed acceptance names the provider.
  const accepted = attempts
    .filter((attempt) => attempt.state === "accepted" || attempt.state === "delivered")
    .toSorted((a, b) => {
      const later = (b.committed_at?.getTime() ?? 0) - (a.committed_at?.getTime() ?? 0);
      return later === 0 ? a.id.localeCompare(b.id) : later;
    })[0];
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
        failure_category: operation.recipient_invalid
          ? "invalid_recipient"
          : delivery.failure_category,
      },
      accepted !== undefined,
      attempts.some((attempt) => attempt.state === "uncertain"),
    ),
    channel: provider?.channel ?? null,
    provider:
      provider === undefined ? null : { id: provider.providerInstanceId, label: provider.label },
    expiresAt: operation.expires_at.toISOString(),
    serverTime: time.toISOString(),
    actions: {
      ...actions,
      submitCode: submitAction(operation, time, usable),
      close: allow(time),
    },
  } satisfies Snapshot;
};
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

const submitAction = (operation: Operation, time: Date, usable: boolean): Action =>
  operation.state !== "prepared"
    ? deny("operation_unavailable")
    : usable
      ? allow(time)
      : deny("delivery_unavailable");
const preparedSnapshot = (operation: Operation, time: Date, usable: boolean) => {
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
      submitCode: submitAction(operation, time, usable),
      close: allow(time),
      resend: { ...unavailable, target: null },
      select: { ...unavailable, choices: [] },
    },
  } satisfies Snapshot;
};
