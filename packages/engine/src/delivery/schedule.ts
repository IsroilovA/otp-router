import { captureAuthority } from "../runtime/store.js";
import { requireAccess } from "../projects/store.js";
import { transitionAttempts } from "./attempts.js";
import { changed } from "./changes.js";
import { randomUUID } from "node:crypto";
import { SqlClient } from "effect/sql";
import { Effect } from "effect";
import { DomainError } from "../errors.js";
import { enqueueDelivery } from "../queue/jobs.js";
import type { Operation, Attempt } from "./records.js";
import { attemptReference } from "./correlation.js";

// Authorize and record a user send before the caller mutates the operation, so a refusal
// leaves no partial transition behind even when the surrounding transaction commits it.
export const createIntent = (
  operation: Operation,
  action: Exclude<Attempt["reason"], "fallback">,
  authority: { readonly time: Date; readonly principalId: string },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const access = yield* requireAccess(operation.project_id, authority.principalId, true);
    const snapshot = yield* captureAuthority(
      operation.project_id,
      operation.policy_id,
      operation.snapshot.providers.map((step) => step.providerInstanceId),
    ).pipe(
      // A policy disabled or revoked after admission leaves no eligible route for this subject.
      Effect.catchIf(
        (error) => error instanceof DomainError && error.code === "policy_not_allowed",
        () => Effect.fail(new DomainError({ code: "delivery_unavailable" })),
      ),
    );
    const id = randomUUID();
    yield* sql`INSERT INTO otp_router.send_intents(id,operation_id,project_id,principal_grant_id,project_send_epoch,action,created_at,authority) VALUES (${id},${operation.id},${operation.project_id},${access.grantId},${access.project.send_epoch},${action},${authority.time},${JSON.stringify(snapshot)}::jsonb)`;
    return id;
  });

export const schedule = (
  operation: Operation,
  position: number,
  reason: Attempt["reason"],
  authority: { readonly time: Date; readonly intentId: string },
) =>
  Effect.gen(function* () {
    const { time, intentId } = authority;
    const sql = yield* SqlClient.SqlClient;
    const provider = operation.snapshot.providers[position];
    if (provider === undefined)
      return yield* Effect.die(new Error("Invalid persisted route position"));
    const id = randomUUID();
    yield* sql`INSERT INTO otp_router.delivery_attempts(id,operation_id,intent_id,route_position,routing_revision,reason,created_at,state,authorization_state) VALUES (${id},${operation.id},${intentId},${position},${operation.routing_revision},${reason},${time},'pending',${operation.snapshot.authorizationRequired ? "pending" : "not_required"})`;
    yield* transitionAttempts(sql`SELECT id FROM otp_router.delivery_attempts WHERE id = ${id}`);
    yield* sql`INSERT INTO otp_router.provider_correlations(provider_instance_id,reference,attempt_id) VALUES (${provider.providerInstanceId},${attemptReference(id)},${id})`;
    yield* sql`UPDATE otp_router.delivery_operations SET current_attempt_id = ${id} WHERE id = ${operation.id}`;
    yield* enqueueDelivery({
      version: 1,
      attemptId: id,
      routingRevision: operation.routing_revision,
    });
    yield* changed(operation.id);
    return id;
  });
