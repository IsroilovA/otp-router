# OTP Router testing

An in-memory [OTP Router](https://github.com/IsroilovA/otp-router) for your backend's tests. It runs the real router engine and HTTP API in-process on [PGlite](https://pglite.dev), so idempotency replay, ETags, guess limits and locks, purpose/context binding, expiry, cooldowns, quotas and routing behave as in a deployment. No Docker, ports or network access. Requires Node.js 26.14.0 or newer. ESM only.

```sh
npm install --save-dev --save-exact @otp-router/testing@0.1.0 @otp-router/client@0.5.0
```

Each version embeds one router build. Use the `@otp-router/client` version that the [release notes](https://github.com/IsroilovA/otp-router/blob/main/docs/releases.md) pair with it.

```ts
import { createClient } from "@otp-router/client";
import { createTestRouter } from "@otp-router/testing";

await using router = await createTestRouter();
const client = createClient({
  baseUrl: router.baseUrl,
  projectId: router.projectId,
  bearerToken: router.backendToken,
  fetch: router.fetch,
});
const input = {
  recipient: { type: "phone" as const, phoneNumber: "+998901234567" },
  purpose: "login",
  contextId: "session-1",
  policyId: "login",
};
const created = await client.createChallenge(input, { idempotencyKey: "create-1" });
await router.settle(); // runs the provider send
const code = await router.codes.latest(created.data.challengeId);
await client.verifyChallenge(
  created.data.challengeId,
  { purpose: "login", contextId: "session-1", code },
  { idempotencyKey: "verify-1" },
);
```

Use `createAdminClient({ baseUrl: router.baseUrl, bearerToken: router.adminToken, fetch: router.fetch })` for administration. Exported declarations document every option.

## Seed data

By default the router has one active project `demo`, a `login` policy for purpose `login`, and two test-provider instances, `primary` then `secondary`, with confirmed-failure fallback. Pass `seed` to declare projects, policies, provider instances and assignments, and `settings` for deployment limits such as `recipientGuessLimit15m`. Omitted fields keep the defaults:

```ts
const router = await createTestRouter({
  seed: {
    providers: ["sms", "backup"],
    policies: { login: { maxSends: 2, fallback: "disabled", managed: { maxIncorrectGuesses: 3 } } },
    projects: { shop: { sendLimit15m: 5 } },
  },
  settings: { recipientGuessLimit15m: null },
});
```

The seed is applied through the administration API, so invalid values fail as they would in a deployment. Each distinct seed and settings pair is installed once per process; later routers start from a copy of that database in about 0.1 seconds.

## Controls

- `settle()` runs due jobs, such as sends and expiry, until none remain. Nothing runs in the background. `settle({ maintenance: true })` also runs scheduled cleanup first.
- `now()` and `advance(ms)` read and move router time. Database deadlines, cooldowns, quota windows, `Retry-After` and job due times all follow it. Use `router.now()`, not the system clock, when building or asserting time values.
- `provider.next(outcome)` queues the result of the next provider send: `accepted` (the default), `failed` (a confirmed rejection, eligible for fallback), `uncertain` (no automatic retry or fallback), `throttled` (restricts that instance for 60 seconds) or `invalid_recipient` (stops delivery for the challenge).
- `codes.latest(id)` returns the code the test provider received for a challenge or delivery operation. Accepted and uncertain sends deliver; rejected sends do not.
- `faults.next({ kind, when })` breaks the next `fetch`. `transport` throws like a dropped connection; `timeout` waits until the caller's signal aborts, such as the client's `timeoutMs`. `before` never reaches the router; `after` commits the request and loses the response, so a same-key retry replays it.
- `requests` lists every `fetch` call with its method, path, idempotency key, router status, replay flag and fault.
- `close()` releases the router. `await using` closes it automatically.

## Real and simulated

Real: the engine, HTTP API, authentication, validation, persistence on PostgreSQL 19 (PGlite), pg-boss jobs, routing, quotas and idempotency.

Simulated: provider delivery (a test adapter implementing the public provider contract), time, network faults, and job scheduling, which runs only in `settle()`.

## Limitations

- PGlite has one database session. Requests are serialized at transaction boundaries, so tests cannot reproduce lock contention or races between concurrent requests.
- There are no provider callbacks, outbound webhooks, send authorizer, selectors or real provider adapters.
- Recipient admission allows one new challenge per recipient every 30 seconds. Use distinct phone numbers or `advance(30_000)` between creations.
- Fixed credentials and keys are for tests only.
