import { SqlClient } from "effect/sql";
import { Data, Effect, Layer, Schema } from "effect";
import { single } from "./query.js";
import { createSchema } from "./schema.js";

const baseline = "runtime-model-v4";

export class SchemaCompatibilityError extends Data.TaggedError("SchemaCompatibilityError")<{}> {}

export const initializeBaseline = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`SET LOCAL lock_timeout = '60000ms'`;
      yield* sql`SET LOCAL statement_timeout = '120000ms'`;
      yield* sql`SELECT pg_advisory_xact_lock(715736294138)`;
      const installed = yield* single(
        Schema.Struct({ namespace_present: Schema.Boolean, identity_present: Schema.Boolean }),
        sql`SELECT to_regnamespace('otp_router') IS NOT NULL AS namespace_present,
          to_regclass('otp_router.schema_identity') IS NOT NULL AS identity_present`,
      );
      if (!installed.namespace_present) {
        yield* createSchema;
        yield* sql`CREATE TABLE otp_router.schema_identity (singleton boolean PRIMARY KEY CHECK (singleton), baseline text NOT NULL)`;
        yield* sql`INSERT INTO otp_router.schema_identity VALUES (true,${baseline})`;
        return;
      }
      if (!installed.identity_present) return yield* Effect.fail(new SchemaCompatibilityError());
      const identity = yield* single(
        Schema.Struct({ baseline: Schema.NullOr(Schema.String) }),
        sql`SELECT (SELECT baseline FROM otp_router.schema_identity WHERE singleton) AS baseline`,
      );
      if (identity.baseline !== baseline) return yield* Effect.fail(new SchemaCompatibilityError());
    }),
  );
});

export const DatabaseBaselineLive = Layer.effectDiscard(initializeBaseline);
