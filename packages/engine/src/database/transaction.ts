import { SqlClient } from "effect/sql";
import { Effect, Schema } from "effect";
import { duration } from "../diagnostics/metrics.js";
import { single } from "./query.js";

// Read after acquiring mutation locks so time spent waiting consumes the deadline.
export const databaseTime = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return (yield* single(Schema.Struct({ time: Schema.Date }), sql`SELECT otp_router.now() AS time`))
    .time;
});
export const transaction = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const started = performance.now();
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`SELECT set_config('lock_timeout','2000ms',true),set_config('statement_timeout','5000ms',true),set_config('TimeZone','UTC',true)`;
          return yield* body;
        }),
      )
      .pipe(
        Effect.ensuring(Effect.suspend(() => duration("database", performance.now() - started))),
      );
  });
