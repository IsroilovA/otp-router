import { captureAuthority } from "../runtime/route.js";
import { randomUUID } from "node:crypto";
import { SqlClient } from "effect/sql";
import { Effect } from "effect";
import { DomainError } from "../errors.js";
import { enqueueDelivery } from "../queue/jobs.js";
import type { Attempt } from "./records.js";
import { attemptReference } from "./correlation.js";
import { routeFacts } from "./read.js";
import { transitionAttempt, updateOperation, type LockedOperation } from "./work.js";

// Authorize and record a user send before the caller mutates the operation, so a refusal
// leaves no partial transition behind even when the surrounding transaction commits it.
export const createIntent = (
  locked: LockedOperation,
  action: Exclude<Attempt["reason"], "fallback">,
  principalGrantId: string,
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const route = yield* routeFacts(locked);
    const authority = captureAuthority(route);
    if (authority === undefined) return yield* new DomainError({ code: "delivery_unavailable" });
    const sql = yield* SqlClient.SqlClient;
    const id = randomUUID();
    yield* sql`INSERT INTO otp_router.send_intents(id,operation_id,project_id,principal_grant_id,project_send_epoch,action,created_at,authority) VALUES (${id},${operation.id},${operation.project_id},${principalGrantId},${route.project.sendEpoch},${action},${time},${JSON.stringify(authority)}::jsonb)`;
    return id;
  });

export const schedule = (
  locked: LockedOperation,
  send: {
    readonly position: number;
    readonly reason: Attempt["reason"];
    readonly intentId: string;
  },
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const { position, reason, intentId } = send;
    const provider = operation.snapshot.providers[position];
    if (provider === undefined)
      return yield* Effect.die(new Error("Invalid persisted route position"));
    const sql = yield* SqlClient.SqlClient;
    const attempt: Attempt = {
      id: randomUUID(),
      operation_id: operation.id,
      intent_id: intentId,
      route_position: position,
      routing_revision: operation.routing_revision,
      reason,
      created_at: time,
      revision: 0,
      public_snapshot: null,
      evidence_count: 0,
      credential_version_id: null,
      authorization_state: operation.snapshot.authorizationRequired ? "pending" : "not_required",
      authorization_generation: 0,
      project_generation: 0,
      authorization_retry_at: null,
      authorization_lease_until: null,
      approved_at: null,
      approval_expires_at: null,
      invocation: "not_started",
      state: "pending",
      committed_at: null,
      recovery_at: null,
      acceptance: null,
      failure_category: null,
      diagnostic_code: null,
    };
    yield* sql`INSERT INTO otp_router.delivery_attempts(id,operation_id,intent_id,route_position,routing_revision,reason,created_at,state,authorization_state) VALUES (${attempt.id},${operation.id},${intentId},${position},${attempt.routing_revision},${reason},${time},${attempt.state},${attempt.authorization_state})`;
    yield* sql`INSERT INTO otp_router.provider_correlations(provider_instance_id,reference,attempt_id) VALUES (${provider.providerInstanceId},${attemptReference(attempt.id)},${attempt.id})`;
    yield* enqueueDelivery({
      version: 1,
      attemptId: attempt.id,
      routingRevision: attempt.routing_revision,
    });
    transitionAttempt(locked, attempt);
    updateOperation(locked, { current_attempt_id: attempt.id });
    locked.stale = true;
    return attempt.id;
  });
