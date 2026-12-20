import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { RuntimeConfiguration } from "../config/config.js";
import { rows } from "../database/query.js";
import { count } from "../diagnostics/metrics.js";
import { logEvent } from "../diagnostics/log.js";
import type { Attempt } from "./records.js";
import { openOperation } from "./store.js";
import { deliveryTransaction } from "./transaction.js";
import { transitionAttempt, type LockedOperation } from "./work.js";

/** A dispatch that outlived its in-flight deadline may have reached the provider. Never repeat it. */
export const recoverDispatch = (locked: LockedOperation, attempt: Attempt) =>
  Effect.gen(function* () {
    if (
      attempt.state !== "dispatching" ||
      attempt.recovery_at === null ||
      attempt.recovery_at > locked.time
    )
      return;
    transitionAttempt(locked, attempt, {
      state: "uncertain",
      acceptance: "unknown",
      diagnostic_code: "worker_recovery",
    });
    if (locked.operation.state === "active") locked.stale = true;
    yield* count("recovery", "uncertain");
    yield* logEvent({
      event: "recovery",
      operationId: locked.operation.id,
      attemptId: attempt.id,
      outcome: "uncertain",
    });
  });

const recoverBatch = (config: RuntimeConfiguration) =>
  deliveryTransaction(
    config,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Lock the parent before changing attempts, as dispatch and callbacks do.
      const operations = yield* rows(
        Schema.Struct({ id: Schema.String }),
        sql`
      SELECT id FROM otp_router.delivery_operations o
      WHERE EXISTS (SELECT 1 FROM otp_router.delivery_attempts a
        WHERE a.operation_id = o.id AND a.state = 'dispatching' AND a.recovery_at <= otp_router.now())
      LIMIT 100 FOR UPDATE SKIP LOCKED
    `,
      );
      for (const { id } of operations) {
        const locked = yield* openOperation(id);
        for (const attempt of locked.attempts.values()) yield* recoverDispatch(locked, attempt);
      }
      return operations.length === 100;
    }),
  );

export const recoverDispatches = (config: RuntimeConfiguration) =>
  Effect.gen(function* () {
    while (yield* recoverBatch(config)) {}
  });
