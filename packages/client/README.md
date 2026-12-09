# OTP Router client

A typed Promise client for the self-hosted [OTP Router](https://github.com/IsroilovA/otp-router) HTTP API. Requires Node.js 26.14.0 or newer. ESM only. Pin the version and review [release compatibility and upgrade notes](https://github.com/IsroilovA/otp-router/blob/main/docs/releases.md) before upgrading.

```sh
npm install --save-exact @otp-router/client@0.4.0
```

```ts
import { randomUUID } from "node:crypto";
import { createClient, OtpRouterApiError } from "@otp-router/client";

const bearerToken = process.env.OTP_ROUTER_API_KEY;
if (bearerToken === undefined) throw new Error("Set OTP_ROUTER_API_KEY");
const client = createClient({
  baseUrl: "https://router.example",
  projectId: "demo",
  bearerToken,
});

const input = {
  recipient: { type: "phone" as const, phoneNumber: "+998901234567" },
  purpose: "login",
  contextId: "authorized-session-id",
  integrationReference: "Flow.AbC_09:attempt-2",
  policyId: "login",
};
const idempotencyKey = randomUUID(); // Persist this key with the input before sending.
const result = await client.createChallenge(input, { idempotencyKey });
// result.data is validated. result.status and result.replayed describe the HTTP response.
const current = await client.getChallenge(result.data.challengeId);
```

Run this only on a trusted backend. Keep credentials and codes out of client applications and logs. Creation acknowledges durable work; provider acceptance does not verify a person.

Use `createClient()` for managed challenges, external-code delivery, and history. Use `createAdminClient()` for project and runtime administration. Exported TypeScript declarations define methods and DTO fields.

The optional `integrationReference` correlates upstream flows within a project. Supply opaque identifiers, never personal data or secrets; authorization services and webhook consumers receive it. Creation/preparation save it immutably, and retries must preserve its original presence and exact value. See the [correlation contract](https://github.com/IsroilovA/otp-router/blob/main/docs/api.md#integration-correlation) and coordinate updates for strict authorization/event validators.

Requests and responses are validated at runtime. Results include response data and HTTP metadata; unavailable header metadata is `null`.

Every mutation requires an explicit `idempotencyKey`. After an ambiguous failure, retain the original payload/key and reconcile or retry with that same pair according to the [HTTP contract](https://github.com/IsroilovA/otp-router/blob/main/docs/api.md#idempotency). Replays can contain older snapshots.

Retries are off by default. Set `retry: { attempts: 3 }` on the client, or per request to override it, to resend the identical request (payload, `Idempotency-Key`, and `If-Match`) up to that many extra times, with jittered exponential backoff of at most 2 seconds. Only ambiguous outcomes retry: transport failures, an attempt's timeout, `internal_error`, `temporarily_unavailable`, `request_in_progress`, and 5xx responses without a router error body, such as proxy gateway pages. Reusing the key is safe because the server commits each key at most once: a completed request replays its saved result, and an uncommitted one runs once. Definite refusals such as `rate_limited`, `incorrect_code`, conflicts, and invalid input never retry, because resending cannot change them and would only hide them. A `Retry-After` or `retryAt` delays the next attempt; one longer than 30 seconds ends retrying. When attempts run out, the last error is thrown unchanged.

`OtpRouterApiError` contains a validated error and HTTP metadata. Branch on `error.code`, not messages:

```ts
try {
  await client.verifyChallenge(
    current.data.challengeId,
    {
      code: "000123",
      purpose: "login",
      contextId: "authorized-session-id",
    },
    { idempotencyKey: randomUUID() },
  );
} catch (error: unknown) {
  if (error instanceof OtpRouterApiError && error.error.code === "incorrect_code") {
    const { challenge } = error.error;
    // The embedded snapshot is current; a locked challenge (failed/locked) accepts no more guesses.
    const locked = challenge.reason === "locked";
  } else {
    throw error;
  }
}
```

Challenge and operation refusals after access checks, such as `cooldown_active` or `challenge_unavailable`, embed the current `challenge` or `operation` snapshot. Use its action forecasts instead of re-reading status; `retryAt` comes from the refused action's `availableAt`.

`OtpRouterClientError` distinguishes configuration, invalid requests, invalid responses, transport failures, timeout, caller abort, and unexpected defects through `kind` and its `error` DTO. Raw bodies, credentials, and underlying network errors are not attached. A transport failure or timeout does not establish that a mutation failed on the server.

The default deadline is 30 seconds for each attempt's complete request/response. Set `timeoutMs` on the client or per request in positive integer milliseconds. Pass an `AbortSignal` to cancel; it bounds every attempt and backoff, and an already-aborted signal prevents the request. Cancellation does not undo server work. Base URLs may include a reverse-proxy path prefix; redirects are rejected. Supply `fetch` to use a custom transport.

For unit tests that stub the client or `fetch`, `@otp-router/client/testing` builds realistic DTOs: `challengeSnapshot()`, `deliverySnapshot()`, `verificationReceipt()`, `apiError(code)`, and `project()` (with its ETag). Each merges partial overrides into its defaults and throws if the result violates the wire contract; error codes that always embed a subject get a default snapshot, and `challenge` or `operation` overrides embed one for other refusals. `toResponse(body, options)` turns a fixture into a `Response` with the router's status for an error code, `Retry-After` from `retryAt`, and optional `etag` and `replayed` headers:

```ts
import { apiError, challengeSnapshot, toResponse } from "@otp-router/client/testing";

const challenge = challengeSnapshot({ state: "verified" });
const stubbed = createClient({
  baseUrl: "https://router.example",
  projectId: "demo",
  bearerToken: "test",
  fetch: async () => toResponse(challenge),
});
const locked = apiError("incorrect_code", { challenge: { state: "failed", reason: "locked" } });
const refusal = toResponse(locked); // 422 with the embedded snapshot
```

See the [client integration guide](https://github.com/IsroilovA/otp-router/blob/main/docs/client.md), [HTTP contract](https://github.com/IsroilovA/otp-router/blob/main/docs/api.md), and [history contract](https://github.com/IsroilovA/otp-router/blob/main/docs/history.md).

For administration, construct `createAdminClient({ baseUrl, bearerToken: administratorToken })`. Project creation requires `idempotencyKey`; subsequent settings, lifecycle, and grant changes also require `etag`, taken from a project read or mutation response. Retry lost responses with the same payload, key, and ETag. Administrator and backend credentials are separate. See the [runnable administration example](https://github.com/IsroilovA/otp-router/blob/main/examples/admin/run.ts).
