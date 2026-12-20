import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { AttemptEvent, EvidenceEvent } from "../delivery/history-contracts.js";
import type { ChallengeEvent } from "../challenges/contracts.js";
import type { DeliveryEvent } from "../delivery/contracts.js";
import { rows } from "../database/query.js";
import { scheduleNotifications } from "../notifications/schedule.js";

type Unsequenced =
  | Omit<ChallengeEvent, "sequence">
  | Omit<DeliveryEvent, "sequence">
  | Omit<typeof AttemptEvent.Type, "sequence">
  | Omit<typeof EvidenceEvent.Type, "sequence">;
export interface PendingEvent {
  readonly id: string;
  readonly projectId: string;
  readonly operationId: string;
  readonly subjectId: string;
  readonly kind: Unsequenced["type"];
  readonly revision: number;
  readonly occurredAt: Date;
  readonly body: Unsequenced;
}
export type SequencedEvent = PendingEvent & { readonly sequence: string };

// Reserve one contiguous range per project, in project order. This is the last lock a domain
// transaction takes: no operation lock may follow it. Counters roll back with their events, so
// commit order cannot leave gaps.
export const sequenceEvents = (events: readonly PendingEvent[]) =>
  Effect.gen(function* () {
    if (events.length === 0) return [];
    const counts = new Map<string, number>();
    for (const { projectId } of events) counts.set(projectId, (counts.get(projectId) ?? 0) + 1);
    const sql = yield* SqlClient.SqlClient;
    const heads = yield* rows(
      Schema.Struct({ project_id: Schema.String, head: Schema.String }),
      sql`INSERT INTO otp_router.project_streams(project_id,head)
        SELECT key,value::bigint FROM jsonb_each_text(${JSON.stringify(Object.fromEntries(counts))}::jsonb) ORDER BY key
        ON CONFLICT (project_id) DO UPDATE SET head = project_streams.head + EXCLUDED.head RETURNING project_id,head::text`,
    );
    const next = new Map(
      heads.map(({ project_id, head }) => [
        project_id,
        BigInt(head) - BigInt(counts.get(project_id) ?? 0),
      ]),
    );
    return events.map((event): SequencedEvent => {
      const sequence = (next.get(event.projectId) ?? 0n) + 1n;
      next.set(event.projectId, sequence);
      return { ...event, sequence: sequence.toString() };
    });
  });
export const insertEvents = (events: readonly SequencedEvent[], notify: boolean) =>
  Effect.gen(function* () {
    if (events.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    const records = events.map((event) => ({
      id: event.id,
      project_id: event.projectId,
      operation_id: event.operationId,
      subject_id: event.subjectId,
      kind: event.kind,
      revision: event.revision,
      stream_sequence: event.sequence,
      occurred_at: event.occurredAt.toISOString(),
      body: JSON.stringify({ ...event.body, sequence: event.sequence }),
    }));
    yield* sql`INSERT INTO otp_router.events(id,project_id,operation_id,subject_id,kind,revision,stream_sequence,occurred_at,body)
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb)
        AS e(id uuid,project_id text,operation_id uuid,subject_id uuid,kind text,revision integer,stream_sequence bigint,occurred_at timestamptz,body text)`;
    if (notify) yield* scheduleNotifications(events);
  });
