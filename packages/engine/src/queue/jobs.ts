import { Effect } from "effect";
import { Queue } from "./client.js";
import { notificationQueue, type DeliveryJob } from "./contracts.js";

export const enqueueDelivery = (job: DeliveryJob, time?: Date) =>
  Effect.flatMap(Queue, (queue) => queue.enqueueDelivery(job, time));
export const enqueueNotification = (eventId: string, time: Date) =>
  enqueueNotifications([eventId], time);
export const enqueueNotifications = (eventIds: ReadonlyArray<string>, time: Date) =>
  Effect.flatMap(Queue, (queue) =>
    queue.enqueueAll(
      notificationQueue,
      eventIds.map((eventId) => ({ data: { eventId }, startAfter: time, singletonKey: eventId })),
    ),
  );
export const enqueueExpiry = (operationId: string, time: Date) =>
  Effect.flatMap(Queue, (queue) => queue.enqueueExpiry(operationId, time));
export const initializeQueues = Effect.flatMap(Queue, (queue) => queue.initialize);
