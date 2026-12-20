import type { Settings } from "../config/config.js";
import { deliveryWindowFits } from "../providers/timing.js";
import {
  authorityCovers,
  findStep,
  policyUsable,
  usableGrant,
  type RouteFacts,
} from "../runtime/route.js";
import { Effect } from "effect";
import { type Choice } from "./input.js";
import { DomainError } from "../errors.js";
import {
  admissionLimit,
  commonSendLimits,
  loadBlocks,
  providerSendLimits,
  quotaRetryAt,
  restrictedUntil,
  type Block,
  type Limit,
} from "./quotas.js";
import type { Attempt, Intent, Operation, SavedProvider } from "./records.js";

// A send stays authorized only while the project, backend grant and policy assignment that
// authorized it are all still the same ones.
export const intentEligible = ({ project, policy }: RouteFacts, intent: Intent) =>
  project.state === "active" &&
  project.sendEpoch === intent.project_send_epoch &&
  intent.principal_active &&
  policy.state === "enabled" &&
  policy.epoch === intent.authority.policyEpoch &&
  policy.grantId === intent.authority.policyGrantId;

export interface ProviderAvailability {
  readonly provider: SavedProvider;
  readonly position: number;
  readonly retryAt: string | undefined;
}
type Subject = Pick<Operation, "expires_at" | "recipient_token"> & {
  readonly snapshot: Pick<Operation["snapshot"], "providers">;
};
/** Everything that decides whether and when each saved provider can send, read at one time. */
export interface SendFacts {
  readonly route: RouteFacts;
  readonly blocks: readonly Block[];
  readonly common: readonly Limit[];
  readonly time: Date;
}
export const loadSendFacts = (
  settings: Settings,
  token: string,
  options: { readonly route: RouteFacts; readonly time: Date; readonly also?: readonly Limit[] },
) =>
  Effect.gen(function* () {
    const { route, time, also = [] } = options;
    const common = commonSendLimits(settings, token, route.project);
    const blocks = yield* loadBlocks(
      [...common, ...route.steps.flatMap(providerSendLimits), admissionLimit(token), ...also],
      time,
      route.steps.map((step) => step.instanceId),
    );
    return { route, blocks, common, time } satisfies SendFacts;
  });
export const availableProviders = (
  { route, blocks, common, time }: SendFacts,
  subject: Subject,
  intent?: Intent,
): readonly ProviderAvailability[] =>
  !policyUsable(route)
    ? []
    : subject.snapshot.providers.flatMap((provider, position) => {
        const step = findStep(route, provider.providerInstanceId);
        const usable =
          step !== undefined &&
          (intent === undefined
            ? usableGrant(step) !== undefined
            : authorityCovers(intent.authority, step)) &&
          deliveryWindowFits(provider, subject.expires_at.getTime() - time.getTime());
        if (!usable) return [];
        const retryAt = [
          quotaRetryAt(blocks, [...common, ...providerSendLimits(step)]),
          restrictedUntil(blocks, provider.providerInstanceId),
        ]
          .filter((value) => value !== undefined)
          .sort()
          .at(-1);
        return [{ provider, position, retryAt }];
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
  current: Pick<Attempt, "route_position" | "state">,
  window: SendWindow,
) => {
  const same = available.find(({ position }) => position === current.route_position);
  const next = nextProvider(available, current.route_position, window);
  const ordered =
    current.state === "failed" || current.state === "uncertain" ? [next, same] : [same, next];
  return chooseAvailable(
    ordered.filter((option) => option !== undefined),
    window,
  );
};

export const resolveChoice = (
  policy: Pick<Operation["snapshot"]["policy"], "manualSelectionEnabled">,
  choice: Choice | undefined,
  available: readonly ProviderAvailability[],
  window: SendWindow,
) => {
  if (choice !== undefined && !policy.manualSelectionEnabled)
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
  send: { readonly sends: number; readonly time: Date; readonly retryAt: string | undefined },
): { readonly code: "rate_limited" | "cooldown_active"; readonly retryAt?: string } | undefined => {
  const { sends, time, retryAt } = send;
  if (sends >= operation.snapshot.policy.maxSends) return { code: "rate_limited" };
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
