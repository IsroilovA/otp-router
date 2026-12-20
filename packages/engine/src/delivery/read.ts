import { lockProject } from "../projects/store.js";
import { SqlClient } from "effect/sql";
import { Effect, Schema } from "effect";
import { rows, single } from "../database/query.js";
import { DomainError } from "../errors.js";
import { savedRoute } from "../runtime/route.js";
import { Operation, Attempt, Intent } from "./records.js";
import { register, requireWork, type LockedOperation } from "./work.js";

const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
// Immutable identity, safe to read before taking any operation lock.
const Reference = Schema.Struct({
  id: Schema.String,
  project_id: Schema.String,
  owner: Operation.fields.owner,
  recipient_token: Schema.String,
});
/** Resolve an operation inside the caller's project, or fail as though it did not exist. */
export const findReference = (projectId: string, id: string) =>
  Effect.gen(function* () {
    if (!isUuid(id)) return yield* new DomainError({ code: "operation_not_found" });
    const sql = yield* SqlClient.SqlClient;
    const reference = (yield* rows(
      Reference,
      sql`SELECT id,project_id,owner,recipient_token FROM otp_router.delivery_operations WHERE id = ${id} AND project_id = ${projectId}`,
    ))[0];
    if (reference === undefined) return yield* new DomainError({ code: "operation_not_found" });
    return reference;
  });
export const findAttemptReference = (attemptId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* single(
      Schema.Struct({ ...Reference.fields, provider_instance_id: Schema.String }),
      sql`SELECT o.id,o.project_id,o.owner,o.recipient_token,r.provider_instance_id
        FROM otp_router.delivery_attempts a JOIN otp_router.delivery_operations o ON o.id = a.operation_id
        JOIN otp_router.operation_route_steps r ON (r.operation_id,r.position) = (a.operation_id,a.route_position)
        WHERE a.id = ${attemptId}`,
    );
  });
export const lockOperationProject = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const owner = (yield* rows(
      Schema.Struct({ project_id: Schema.String }),
      sql`SELECT project_id FROM otp_router.delivery_operations WHERE id = ${id}`,
    ))[0];
    if (owner === undefined) return yield* new DomainError({ code: "operation_not_found" });
    yield* lockProject(owner.project_id);
  });

/** Load an operation whose row lock this transaction already holds. */
export const loadOperation = (id: string) =>
  Effect.gen(function* () {
    const work = yield* requireWork;
    const known = work.operations.get(id);
    if (known !== undefined) return known;
    const sql = yield* SqlClient.SqlClient;
    const readAt = performance.now();
    const value = (yield* rows(
      Schema.Struct({ ...Operation.fields, time: Schema.Date }),
      sql`SELECT o.id,o.project_id,o.integration_reference,o.owner,o.purpose,o.context_id,o.recipient_token,o.policy_id,
        o.state,o.created_at,o.expires_at,o.terminal_at,o.history_updated_at,o.public_revision,o.public_snapshot,
        o.processing_started,o.routing_revision,o.automatic_stopped,o.recipient_invalid,o.current_attempt_id,
        o.initial_position,o.next_user_send_at,s.snapshot,otp_router.now() AS time
      FROM otp_router.delivery_operations o JOIN otp_router.operation_snapshots s ON s.id = o.id WHERE o.id = ${id}`,
    ))[0];
    if (value === undefined) return yield* new DomainError({ code: "operation_not_found" });
    const attempts = yield* rows(
      Attempt,
      sql`SELECT * FROM otp_router.delivery_attempts WHERE operation_id = ${id} ORDER BY creation_sequence`,
    );
    const { time, ...operation } = value;
    return register(work, operation, { attempts, time, readAt });
  });
// The caller holds the project lock. Take the row lock in its own statement: a waiter must
// observe the dispatches committed by the previous lock holder.
export const acquireOperation = (id: string) =>
  Effect.gen(function* () {
    const work = yield* requireWork;
    const known = work.operations.get(id);
    if (known !== undefined) return known;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`SELECT id FROM otp_router.delivery_operations WHERE id = ${id} FOR UPDATE`;
    return yield* loadOperation(id);
  });
/** The operation's route facts, read once per transaction unless admission already supplied them. */
export const routeFacts = (locked: LockedOperation) =>
  locked.route === undefined
    ? savedRoute(locked.operation.id).pipe(
        Effect.tap((route) =>
          Effect.sync(() => {
            locked.route = route;
          }),
        ),
      )
    : Effect.succeed(locked.route);
export const findIntent = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* single(
      Intent,
      sql`SELECT i.id,i.project_send_epoch,i.authority,g.revoked_at IS NULL AS principal_active
        FROM otp_router.send_intents i JOIN otp_router.project_principal_grants g ON g.id = i.principal_grant_id WHERE i.id = ${id}`,
    );
  });
