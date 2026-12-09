import type { FixtureConfiguration as Configuration } from "./fixture.js";
import { recoverDispatches } from "../packages/engine/src/delivery/recovery.js";
import { cleanup } from "../packages/engine/src/maintenance.js";
import { makeWebHandler } from "../apps/server/src/http/transport.js";
import { WebhookError } from "../apps/server/src/http/callbacks/contracts.js";
import { randomUUID } from "node:crypto";
import { Effect, Layer, Logger, Schema } from "effect";
import { beforeAll, afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  FakeProvider,
  ProviderInstance,
  ProviderInstanceIdSchema,
  type ProviderSendInput,
} from "../packages/engine/src/providers/index.js";

import { rows, single } from "../packages/engine/src/database/query.js";
import { dispatch, dispatchGate } from "../packages/engine/src/delivery/dispatch.js";
import { DeliveryJob, deliveryQueue } from "../packages/engine/src/queue/contracts.js";
import { DeliveryEvent } from "../packages/engine/src/delivery/contracts.js";
import { validateStoredKeys } from "../packages/engine/src/database/compatibility.js";
import {
  startPostgres,
  startRuntime,
  type IntegrationRuntime,
  type PostgresFixture,
} from "./fixture.js";
const ring = (n: number) => ({
  active: "a",
  keys: { a: Buffer.alloc(32, n).toString("base64url") },
});
const sent: ProviderSendInput[] = [];
const provider = Layer.effect(
  ProviderInstance,
  Effect.gen(function* () {
    const base = yield* ProviderInstance;
    return {
      ...base,
      constraints: { ...base.constraints, maxCodeLength: 6 },
      send: (input: ProviderSendInput) => {
        sent.push(input);
        return base.send(input);
      },
    };
  }),
).pipe(
  Layer.provide(
    FakeProvider.make({
      instanceId: Schema.decodeUnknownSync(ProviderInstanceIdSchema)("fake"),
      revision: "external-tests",
      identity: { account: "fixture" },
      secrets: {},
      execution: { outcome: "accepted" },
      templates: {},
    }),
  ),
);
const configuration: Configuration = {
  settings: {
    crypto: {
      deploymentId: "external-tests",
      encryption: ring(1),
      fingerprint: ring(3),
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
    deploymentSendLimit15m: 10,
    deploymentSendLimit24h: 20,
  },
  fixtures: {
    defaultLocale: "en",
    fallbackLocales: [],
    policies: {
      external: {
        providerInstanceIds: ["fake"],
        maxLifetimeSeconds: 900,
        manualSelectionEnabled: true,
      },
    },
    purposes: { login: ["external"] },
  },
  providerFixtures: [provider],
};
let database: PostgresFixture | undefined;
let runtime: IntegrationRuntime | undefined;
const app = () => {
  if (runtime === undefined) throw new Error("Runtime missing");
  return runtime;
};
const request = <A>(input: A) => ({
  principalId: "backend",
  projectId: "demo",
  key: randomUUID(),
  requestId: randomUUID(),
  input,
});
const prepare = (integrationReference?: string) =>
  Effect.runPromise(
    app().delivery.prepare(
      request({
        recipient: { type: "phone", phoneNumber: "+998901234567" },
        purpose: "login",
        contextId: "external-flow",
        ...(integrationReference === undefined ? {} : { integrationReference }),
        policyId: "external",
        expiresAt: new Date(Date.now() + 890000).toISOString(),
      }),
    ),
  );
const submit = (operationId: string, code = "123456") => ({ ...request({ code }), operationId });
const close = (operationId: string) =>
  Effect.runPromise(app().delivery.close({ ...request({}), operationId }));
const counts = () =>
  app().run(
    single(
      Schema.Struct({
        attempts: Schema.Int,
        secrets: Schema.Int,
        fingerprints: Schema.Int,
        sends: Schema.Int,
      }),
      app()
        .pg`SELECT (SELECT count(*)::int FROM otp_router.delivery_attempts) AS attempts,(SELECT count(*)::int FROM otp_router.delivery_secrets) AS secrets,(SELECT count(*)::int FROM otp_router.request_receipts WHERE code_fingerprint IS NOT NULL) AS fingerprints,(SELECT count(*)::int FROM otp_router.quota_allocations WHERE scope='deployment' AND kind='send') AS sends`,
    ),
  );
const runQueued = async () => {
  const jobs = await app().queue.fetch(deliveryQueue, { batchSize: 10 });
  for (const job of jobs) {
    await app().run(dispatch(app().configuration, Schema.decodeUnknownSync(DeliveryJob)(job.data)));
    await app().queue.complete(deliveryQueue, job);
  }
};
beforeAll(async () => {
  database = await startPostgres();
  runtime = await startRuntime(database.databaseUrl, configuration);
}, 30000);
afterAll(async () => {
  await runtime?.close();
  await database?.close();
}, 15000);
beforeEach(async () => {
  await app().reset();
  sent.length = 0;
});
describe("independent durable external code delivery", () => {
  it("runs without verification keys and admits a fixed fifteen-minute deadline", async () => {
    const prepared = await prepare("Flow.Attach:AbC-09");
    expect(prepared.body.state).toBe("prepared");
    expect(prepared.body.actions).not.toHaveProperty("verify");
    expect(prepared.body.actions).toMatchObject({
      resend: { allowed: false, reason: "code_required" },
      select: { allowed: false, reason: "code_required", choices: [] },
    });
    expect(await counts()).toMatchObject({ attempts: 0, sends: 0 });
    await app().run(validateStoredKeys(app().configuration.settings));
    const submission = submit(prepared.body.operationId);
    const output: string[] = [];
    const attached = await Effect.runPromise(
      app()
        .delivery.submitCode(submission)
        .pipe(
          Effect.provide(
            Logger.layer([Logger.map(Logger.formatJson, (line) => output.push(line))]),
          ),
        ),
    );
    const logs = output.join("\n");
    expect(logs).toContain('"operation":"delivery.submitCode"');
    expect(logs).toContain(`"requestId":"${submission.requestId}"`);
    expect(logs).not.toContain(submission.input.code);
    expect(logs).not.toContain("Flow.Attach:AbC-09");
    expect(attached.body.expiresAt).toBe(prepared.body.expiresAt);
    expect(attached.body.integrationReference).toBe("Flow.Attach:AbC-09");
    await runQueued();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      operationId: prepared.body.operationId,
      code: "123456",
      expiresAt: prepared.body.expiresAt,
    });
    expect(sent[0]).not.toHaveProperty("integrationReference");
    const events = await app().run(
      rows(
        Schema.Struct({ body: Schema.String }),
        app()
          .pg`SELECT body FROM otp_router.events WHERE kind = 'delivery.updated' ORDER BY revision`,
      ),
    );
    for (const event of events) {
      const decoded = Schema.decodeUnknownSync(DeliveryEvent)(JSON.parse(event.body));
      expect(decoded.type).toBe("delivery.updated");
      expect(decoded.delivery.integrationReference).toBe("Flow.Attach:AbC-09");
      expect(event.body).not.toContain("123456");
      expect(event.body).not.toContain("+998901234567");
    }
  });
  it.each(["close", "expire"] as const)(
    "rejects late code after %s without queuing a provider attempt",
    async (terminal) => {
      const prepared = await prepare(),
        operationId = prepared.body.operationId;
      if (terminal === "close") await close(operationId);
      else
        await app().run(
          app()
            .pg`UPDATE otp_router.delivery_operations SET expires_at=clock_timestamp() WHERE id=${operationId}`,
        );
      const result = await Effect.runPromise(
        app().delivery.submitCode(submit(operationId)).pipe(Effect.result),
      );
      const snapshot = (
        await Effect.runPromise(app().delivery.status("demo", operationId, "backend"))
      ).body;
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { code: "operation_unavailable", snapshot: { state: snapshot.state } },
      });
      expect(result).not.toHaveProperty(["failure", "retryAt"]);
      expect(snapshot).toMatchObject({
        state: terminal === "close" ? "closed" : "expired",
        actions: {
          resend: { allowed: false, reason: "operation_unavailable", availableAt: null },
          select: {
            allowed: false,
            reason: "operation_unavailable",
            availableAt: null,
            choices: [],
          },
        },
      });
      expect(await counts()).toEqual({ attempts: 0, secrets: 0, fingerprints: 0, sends: 0 });
    },
  );
  it("serializes concurrent duplicate submissions and rejects replacement codes", async () => {
    const prepared = await prepare(),
      operationId = prepared.body.operationId;
    const submission = submit(operationId);
    const results = await Promise.all(
      [submission, submission, submit(operationId)].map((value) =>
        Effect.runPromise(app().delivery.submitCode(value)),
      ),
    );
    expect(results.filter((value) => value.replayed)).toHaveLength(1);
    expect(await counts()).toMatchObject({ attempts: 1, sends: 0 });
    expect(
      await Effect.runPromise(
        app().delivery.submitCode(submit(operationId, "654321")).pipe(Effect.result),
      ),
    ).toMatchObject({ _tag: "Failure", failure: { code: "operation_state_conflict" } });
    await runQueued();
    expect(sent).toHaveLength(1);
    await close(operationId);
    expect(await counts()).toMatchObject({ secrets: 0, fingerprints: 0, sends: 1 });
    // After terminal erasure replay remains a receipt, even when its code differs.
    const replay = await Effect.runPromise(
      app().delivery.submitCode({ ...submission, input: { code: "999999" } }),
    );
    expect(replay.replayed).toBe(true);
    await runQueued();
    expect(sent).toHaveLength(1);
  });
  it("compares an attached code independently of retired provider configuration", async () => {
    if (database === undefined) throw new Error("Database missing");
    const { body } = await prepare("Flow.Restart:AbC-09");
    await app().close();
    runtime = await startRuntime(database.databaseUrl, configuration);
    expect(
      (await Effect.runPromise(app().delivery.status("demo", body.operationId, "backend"))).body,
    ).toMatchObject({ state: "prepared", integrationReference: "Flow.Restart:AbC-09" });
    const submission = submit(body.operationId);
    const attached = await Effect.runPromise(app().delivery.submitCode(submission));
    await app().close();
    const h = await startRuntime(database.databaseUrl, {
      ...configuration,
      settings: {
        ...configuration.settings,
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
      },
      providerFixtures: configuration.providerFixtures,
    });
    runtime = h;
    try {
      expect(
        (await Effect.runPromise(h.delivery.status("demo", body.operationId, "backend"))).body
          .integrationReference,
      ).toBe("Flow.Restart:AbC-09");
      expect(await Effect.runPromise(h.delivery.submitCode(submission))).toEqual({
        ...attached,
        replayed: true,
      });
      const repeated = await Effect.runPromise(h.delivery.submitCode(submit(body.operationId)));
      expect(repeated).toMatchObject({
        outcome: "completed",
        replayed: false,
        body: {
          revision: attached.body.revision,
          expiresAt: body.expiresAt,
          integrationReference: "Flow.Restart:AbC-09",
        },
      });
      expect(
        await Effect.runPromise(
          h.delivery.submitCode(submit(body.operationId, "654321")).pipe(Effect.result),
        ),
      ).toMatchObject({ _tag: "Failure", failure: { code: "operation_state_conflict" } });
      expect(await counts()).toMatchObject({ attempts: 1, sends: 0 });
      expect(await h.queue.fetch(deliveryQueue, { batchSize: 10 })).toHaveLength(1);
      expect(sent).toHaveLength(0);
    } finally {
      await h.close();
      runtime = await startRuntime(database.databaseUrl, configuration);
    }
  });
  it("serializes code submission against closure and suppresses pending work", async () => {
    const prepared = await prepare(),
      operationId = prepared.body.operationId;
    await Promise.all([
      Effect.runPromise(app().delivery.submitCode(submit(operationId)).pipe(Effect.result)),
      close(operationId),
    ]);
    await runQueued();
    expect(sent).toHaveLength(0);
    expect(
      (await Effect.runPromise(app().delivery.status("demo", operationId, "backend"))).body.state,
    ).toBe("closed");
    expect(await counts()).toMatchObject({ secrets: 0, fingerprints: 0, sends: 0 });
  });
  it("checks expiry again at dispatch and preserves the original code on explicit resend", async () => {
    const prepared = await prepare(),
      operationId = prepared.body.operationId;
    await Effect.runPromise(app().delivery.submitCode(submit(operationId)));
    await runQueued();
    await app().run(
      app()
        .pg`UPDATE otp_router.delivery_operations SET next_user_send_at=clock_timestamp() WHERE id=${operationId}`,
    );
    await app().run(
      app()
        .pg`UPDATE otp_router.quota_events SET occurred_at=clock_timestamp()-interval '31 seconds' WHERE kind='admission'`,
    );
    await Effect.runPromise(
      app().delivery.deliver({ ...request({ action: "resend" }), operationId }),
    );
    // Simulate queue delay after admission, without changing the immutable send reservations.
    await app().run(
      app()
        .pg`UPDATE otp_router.quota_events SET occurred_at = clock_timestamp() - interval '31 seconds' WHERE kind = 'admission'`,
    );
    await runQueued();
    const admitted = await Effect.runPromise(
      app()
        .delivery.prepare(
          request({
            recipient: { type: "phone", phoneNumber: "+998901234567" },
            purpose: "login",
            contextId: "next-flow",
            policyId: "external",
            expiresAt: new Date(Date.now() + 890000).toISOString(),
          }),
        )
        .pipe(Effect.result),
    );
    expect(admitted).toMatchObject({ _tag: "Failure", failure: { code: "rate_limited" } });
    expect(sent).toHaveLength(2);
    expect(sent[0]?.code).toBe(sent[1]?.code);
    expect(sent[1]?.expiresAt).toBe(prepared.body.expiresAt);
    await app().run(
      app()
        .pg`UPDATE otp_router.delivery_operations SET expires_at=clock_timestamp() WHERE id=${operationId}`,
    );
    expect(
      await Effect.runPromise(app().delivery.submitCode(submit(operationId)).pipe(Effect.result)),
    ).toMatchObject({ _tag: "Failure", failure: { code: "operation_unavailable" } });
    expect(await counts()).toMatchObject({ secrets: 0, fingerprints: 0, sends: 2 });
  });
  it.each(["disable", "revoke"] as const)(
    "forecasts every code and send action as unavailable after policy %s",
    async (change) => {
      const prepared = (await prepare()).body.operationId;
      await app().run(
        app()
          .pg`UPDATE otp_router.quota_events SET occurred_at=clock_timestamp()-interval '31 seconds' WHERE kind='admission'`,
      );
      const active = (await prepare()).body.operationId;
      await Effect.runPromise(app().delivery.submitCode(submit(active)));
      await runQueued();
      const policy = await Effect.runPromise(app().runtime.get("admin", "policy", "external"));
      await Effect.runPromise(
        app().runtime.mutate({
          actorId: "admin",
          key: randomUUID(),
          command:
            change === "disable"
              ? {
                  action: "lifecycle",
                  kind: "policy",
                  id: "external",
                  expectedRevision: policy.revision,
                  state: "disabled",
                }
              : {
                  action: "revoke",
                  kind: "policy",
                  id: "external",
                  projectId: "demo",
                  expectedRevision: policy.revision,
                },
        }),
      );
      const unavailable = { allowed: false, reason: "delivery_unavailable", availableAt: null };
      const refusedSubmit = await Effect.runPromise(
        app().delivery.submitCode(submit(prepared)).pipe(Effect.flip),
      );
      expect(refusedSubmit).toMatchObject({
        code: "delivery_unavailable",
        snapshot: { state: "prepared", actions: { submitCode: unavailable } },
      });
      expect(refusedSubmit.retryAt).toBeUndefined();
      for (const input of [
        { action: "resend" },
        { action: "select", choice: { type: "provider", providerInstanceId: "fake" } },
      ] as const) {
        const refused = await Effect.runPromise(
          app()
            .delivery.deliver({ ...request(input), operationId: active })
            .pipe(Effect.flip),
        );
        expect(refused).toMatchObject({
          code: "delivery_unavailable",
          snapshot: { actions: { resend: unavailable, select: unavailable } },
        });
        expect(refused.retryAt).toBeUndefined();
      }
      expect(sent).toHaveLength(1);
    },
  );
  it("forecasts no send time once the target cannot fit its delivery window", async () => {
    const operationId = (await prepare()).body.operationId;
    await Effect.runPromise(app().delivery.submitCode(submit(operationId)));
    await runQueued();
    await app().run(
      app()
        .pg`UPDATE otp_router.quota_events SET occurred_at=clock_timestamp()-interval '31 seconds' WHERE kind='admission'`,
    );
    // The cooldown ends before expiry, but too late for the provider's request timeout.
    await app().run(
      app().pg`UPDATE otp_router.delivery_operations o
        SET next_user_send_at = clock_timestamp() + interval '20 seconds',
          expires_at = clock_timestamp() + interval '20 seconds' + make_interval(secs => s.send_timeout_ms / 2000.0)
        FROM otp_router.operation_route_steps s WHERE s.operation_id = o.id AND o.id = ${operationId}`,
    );
    const refused = await Effect.runPromise(
      app()
        .delivery.deliver({ ...request({ action: "resend" }), operationId })
        .pipe(Effect.flip),
    );
    expect(refused).toMatchObject({
      code: "cooldown_active",
      snapshot: { actions: { resend: { allowed: false, availableAt: null } } },
    });
    expect(refused.retryAt).toBeUndefined();
  });
  it("does not commit a one-step operation when its code cannot be admitted", async () => {
    const result = await Effect.runPromise(
      app()
        .delivery.create(
          request({
            recipient: { type: "phone", phoneNumber: "+998901234567" },
            purpose: "login",
            contextId: "external-flow",
            policyId: "external",
            expiresAt: new Date(Date.now() + 890000).toISOString(),
            code: "12345678",
          }),
        )
        .pipe(Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { code: "invalid_request" } });
    expect(await counts()).toEqual({ attempts: 0, secrets: 0, fingerprints: 0, sends: 0 });
  });
  it("shares recipient admission and send reservations across external and managed APIs", async () => {
    if (database === undefined) throw new Error("Database missing");
    await app().close();
    const h = await startRuntime(database.databaseUrl, {
      ...configuration,
      settings: {
        ...configuration.settings,
        crypto: { ...configuration.settings.crypto, verification: ring(2) },
        recipientSendLimit15m: 1,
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
      },
      fixtures: {
        policies: {
          external: {
            providerInstanceIds: ["fake"],
            maxLifetimeSeconds: 900,
            manualSelectionEnabled: true,
          },
          managed: { providerInstanceIds: ["fake"], managed: {} },
        },
        purposes: { login: ["external", "managed"] },
      },
    });
    runtime = h;
    try {
      const external = await Effect.runPromise(
        h.delivery.create(
          request({
            recipient: { type: "phone", phoneNumber: "+998901234567" },
            purpose: "login",
            contextId: "external",
            policyId: "external",
            expiresAt: new Date(Date.now() + 890000).toISOString(),
            code: "123456",
          }),
        ),
      );
      const managedInput = {
        recipient: { type: "phone" as const, phoneNumber: "+998901234567" },
        purpose: "login",
        contextId: "managed",
        policyId: "managed",
      };
      expect(
        await Effect.runPromise(h.router.create(request(managedInput)).pipe(Effect.result)),
      ).toMatchObject({ _tag: "Failure", failure: { code: "rate_limited" } });
      await h.run(
        h.pg`UPDATE otp_router.quota_events SET occurred_at=clock_timestamp()-interval '31 seconds' WHERE kind='admission'`,
      );
      const managed = await Effect.runPromise(h.router.create(request(managedInput)));
      if (!("operationId" in managed.body)) throw new Error("Managed snapshot missing");
      const operationId = managed.body.operationId;
      for (const effect of [
        h.delivery.close({ ...request({}), operationId }),
        h.delivery.submitCode(submit(operationId)),
        h.delivery.deliver({ ...request({ action: "resend" }), operationId }),
      ])
        expect(await Effect.runPromise(effect.pipe(Effect.result))).toMatchObject({
          _tag: "Failure",
          failure: { code: "managed_operation" },
        });
      const jobs = await h.queue.fetch(deliveryQueue, { batchSize: 10 });
      await Promise.all(
        jobs.map((job) =>
          h.run(dispatch(h.configuration, Schema.decodeUnknownSync(DeliveryJob)(job.data))),
        ),
      );
      expect(sent).toHaveLength(1);
      expect(await counts()).toMatchObject({ sends: 1 });
      expect(
        sent[0]?.operationId === external.body.operationId || sent[0]?.operationId === operationId,
      ).toBe(true);
    } finally {
      await h.close();
      runtime = await startRuntime(database.databaseUrl, configuration);
    }
  });
  it("does not repeat a committed dispatch after closure or worker recovery", async () => {
    const prepared = await prepare(),
      operationId = prepared.body.operationId;
    await Effect.runPromise(app().delivery.submitCode(submit(operationId)));
    const jobs = await app().queue.fetch(deliveryQueue);
    const job = jobs[0];
    if (job === undefined) throw new Error("Job missing");
    const payload = Schema.decodeUnknownSync(DeliveryJob)(job.data);
    const reserved = await app().run(dispatchGate(app().configuration, payload));
    expect(reserved).toBeDefined();
    await close(operationId);
    await app().run(dispatch(app().configuration, payload));
    expect(sent).toHaveLength(0);
    expect(await counts()).toMatchObject({ sends: 1, secrets: 0, fingerprints: 0 });
  });
  it("forecasts and accepts closing an expired operation without reopening it", async () => {
    const prepared = await prepare(),
      operationId = prepared.body.operationId;
    await Effect.runPromise(app().delivery.submitCode(submit(operationId)));
    await runQueued();
    await app().run(
      app()
        .pg`UPDATE otp_router.delivery_operations SET expires_at=clock_timestamp() WHERE id=${operationId}`,
    );
    const expired = (await Effect.runPromise(app().delivery.status("demo", operationId, "backend")))
      .body;
    expect(expired).toMatchObject({ state: "expired", actions: { close: { allowed: true } } });
    const closed = await Effect.runPromise(app().delivery.close({ ...request({}), operationId }));
    expect(closed).toMatchObject({ outcome: "completed", body: { state: "expired" } });
  });
  it("recovers overdue dispatches without their queue jobs and never repeats a send", async () => {
    const prepared = await prepare();
    const operationId = prepared.body.operationId;
    await Effect.runPromise(app().delivery.submitCode(submit(operationId)));
    const job = (await app().queue.fetch(deliveryQueue))[0];
    if (job === undefined) throw new Error("Job missing");
    const payload = Schema.decodeUnknownSync(DeliveryJob)(job.data);
    await app().run(dispatchGate(app().configuration, payload));
    await app().queue.deleteJob(deliveryQueue, job.id);
    await app().run(recoverDispatches(app().configuration));
    expect(
      (await Effect.runPromise(app().delivery.status("demo", operationId, "backend"))).body.state,
    ).toBe("sending");
    await app().run(
      app()
        .pg`UPDATE otp_router.delivery_attempts SET committed_at = LEAST(committed_at,clock_timestamp() - interval '2 seconds'), recovery_at = clock_timestamp() - interval '1 second' WHERE id = ${payload.attemptId}`,
    );
    await Promise.all([
      app().run(cleanup(app().configuration)),
      app().run(recoverDispatches(app().configuration)),
    ]);
    const recovered = (
      await Effect.runPromise(app().delivery.status("demo", operationId, "backend"))
    ).body;
    expect(recovered.state).toBe("uncertain");
    expect(await app().queue.fetch(deliveryQueue)).toHaveLength(0);
    await app().run(dispatch(app().configuration, payload));
    expect(sent).toHaveLength(0);
    expect(await counts()).toMatchObject({ attempts: 1, sends: 1 });
    expect(
      (await Effect.runPromise(app().delivery.status("demo", operationId, "backend"))).body
        .revision,
    ).toBe(recovered.revision);
    await close(operationId);
    await app().run(
      app()
        .pg`UPDATE otp_router.delivery_operations SET terminal_at = clock_timestamp() - interval '31 days', history_updated_at = clock_timestamp() - interval '31 days' WHERE id = ${operationId}`,
    );
    await app().run(cleanup(app().configuration));
    expect(
      await Effect.runPromise(
        app().delivery.status("demo", operationId, "backend").pipe(Effect.result),
      ),
    ).toMatchObject({
      _tag: "Failure",
      failure: { code: "operation_not_found" },
    });
  });
  it("authenticates external HTTP endpoints and wires prepare, submit and close", async () => {
    const h = app(),
      apiKey = "external-test-key-with-at-least-thirty-two-bytes";
    const web = makeWebHandler(
      {
        administrators: [{ id: "admin", keys: ["admin-test-credential-with-at-least-32-bytes"] }],
        principals: [{ id: "backend", keys: [apiKey] }],
      },
      {
        projects: h.projects,
        runtime: h.runtime,
        router: h.router,
        delivery: h.delivery,
        history: h.history,
        webhooks: {
          handshake: () => Effect.fail(new WebhookError({ code: "unknown_instance" })),
          ingest: () => Effect.void,
        },
      },
    );
    const post = (path: string, input: object, authorized = true) =>
      web.handler(
        new Request(`http://localhost${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": randomUUID(),
            ...(authorized ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify(input),
        }),
      );
    try {
      const input = {
        recipient: { type: "phone", phoneNumber: "+998901234567" },
        purpose: "login",
        contextId: "http-flow",
        integrationReference: "Flow.Http:AbC-09",
        policyId: "external",
        expiresAt: new Date(Date.now() + 890000).toISOString(),
      };
      expect((await post("/v1/projects/demo/delivery-operations", input, false)).status).toBe(401);
      for (const path of [
        "/v1/projects/demo/delivery-operations",
        "/v1/projects/demo/delivery-operations/with-code",
      ]) {
        for (const integrationReference of ["", null]) {
          const payload = path.endsWith("with-code")
            ? { ...input, code: "123456", integrationReference }
            : { ...input, integrationReference };
          expect((await post(path, payload)).status).toBe(400);
        }
      }
      const prepared = await post("/v1/projects/demo/delivery-operations", input);
      expect(prepared.status).toBe(201);
      const preparedBody: unknown = await prepared.json();
      expect(preparedBody).toHaveProperty("integrationReference", input.integrationReference);
      const value = Schema.decodeUnknownSync(Schema.Struct({ operationId: Schema.String }))(
        preparedBody,
      );
      for (const integrationReference of [input.integrationReference, "Changed", null]) {
        expect(
          (
            await post(`/v1/projects/demo/delivery-operations/${value.operationId}/code`, {
              code: "123456",
              integrationReference,
            })
          ).status,
        ).toBe(400);
      }
      expect(await counts()).toMatchObject({ attempts: 0, sends: 0 });
      expect(
        (
          await post(`/v1/projects/demo/delivery-operations/${value.operationId}/code`, {
            code: "123456",
          })
        ).status,
      ).toBe(202);
      expect(
        (await post(`/v1/projects/demo/delivery-operations/${value.operationId}/close`, {})).status,
      ).toBe(200);
      expect(
        (
          await post(`/v1/projects/demo/delivery-operations/${value.operationId}/code`, {
            code: "123456",
          })
        ).status,
      ).toBe(410);
      await runQueued();
      expect(sent).toHaveLength(0);
    } finally {
      await web.dispose();
    }
  });
  it("retains terminal receipts, drains expired replay batches, and rejects old creation deadlines", async () => {
    const h = app();
    const original = request({
      recipient: { type: "phone" as const, phoneNumber: "+998901234567" },
      purpose: "login",
      contextId: "retention",
      policyId: "external",
      expiresAt: new Date(Date.now() + 890000).toISOString(),
    });
    const prepared = await Effect.runPromise(h.delivery.prepare(original));
    await close(prepared.body.operationId);
    await h.run(cleanup(h.configuration));
    expect((await Effect.runPromise(h.delivery.prepare(original))).replayed).toBe(true);
    await h.run(
      h.pg`INSERT INTO otp_router.request_receipts(identity,capability,project_id,fingerprint,code_fingerprint,operation_id,response,created_at,retain_until) SELECT 'retention-' || value::text,i.capability,i.project_id,i.fingerprint,NULL,i.operation_id,i.response,clock_timestamp()-interval '8 days',clock_timestamp()-interval '1 day' FROM generate_series(1,1005) AS series(value) CROSS JOIN LATERAL (SELECT * FROM otp_router.request_receipts LIMIT 1) i`,
    );
    await h.run(cleanup(h.configuration));
    expect(
      await h.run(
        single(
          Schema.Struct({ count: Schema.Int }),
          h.pg`SELECT count(*)::int AS count FROM otp_router.request_receipts WHERE identity LIKE 'retention-%'`,
        ),
      ),
    ).toEqual({ count: 0 });
    const expired = {
      ...original,
      input: { ...original.input, expiresAt: new Date(Date.now() - 1000).toISOString() },
      projectId: "demo",
      key: randomUUID(),
    };
    expect(await Effect.runPromise(h.delivery.prepare(expired).pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { code: "invalid_request" },
    });
    expect(await counts()).toMatchObject({ attempts: 0, secrets: 0, sends: 0 });
  });
});
