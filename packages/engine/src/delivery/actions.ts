import { policyUsable } from "../runtime/route.js";
import { admissionLimit, countQuotas, quotaRetryAt } from "./quotas.js";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { DomainError } from "../errors.js";
import type { DeliveryInput } from "./input.js";
import type { Operation, Attempt } from "./records.js";
import { requireActive } from "./store.js";
import { routeFacts } from "./read.js";
import {
  availableProviders,
  loadSendFacts,
  resolveChoice,
  resendTarget,
  userSendBlock,
  userSendWindow,
  withAdmissionCooldown,
  type ProviderAvailability,
  type SendWindow,
} from "./eligibility.js";
import { createIntent, schedule } from "./schedule.js";
import {
  requireAttempt,
  sendCount,
  suppressPendingAttempts,
  updateOperation,
  type LockedOperation,
} from "./work.js";
const selectTarget = (
  operation: Operation,
  current: Attempt,
  input: DeliveryInput,
  options: { readonly available: readonly ProviderAvailability[]; readonly window: SendWindow },
) => {
  const { available, window } = options;
  switch (input.action) {
    case "select":
      return resolveChoice(operation.snapshot.policy, input.choice, available, window);
    case "resend": {
      const target = resendTarget(available, current, window);
      return target === undefined
        ? Effect.fail(new DomainError({ code: "delivery_unavailable" }))
        : Effect.succeed(target);
    }
  }
};
export const cooldownEnd = ({ snapshot }: Operation, time: Date) =>
  new Date(time.getTime() + snapshot.policy.resendCooldownSeconds * 1000);
/** The caller holds the recipient's admission quota lock as well as the operation lock. */
export const requestSend = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  input: DeliveryInput,
  principalGrantId: string,
) =>
  Effect.gen(function* () {
    yield* requireActive(locked);
    const { operation, time } = locked;
    const route = yield* routeFacts(locked);
    if (
      operation.current_attempt_id === null ||
      operation.recipient_invalid ||
      !policyUsable(route)
    )
      return yield* new DomainError({ code: "delivery_unavailable" });
    const current = yield* requireAttempt(locked, operation.current_attempt_id);
    const facts = yield* loadSendFacts(config.settings, operation.recipient_token, { route, time });
    const admission = admissionLimit(operation.recipient_token);
    const cooled = withAdmissionCooldown(operation, quotaRetryAt(facts.blocks, [admission]));
    const target = yield* selectTarget(operation, current, input, {
      available: availableProviders(facts, operation),
      window: userSendWindow(cooled, time),
    });
    const blocked = userSendBlock(cooled, {
      sends: sendCount(locked),
      time,
      retryAt: target.retryAt,
    });
    if (blocked !== undefined) return yield* new DomainError(blocked);
    const intentId = yield* createIntent(locked, input.action, principalGrantId);
    suppressPendingAttempts(locked);
    updateOperation(locked, {
      routing_revision: operation.routing_revision + 1,
      automatic_stopped: false,
      next_user_send_at: cooldownEnd(operation, time),
    });
    const attemptId = yield* schedule(locked, {
      position: target.position,
      reason: input.action,
      intentId,
    });
    yield* countQuotas([admission], attemptId, time);
    return attemptId;
  });
