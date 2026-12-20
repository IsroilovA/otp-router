import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { rows } from "../database/query.js";
import { DomainError } from "../errors.js";
import { Grant, ProjectSnapshot } from "./contracts.js";

export const ProjectRecord = Schema.Struct({
  id: Schema.String,
  state: ProjectSnapshot.fields.state,
  revision: Schema.Int,
  send_epoch: Schema.Int,
  authorization_required: Schema.Boolean,
  send_limit_15m: Schema.Int,
  send_limit_24h: Schema.Int,
  created_at: Schema.Date,
});
// Global order: project, request identity, sorted quotas, operation/challenge, event stream.
// Advisory locks cover nonexistent IDs as well as permanently reserved projects.
export const lockProject = (id: string, exclusive = false) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const key = `project:${id}`;
    if (exclusive) yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`;
    else yield* sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key},0))`;
  });
export const findProject = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = (yield* rows(
      ProjectRecord,
      sql`SELECT * FROM otp_router.projects WHERE id = ${id}`,
    ))[0];
    if (project === undefined) return yield* new DomainError({ code: "project_not_found" });
    return project;
  });
// Snapshots in ID order; unknown IDs are absent.
export const projectSnapshots = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* rows(
      Schema.Struct({ ...ProjectRecord.fields, grants: Schema.Array(Grant) }),
      sql`SELECT p.*,COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id',g.id,'principalId',g.principal_id,'grantedAt',to_char(g.granted_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) ORDER BY g.principal_id)
          FROM otp_router.project_principal_grants g WHERE g.project_id = p.id AND g.revoked_at IS NULL
        ),'[]'::jsonb) AS grants
        FROM otp_router.projects p WHERE ${sql.in("p.id", ids)} ORDER BY p.id`,
    );
    return projects.map(
      (project) =>
        ({
          id: project.id,
          state: project.state,
          revision: project.revision,
          createdAt: project.created_at.toISOString(),
          settings: {
            authorizationRequired: project.authorization_required,
            sendLimit15m: project.send_limit_15m,
            sendLimit24h: project.send_limit_24h,
          },
          grants: project.grants,
        }) satisfies typeof ProjectSnapshot.Type,
    );
  });
export const projectSnapshot = (id: string) =>
  Effect.gen(function* () {
    const project = (yield* projectSnapshots([id]))[0];
    if (project === undefined) return yield* new DomainError({ code: "project_not_found" });
    return project;
  });
export const requireActiveProject = (project: Pick<typeof ProjectRecord.Type, "state">) =>
  project.state === "active"
    ? Effect.void
    : Effect.fail(new DomainError({ code: "project_inactive" }));
export const requireAccess = (projectId: string, principalId: string) =>
  Effect.gen(function* () {
    yield* lockProject(projectId);
    const sql = yield* SqlClient.SqlClient;
    const access = (yield* rows(
      Schema.Struct({ grant_id: Schema.String, state: ProjectRecord.fields.state }),
      sql`SELECT g.id AS grant_id,p.state FROM otp_router.project_principal_grants g JOIN otp_router.projects p ON p.id = g.project_id
        WHERE g.project_id = ${projectId} AND g.principal_id = ${principalId} AND g.revoked_at IS NULL`,
    ))[0];
    if (access === undefined) return yield* new DomainError({ code: "project_access_denied" });
    return { project: { state: access.state }, grantId: access.grant_id };
  });
