import { suppressPendingAttempts } from "./attempts.js";
import { admissionLimit, quotaRetryAt, countQuotas } from "./quotas.js";
import { SqlClient } from "effect/sql";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { DomainError } from "../errors.js";
import type { DeliveryInput } from "./input.js";
import type { Operation, Attempt } from "./records.js";
import { findOperation, findAttempt, requireActive } from "./store.js";
import {
  availableProviders,
  policyUsable,
  resolveChoice,
  resendTarget,
  userSendBlock,
  userSendWindow,
  withAdmissionCooldown,
  type ProviderAvailability,
  type SendWindow,
} from "./eligibility.js";
import { createIntent, schedule } from "./schedule.js";
const selectTarget = (
  operation: Operation,
  current: Attempt,
  input: DeliveryInput,
  options: { readonly available: readonly ProviderAvailability[]; readonly window: SendWindow },
) => {
  const { available, window } = options;
  switch (input.action) {
    case "select":
      return resolveChoice(operation.snapshot, input.choice, available, window);
    case "resend": {
      const target = resendTarget(available, current, window);
      return target === undefined
        ? Effect.fail(new DomainError({ code: "delivery_unavailable" }))
        : Effect.succeed(target);
    }
  }
};
export const requestSend = (
  config: RuntimeConfiguration,
  operation: Operation,
  input: DeliveryInput,
  authority: { readonly time: Date; readonly principalId: string },
) =>
  Effect.gen(function* () {
    const { time, principalId } = authority;
    yield* requireActive(operation);
    if (
      operation.current_attempt_id === null ||
      operation.recipient_invalid ||
      !(yield* policyUsable(operation))
    )
      return yield* Effect.fail(new DomainError({ code: "delivery_unavailable" }));
    const current = yield* findAttempt(operation.current_attempt_id);
    const admission = yield* quotaRetryAt([admissionLimit(operation.recipient_token)], time);
    const cooled = withAdmissionCooldown(operation, admission);
    const target = yield* selectTarget(operation, current, input, {
      available: yield* availableProviders(config, operation, time),
      window: userSendWindow(cooled, time),
    });
    const blocked = userSendBlock(cooled, time, target.retryAt);
    if (blocked !== undefined) return yield* Effect.fail(new DomainError(blocked));
    const intentId = yield* createIntent(operation, input.action, { time, principalId });
    const sql = yield* SqlClient.SqlClient;
    yield* suppressPendingAttempts(operation.id);
    yield* sql`UPDATE otp_router.delivery_operations SET routing_revision = routing_revision + 1, automatic_stopped = false, next_user_send_at = ${new Date(time.getTime() + operation.snapshot.resendCooldownSeconds * 1000)} WHERE id = ${operation.id}`;
    const attemptId = yield* schedule(
      yield* findOperation(operation.id),
      target.position,
      input.action,
      { time, intentId },
    );
    yield* countQuotas([admissionLimit(operation.recipient_token)], attemptId, time);
    return attemptId;
  });
