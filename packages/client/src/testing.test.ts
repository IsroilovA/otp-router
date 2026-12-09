import { describe, expect, it } from "vitest";
import { createAdminClient, createClient, OtpRouterApiError } from "./index.js";
import {
  apiError,
  challengeSnapshot,
  deliverySnapshot,
  project,
  toResponse,
  verificationReceipt,
} from "./testing.js";

const connection = { baseUrl: "https://router.example", bearerToken: "secret" };
const stub = (response: () => Response) => ({ ...connection, fetch: async () => response() });

describe("testing builders", () => {
  it("produce defaults the real clients decode from stubbed responses", async () => {
    const challenge = challengeSnapshot();
    const delivery = deliverySnapshot();
    const receipt = verificationReceipt();
    const resource = project();
    const client = (body: unknown) =>
      createClient({ ...stub(() => toResponse(body)), projectId: "demo" });
    const verify = { code: "123456", purpose: "login", contextId: "session" };

    expect((await client(challenge).getChallenge("ch_test")).data).toEqual(challenge);
    expect((await client(delivery).getDelivery("op_test")).data).toEqual(delivery);
    expect(
      (await client(receipt).verifyChallenge("ch_test", verify, { idempotencyKey: "key" })).data,
    ).toEqual(receipt);
    const admin = createAdminClient(
      stub(() => toResponse(resource.body, { etag: resource.etag, replayed: true })),
    );
    expect(await admin.getProject("demo")).toMatchObject({
      data: resource.body,
      etag: '"1"',
      replayed: true,
    });
  });

  it("reject overrides that violate the wire contract", () => {
    expect(() => challengeSnapshot({ revision: 0 })).toThrow(/Invalid challenge snapshot fixture/u);
    expect(() => project({ id: "not a project id" })).toThrow(/Invalid project fixture/u);
  });

  it("surface a refusal's embedded snapshot and retry hint through OtpRouterApiError", async () => {
    const retryAt = new Date(Date.now() + 60_000).toISOString();
    const body = apiError("cooldown_active", {
      retryAt,
      challenge: { actions: { resend: { allowed: false, reason: "cooldown_active" } } },
    });
    const client = createClient({ ...stub(() => toResponse(body)), projectId: "demo" });

    const failure = await client
      .sendChallenge("ch_test", { action: "resend" }, { idempotencyKey: "key" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OtpRouterApiError);
    expect(failure).toMatchObject({
      status: 429,
      retryAt,
      error: {
        code: "cooldown_active",
        challenge: { actions: { resend: { allowed: false, reason: "cooldown_active" } } },
      },
    });
    expect(failure instanceof OtpRouterApiError && Number(failure.retryAfter)).toBeGreaterThan(0);
  });
});
