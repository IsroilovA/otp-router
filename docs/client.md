# TypeScript client

Use `@otp-router/client` from a trusted Node.js backend. Check the [release notes](releases.md) for supported client and server pairings before upgrading.

The [package README](../packages/client/README.md) covers installation, configuration, errors, timeouts, and the `@otp-router/client/testing` fixture builders; exported declarations define signatures and DTO fields. The [runnable example](../examples/client/README.md) exercises both capabilities with fake providers.

For your own tests, [`@otp-router/testing`](../packages/testing/README.md) runs the real router in-process and supplies a `fetch` for both clients, with controls for time, provider outcomes, and lost responses.

Creation and preparation DTOs support the optional [integration reference](api.md#integration-correlation). Keep its original presence and value when retrying; response and history DTOs expose it when supplied.

Follow the [HTTP idempotency contract](api.md#idempotency) and [project isolation rules](projects.md). The opt-in `retry` option implements its bounded same-key retry for ambiguous failures only; see the package README for the retryable outcomes. Timeouts and cancellation do not undo durable server work. Use [history cursors](history.md) to reconcile retained evidence; the client does not poll or maintain projections.

Use `createAdminClient()` with an administrator Bearer token for project provisioning, settings, lifecycle, grants, and audit. Project reads return `result.etag`; pass it as `etag` on subsequent project mutations. Backend clients select one project; administrator clients select targets per operation. See the [administration example](../examples/admin/run.ts).

The administrator client also exposes runtime commands, resource reads/listing, assignments, and audit. Persist each command with its idempotency key and original expected revision, especially for credential rotation. Secret values are write-only; returned resources and receipts contain version metadata. See the [provisioning example](../examples/admin/run.ts).
