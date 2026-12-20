# Engine

## Boundaries

- `challenges/` owns generation, binding, guesses, and verification. `delivery/` owns routing, attempts, quotas, and callbacks; it must not depend on managed verification.
- `requests/` owns request decoding, idempotent replay, and refusals that embed a snapshot, shared by `challenges/` and `delivery/`. Neither keeps its own variant.
- `history/` owns reconciliation reads, public event publication, and event retention. `notifications/` owns outbound webhook scheduling, sending, and retries. Publication schedules notifications inside the domain transaction. Features must not import workers or application startup.
- `providers/` owns contracts and adapters. Normalize external outcomes; never choose fallback providers or verify challenges.
- `queue/` owns pg-boss and must not import feature orchestration. `database/` owns connections, migrations, and transactions. `worker/` processes durable jobs.
- `config/` validates supplied settings; never read environment variables, process arguments, API keys, or listener settings. Importing the engine must not start resources.

## Persistence

- Use parameterized Effect SQL and schema-validated query results. Type annotations do not validate database rows.
- Application updates and deletes require explicit predicates. Explain and review intentional whole-table operations; lint does not inspect SQL strings.
- Load an operation once per transaction through its lock, change that in-memory state, and let the delivery transaction write it before commit. Never update operation or attempt rows elsewhere.
- Commit domain changes, replay receipts, events, and queued work in the same transaction.
- Never hold a database transaction across provider, selector, or authorization network calls. Preserve the [transaction guarantees](../../docs/data-model.md).

## Delivery and security

- Preserve [routing](../../docs/routing.md) and [security](../../docs/security.md) contracts when changing dispatch, verification, recovery, or callbacks.
