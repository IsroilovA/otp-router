import { assertCapabilities } from "../config/deployment.js";
import { SqlClient } from "effect/sql";
import { insertEvents, sequenceEvents, type SequencedEvent } from "../history/publication.js";
import { Effect, Result } from "effect";
import { transaction as databaseTransaction } from "../database/transaction.js";
import type { RuntimeConfiguration } from "../config/config.js";
import { DomainError } from "../errors.js";
import { publishStale } from "./publication.js";
import { CurrentWork, type Work } from "./work.js";

// Listing order is the sequence of the first public event of each operation and attempt.
const createdAt = (
  events: readonly SequencedEvent[],
  kind: SequencedEvent["kind"],
  subjectId: string,
) =>
  events.find(
    (event) => event.revision === 1 && event.kind === kind && event.subjectId === subjectId,
  )?.sequence ?? null;

// The only writer of operation and attempt state after insertion. The transaction holds every
// affected row lock, so the in-memory state is authoritative.
const writeOperations = (work: Work, events: readonly SequencedEvent[]) =>
  Effect.gen(function* () {
    const operations = [...work.operations.values()];
    const sql = yield* SqlClient.SqlClient;
    const attempts = operations.flatMap((locked) =>
      [...locked.attempts.values()]
        .filter((attempt) => locked.modifiedAttempts.has(attempt.id))
        .map((attempt) => ({
          ...attempt,
          creation_sequence: createdAt(events, "attempt.updated", attempt.id),
        })),
    );
    if (attempts.length > 0)
      yield* sql`UPDATE otp_router.delivery_attempts a SET
          revision = c.revision, public_snapshot = c.public_snapshot, evidence_count = c.evidence_count,
          creation_sequence = COALESCE(a.creation_sequence,c.creation_sequence),
          credential_version_id = c.credential_version_id, authorization_state = c.authorization_state,
          authorization_generation = c.authorization_generation, project_generation = c.project_generation,
          authorization_retry_at = c.authorization_retry_at, authorization_lease_until = c.authorization_lease_until,
          approved_at = c.approved_at, approval_expires_at = c.approval_expires_at, invocation = c.invocation,
          state = c.state, committed_at = c.committed_at, recovery_at = c.recovery_at, acceptance = c.acceptance,
          failure_category = c.failure_category, diagnostic_code = c.diagnostic_code
        FROM jsonb_to_recordset(${JSON.stringify(attempts)}::jsonb) AS c(id uuid,revision integer,public_snapshot jsonb,
          evidence_count integer,creation_sequence bigint,credential_version_id text,authorization_state text,
          authorization_generation integer,project_generation integer,authorization_retry_at timestamptz,
          authorization_lease_until timestamptz,approved_at timestamptz,approval_expires_at timestamptz,invocation text,
          state text,committed_at timestamptz,recovery_at timestamptz,acceptance text,failure_category text,diagnostic_code text)
        WHERE a.id = c.id`;
    const changed = operations
      .filter((locked) => locked.modified)
      .map(({ operation: { snapshot: _snapshot, ...operation } }) => ({
        ...operation,
        creation_sequence: createdAt(events, "delivery.updated", operation.id),
      }));
    if (changed.length > 0)
      yield* sql`UPDATE otp_router.delivery_operations o SET
          state = c.state, terminal_at = c.terminal_at, history_updated_at = c.history_updated_at,
          public_revision = c.public_revision, public_snapshot = c.public_snapshot,
          creation_sequence = COALESCE(o.creation_sequence,c.creation_sequence),
          processing_started = c.processing_started, routing_revision = c.routing_revision,
          automatic_stopped = c.automatic_stopped, recipient_invalid = c.recipient_invalid,
          current_attempt_id = c.current_attempt_id, next_user_send_at = c.next_user_send_at
        FROM jsonb_to_recordset(${JSON.stringify(changed)}::jsonb) AS c(id uuid,state text,terminal_at timestamptz,
          history_updated_at timestamptz,public_revision integer,public_snapshot jsonb,creation_sequence bigint,
          processing_started boolean,routing_revision integer,automatic_stopped boolean,recipient_invalid boolean,
          current_attempt_id uuid,next_user_send_at timestamptz)
        WHERE o.id = c.id`;
  });

export const deliveryTransaction = <A, E, R>(
  config: RuntimeConfiguration,
  body: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    if ((yield* CurrentWork) !== undefined) return yield* body;
    const work: Work = { operations: new Map(), events: [] };
    return yield* databaseTransaction(
      Effect.gen(function* () {
        yield* assertCapabilities(config).pipe(
          Effect.mapError(() => new DomainError({ code: "temporarily_unavailable" })),
        );
        const result = yield* body;
        yield* publishStale(config, work);
        // Sequencing takes the stream locks, after every subject lock.
        const events = yield* sequenceEvents(work.events);
        yield* writeOperations(work, events);
        yield* insertEvents(events, config.settings.webhook !== undefined);
        return result;
      }).pipe(Effect.provideService(CurrentWork, work)),
    );
  });
// Logical expiry and expected domain rejections commit together. Infrastructure
// failures, defects and interruption still roll back the entire transition/event.
export const domainTransaction = <A, E, R>(
  config: RuntimeConfiguration,
  body: Effect.Effect<A, E, R>,
) =>
  deliveryTransaction(
    config,
    body.pipe(
      Effect.map((value) => Result.succeed(value)),
      Effect.catch((error) =>
        error instanceof DomainError && error.code !== "request_in_progress"
          ? Effect.succeed(Result.fail<E>(error))
          : Effect.fail(error),
      ),
    ),
  ).pipe(Effect.flatMap(Effect.fromResult));
