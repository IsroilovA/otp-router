import type { FixtureConfiguration as Configuration } from "./fixture.js";
import { randomUUID } from "node:crypto";
import { NodeServices } from "@effect/platform-node";
import { Data, Deferred, Effect, Fiber, Layer, Redacted, Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { SqlClient } from "effect/sql/SqlClient";
import { PgClient } from "@effect/sql-pg";
import { makeDatabaseLayer } from "../packages/engine/src/database/client.js";
import { initializeBaseline } from "../packages/engine/src/database/baseline.js";
import { rows, single } from "../packages/engine/src/database/query.js";
import { transaction } from "../packages/engine/src/database/transaction.js";
import { FakeProvider, ProviderInstanceIdSchema } from "../packages/engine/src/providers/index.js";
import { deliveryQueue } from "../packages/engine/src/queue/contracts.js";
import { enqueueDelivery } from "../packages/engine/src/queue/jobs.js";
import { RouterConfig } from "../packages/engine/src/config/runtime.js";
import { drainJobs } from "../packages/engine/src/worker/run.js";
import {
  challengeIdFrom,
  startPostgres,
  startRuntime,
  type IntegrationRuntime,
  type PostgresFixture,
} from "./fixture.js";
const keyRing = (n: number) => ({
  active: "a",
  keys: { a: Buffer.alloc(32, n).toString("base64url") },
});
const configuration: Configuration = {
  settings: {
    crypto: {
      deploymentId: "queue-tests",
      encryption: keyRing(1),
      verification: keyRing(2),
      fingerprint: keyRing(3),
      recipientKey: Buffer.alloc(32, 4).toString("base64url"),
    },
    administration: {
      principalIds: ["backend"],
      administrators: {
        admin: {
          runtimeActions: ["read", "manage", "rotate", "policy", "assign", "audit"],
          resourceIds: [],
          resourcePrefixes: [
            "restricted",
            "managed",
            "external",
            "benchmark",
            "fault",
            "fake",
            "primary",
            "secondary",
            "first",
            "second",
            "login",
            "default",
            "demo",
            "process",
            "text",
            "scope",
            "account",
            "telegram",
            "whatsapp",
            "sms",
          ],
          actions: [
            "create",
            "read",
            "list",
            "update",
            "suspend",
            "reactivate",
            "retire",
            "grant",
            "revoke",
            "audit",
          ],
          projectIds: [],
          creationPrefixes: ["demo", "alpha", "beta"],
          grantablePrincipalIds: ["backend"],
          editableSettings: ["authorizationRequired", "sendLimit15m", "sendLimit24h"],
          sendLimit15mCeiling: 1000000,
          sendLimit24hCeiling: 1000000,
          mayDisableAuthorization: true,
        },
      },
      authorizationFloor: false,
    },
    deploymentSendLimit15m: 100,
    deploymentSendLimit24h: 1000,
  },
  fixtures: {
    defaultLocale: "en",
    fallbackLocales: [],
    policies: { login: { managed: {}, providerInstanceIds: ["fake"] } },
    purposes: { login: ["login"] },
  },
  providerFixtures: [
    FakeProvider.make({
      instanceId: Schema.decodeUnknownSync(ProviderInstanceIdSchema)("fake"),
      revision: "fake",
      identity: { account: "fixture" },
      secrets: {},
      execution: { outcome: "accepted" },
      templates: {},
    }),
  ],
};
class Rollback extends Data.TaggedError("Rollback")<{}> {}
const marker = Schema.Struct({ id: Schema.String });
describe("transaction-local queue integration", () => {
  let database: PostgresFixture | undefined;
  let harness: IntegrationRuntime | undefined;
  const current = () => {
    if (harness === undefined) throw new Error("Missing runtime");
    return harness;
  };
  beforeAll(async () => {
    database = await startPostgres();
    harness = await startRuntime(database.databaseUrl, configuration);
    await harness.run(harness.pg`CREATE TABLE otp_router.integration_markers(id uuid PRIMARY KEY)`);
  }, 30000);
  afterAll(async () => {
    await harness?.close();
    await database?.close();
  }, 15000);
  beforeEach(async () => {
    const h = current();
    await h.reset();
    await h.run(h.pg`DELETE FROM otp_router.integration_markers WHERE id IS NOT NULL`);
  });
  const write = (id: string) =>
    Effect.gen(function* () {
      const h = current();
      yield* h.pg`INSERT INTO otp_router.integration_markers(id) VALUES (${id})`;
      yield* enqueueDelivery({ version: 1, attemptId: id, routingRevision: 1 });
    });
  const state = async () => {
    const h = current();
    return {
      rows: await h.run(
        rows(marker, h.pg`SELECT id FROM otp_router.integration_markers ORDER BY id`),
      ),
      jobs: (
        await h.run(
          single(
            Schema.Struct({ count: Schema.Number }),
            h.pg`SELECT count(*)::float8 AS count FROM pgboss.job WHERE name = ${deliveryQueue}`,
          ),
        )
      ).count,
    };
  };
  it("commits application and queue writes together, invisible before commit", async () => {
    const h = current();
    const entered = await Effect.runPromise(Deferred.make<void>()),
      release = await Effect.runPromise(Deferred.make<void>());
    const writing = h.run(
      transaction(
        write(randomUUID()).pipe(
          Effect.andThen(Deferred.succeed(entered, undefined)),
          Effect.andThen(Deferred.await(release)),
        ),
      ),
    );
    await Effect.runPromise(Deferred.await(entered));
    expect(await state()).toEqual({ rows: [], jobs: 0 });
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await writing;
    expect((await state()).rows).toHaveLength(1);
    expect((await state()).jobs).toBe(1);
  });
  it("rolls both writes back for typed failures and SQL constraint errors", async () => {
    const h = current(),
      id = randomUUID();
    expect(
      (
        await h.run(
          transaction(write(id).pipe(Effect.andThen(Effect.fail(new Rollback())))).pipe(
            Effect.result,
          ),
        )
      )._tag,
    ).toBe("Failure");
    expect(await state()).toEqual({ rows: [], jobs: 0 });
    expect(
      (
        await h.run(
          transaction(
            write(id).pipe(
              Effect.andThen(h.pg`INSERT INTO otp_router.integration_markers(id) VALUES (${id})`),
            ),
          ).pipe(Effect.result),
        )
      )._tag,
    ).toBe("Failure");
    expect(await state()).toEqual({ rows: [], jobs: 0 });
  });
  it("keeps independent concurrent commits and savepoints isolated", async () => {
    const h = current();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        h.run(
          transaction(
            write(randomUUID()).pipe(
              Effect.andThen(index % 2 === 0 ? Effect.void : Effect.fail(new Rollback())),
            ),
          ).pipe(Effect.result),
        ),
      ),
    );
    expect(results.filter((result) => result._tag === "Success")).toHaveLength(6);
    expect((await state()).rows).toHaveLength(6);
    expect((await state()).jobs).toBe(6);
    await h.reset();
    await h.run(h.pg`DELETE FROM otp_router.integration_markers WHERE id IS NOT NULL`);
    await h.run(
      transaction(
        Effect.gen(function* () {
          yield* write(randomUUID());
          yield* transaction(
            write(randomUUID()).pipe(Effect.andThen(Effect.fail(new Rollback()))),
          ).pipe(Effect.result);
        }),
      ),
    );
    expect((await state()).rows).toHaveLength(1);
    expect((await state()).jobs).toBe(1);
  });
  it("rolls an interrupted transaction back after enqueue", async () => {
    const h = current();
    const entered = await Effect.runPromise(Deferred.make<void>());
    await h.run(
      Effect.gen(function* () {
        const fiber = yield* transaction(
          write(randomUUID()).pipe(
            Effect.andThen(Deferred.succeed(entered, undefined)),
            Effect.andThen(Effect.never),
          ),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(await state()).toEqual({ rows: [], jobs: 0 });
  });
  it("does not abandon the transaction connection when interrupted inside the Promise adapter", async () => {
    const h = current();
    const locked = await Effect.runPromise(Deferred.make<void>());
    const release = await Effect.runPromise(Deferred.make<void>());
    const blocker = h.run(
      transaction(
        Effect.gen(function* () {
          yield* h.pg`LOCK TABLE pgboss.job IN ACCESS EXCLUSIVE MODE`;
          yield* Deferred.succeed(locked, undefined);
          yield* Deferred.await(release);
        }),
      ),
    );
    await Effect.runPromise(Deferred.await(locked));
    await h.run(
      Effect.gen(function* () {
        const fiber = yield* transaction(write(randomUUID())).pipe(Effect.forkChild);
        const waiting = single(
          Schema.Struct({ count: Schema.Number }),
          h.pg`SELECT count(*)::float8 AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%insert%pgboss%' AND pid <> pg_backend_pid()`,
        );
        yield* waiting.pipe(
          Effect.repeat({ until: (result) => result.count > 0 }),
          Effect.timeout("3 seconds"),
        );
        const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(interrupted);
      }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
    );
    await blocker;
    expect(await state()).toEqual({ rows: [], jobs: 0 });
    expect(
      (
        await h.run(
          single(
            Schema.Struct({ count: Schema.Number }),
            h.pg`SELECT count(*)::float8 AS count FROM pg_stat_activity WHERE state = 'idle in transaction' AND datname = current_database()`,
          ),
        )
      ).count,
    ).toBe(0);
  });
  it("drains due jobs to completion and leaves failed jobs to their retry delay", async () => {
    const h = current();
    const drain = () =>
      h.run(drainJobs().pipe(Effect.provideService(RouterConfig, h.configuration)));
    const created = await Effect.runPromise(
      h.router.create({
        principalId: "backend",
        projectId: "demo",
        key: randomUUID(),
        input: {
          recipient: { type: "phone", phoneNumber: "+998901234567" },
          purpose: "login",
          contextId: "drain",
          policyId: "login",
        },
        requestId: randomUUID(),
      }),
    );
    const missing = randomUUID();
    await h.run(enqueueDelivery({ version: 1, attemptId: missing, routingRevision: 1 }));
    expect(await drain()).toEqual({ processed: 2, failed: 1 });
    const status = await Effect.runPromise(
      h.router.status("demo", challengeIdFrom(created), "backend"),
    );
    expect(status.body).toMatchObject({ state: "accepted" });
    const jobs = await h.run(
      rows(
        Schema.Struct({ missing: Schema.Boolean, state: Schema.String, delay: Schema.Number }),
        h.pg`SELECT data->>'attemptId' = ${missing} AS missing, state, extract(epoch FROM start_after - now())::float8 AS delay
          FROM pgboss.job WHERE name = ${deliveryQueue} ORDER BY missing`,
      ),
    );
    expect(jobs).toMatchObject([
      { missing: false, state: "completed" },
      { missing: true, state: "retry" },
    ]);
    expect(jobs[1]?.delay).toBeGreaterThan(3);
    expect(await drain()).toEqual({ processed: 0, failed: 0 });
  });
  describe("empty database", () => {
    let freshDatabase: PostgresFixture | undefined;
    beforeAll(async () => {
      freshDatabase = await startPostgres();
    }, 30_000);
    afterAll(async () => {
      await freshDatabase?.close();
    }, 15_000);
    it("rolls back an incomplete baseline install and coordinates concurrent fresh starts", async () => {
      const fresh = freshDatabase;
      if (fresh === undefined) throw new Error("Missing fresh database");
      const runtimes: IntegrationRuntime[] = [];
      const database = <A, E>(effect: Effect.Effect<A, E, PgClient.PgClient | SqlClient>) =>
        Effect.runPromise(
          effect.pipe(
            Effect.provide(
              makeDatabaseLayer(Redacted.make(fresh.databaseUrl)).pipe(
                Layer.provideMerge(NodeServices.layer),
              ),
            ),
          ),
        );
      try {
        await database(
          Effect.gen(function* () {
            const sql = yield* PgClient.PgClient;
            yield* sql`CREATE FUNCTION public.reject_baseline_table() RETURNS event_trigger LANGUAGE plpgsql AS $$
              BEGIN RAISE EXCEPTION 'test interrupted baseline installation'; END
            $$`;
            yield* sql`CREATE EVENT TRIGGER reject_baseline_table ON ddl_command_start
              WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION public.reject_baseline_table()`;
            try {
              expect(yield* initializeBaseline.pipe(Effect.result)).toMatchObject({
                _tag: "Failure",
                failure: { _tag: "SqlError" },
              });
              const installed = yield* single(
                Schema.Struct({ present: Schema.Boolean }),
                sql`SELECT to_regnamespace('otp_router') IS NOT NULL AS present`,
              );
              expect(installed.present).toBe(false);
            } finally {
              yield* sql`DROP EVENT TRIGGER reject_baseline_table`;
              yield* sql`DROP FUNCTION public.reject_baseline_table()`;
            }
          }),
        );
        const starts = await Promise.allSettled(
          [1, 2].map(async () => {
            const runtime = await startRuntime(fresh.databaseUrl, configuration);
            runtimes.push(runtime);
            return runtime;
          }),
        );
        expect(starts.every((result) => result.status === "fulfilled")).toBe(true);
        const first = runtimes[0];
        if (first === undefined) throw new Error("No runtime started");
        expect(
          await first.run(
            single(
              Schema.Struct({ baseline: Schema.String, has_migration_history: Schema.Boolean }),
              first.pg`SELECT baseline, to_regclass('public.effect_sql_migrations') IS NOT NULL AS has_migration_history
                  FROM otp_router.schema_identity WHERE singleton`,
            ),
          ),
        ).toEqual({ baseline: "runtime-model-v6", has_migration_history: false });
      } finally {
        await Promise.all(runtimes.map((runtime) => runtime.close()));
      }
    });
  });
});
