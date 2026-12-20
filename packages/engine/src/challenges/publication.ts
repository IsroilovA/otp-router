import { randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import type { ChallengeEvent, Snapshot } from "./contracts.js";
import { canonical } from "../crypto.js";
import { loadBlocks, quotaRetryAt, recipientGuessLimits } from "../delivery/quotas.js";
import { publishOperation } from "../delivery/publication.js";
import type { Snapshot as DeliverySnapshot } from "../delivery/contracts.js";
import type { LockedOperation } from "../delivery/work.js";
import { atServerTime, buildSnapshot } from "./snapshot.js";
import type { Challenge } from "./records.js";
import { findOwned } from "./store.js";

const comparable = (snapshot: Snapshot) => {
  const { revision: _revision, ...value } = atServerTime(snapshot, "");
  return canonical(value);
};
export const publish = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  delivery: DeliverySnapshot,
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const challenge = yield* findOwned(operation.id);
    const limits =
      challenge.verification_state === "active"
        ? recipientGuessLimits(config.settings, operation.recipient_token)
        : [];
    const next = buildSnapshot(challenge, operation, {
      delivery,
      time,
      guessRetryAt: quotaRetryAt(yield* loadBlocks(limits, time), limits),
    });
    const previous = challenge.public_snapshot;
    if (previous !== null && comparable(previous) === comparable(next)) return previous;
    const sql = yield* PgClient.PgClient;
    const body: Omit<ChallengeEvent, "sequence"> = {
      projectId: operation.project_id,
      eventId: randomUUID(),
      type: "challenge.updated",
      occurredAt: time.toISOString(),
      challenge: next,
    };
    yield* sql`UPDATE otp_router.challenges SET public_revision = ${next.revision}, public_snapshot = ${sql.json(next)} WHERE id = ${challenge.id}`;
    locked.events.push({
      id: body.eventId,
      projectId: operation.project_id,
      operationId: operation.id,
      subjectId: challenge.id,
      kind: body.type,
      revision: next.revision,
      occurredAt: time,
      body,
    });
    return next;
  });
/** The committed-to-be snapshot: the stored one unless this transaction changed something it shows. */
export const snapshot = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  stored: Challenge["public_snapshot"] = null,
) =>
  Effect.gen(function* () {
    const current =
      locked.stale || stored === null
        ? yield* publish(config, locked, yield* publishOperation(config, locked))
        : stored;
    return atServerTime(current, locked.time.toISOString());
  });
