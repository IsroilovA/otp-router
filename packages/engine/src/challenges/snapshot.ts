import type { Snapshot as DeliverySnapshot } from "../delivery/contracts.js";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { quotaRetryAt, recipientGuessLimits } from "../delivery/quotas.js";
import { forecast } from "../delivery/snapshot.js";
import type { Snapshot } from "./contracts.js";
import type { Challenge } from "./records.js";
type Action = Snapshot["actions"]["resend"];
// Allowed actions are available at the reader's server time, not the publication time.
export const atServerTime = (snapshot: Snapshot, serverTime: string): Snapshot => {
  const now = <A extends Action>(action: A): A =>
    action.allowed ? { ...action, availableAt: serverTime } : action;
  const { actions } = snapshot;
  return {
    ...snapshot,
    serverTime,
    actions: {
      verify: now(actions.verify),
      cancel: now(actions.cancel),
      resend: now(actions.resend),
      next: now(actions.next),
      select: now(actions.select),
    },
  };
};
export const buildSnapshot = (
  config: RuntimeConfiguration,
  challenge: Challenge,
  delivery: DeliverySnapshot,
  time: Date,
) =>
  Effect.gen(function* () {
    const active = challenge.verification_state === "active";
    const now = time.toISOString();
    const deny: Action = {
      allowed: false,
      reason:
        challenge.verification_state === "verified" ? "already_verified" : "challenge_unavailable",
      availableAt: null,
    };
    const retry = active
      ? yield* quotaRetryAt(
          recipientGuessLimits(config.settings, challenge.delivery.recipient_token),
          time,
        )
      : undefined;
    const { submitCode: _submit, close: _close, ...sendActions } = delivery.actions;
    const translate = (action: DeliverySnapshot["actions"]["resend"]): Action => {
      const { reason } = action;
      if (!active || reason === "operation_unavailable" || reason === "code_required") return deny;
      if (action.allowed) return { allowed: true, availableAt: now };
      return {
        allowed: false,
        ...(reason === undefined ? {} : { reason }),
        availableAt: action.availableAt,
      };
    };
    return {
      projectId: challenge.delivery.project_id,
      challengeId: challenge.id,
      operationId: challenge.operation_id,
      ...(delivery.integrationReference === undefined
        ? {}
        : { integrationReference: delivery.integrationReference }),
      revision: challenge.public_revision + 1,
      ...publicState(challenge, delivery),
      channel: delivery.channel,
      provider: delivery.provider,
      expiresAt: delivery.expiresAt,
      serverTime: now,
      actions: {
        verify: !active
          ? deny
          : retry === undefined
            ? { allowed: true, availableAt: now }
            : {
                allowed: false,
                reason: "rate_limited",
                availableAt: forecast(challenge.delivery.expires_at, retry),
              },
        cancel:
          challenge.verification_state === "cancelled" || active
            ? { allowed: true, availableAt: now }
            : deny,
        resend: translate(sendActions.resend),
        next: translate(sendActions.next),
        select: { ...translate(sendActions.select), choices: sendActions.select.choices },
      },
    } satisfies Snapshot;
  });

const publicState = (
  challenge: Challenge,
  delivery: DeliverySnapshot,
): Pick<Snapshot, "state" | "reason"> => {
  switch (challenge.verification_state) {
    case "verified":
      return { state: "verified", reason: null };
    case "locked":
    case "expired":
    case "cancelled":
      return { state: "failed", reason: challenge.verification_state };
    case "active":
      return {
        state:
          delivery.state === "prepared"
            ? "queued"
            : delivery.state === "closed" || delivery.state === "expired"
              ? "failed"
              : delivery.state,
        reason: delivery.reason,
      };
  }
};
