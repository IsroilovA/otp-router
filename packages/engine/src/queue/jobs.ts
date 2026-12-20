import { Effect } from "effect";
import { Queue } from "./client.js";
import { deliveryQueue, expiryQueue, notificationQueue, type DeliveryJob } from "./contracts.js";

export const enqueueDeliveries = (jobs: readonly DeliveryJob[]) =>
  Effect.flatMap(Queue, (queue) =>
    queue.enqueue(
      deliveryQueue,
      jobs.map((data) => ({ data })),
    ),
  );
export const enqueueDelivery = (job: DeliveryJob, time?: Date) =>
  Effect.flatMap(Queue, (queue) =>
    queue.enqueue(deliveryQueue, [
      { data: job, ...(time === undefined ? {} : { startAfter: time }) },
    ]),
  );
/** Each notification becomes due at its event's time. */
export const enqueueNotifications = (
  events: ReadonlyArray<{ readonly id: string; readonly occurredAt: Date }>,
) =>
  Effect.flatMap(Queue, (queue) =>
    queue.enqueue(
      notificationQueue,
      events.map(({ id, occurredAt }) => ({
        data: { eventId: id },
        startAfter: occurredAt,
        singletonKey: id,
      })),
    ),
  );
export const enqueueNotification = (eventId: string, time: Date) =>
  enqueueNotifications([{ id: eventId, occurredAt: time }]);
export const enqueueExpiry = (operationId: string, time: Date) =>
  Effect.flatMap(Queue, (queue) =>
    queue.enqueue(expiryQueue, [
      { data: { operationId }, startAfter: time, singletonKey: operationId },
    ]),
  );
