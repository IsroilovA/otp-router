import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { enqueueNotifications } from "../queue/jobs.js";
// Events, notifications and queue jobs commit in the same transaction.
export const scheduleNotifications = (
  events: ReadonlyArray<{ readonly id: string; readonly occurredAt: Date }>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const records = events.map(({ id, occurredAt }) => ({
      event_id: id,
      next_attempt_at: occurredAt.toISOString(),
    }));
    yield* sql`INSERT INTO otp_router.notifications(event_id,next_attempt_at)
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(records)}::jsonb) AS n(event_id uuid,next_attempt_at timestamptz)`;
    yield* enqueueNotifications(events);
  });
