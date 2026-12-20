import { SqlClient } from "effect/sql";
import { Effect, Layer } from "effect";
import { RouterConfig } from "../config/runtime.js";
import { DeliveryOwner } from "../delivery/owner.js";
import { publish } from "./publication.js";
export const DeliveryOwnerLive = Layer.effect(
  DeliveryOwner,
  Effect.gen(function* () {
    const config = yield* RouterConfig;
    return {
      synchronize: ({ operation }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          // A challenge that already reached its own final state keeps it.
          yield* sql`WITH ended AS (UPDATE otp_router.challenges
              SET verification_state = CASE WHEN verification_state = 'active' THEN ${operation.state === "expired" ? "expired" : "cancelled"} ELSE verification_state END
              WHERE operation_id = ${operation.id} RETURNING id)
            DELETE FROM otp_router.challenge_secrets WHERE challenge_id IN (SELECT id FROM ended)`;
        }),
      publish: (locked, delivery) => publish(config, locked, delivery).pipe(Effect.asVoid),
    };
  }),
);
