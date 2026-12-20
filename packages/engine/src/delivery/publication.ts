import { DeliveryOwner } from "./owner.js";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import type { DeliveryEvent, Snapshot } from "./contracts.js";
import { canonical } from "../crypto.js";
import { loadSendFacts } from "./eligibility.js";
import { routeFacts } from "./read.js";
import { atServerTime, buildSnapshot } from "./snapshot.js";
import { updateOperation, type LockedOperation, type Work } from "./work.js";

const comparable = (snapshot: Snapshot) => {
  const { revision: _revision, ...value } = atServerTime(snapshot, "");
  return canonical(value);
};
// An owning challenge embeds this snapshot: its caller publishes the challenge afterwards.
export const publishOperation = (config: RuntimeConfiguration, locked: LockedOperation) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    const previous = operation.public_snapshot;
    if (
      previous !== null &&
      (!locked.stale || previous.state === "closed" || previous.state === "expired")
    ) {
      locked.stale = false;
      return previous;
    }
    const route = yield* routeFacts(locked);
    // Only an active operation forecasts sends; every other state denies them outright.
    const facts =
      operation.state === "active"
        ? yield* loadSendFacts(config.settings, operation.recipient_token, { route, time })
        : { route, time, blocks: [], common: [] };
    const next = buildSnapshot(locked, facts);
    locked.stale = false;
    if (previous !== null && comparable(previous) === comparable(next)) return previous;
    const body: Omit<DeliveryEvent, "sequence"> = {
      projectId: operation.project_id,
      eventId: randomUUID(),
      type: "delivery.updated",
      occurredAt: time.toISOString(),
      delivery: next,
    };
    updateOperation(locked, { public_revision: next.revision, public_snapshot: next });
    locked.events.push({
      id: body.eventId,
      projectId: operation.project_id,
      operationId: operation.id,
      subjectId: operation.id,
      kind: body.type,
      revision: next.revision,
      occurredAt: time,
      body,
    });
    return next;
  });
const refresh = (config: RuntimeConfiguration, locked: LockedOperation) =>
  Effect.gen(function* () {
    const { stale } = locked;
    const delivery = yield* publishOperation(config, locked);
    if (stale && locked.operation.owner === "challenge")
      yield* (yield* DeliveryOwner).publish(locked, delivery);
    return delivery;
  });
export const publishStale = (config: RuntimeConfiguration, work: Work) =>
  Effect.gen(function* () {
    for (const locked of work.operations.values()) if (locked.stale) yield* refresh(config, locked);
  });
// Publish before saving the mutation receipt, so the receipt embeds the committed snapshot.
export const snapshot = (config: RuntimeConfiguration, locked: LockedOperation) =>
  refresh(config, locked).pipe(
    Effect.map((current) => atServerTime(current, locked.time.toISOString())),
  );
