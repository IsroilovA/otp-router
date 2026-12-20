import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { rows } from "../database/query.js";
import { transaction } from "../database/transaction.js";

// Returns the number of selected events, so a full batch tells the caller to continue.
export const cleanupEvents = (time: Date, retentionDays: number) =>
  transaction(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cutoff = new Date(time.getTime() - retentionDays * 86400000);
      const candidates = yield* rows(
        Schema.Struct({ id: Schema.String, project_id: Schema.String }),
        sql`
    SELECT e.id,e.project_id FROM otp_router.events e LEFT JOIN otp_router.notifications n ON n.event_id = e.id
    WHERE e.occurred_at < ${cutoff}
      AND NOT EXISTS (SELECT 1 FROM otp_router.delivery_operations o WHERE o.id = e.operation_id)
      AND (n.event_id IS NULL OR (n.state = 'delivered' AND n.delivered_at < ${cutoff}))
    ORDER BY e.project_id,e.stream_sequence LIMIT 1000`,
      );
      if (candidates.length === 0) return 0;
      const projects = [...new Set(candidates.map((event) => event.project_id))];
      // This transaction never acquires domain locks after taking stream locks. Lock in the same
      // database order as event publication, in a statement before the one that reads the floors.
      yield* sql`SELECT project_id FROM otp_router.project_streams WHERE ${sql.in("project_id", projects)} ORDER BY project_id FOR UPDATE`;
      yield* sql`
    WITH deleted AS (
      DELETE FROM otp_router.events WHERE ${sql.in(
        "id",
        candidates.map((event) => event.id),
      )} RETURNING project_id,stream_sequence
    ), floors AS (SELECT project_id,max(stream_sequence) AS floor FROM deleted GROUP BY project_id)
    UPDATE otp_router.project_streams s SET floor = GREATEST(s.floor,f.floor) FROM floors f WHERE s.project_id = f.project_id`;
      return candidates.length;
    }),
  );
