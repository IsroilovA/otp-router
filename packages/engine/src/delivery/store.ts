import { DeliveryOwner } from "./owner.js";
import { SqlClient } from "effect/sql";
import { Effect } from "effect";
import { single } from "../database/query.js";
import { type Operation, Secrets } from "./records.js";
import { DomainError } from "../errors.js";
import { acquireOperation, loadOperation } from "./read.js";
import { suppressPendingAttempts, updateOperation, type LockedOperation } from "./work.js";

export const findSecrets = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* single(
      Secrets,
      sql`SELECT * FROM otp_router.delivery_secrets WHERE operation_id = ${id}`,
    );
  });
export const isOpen = ({ state }: Operation) => state === "prepared" || state === "active";
/** Close delivery, erase its secrets and end any owning challenge. Repeats change nothing. */
export const terminate = (locked: LockedOperation, state: "closed" | "expired") =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    if (!isOpen(operation)) return locked;
    const sql = yield* SqlClient.SqlClient;
    updateOperation(locked, {
      state,
      terminal_at: time,
      routing_revision: operation.routing_revision + 1,
      automatic_stopped: true,
    });
    suppressPendingAttempts(locked);
    locked.stale = true;
    // Provider inputs are already in memory after the gate. No later operation needs this row.
    yield* sql`WITH erased AS (DELETE FROM otp_router.delivery_secrets WHERE operation_id = ${operation.id})
      UPDATE otp_router.request_receipts SET code_fingerprint = NULL WHERE operation_id = ${operation.id} AND code_fingerprint IS NOT NULL`;
    if (operation.owner === "challenge") yield* (yield* DeliveryOwner).synchronize(locked);
    return locked;
  });
const expire = (locked: LockedOperation) =>
  isOpen(locked.operation) && locked.time >= locked.operation.expires_at
    ? terminate(locked, "expired")
    : Effect.succeed(locked);
/** Lock the operation under the caller's project lock and apply logical expiry. */
export const lockOperation = (id: string) => acquireOperation(id).pipe(Effect.flatMap(expire));
/** As lockOperation, for rows a batch already locked with SKIP LOCKED. */
export const openOperation = (id: string) => loadOperation(id).pipe(Effect.flatMap(expire));
export const requireActive = ({ operation }: LockedOperation) =>
  operation.state === "active"
    ? Effect.void
    : Effect.fail(new DomainError({ code: "operation_unavailable" }));
