import { randomUUID } from "node:crypto";
import { Context, Effect } from "effect";
import { canonical } from "../crypto.js";
import type { PendingEvent } from "../history/publication.js";
import type { RouteFacts } from "../runtime/route.js";
import type { AttemptSnapshot } from "./history-contracts.js";
import type { Attempt, Operation } from "./records.js";
import type { Outcome } from "./decision.js";

type OperationChange = Partial<
  Pick<
    Operation,
    | "state"
    | "terminal_at"
    | "history_updated_at"
    | "public_revision"
    | "public_snapshot"
    | "processing_started"
    | "routing_revision"
    | "automatic_stopped"
    | "recipient_invalid"
    | "current_attempt_id"
    | "next_user_send_at"
  >
>;
type AttemptChange = Partial<
  Pick<
    Attempt,
    | "credential_version_id"
    | "authorization_state"
    | "authorization_generation"
    | "project_generation"
    | "authorization_retry_at"
    | "authorization_lease_until"
    | "approved_at"
    | "approval_expires_at"
    | "invocation"
    | "state"
    | "committed_at"
    | "recovery_at"
    | "acceptance"
    | "failure_category"
    | "diagnostic_code"
  >
>;

/**
 * One operation whose row lock this transaction holds. Its current state lives here until the
 * transaction writes it once, together with its snapshots and events, immediately before commit.
 * Change it only through the functions below.
 */
export interface LockedOperation {
  operation: Operation;
  readonly attempts: Map<string, Attempt>;
  // Read after the row lock, so time spent waiting consumes the operation's lifetime.
  readonly time: Date;
  // Monotonic clock just before that read, to measure what later local delay consumes.
  readonly readAt: number;
  route: RouteFacts | undefined;
  // The public snapshot may be out of date.
  stale: boolean;
  modified: boolean;
  readonly modifiedAttempts: Set<string>;
  readonly events: Array<PendingEvent>;
}
export interface Work {
  readonly operations: Map<string, LockedOperation>;
  readonly events: Array<PendingEvent>;
}
// Fresh for each outer delivery transaction. Nested transactions join it, so one commit
// publishes only the resulting snapshot for each operation.
export const CurrentWork = Context.Reference<Work | undefined>("otp-router/DeliveryWork", {
  defaultValue: () => undefined,
});
export const requireWork = Effect.flatMap(CurrentWork, (work) =>
  work === undefined
    ? Effect.die(new Error("Delivery operation used outside its transaction"))
    : Effect.succeed(work),
);
export const register = (
  work: Work,
  operation: Operation,
  facts: {
    readonly attempts: readonly Attempt[];
    readonly time: Date;
    readonly readAt: number;
    readonly route?: RouteFacts;
  },
): LockedOperation => {
  const locked: LockedOperation = {
    operation,
    attempts: new Map(facts.attempts.map((attempt) => [attempt.id, attempt])),
    time: facts.time,
    readAt: facts.readAt,
    route: facts.route,
    stale: false,
    modified: false,
    modifiedAttempts: new Set(),
    events: work.events,
  };
  work.operations.set(operation.id, locked);
  return locked;
};

export const sendCount = (locked: LockedOperation) =>
  [...locked.attempts.values()].filter((attempt) => attempt.committed_at !== null).length;
export const routeStep = (locked: LockedOperation, attempt: Attempt) => {
  const step = locked.operation.snapshot.providers[attempt.route_position];
  if (step === undefined) throw new Error("Invalid persisted route position");
  return step;
};
/** The last moment a send can start and still leave its timeout and minimum delivery window. */
export const dispatchDeadline = (locked: LockedOperation, attempt: Attempt) => {
  const step = routeStep(locked, attempt);
  return new Date(
    locked.operation.expires_at.getTime() - step.sendTimeoutMs - step.minDeliveryWindowMs,
  );
};
export const requireAttempt = (locked: LockedOperation, id: string) => {
  const attempt = locked.attempts.get(id);
  return attempt === undefined
    ? Effect.die(new Error("Attempt does not belong to the locked operation"))
    : Effect.succeed(attempt);
};

export const updateOperation = (locked: LockedOperation, change: OperationChange) => {
  locked.operation = { ...locked.operation, ...change };
  locked.modified = true;
};
/** Private lease bookkeeping: callers outside the engine cannot observe these fields. */
export const updateAttempt = (
  locked: LockedOperation,
  attempt: Attempt,
  change: AttemptChange,
): Attempt => {
  const next = { ...(locked.attempts.get(attempt.id) ?? attempt), ...change };
  locked.attempts.set(next.id, next);
  locked.modifiedAttempts.add(next.id);
  return next;
};

const attemptSnapshot = (
  locked: LockedOperation,
  attempt: Attempt,
): typeof AttemptSnapshot.Type => {
  const { operation, time } = locked;
  const step = routeStep(locked, attempt);
  return {
    attemptId: attempt.id,
    operationId: operation.id,
    projectId: operation.project_id,
    ...(operation.integration_reference === null
      ? {}
      : { integrationReference: operation.integration_reference }),
    revision: attempt.revision + 1,
    routingRevision: attempt.routing_revision,
    providerInstanceId: step.providerInstanceId,
    channel: step.channel,
    reason: attempt.reason,
    createdAt: attempt.created_at.toISOString(),
    dispatchDeadline: dispatchDeadline(locked, attempt).toISOString(),
    dispatchCommittedAt: attempt.committed_at?.toISOString() ?? null,
    observedAt: time.toISOString(),
    state: attempt.state,
    acceptance: attempt.acceptance,
    failureCategory: attempt.failure_category,
    diagnosticCode: attempt.diagnostic_code,
    invocation: attempt.invocation,
    authorization: {
      state: attempt.authorization_state,
      approvedAt: attempt.approved_at?.toISOString() ?? null,
      validUntil: attempt.approval_expires_at?.toISOString() ?? null,
    },
  };
};
const comparable = ({
  revision: _revision,
  observedAt: _time,
  ...value
}: typeof AttemptSnapshot.Type) => canonical(value);
const recordAttemptEvent = (
  locked: LockedOperation,
  attempt: Attempt,
  event: Pick<PendingEvent, "kind" | "revision" | "body"> & { readonly id: string },
) => {
  locked.events.push({
    ...event,
    projectId: locked.operation.project_id,
    operationId: locked.operation.id,
    subjectId: attempt.id,
    occurredAt: locked.time,
  });
  updateOperation(locked, { history_updated_at: locked.time });
};
/**
 * Change publicly observable attempt facts. Each change that callers could observe is its own
 * event, even when a later step of the same transaction changes the attempt again.
 */
export const transitionAttempt = (
  locked: LockedOperation,
  attempt: Attempt,
  change: AttemptChange = {},
): Attempt => {
  const next = updateAttempt(locked, attempt, change);
  const snapshot = attemptSnapshot(locked, next);
  if (next.public_snapshot !== null && comparable(next.public_snapshot) === comparable(snapshot))
    return next;
  const published = { ...next, revision: snapshot.revision, public_snapshot: snapshot };
  locked.attempts.set(next.id, published);
  const id = randomUUID();
  recordAttemptEvent(locked, published, {
    id,
    kind: "attempt.updated",
    revision: snapshot.revision,
    body: {
      eventId: id,
      type: "attempt.updated",
      projectId: snapshot.projectId,
      occurredAt: locked.time.toISOString(),
      attempt: snapshot,
    },
  });
  return published;
};
export const suppressPendingAttempts = (locked: LockedOperation, reason?: "fallback") => {
  for (const attempt of locked.attempts.values())
    if (attempt.state === "pending" && (reason === undefined || attempt.reason === reason))
      transitionAttempt(locked, attempt, { invocation: "not_invoked", state: "suppressed" });
};
/** Keep every piece of provider evidence, including repeats that change no state. */
export const appendEvidence = (
  locked: LockedOperation,
  attempt: Attempt,
  outcome: Outcome,
): Attempt => {
  const { operation, time } = locked;
  const next = { ...attempt, evidence_count: attempt.evidence_count + 1 };
  locked.attempts.set(next.id, next);
  locked.modifiedAttempts.add(next.id);
  const id = randomUUID();
  recordAttemptEvent(locked, next, {
    id,
    kind: "attempt.evidence",
    revision: next.evidence_count,
    body: {
      eventId: id,
      projectId: operation.project_id,
      type: "attempt.evidence",
      operationId: operation.id,
      ...(operation.integration_reference === null
        ? {}
        : { integrationReference: operation.integration_reference }),
      attemptId: attempt.id,
      occurredAt: time.toISOString(),
      evidence: {
        state: outcome.state,
        acceptance: outcome.acceptance,
        diagnosticCode: outcome.diagnosticCode ?? null,
        providerEventTime: outcome.providerEventTime ?? null,
      },
    },
  });
  return next;
};
