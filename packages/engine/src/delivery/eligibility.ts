import {
  activeGrant,
  instanceAuthority,
  intentRuntimeAuthority,
  resource,
  revisionValid,
} from "../runtime/store.js";
import { commonSendLimits, providerSendLimits, quotaBlocks } from "../delivery/quotas.js";
import { deliveryWindowFits } from "../providers/timing.js";
import { SqlClient } from "effect/sql";
import { Effect, Schema } from "effect";
import { rows } from "../database/query.js";
import type { RuntimeConfiguration } from "../config/config.js";
import { type Choice } from "./input.js";
import { DomainError } from "../errors.js";
import type { Attempt, Operation, SavedProvider } from "./records.js";

export const intentEligible = (intentId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const result = yield* rows(
      Schema.Struct({ eligible: Schema.Boolean }),
      sql`SELECT EXISTS (
        SELECT 1 FROM otp_router.send_intents i
        JOIN otp_router.delivery_operations o ON o.id = i.operation_id
        JOIN otp_router.projects p ON p.id = i.project_id
        JOIN otp_router.project_principal_grants g ON g.id = i.principal_grant_id
        JOIN otp_router.routing_policies policy ON policy.id = o.policy_id
        JOIN otp_router.runtime_grants assignment ON assignment.id = i.authority->>'policyGrantId'
          AND assignment.project_id = i.project_id AND assignment.kind = 'policy' AND assignment.resource_id = policy.id
        WHERE i.id = ${intentId} AND p.state = 'active' AND p.send_epoch = i.project_send_epoch
          AND g.revoked_at IS NULL AND assignment.revoked_at IS NULL
          AND policy.state = 'enabled' AND policy.epoch = (i.authority->>'policyEpoch')::integer
      ) AS eligible`,
    );
    return result[0]?.eligible === true;
  });

// A disabled, unassigned, or invalidated policy leaves no route for a new code or send.
export const policyUsable = (operation: Pick<Operation, "snapshot" | "project_id">) =>
  Effect.gen(function* () {
    const policy = yield* resource("policy", operation.snapshot.policyId);
    return (
      policy.state === "enabled" &&
      (yield* activeGrant(operation.project_id, "policy", policy.id)) !== undefined &&
      (yield* revisionValid("policy", policy.id, operation.snapshot.policyRevision))
    );
  });

export interface ProviderAvailability {
  readonly provider: SavedProvider;
  readonly position: number;
  readonly retryAt: string | undefined;
}
export const availableProviders = (
  config: RuntimeConfiguration,
  operation: Pick<Operation, "snapshot" | "expires_at" | "recipient_token" | "project_id">,
  time: Date,
  intentId?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const restrictions = yield* rows(
      Schema.Struct({ provider_instance_id: Schema.String, retry_at: Schema.Date }),
      sql`SELECT provider_instance_id,retry_at FROM otp_router.provider_restrictions WHERE retry_at > ${time}`,
    );
    if (!(yield* policyUsable(operation))) return [];
    const authority = intentId === undefined ? undefined : yield* intentRuntimeAuthority(intentId);
    const candidates = [];
    for (const [position, provider] of operation.snapshot.providers.entries()) {
      const savedAuthority = authority?.steps.find(
        (step) => step.instanceId === provider.providerInstanceId,
      );
      const current = yield* instanceAuthority(
        operation.project_id,
        provider.providerInstanceId,
        savedAuthority?.grantId,
      );
      if (
        current === undefined ||
        !(yield* revisionValid(
          "instance",
          provider.providerInstanceId,
          provider.instanceRevision,
        )) ||
        !deliveryWindowFits(provider, operation.expires_at.getTime() - time.getTime())
      )
        continue;
      if (
        intentId !== undefined &&
        authority?.steps.some(
          (step) =>
            step.instanceId === provider.providerInstanceId &&
            step.instanceEpoch === current.instance.epoch &&
            step.accountEpoch === current.account.epoch &&
            step.grantId === current.grantId,
        ) !== true
      )
        continue;
      const blocks = yield* quotaBlocks(
        [
          ...(yield* commonSendLimits(
            config.settings,
            operation.recipient_token,
            operation.project_id,
          )),
          ...(yield* providerSendLimits(provider.providerInstanceId)),
        ],
        time,
      );
      const restriction = restrictions.find(
        (row) => row.provider_instance_id === provider.providerInstanceId,
      );
      const retryAt = [
        ...blocks.map((block) => block.retry_at.toISOString()),
        restriction?.retry_at.toISOString(),
      ]
        .filter((value) => value !== undefined)
        .sort()
        .at(-1);
      candidates.push({ provider, position, retryAt });
    }
    return candidates;
  });

// Options are ranked for a send no earlier than `earliest` (now or a user cooldown end) that
// must finish before `expiresAt`.
export interface SendWindow {
  readonly earliest: Date;
  readonly expiresAt: Date;
}
export const userSendWindow = (
  operation: Pick<Operation, "expires_at" | "next_user_send_at">,
  time: Date,
): SendWindow => ({
  earliest: new Date(Math.max(time.getTime(), operation.next_user_send_at.getTime())),
  expiresAt: operation.expires_at,
});

// Choose the option that can send soonest, keeping route order among equal times. Options
// whose delivery window no longer fits when they become available rank after all others.
export const chooseAvailable = (available: readonly ProviderAvailability[], window: SendWindow) =>
  available
    .map((option) => {
      const at = Math.max(
        window.earliest.getTime(),
        option.retryAt === undefined ? 0 : Date.parse(option.retryAt),
      );
      const fits = deliveryWindowFits(option.provider, window.expiresAt.getTime() - at);
      return { option, at, fits };
    })
    .toSorted((a, b) => (a.fits === b.fits ? a.at - b.at : a.fits ? -1 : 1))[0]?.option;

export const nextProvider = (
  available: readonly ProviderAvailability[],
  position: number,
  window: SendWindow,
) =>
  chooseAvailable(
    available.filter((option) => option.position > position),
    window,
  );

// Resend prefers the next provider after failed or uncertain evidence and the current
// provider otherwise; it uses the other target when the preferred one cannot send sooner.
export const resendTarget = (
  available: readonly ProviderAvailability[],
  current: Pick<Attempt, "provider_instance_id" | "route_position" | "state">,
  window: SendWindow,
) => {
  const same = available.find(
    ({ provider }) => provider.providerInstanceId === current.provider_instance_id,
  );
  const next = nextProvider(available, current.route_position, window);
  const ordered =
    current.state === "failed" || current.state === "uncertain" ? [next, same] : [same, next];
  return chooseAvailable(
    ordered.filter((option) => option !== undefined),
    window,
  );
};

export const resolveChoice = (
  snapshot: Pick<Operation["snapshot"], "manualSelectionEnabled">,
  choice: Choice | undefined,
  available: readonly ProviderAvailability[],
  window: SendWindow,
) => {
  if (choice !== undefined && !snapshot.manualSelectionEnabled)
    return Effect.fail(new DomainError({ code: "delivery_option_not_allowed" }));
  const candidates =
    choice === undefined
      ? available
      : available.filter(
          ({ provider }) =>
            provider.manualSelectionAllowed &&
            (choice.type === "channel"
              ? provider.channel === choice.channel
              : provider.providerInstanceId === choice.providerInstanceId),
        );
  const selected = chooseAvailable(candidates, window);
  return selected === undefined
    ? Effect.fail(
        new DomainError({
          code: choice === undefined ? "delivery_unavailable" : "delivery_option_not_allowed",
        }),
      )
    : Effect.succeed(selected);
};

export const userSendBlock = (
  operation: Operation,
  time: Date,
  retryAt: string | undefined,
): { readonly code: "rate_limited" | "cooldown_active"; readonly retryAt?: string } | undefined => {
  if (operation.send_count >= operation.snapshot.maxSends) return { code: "rate_limited" };
  const cooldown =
    time < operation.next_user_send_at ? operation.next_user_send_at.toISOString() : undefined;
  if (retryAt !== undefined)
    return {
      code: "rate_limited",
      retryAt: cooldown !== undefined && cooldown > retryAt ? cooldown : retryAt,
    };
  return cooldown === undefined ? undefined : { code: "cooldown_active", retryAt: cooldown };
};

export const withAdmissionCooldown = (
  operation: Operation,
  retryAt: string | undefined,
): Operation =>
  retryAt === undefined
    ? operation
    : {
        ...operation,
        next_user_send_at: new Date(
          Math.max(operation.next_user_send_at.getTime(), Date.parse(retryAt)),
        ),
      };
