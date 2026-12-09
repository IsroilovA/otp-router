import { createAdminClient, createClient, OtpRouterApiError } from "@otp-router/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestRouter, type TestRouter } from "./index.js";

const challenge = (contextId: string, phoneNumber = "+998901234567") => ({
  recipient: { type: "phone" as const, phoneNumber },
  purpose: "login",
  policyId: "login",
  contextId,
});

const backend = (router: TestRouter, timeoutMs?: number) =>
  createClient({
    baseUrl: router.baseUrl,
    projectId: router.projectId,
    bearerToken: router.backendToken,
    fetch: router.fetch,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });

describe("default router", () => {
  let router: TestRouter;
  beforeAll(async () => {
    router = await createTestRouter();
  }, 60_000);
  afterAll(() => router.close());

  it("delivers and verifies a managed challenge through the client", async () => {
    const client = backend(router);
    const created = await client.createChallenge(challenge("managed"), { idempotencyKey: "m-1" });
    expect(created.data.state).toBe("queued");
    await expect(router.settle()).resolves.toEqual({ processed: 1, failed: 0 });
    const code = await router.codes.latest(created.data.challengeId);
    const verified = await client.verifyChallenge(
      created.data.challengeId,
      { purpose: "login", contextId: "managed", code },
      { idempotencyKey: "m-2" },
    );
    expect(verified.data.challengeId).toBe(created.data.challengeId);
    expect((await client.getChallenge(created.data.challengeId)).data.state).toBe("verified");
  });

  it("replays a committed request whose response was lost", async () => {
    const client = backend(router, 200);
    for (const kind of ["transport", "timeout"] as const) {
      router.faults.next({ kind, when: "after" });
      const input = challenge(`lost-${kind}`, "+998901234568");
      await expect(
        client.createChallenge(input, { idempotencyKey: `lost-${kind}` }),
      ).rejects.toMatchObject({ kind });
      const retried = await client.createChallenge(input, { idempotencyKey: `lost-${kind}` });
      expect(retried.replayed).toBe(true);
      expect(router.requests.slice(-2)).toMatchObject([
        { method: "POST", idempotencyKey: `lost-${kind}`, status: 201, fault: { kind } },
        { idempotencyKey: `lost-${kind}`, status: 201, replayed: true, fault: null },
      ]);
      // Recipient admission allows one new challenge per 30 seconds.
      await router.advance(30_000);
    }
    await expect(router.settle()).resolves.toEqual({ processed: 2, failed: 0 });
  });

  it("expires a challenge when router time passes its deadline", async () => {
    const client = backend(router);
    const created = await client.createChallenge(challenge("expiry", "+998901234569"), {
      idempotencyKey: "e-1",
    });
    await router.settle();
    const code = await router.codes.latest(created.data.operationId);
    expect(Date.parse(created.data.expiresAt) - router.now().getTime()).toBeGreaterThan(290_000);
    await router.advance(301_000);
    await router.settle();
    const verified = client.verifyChallenge(
      created.data.challengeId,
      { purpose: "login", contextId: "expiry", code },
      { idempotencyKey: "e-2" },
    );
    await expect(verified).rejects.toMatchObject({
      error: { code: "challenge_unavailable", challenge: { state: "failed", reason: "expired" } },
    });
  });

  it("rejects a project update with a stale ETag", async () => {
    const administrator = createAdminClient({
      baseUrl: router.baseUrl,
      bearerToken: router.adminToken,
      fetch: router.fetch,
    });
    const settings = { authorizationRequired: false, sendLimit15m: 10, sendLimit24h: 100 };
    const created = await administrator.createProject(
      { id: "etag-project", settings, principalIds: ["backend"] },
      { idempotencyKey: "p-1" },
    );
    const stale = created.etag;
    if (stale === null) throw new Error("Missing ETag");
    await administrator.updateProject(
      "etag-project",
      { ...settings, sendLimit15m: 20 },
      { etag: stale, idempotencyKey: "p-2" },
    );
    const conflict = administrator.updateProject(
      "etag-project",
      { ...settings, sendLimit15m: 30 },
      { etag: stale, idempotencyKey: "p-3" },
    );
    await expect(conflict).rejects.toBeInstanceOf(OtpRouterApiError);
    await expect(conflict).rejects.toMatchObject({ error: { code: "revision_conflict" } });
  });
});

it("resends through the next provider after a failed send", async () => {
  await using router = await createTestRouter({
    seed: { policies: { login: { fallback: "disabled" } } },
  });
  const client = backend(router);
  router.provider.next("failed");
  const created = await client.createChallenge(challenge("resend"), { idempotencyKey: "r-1" });
  await router.settle();
  const failed = await client.getChallenge(created.data.challengeId);
  expect(failed.data.actions.resend).toMatchObject({ allowed: false, reason: "cooldown_active" });
  await router.advance(30_000);
  const resent = await client.sendChallenge(
    created.data.challengeId,
    { action: "resend" },
    { idempotencyKey: "r-2" },
  );
  expect(resent.status).toBe(202);
  await router.settle();
  const delivered = await client.getChallenge(created.data.challengeId);
  expect(delivered.data.provider).toMatchObject({ id: "secondary" });
  expect(await router.codes.latest(created.data.challengeId)).toMatch(/^\d{6}$/u);
}, 60_000);
