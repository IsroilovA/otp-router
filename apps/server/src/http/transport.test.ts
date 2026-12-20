import { Delivery } from "@otp-router/engine/delivery";
import { ErrorBody } from "./responses.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import {
  type ChallengeMutation,
  type CreateInput,
  type DeliveryInput,
  DomainError,
  type Mutation,
  Router,
  type Snapshot,
  type VerifyInput,
} from "@otp-router/engine/challenges";
import { ProviderCallbackError, ProviderCallbacks } from "@otp-router/engine";
import { testWebHandler } from "../../../../tests/http.js";

const API_KEY = "test-api-key-with-at-least-thirty-two-bytes";

const snapshot: Snapshot = {
  projectId: "demo",
  operationId: "operation_1",
  challengeId: "challenge_1",
  revision: 1,
  state: "queued",
  reason: null,
  channel: null,
  provider: null,
  expiresAt: "2026-09-20T10:05:00.000Z",
  serverTime: "2026-09-20T10:00:00.000Z",
  actions: {
    verify: { allowed: true, availableAt: "2026-09-20T10:00:00.000Z" },
    resend: {
      allowed: false,
      reason: "cooldown_active",
      availableAt: "2026-09-20T10:00:30.000Z",
      target: { providerInstanceId: "sms-main", channel: "sms", label: "SMS" },
    },
    select: {
      allowed: false,
      reason: "manual_selection_disabled",
      availableAt: null,
      choices: [],
    },
    cancel: { allowed: true, availableAt: "2026-09-20T10:00:00.000Z" },
  },
};

describe("HTTP transport", () => {
  const createRequests: Array<Mutation<CreateInput>> = [];
  const statusRequests: Array<string> = [];
  const verifyRequests: Array<ChallengeMutation<VerifyInput>> = [];
  const deliveryRequests: Array<ChallengeMutation<DeliveryInput>> = [];
  const cancelRequests: Array<ChallengeMutation<Record<string, never>>> = [];
  const callbackBodies: Array<Uint8Array> = [];
  let createMode: "success" | "replay" | "rate-limited" | "defect" = "success";
  let deliveryRefusal: Snapshot | undefined;
  let callbackAvailable = true;

  const router = Router.of({
    create: (request) => {
      createRequests.push(request);
      if (createMode === "defect") return Effect.die(new Error("private-provider-payload"));
      if (createMode === "rate-limited") {
        return Effect.fail(
          new DomainError({
            code: "rate_limited",
            retryAt: new Date(Date.now() + 120_000).toISOString(),
          }),
        );
      }
      return Effect.succeed({
        outcome: "created",
        body: snapshot,
        replayed: createMode === "replay",
      });
    },
    status: (_projectId, challengeId) => {
      statusRequests.push(challengeId);
      return Effect.succeed({ outcome: "completed", body: snapshot, replayed: false });
    },
    verify: (request) => {
      verifyRequests.push(request);
      return Effect.succeed({
        outcome: "completed",
        body: {
          projectId: "demo",
          verificationId: "verification_1",
          challengeId: "challenge_1",
          purpose: "login",
          contextId: "flow_1",
          verifiedAt: "2026-09-20T10:01:00.000Z",
        },
        replayed: false,
      });
    },
    deliver: (request) => {
      deliveryRequests.push(request);
      if (deliveryRefusal !== undefined) {
        const retryAt = deliveryRefusal.actions.resend.availableAt ?? undefined;
        return Effect.fail(
          new DomainError({
            code: "cooldown_active",
            snapshot: deliveryRefusal,
            ...(retryAt === undefined ? {} : { retryAt }),
          }),
        );
      }
      return Effect.succeed({
        outcome: "delivery_queued",
        body: { attemptId: "delivery_2", challenge: snapshot },
        replayed: false,
      });
    },
    cancel: (request) => {
      cancelRequests.push(request);
      return Effect.succeed({ outcome: "completed", body: snapshot, replayed: false });
    },
  });

  const callbacks = ProviderCallbacks.of({
    decode: (input) =>
      input.providerInstanceId === "meta-primary"
        ? Effect.succeed({
            _tag: "Handshake",
            status: 202,
            contentType: "application/octet-stream",
            body: new TextEncoder().encode(input.callback.query["hub.challenge"] ?? ""),
          })
        : Effect.fail(new ProviderCallbackError({ code: "unknown_instance" })),
    ingest: (input) => {
      if (!callbackAvailable) {
        return Effect.fail(new ProviderCallbackError({ code: "temporarily_unavailable" }));
      }
      callbackBodies.push(input.callback.body);
      return Effect.void;
    },
  });

  const server = testWebHandler(
    {
      administrators: [{ id: "admin", keys: ["admin-test-credential-with-at-least-32-bytes"] }],
      principals: [{ id: "backend", keys: [API_KEY] }],
    },
    {
      runtime: {
        mutate: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
        get: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
        list: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
        audit: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
        assignments: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
      },
      projects: {
        mutate: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
        get: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
        list: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
        audit: () => Effect.fail(new DomainError({ code: "admin_forbidden" })),
      },
      router,
      callbacks,
      history: {
        events: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
        attempts: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
        attempt: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
        operations: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
      },
      delivery: Delivery.of({
        prepare: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
        create: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
        status: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
        submitCode: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
        deliver: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
        close: () => Effect.fail(new DomainError({ code: "temporarily_unavailable" })),
      }),
    },
  );

  beforeAll(() => {
    createRequests.length = 0;
    statusRequests.length = 0;
    verifyRequests.length = 0;
    deliveryRequests.length = 0;
    cancelRequests.length = 0;
    callbackBodies.length = 0;
  });

  afterAll(async () => {
    await server.dispose();
  });

  const createRequest = (body: string, headers: Readonly<Record<string, string>> = {}) =>
    new Request("http://router.test/v1/projects/demo/challenges", {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        "idempotency-key": "operation_1",
        ...headers,
      },
      body,
    });

  const validCreate = JSON.stringify({
    recipient: { type: "phone", phoneNumber: "+998901234567" },
    purpose: "login",
    contextId: "flow_1",
    policyId: "default",
  });

  it("authenticates before challenge access and uses server request IDs", async () => {
    const before = statusRequests.length;
    const first = await server.handler(
      new Request("http://router.test/v1/projects/demo/challenges/challenge_1", {
        headers: { authorization: "Bearer wrong", "x-request-id": "caller-controlled" },
      }),
    );
    const second = await server.handler(
      new Request("http://router.test/v1/projects/demo/challenges/challenge_1"),
    );

    const mutation = await server.handler(
      new Request("http://router.test/v1/projects/demo/challenges", {
        method: "POST",
        body: "invalid JSON",
      }),
    );
    expect(mutation.status).toBe(401);
    expect(Schema.decodeUnknownSync(ErrorBody)(await mutation.json()).error.code).toBe(
      "unauthorized",
    );
    expect(first.status).toBe(401);
    expect(second.status).toBe(401);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(statusRequests).toHaveLength(before);
    const firstBody = Schema.decodeUnknownSync(ErrorBody)(await first.json());
    const secondBody = Schema.decodeUnknownSync(ErrorBody)(await second.json());
    expect(firstBody.error.requestId).not.toBe("caller-controlled");
    expect(firstBody.error.requestId).not.toBe(secondBody.error.requestId);
  });

  it("passes a strict validated create request to Router and returns its committed result", async () => {
    createMode = "success";
    const response = await server.handler(createRequest(validCreate));

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("idempotency-replayed")).toBeNull();
    expect(await response.json()).toEqual(snapshot);
    expect(createRequests.at(-1)?.key).toBe("operation_1");
    expect(createRequests.at(-1)?.input).toEqual({
      recipient: { type: "phone", phoneNumber: "+998901234567" },
      purpose: "login",
      contextId: "flow_1",
      policyId: "default",
    });
    expect(createRequests.at(-1)?.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("wires status, verification, delivery, and cancellation to their Router operations", async () => {
    const headers = {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": "operation_2",
    };
    const status = await server.handler(
      new Request("http://router.test/v1/projects/demo/challenges/challenge_1", {
        headers: { authorization: `Bearer ${API_KEY}` },
      }),
    );
    const verify = await server.handler(
      new Request("http://router.test/v1/projects/demo/challenges/challenge_1/verify", {
        method: "POST",
        headers,
        body: JSON.stringify({ code: "123456", purpose: "login", contextId: "flow_1" }),
      }),
    );
    const delivery = await server.handler(
      new Request("http://router.test/v1/projects/demo/challenges/challenge_1/deliveries", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "select", choice: { type: "channel", channel: "sms" } }),
      }),
    );
    const cancel = await server.handler(
      new Request("http://router.test/v1/projects/demo/challenges/challenge_1/cancel", {
        method: "POST",
        headers,
        body: "{}",
      }),
    );

    expect([status.status, verify.status, delivery.status, cancel.status]).toEqual([
      200, 200, 202, 200,
    ]);
    expect(statusRequests.at(-1)).toBe("challenge_1");
    expect(verifyRequests.at(-1)).toMatchObject({
      principalId: "backend",
      challengeId: "challenge_1",
      projectId: "demo",
      key: "operation_2",
      input: { code: "123456", purpose: "login", contextId: "flow_1" },
    });
    expect(deliveryRequests.at(-1)).toMatchObject({
      principalId: "backend",
      challengeId: "challenge_1",
      projectId: "demo",
      key: "operation_2",
      input: { action: "select", choice: { type: "channel", channel: "sms" } },
    });
    expect(cancelRequests.at(-1)).toMatchObject({
      principalId: "backend",
      challengeId: "challenge_1",
      projectId: "demo",
      key: "operation_2",
      input: {},
    });
  });

  it("rejects duplicate, unknown, compressed, missing-key, and streamed oversized input", async () => {
    const before = createRequests.length;
    const missingKey = createRequest(validCreate);
    missingKey.headers.delete("idempotency-key");
    const cases = [
      missingKey,
      createRequest(
        '{"recipient":{"type":"phone","phoneNumber":"+998901234567"},"purpose":"login","purpose":"other","contextId":"flow_1","policyId":"default"}',
      ),
      createRequest(
        '{"recipient":{"type":"phone","phoneNumber":"+998901234567"},"purpose":"login","contextId":"flow_1","policyId":"default","extra":true}',
      ),
      createRequest(validCreate, { "content-encoding": "gzip" }),
      createRequest(validCreate, { "idempotency-key": "" }),
      createRequest(validCreate, { "idempotency-key": "x".repeat(129) }),
      ...["", null, "a".repeat(129), "line\n", "with space", "é"].map((integrationReference) =>
        createRequest(
          JSON.stringify({
            recipient: { type: "phone", phoneNumber: "+998901234567" },
            purpose: "login",
            contextId: "flow_1",
            policyId: "default",
            integrationReference,
          }),
        ),
      ),
      createRequest(`{"padding":"${"x".repeat(17 * 1024)}"}`),
    ];
    const responses = await Promise.all(cases.map((request) => server.handler(request)));

    expect(responses.map((response) => response.status)).toEqual([
      400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 413,
    ]);
    expect(createRequests).toHaveLength(before);
    for (const response of responses) {
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(Schema.decodeUnknownSync(ErrorBody)(await response.json()).error.code).toBe(
        response.status === 413 ? "request_too_large" : "invalid_request",
      );
    }
  });

  it("maps Router outcomes to replay/retry headers and redacted HTTP failures", async () => {
    createMode = "replay";
    const replay = await server.handler(createRequest(validCreate));
    expect(replay.status).toBe(201);
    expect(replay.headers.get("idempotency-replayed")).toBe("true");

    createMode = "rate-limited";
    const limited = await server.handler(createRequest(validCreate));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Number(limited.headers.get("retry-after"))).toBeLessThanOrEqual(120);
    const body = Schema.decodeUnknownSync(ErrorBody)(await limited.json());
    expect(body.error.code).toBe("rate_limited");
    const availableAt = new Date(Date.now() + 30_000).toISOString();
    deliveryRefusal = {
      ...snapshot,
      actions: {
        ...snapshot.actions,
        resend: { ...snapshot.actions.resend, availableAt },
      },
    };
    const refused = await server.handler(
      new Request("http://router.test/v1/projects/demo/challenges/challenge_1/deliveries", {
        method: "POST",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "content-type": "application/json",
          "idempotency-key": "operation_3",
        },
        body: JSON.stringify({ action: "resend" }),
      }),
    );
    deliveryRefusal = undefined;
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(Schema.decodeUnknownSync(ErrorBody)(await refused.json()).error).toMatchObject({
      code: "cooldown_active",
      retryAt: availableAt,
      challenge: { challengeId: "challenge_1", actions: { resend: { availableAt } } },
    });
    createMode = "defect";
    const failed = await server.handler(createRequest(validCreate));
    const failureText = await failed.text();
    const failure = Schema.decodeUnknownSync(ErrorBody)(JSON.parse(failureText));
    expect(failed.status).toBe(500);
    expect(failure.error.code).toBe("internal_error");
    expect(failure.error.requestId).not.toBe("");
    expect(failureText).not.toContain("private-provider-payload");
    createMode = "success";
  });

  it("delegates callback handshakes and acknowledges POST only after ingestion", async () => {
    const handshake = await server.handler(
      new Request("http://router.test/webhooks/meta-primary?hub.challenge=abc123"),
    );
    expect(handshake.status).toBe(202);
    expect(await handshake.text()).toBe("abc123");

    callbackAvailable = false;
    const unavailable = await server.handler(
      new Request("http://router.test/webhooks/meta-primary", {
        method: "POST",
        body: '{"event":"delivered"}',
      }),
    );
    expect(unavailable.status).toBe(503);

    callbackAvailable = true;
    const accepted = await server.handler(
      new Request("http://router.test/webhooks/meta-primary", {
        method: "POST",
        body: '{"event":"delivered"}',
      }),
    );
    expect(accepted.status).toBe(200);
    expect(new TextDecoder().decode(callbackBodies.at(-1))).toBe('{"event":"delivered"}');

    const payloads = ['{"event":"sent"}', '{"event":"delivered","text":"✓"}'];
    const chunkedStart = callbackBodies.length;
    const chunked = await Promise.all(
      payloads.map((payload) => {
        const init = {
          method: "POST",
          duplex: "half",
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              for (const byte of new TextEncoder().encode(payload))
                controller.enqueue(Uint8Array.of(byte));
              controller.close();
            },
          }),
        };
        return server.handler(new Request("http://router.test/webhooks/meta-primary", init));
      }),
    );
    expect(chunked.map((response) => response.status)).toEqual([200, 200]);
    expect(
      callbackBodies
        .slice(chunkedStart)
        .map((body) => new TextDecoder().decode(body))
        .sort(),
    ).toEqual(payloads.toSorted());

    const before = callbackBodies.length;
    const oversized = await server.handler(
      new Request("http://router.test/webhooks/meta-primary", {
        method: "POST",
        body: "x".repeat(256 * 1024 + 1),
      }),
    );
    expect(oversized.status).toBe(413);
    expect(callbackBodies).toHaveLength(before);
  });
});
