import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { rows } from "../database/query.js";
import { ProjectSnapshot } from "../projects/contracts.js";
import { ResourceState } from "./contracts.js";

const RouteStep = Schema.Struct({
  instanceId: Schema.String,
  accountId: Schema.String,
  // The instance and its account both accept sends.
  enabled: Schema.Boolean,
  configurationRevision: Schema.Int,
  instanceEpoch: Schema.Int,
  accountEpoch: Schema.Int,
  // The revision this route uses: saved with the operation, or current during admission.
  revision: Schema.Int,
  invalidated: Schema.Boolean,
  // Active project grants. An instance assignment precedes an account assignment.
  grantIds: Schema.Array(Schema.String),
  allowances: Schema.Array(
    Schema.Struct({ id: Schema.String, sendLimit15m: Schema.Int, sendLimit24h: Schema.Int }),
  ),
});
export type RouteStep = typeof RouteStep.Type;
const RouteFacts = Schema.Struct({
  project: Schema.Struct({
    id: Schema.String,
    state: ProjectSnapshot.fields.state,
    sendEpoch: Schema.Int,
    authorizationRequired: Schema.Boolean,
    sendLimit15m: Schema.Int,
    sendLimit24h: Schema.Int,
  }),
  policy: Schema.Struct({
    id: Schema.String,
    state: ResourceState,
    epoch: Schema.Int,
    configurationRevision: Schema.Int,
    revision: Schema.Int,
    invalidated: Schema.Boolean,
    grantId: Schema.NullOr(Schema.String),
  }),
  steps: Schema.Array(RouteStep),
});
/** Administrative facts behind one route. The runtime and project locks keep them stable. */
export type RouteFacts = typeof RouteFacts.Type;

type Source =
  { readonly operationId: string } | { readonly projectId: string; readonly policyId: string };
const loadRoute = (source: Source) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const saved = "operationId" in source;
    const target = saved
      ? sql`(SELECT project_id,policy_id,policy_revision FROM otp_router.delivery_operations WHERE id = ${source.operationId})`
      : sql`(SELECT ${source.projectId}::text,${source.policyId}::text,NULL::integer)`;
    const steps = saved
      ? sql`(SELECT position,provider_instance_id,instance_revision FROM otp_router.operation_route_steps WHERE operation_id = ${source.operationId})`
      : sql`(SELECT position,instance_id,NULL::integer FROM otp_router.policy_steps WHERE (policy_id,revision) = (r.id,v.revision))`;
    return (yield* rows(
      RouteFacts,
      sql`SELECT
        jsonb_build_object('id',p.id,'state',p.state,'sendEpoch',p.send_epoch,'authorizationRequired',p.authorization_required,
          'sendLimit15m',p.send_limit_15m,'sendLimit24h',p.send_limit_24h) AS project,
        jsonb_build_object('id',r.id,'state',r.state,'epoch',r.epoch,'configurationRevision',r.configuration_revision,
          'revision',v.revision,'invalidated',v.invalidated,'grantId',(SELECT g.id FROM otp_router.runtime_grants g
            WHERE g.project_id = p.id AND g.kind = 'policy' AND g.resource_id = r.id AND g.revoked_at IS NULL)) AS policy,
        COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'instanceId',i.id,'accountId',a.id,'enabled',i.state = 'enabled' AND a.state = 'enabled',
          'configurationRevision',i.configuration_revision,'instanceEpoch',i.epoch,'accountEpoch',a.epoch,
          'revision',w.revision,'invalidated',w.invalidated,
          'grantIds',COALESCE((SELECT jsonb_agg(g.id ORDER BY (g.kind = 'instance') DESC) FROM otp_router.runtime_grants g
            WHERE g.project_id = p.id AND g.revoked_at IS NULL
              AND ((g.kind = 'instance' AND g.resource_id = i.id) OR (g.kind = 'account' AND g.resource_id = a.id))),'[]'::jsonb),
          'allowances',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',s.id,'sendLimit15m',s.send_limit_15m,'sendLimit24h',s.send_limit_24h))
            FROM otp_router.allowance_scopes s WHERE s.id IN (
              SELECT scope_id FROM otp_router.instance_allowances WHERE instance_id = i.id
              UNION SELECT scope_id FROM otp_router.account_allowances WHERE account_id = a.id)),'[]'::jsonb)
        ) ORDER BY step.position)
          FROM ${steps} AS step(position,instance_id,revision)
          JOIN otp_router.provider_instances i ON i.id = step.instance_id
          JOIN otp_router.provider_accounts a ON a.id = i.account_id
          JOIN otp_router.instance_revisions w ON (w.instance_id,w.revision) = (i.id,COALESCE(step.revision,i.configuration_revision))),
          '[]'::jsonb) AS steps
      FROM ${target} AS target(project_id,policy_id,policy_revision)
      JOIN otp_router.projects p ON p.id = target.project_id
      JOIN otp_router.routing_policies r ON r.id = target.policy_id
      JOIN otp_router.policy_revisions v ON (v.policy_id,v.revision) = (r.id,COALESCE(target.policy_revision,r.configuration_revision))`,
    ))[0];
  });
/** The route a new operation would use now, or undefined when the project or policy is unknown. */
export const currentRoute = (projectId: string, policyId: string) =>
  loadRoute({ projectId, policyId });
export const savedRoute = (operationId: string) =>
  loadRoute({ operationId }).pipe(
    Effect.flatMap((facts) =>
      facts === undefined ? Effect.die(new Error("Saved route is missing")) : Effect.succeed(facts),
    ),
  );

// A disabled, unassigned, or invalidated policy leaves no route for a new code or send.
export const policyUsable = ({ policy }: RouteFacts) =>
  policy.state === "enabled" && policy.grantId !== null && !policy.invalidated;
export const findStep = (facts: RouteFacts, instanceId: string) =>
  facts.steps.find((step) => step.instanceId === instanceId);
/** The grant that lets the project send through this step, or undefined when it cannot. */
export const usableGrant = (step: RouteStep) =>
  step.enabled && !step.invalidated ? step.grantIds[0] : undefined;

export const Authority = Schema.Struct({
  policyGrantId: Schema.String,
  policyEpoch: Schema.Int,
  steps: Schema.Array(
    Schema.Struct({
      instanceId: Schema.String,
      accountEpoch: Schema.Int,
      instanceEpoch: Schema.Int,
      grantId: Schema.String,
    }),
  ),
});
export type Authority = typeof Authority.Type;
/** The grant lifetimes one send intent relies on, or undefined without a usable policy. */
export const captureAuthority = (facts: RouteFacts): Authority | undefined =>
  !policyUsable(facts) || facts.policy.grantId === null
    ? undefined
    : {
        policyGrantId: facts.policy.grantId,
        policyEpoch: facts.policy.epoch,
        steps: facts.steps.flatMap((step) => {
          const grantId = usableGrant(step);
          return grantId === undefined
            ? []
            : [
                {
                  instanceId: step.instanceId,
                  accountEpoch: step.accountEpoch,
                  instanceEpoch: step.instanceEpoch,
                  grantId,
                },
              ];
        }),
      };
/** Revoking and reassigning a grant, or changing an epoch, never revives captured authority. */
export const authorityCovers = (authority: Authority, step: RouteStep) =>
  step.enabled &&
  !step.invalidated &&
  authority.steps.some(
    (saved) =>
      saved.instanceId === step.instanceId &&
      saved.instanceEpoch === step.instanceEpoch &&
      saved.accountEpoch === step.accountEpoch &&
      step.grantIds.includes(saved.grantId),
  );
