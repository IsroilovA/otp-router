import { SqlClient } from "effect/sql";
import { Effect, Schema } from "effect";
import { rows, single } from "../database/query.js";
import { lockOperation } from "../delivery/store.js";
import { DomainError } from "../errors.js";
import { Challenge, Secrets } from "./records.js";

// Immutable identity and binding, safe to read before taking any operation lock.
const Reference = Schema.Struct({
  id: Schema.String,
  operation_id: Schema.String,
  purpose: Schema.String,
  context_id: Schema.String,
  recipient_token: Schema.String,
});
const isUuid = Schema.is(Schema.String.check(Schema.isUUID()));
/** Resolve a challenge inside the caller's project, or fail as though it did not exist. */
export const findReference = (projectId: string, id: string) =>
  Effect.gen(function* () {
    if (!isUuid(id)) return yield* new DomainError({ code: "challenge_not_found" });
    const sql = yield* SqlClient.SqlClient;
    const reference = (yield* rows(
      Reference,
      sql`SELECT c.id,c.operation_id,o.purpose,o.context_id,o.recipient_token FROM otp_router.challenges c
        JOIN otp_router.delivery_operations o ON o.id = c.operation_id WHERE c.id = ${id} AND o.project_id = ${projectId}`,
    ))[0];
    if (reference === undefined) return yield* new DomainError({ code: "challenge_not_found" });
    return reference;
  });
/** The operation's lock also guards its challenge: every writer holds it. */
export const findOwned = (operationId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* single(
      Challenge,
      sql`SELECT * FROM otp_router.challenges WHERE operation_id = ${operationId}`,
    );
  });
export const lockChallenge = (operationId: string) =>
  Effect.gen(function* () {
    const delivery = yield* lockOperation(operationId);
    return { delivery, challenge: yield* findOwned(operationId) };
  });
export const findSecrets = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* single(
      Secrets,
      sql`SELECT * FROM otp_router.challenge_secrets WHERE challenge_id = ${id}`,
    );
  });
export const requireActive = (challenge: Challenge) =>
  challenge.verification_state === "active"
    ? Effect.void
    : Effect.fail(
        new DomainError({
          code:
            challenge.verification_state === "verified"
              ? "challenge_state_conflict"
              : "challenge_unavailable",
        }),
      );
