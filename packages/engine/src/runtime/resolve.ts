import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { RuntimeConfiguration } from "../config/config.js";
import { assertCapabilities } from "../config/deployment.js";
import { rows, single } from "../database/query.js";
import { transaction } from "../database/transaction.js";
import type { PolicySnapshot } from "../delivery/records.js";
import { DomainError } from "../errors.js";
import { InstanceSettings, Policy } from "./contracts.js";
import { loadSendAccounts, providerConfiguration } from "./providers.js";
import { currentRoute, findStep, policyUsable, usableGrant, type RouteFacts } from "./route.js";

// Admission authority exists only while preparing a route. Later sends capture
// their own grant lifetimes in immutable send intents.
export type PreparedRoute = Omit<PolicySnapshot, "authorizationRequired" | "providers"> & {
  readonly policyEpoch: number;
  readonly policyGrantId: string;
  readonly providers: readonly (PolicySnapshot["providers"][number] & {
    readonly grantId: string;
    readonly accountEpoch: number;
    readonly instanceEpoch: number;
  })[];
};

const loadSettings = (route: RouteFacts) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { settings: policy } = yield* single(
      Schema.Struct({ settings: Policy }),
      sql`SELECT settings FROM otp_router.policy_configurations WHERE policy_id = ${route.policy.id} AND revision = ${route.policy.revision}`,
    );
    const instances = yield* rows(
      Schema.Struct({ instance_id: Schema.String, settings: InstanceSettings }),
      sql`SELECT v.instance_id,v.settings FROM otp_router.instance_revisions v
        JOIN jsonb_to_recordset(${JSON.stringify(route.steps)}::jsonb) AS s("instanceId" text,revision integer)
          ON (v.instance_id,v.revision) = (s."instanceId",s.revision)`,
    );
    return {
      policy,
      instances: new Map(instances.map(({ instance_id, settings }) => [instance_id, settings])),
    };
  });

export const resolvePolicy = (
  config: RuntimeConfiguration,
  projectId: string,
  policyId: string,
  purpose: string,
) =>
  transaction(
    Effect.gen(function* () {
      yield* assertCapabilities(config).pipe(
        Effect.mapError(() => new DomainError({ code: "temporarily_unavailable" })),
      );
      const route = yield* currentRoute(projectId, policyId);
      if (route === undefined || !policyUsable(route) || route.policy.grantId === null)
        return yield* new DomainError({ code: "policy_not_allowed" });
      const { policy, instances } = yield* loadSettings(route);
      if (!policy.purposes.includes(purpose))
        return yield* new DomainError({ code: "policy_not_allowed" });
      const accounts = yield* loadSendAccounts(route.steps.map((step) => step.accountId));
      const providers = [];
      for (const step of route.steps) {
        const grantId = usableGrant(step);
        if (grantId === undefined) continue;
        const settings = instances.get(step.instanceId);
        if (settings === undefined) return yield* Effect.die(new Error("Missing settings"));
        const prepared = yield* providerConfiguration(config, accounts.get(step.accountId), {
          instanceId: step.instanceId,
          revision: step.revision,
          settings,
        }).pipe(Effect.mapError(() => new DomainError({ code: "delivery_unavailable" })));
        providers.push({ step, settings, prepared, grantId });
      }
      if (providers.length === 0) return yield* new DomainError({ code: "delivery_unavailable" });
      return {
        policy,
        revision: route.policy.revision,
        epoch: route.policy.epoch,
        grantId: route.policy.grantId,
        providers,
      };
    }),
  );
/** Fail when anything that authorized the prepared route changed while no lock was held. */
export const revalidateRoute = (projectId: string, saved: PreparedRoute) =>
  Effect.gen(function* () {
    const route = yield* currentRoute(projectId, saved.policyId);
    if (
      route === undefined ||
      !policyUsable(route) ||
      route.policy.revision !== saved.policyRevision ||
      route.policy.epoch !== saved.policyEpoch ||
      route.policy.grantId !== saved.policyGrantId
    )
      return yield* new DomainError({ code: "policy_not_allowed" });
    const current = saved.providers.every((provider) => {
      const step = findStep(route, provider.providerInstanceId);
      return (
        step !== undefined &&
        step.enabled &&
        !step.invalidated &&
        // Saved settings belong to this immutable revision.
        step.revision === provider.instanceRevision &&
        step.instanceEpoch === provider.instanceEpoch &&
        step.accountEpoch === provider.accountEpoch &&
        step.grantIds.includes(provider.grantId)
      );
    });
    if (!current) return yield* new DomainError({ code: "delivery_unavailable" });
    return route;
  });
