import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, OtpRouterApiError, type ChallengeDecodeDto } from "./index.js";

const configuration = {
  baseUrl: "https://router.example/proxy/",
  bearerToken: "backend-secret",
  projectId: "demo",
};
const input = {
  recipient: { type: "phone" as const, phoneNumber: "+998901234567" },
  purpose: "login",
  contextId: "session",
  policyId: "login",
};
const snapshot: ChallengeDecodeDto = {
  projectId: "demo",
  operationId: "operation",
  challengeId: "challenge",
  revision: 1,
  state: "queued",
  reason: null,
  channel: null,
  provider: null,
  expiresAt: "2026-09-29T10:00:00Z",
  serverTime: "2026-09-29T09:55:00Z",
  actions: {
    verify: { allowed: true, availableAt: "2026-09-29T09:55:00Z" },
    resend: {
      allowed: false,
      reason: "cooldown_active",
      availableAt: "2026-09-29T09:55:30Z",
      target: { providerInstanceId: "sms-main", channel: "sms", label: "SMS" },
    },
    cancel: { allowed: true, availableAt: "2026-09-29T09:55:00Z" },
    select: { allowed: false, reason: "manual_selection_disabled", availableAt: null, choices: [] },
  },
};

describe("Promise HTTP client transport", () => {
  it("encodes paths, JSON, queries and explicit keys and preserves replay metadata", async () => {
    const requests: Request[] = [];
    const client = createClient({
      ...configuration,
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        return Response.json(snapshot, {
          status: 201,
          headers: { "Idempotency-Replayed": "true", "X-Request-Id": "trace" },
        });
      },
    });
    const result = await client.createChallenge(input, { idempotencyKey: "same-key" });
    const request = requests[0];
    expect(request?.url).toBe("https://router.example/proxy/v1/projects/demo/challenges");
    expect(request?.headers.get("authorization")).toBe("Bearer backend-secret");
    expect(request?.headers.get("idempotency-key")).toBe("same-key");
    expect(await request?.json()).toEqual(input);
    expect(result).toMatchObject({
      data: snapshot,
      status: 201,
      replayed: true,
      requestId: "trace",
    });
    const readClient = createClient({
      ...configuration,
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        return Response.json({ operations: [], nextCursor: null });
      },
    });
    await readClient.listOperations({ cursor: "a+/=?", limit: 5 });
    expect(new URL(requests[1]?.url ?? "").searchParams.get("cursor")).toBe("a+/=?");
    expect(new URL(requests[1]?.url ?? "").searchParams.get("limit")).toBe("5");
    const idClient = createClient({
      ...configuration,
      fetch: async (url, init) => {
        requests.push(new Request(url, init));
        return Response.json(snapshot);
      },
    });
    await idClient.getChallenge("id/with ?#");
    expect(requests[2]?.url).toBe(
      "https://router.example/proxy/v1/projects/demo/challenges/id%2Fwith%20%3F%23",
    );
  });

  it("rejects invalid keys, payloads and query bounds before sending", async () => {
    let calls = 0;
    const client = createClient({
      ...configuration,
      fetch: async () => {
        calls += 1;
        return Response.json(snapshot);
      },
    });
    await expect(
      client.createChallenge(input, { idempotencyKey: "contains whitespace" }),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    await expect(
      client.verifyChallenge(
        "challenge",
        { code: "123", purpose: "login", contextId: "session" },
        { idempotencyKey: "key" },
      ),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    await expect(client.listEvents({ limit: 101 })).rejects.toMatchObject({
      kind: "invalid_request",
    });
    await expect(
      client.createChallenge(
        { ...input, integrationReference: " padded" },
        { idempotencyKey: "key" },
      ),
    ).rejects.toMatchObject({ kind: "invalid_request" });
    for (const send of [client.sendChallenge, client.sendDelivery]) {
      await expect(
        Reflect.apply(send, undefined, [
          "operation",
          { action: "oops" },
          { idempotencyKey: "key" },
        ]),
      ).rejects.toMatchObject({ kind: "invalid_request" });
    }
    expect(calls).toBe(0);
  });

  it("does not start a mutation when the caller already aborted", async () => {
    let calls = 0;
    const client = createClient({
      ...configuration,
      fetch: async () => {
        calls += 1;
        return Response.json(snapshot, { status: 201 });
      },
    });
    await expect(
      client.createChallenge(input, { idempotencyKey: "cancelled", signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(calls).toBe(0);
  });

  it("isolates response metadata across overlapping requests and subsequent failures", async () => {
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const client = createClient({
      ...configuration,
      fetch: async (url) => {
        const path = new Request(url).url;
        if (path.endsWith("/lost")) throw new Error("Connection lost");
        if (path.endsWith("/fast")) {
          return Response.json({}, { headers: { "X-Request-Id": "fast" } });
        }
        return new Response(
          new ReadableStream(
            {
              async pull(controller) {
                reading.resolve();
                await release.promise;
                controller.enqueue(
                  new TextEncoder().encode(
                    JSON.stringify({
                      error: { code: "unauthorized", message: "Unauthorized", requestId: "slow" },
                    }),
                  ),
                );
                controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Replayed": "true",
              "Retry-After": "7",
            },
          },
        );
      },
    });
    const slow = client.getChallenge("slow").catch((error: unknown) => error);
    await reading.promise;
    try {
      await expect(client.getChallenge("fast")).rejects.toMatchObject({
        kind: "invalid_response",
        response: { status: 200, requestId: "fast", replayed: false, retryAfter: null },
      });
    } finally {
      release.resolve();
    }
    expect(await slow).toMatchObject({
      code: "unauthorized",
      status: 401,
      replayed: true,
      retryAfter: "7",
    });
    await expect(client.getChallenge("lost")).rejects.toMatchObject({
      kind: "transport",
      response: undefined,
    });
  });

  it("returns discriminated API errors with retry metadata and does not retry by default", async () => {
    const denied = { allowed: false, reason: "challenge_unavailable", availableAt: null } as const;
    const locked = {
      verify: denied,
      resend: { ...denied, target: null },
      cancel: denied,
      select: { ...denied, choices: [] },
    };
    let calls = 0;
    const client = createClient({
      ...configuration,
      fetch: async () => {
        calls += 1;
        return Response.json(
          {
            error: {
              code: "incorrect_code",
              message: "Code rejected",
              requestId: "request-1",
              challenge: { ...snapshot, state: "failed", reason: "locked", actions: locked },
            },
          },
          { status: 422, headers: { "Idempotency-Replayed": "true", "Retry-After": "10" } },
        );
      },
    });
    const error: unknown = await client
      .verifyChallenge(
        "challenge",
        { code: "000123", purpose: "login", contextId: "session" },
        { idempotencyKey: "verify-key" },
      )
      .catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(OtpRouterApiError);
    if (!(error instanceof OtpRouterApiError)) throw new Error("Expected API error");
    expect(error).toMatchObject({
      code: "incorrect_code",
      status: 422,
      requestId: "request-1",
      replayed: true,
      retryAfter: "10",
    });
    if (error.error.code !== "incorrect_code") throw new Error("Expected incorrect code DTO");
    expect(error.error.challenge).toMatchObject({ state: "failed", reason: "locked" });
    expect(calls).toBe(1);

    const invalidRecipient = createClient({
      ...configuration,
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "invalid_recipient",
              reason: "locked",
              message: "Invalid recipient",
              requestId: "request-2",
            },
          },
          { status: 422 },
        ),
    });
    const rejected: unknown = await invalidRecipient
      .createChallenge(input, { idempotencyKey: "key" })
      .catch((failure: unknown) => failure);
    expect(rejected).toBeInstanceOf(OtpRouterApiError);
    if (!(rejected instanceof OtpRouterApiError)) throw new Error("Expected API error");
    expect(rejected.error.code).toBe("invalid_recipient");
    expect(rejected.error).not.toHaveProperty("reason");
  });

  it("distinguishes malformed responses, lost connections and server errors without default retries", async () => {
    for (const outcome of ["malformed", "lost", "server"] as const) {
      let calls = 0;
      const client = createClient({
        ...configuration,
        fetch: async () => {
          calls += 1;
          if (outcome === "lost") throw new Error("network detail containing backend-secret");
          if (outcome === "server")
            return Response.json(
              {
                error: {
                  code: "internal_error",
                  message: "Internal error",
                  requestId: "request-2",
                },
              },
              { status: 500 },
            );
          return Response.json({ challengeId: "incomplete" }, { status: 201 });
        },
      });
      await expect(
        client.createChallenge(input, { idempotencyKey: "retain-this-key" }),
      ).rejects.toMatchObject(
        outcome === "server"
          ? { code: "internal_error", status: 500 }
          : { kind: outcome === "lost" ? "transport" : "invalid_response" },
      );
      expect(calls).toBe(1);
    }
  });

  it("aborts in-flight requests and enforces a deadline without another send", async () => {
    for (const kind of ["aborted", "timeout"] as const) {
      const entered = Promise.withResolvers<void>();
      const controller = new AbortController();
      let calls = 0;
      const client = createClient({
        ...configuration,
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            calls += 1;
            init?.signal?.addEventListener("abort", () => reject(new Error("interrupted")), {
              once: true,
            });
            entered.resolve();
          }),
      });
      const pending = client.createChallenge(input, {
        idempotencyKey: "retain-on-interrupt",
        signal: controller.signal,
        timeoutMs: kind === "timeout" ? 20 : 10_000,
      });
      const outcome = pending.catch((error: unknown) => error);
      await entered.promise;
      if (kind === "aborted") controller.abort();
      expect(await outcome).toMatchObject({ kind });
      expect(calls).toBe(1);
    }
  });
});

const apiError = (code: string, status: number, headers: Record<string, string> = {}) =>
  Response.json({ error: { code, message: code, requestId: code } }, { status, headers });

describe("opt-in retry of ambiguous failures", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resends the identical request after each ambiguous outcome until it succeeds", async () => {
    vi.useFakeTimers();
    const requests: Request[] = [];
    const outcomes: ReadonlyArray<(init: RequestInit | undefined) => Promise<Response>> = [
      (init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("timed out")));
        }),
      async () => {
        throw new Error("Connection reset");
      },
      async () => new Response("<html>Bad gateway</html>", { status: 502 }),
      async () => apiError("request_in_progress", 409),
      async () => apiError("internal_error", 500),
      async () => apiError("temporarily_unavailable", 503),
      async () => Response.json(snapshot, { status: 201 }),
    ];
    const client = createClient({
      ...configuration,
      timeoutMs: 1_000,
      retry: { attempts: outcomes.length - 1 },
      fetch: (url, init) => {
        requests.push(new Request(url, init));
        const outcome = outcomes[requests.length - 1];
        if (outcome === undefined) throw new Error("Unexpected request");
        return outcome(init);
      },
    });
    const pending = client.createChallenge(input, { idempotencyKey: "same-key" });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ data: snapshot, status: 201 });
    expect(requests).toHaveLength(outcomes.length);
    for (const request of requests) {
      expect(request.headers.get("idempotency-key")).toBe("same-key");
      expect(await request.json()).toEqual(input);
    }
  });

  it("throws the last error once the per-request attempts are exhausted", async () => {
    let calls = 0;
    const client = createClient({
      ...configuration,
      fetch: async () => {
        calls += 1;
        return Response.json(
          { error: { code: "internal_error", message: "Internal", requestId: `attempt-${calls}` } },
          { status: 500 },
        );
      },
    });
    await expect(
      client.createChallenge(input, { idempotencyKey: "key", retry: { attempts: 2 } }),
    ).rejects.toMatchObject({ code: "internal_error", requestId: "attempt-3" });
    expect(calls).toBe(3);
  });

  it("never retries definite refusals or malformed successful responses", async () => {
    const refusals = [
      [() => apiError("rate_limited", 429, { "Retry-After": "1" }), { code: "rate_limited" }],
      [() => apiError("idempotency_conflict", 409), { code: "idempotency_conflict" }],
      [() => apiError("invalid_request", 400), { code: "invalid_request" }],
      [() => Response.json({ challengeId: "x" }, { status: 201 }), { kind: "invalid_response" }],
    ] as const;
    for (const [refusal, expected] of refusals) {
      let calls = 0;
      const client = createClient({
        ...configuration,
        retry: { attempts: 3 },
        fetch: async () => {
          calls += 1;
          return refusal();
        },
      });
      await expect(client.createChallenge(input, { idempotencyKey: "key" })).rejects.toMatchObject(
        expected,
      );
      expect(calls).toBe(1);
    }
  });

  it("waits for Retry-After and gives up when the server asks for a long pause", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const client = createClient({
      ...configuration,
      retry: { attempts: 1 },
      fetch: async () => {
        calls += 1;
        return calls === 1
          ? apiError("temporarily_unavailable", 503, { "Retry-After": "5" })
          : Response.json(snapshot);
      },
    });
    const pending = client.getChallenge("challenge");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ data: snapshot });
    expect(calls).toBe(2);

    calls = 0;
    const patient = createClient({
      ...configuration,
      retry: { attempts: 1 },
      fetch: async () => {
        calls += 1;
        return apiError("temporarily_unavailable", 503, { "Retry-After": "31" });
      },
    });
    await expect(patient.getChallenge("challenge")).rejects.toMatchObject({
      code: "temporarily_unavailable",
    });
    expect(calls).toBe(1);
  });

  it("stops at once when the caller aborts during backoff", async () => {
    const controller = new AbortController();
    let calls = 0;
    const client = createClient({
      ...configuration,
      retry: { attempts: 3 },
      fetch: async () => {
        calls += 1;
        queueMicrotask(() => controller.abort());
        return apiError("temporarily_unavailable", 503, { "Retry-After": "10" });
      },
    });
    await expect(
      client.createChallenge(input, { idempotencyKey: "key", signal: controller.signal }),
    ).rejects.toMatchObject({ kind: "aborted" });
    expect(calls).toBe(1);
  });

  it("rejects an invalid retry configuration before sending", async () => {
    expect(() => createClient({ ...configuration, retry: { attempts: -1 } })).toThrow(
      expect.objectContaining({ kind: "configuration" }),
    );
    const client = createClient({ ...configuration, fetch: async () => Response.json(snapshot) });
    await expect(
      client.getChallenge("challenge", { retry: { attempts: 1.5 } }),
    ).rejects.toMatchObject({ kind: "configuration" });
  });
});
