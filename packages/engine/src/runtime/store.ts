import { Effect, Schema } from "effect";
import { SqlClient, type Statement } from "effect/sql";
import { rows } from "../database/query.js";
import { DomainError } from "../errors.js";
import {
  AccountData,
  InstanceData,
  PolicyData,
  type ResourceKind,
  type ResourceSnapshot,
  ResourceState,
  ScopeData,
} from "./contracts.js";

type Kind = typeof ResourceKind.Type;
const identity = { id: Schema.String, revision: Schema.Int };
const lifecycle = {
  ...identity,
  configuration_revision: Schema.Int,
  epoch: Schema.Int,
  state: ResourceState,
};
const Account = Schema.Struct({
  ...lifecycle,
  data: AccountData,
  send_version: Schema.NullOr(Schema.String),
  callback_version: Schema.NullOr(Schema.String),
});
const Instance = Schema.Struct({ ...lifecycle, data: InstanceData });
const PolicyRecord = Schema.Struct({ ...lifecycle, data: PolicyData });
const Scope = Schema.Struct({ ...identity, data: ScopeData });
type AccountRecord = typeof Account.Type;
export type ResourceRecord =
  AccountRecord | typeof Instance.Type | typeof PolicyRecord.Type | typeof Scope.Type;

const readAccounts = (filter: Statement.Fragment) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* rows(
      Account,
      sql`SELECT r.id,r.revision,1 AS configuration_revision,r.epoch,r.state,
        jsonb_build_object('kind','account','adapterId',r.adapter_id,'schemaVersion',r.schema_version,'identity',r.identity,
          'scopeIds',COALESCE((SELECT jsonb_agg(m.scope_id ORDER BY m.scope_id) FROM otp_router.account_allowances m WHERE m.account_id = r.id),'[]'::jsonb)) AS data,
        (SELECT version_id FROM otp_router.account_current_secrets c WHERE c.account_id = r.id AND c.purpose = 'send') AS send_version,
        (SELECT version_id FROM otp_router.account_current_secrets c WHERE c.account_id = r.id AND c.purpose = 'callback') AS callback_version
      FROM otp_router.provider_accounts r ${filter}`,
    );
  });
const readInstances = (filter: Statement.Fragment) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* rows(
      Instance,
      sql`SELECT r.id,r.revision,r.configuration_revision,r.epoch,r.state,
        jsonb_build_object('kind','instance','accountId',r.account_id,'settings',v.settings,
          'scopeIds',COALESCE((SELECT jsonb_agg(m.scope_id ORDER BY m.scope_id) FROM otp_router.instance_allowances m WHERE m.instance_id = r.id),'[]'::jsonb)) AS data
      FROM otp_router.provider_instances r JOIN otp_router.instance_revisions v ON (v.instance_id,v.revision) = (r.id,r.configuration_revision) ${filter}`,
    );
  });
const readPolicies = (filter: Statement.Fragment) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* rows(
      PolicyRecord,
      sql`SELECT r.id,r.revision,r.configuration_revision,r.epoch,r.state,jsonb_build_object('kind','policy','settings',v.settings) AS data
      FROM otp_router.routing_policies r JOIN otp_router.policy_configurations v ON (v.policy_id,v.revision) = (r.id,r.configuration_revision) ${filter}`,
    );
  });
const readScopes = (filter: Statement.Fragment) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* rows(
      Scope,
      sql`SELECT r.id,r.revision,jsonb_build_object('kind','scope','limits',jsonb_build_object('sendLimit15m',r.send_limit_15m,'sendLimit24h',r.send_limit_24h)) AS data
      FROM otp_router.allowance_scopes r ${filter}`,
    );
  });
const required = <A>(found: ReadonlyArray<A>) =>
  found[0] === undefined
    ? Effect.fail(new DomainError({ code: "resource_not_found" }))
    : Effect.succeed(found[0]);
const byId = (id: string) => Effect.map(SqlClient.SqlClient, (sql) => sql`WHERE r.id = ${id}`);

export const findAccount = (id: string) =>
  byId(id).pipe(Effect.flatMap(readAccounts), Effect.flatMap(required));
export const findInstance = (id: string) =>
  byId(id).pipe(Effect.flatMap(readInstances), Effect.flatMap(required));
/** Resources of one kind, for administration. The filter applies to the resource table `r`. */
export const readResources = (
  kind: Kind,
  filter: Statement.Fragment,
): Effect.Effect<
  ReadonlyArray<ResourceRecord>,
  Effect.Error<ReturnType<typeof readAccounts>>,
  SqlClient.SqlClient
> => {
  switch (kind) {
    case "account":
      return readAccounts(filter);
    case "instance":
      return readInstances(filter);
    case "policy":
      return readPolicies(filter);
    case "scope":
      return readScopes(filter);
  }
};
export const resource = (kind: Kind, id: string) =>
  byId(id).pipe(
    Effect.flatMap((filter) => readResources(kind, filter)),
    Effect.flatMap(required),
  );
export const isRetired = (value: ResourceRecord) => "state" in value && value.state === "retired";
export const publicResource = (value: ResourceRecord): typeof ResourceSnapshot.Type => {
  if (!("state" in value)) return { id: value.id, revision: value.revision, data: value.data };
  const account = "send_version" in value ? value : undefined;
  return {
    id: value.id,
    revision: value.revision,
    configurationRevision: value.configuration_revision,
    epoch: value.epoch,
    state: value.state,
    data: value.data,
    sendCredentialVersion: account?.send_version ?? null,
    callbackVersion: account?.callback_version ?? null,
  };
};
