import { Effect, Schema } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { dispatch } from "../delivery/dispatch.js";
import { deliveryStatus } from "../delivery/service.js";
import { cleanup } from "../maintenance.js";
import { notifyEvent, recoverNotifications } from "../notifications/send.js";
import {
  cleanupQueue,
  DeliveryJob,
  deliveryQueue,
  ExpiryJob,
  expiryQueue,
  NotificationJob,
  notificationQueue,
  type ClaimedJob,
} from "../queue/contracts.js";
import { observeJob } from "./diagnostics.js";

export const maintain = (config: RuntimeConfiguration) =>
  cleanup(config).pipe(Effect.andThen(recoverNotifications));

// One handler per queue, shared by background workers and synchronous draining.
export const jobHandlers = (config: RuntimeConfiguration) => ({
  [deliveryQueue]: (job: ClaimedJob) =>
    Schema.decodeUnknownEffect(DeliveryJob)(job.data, { onExcessProperty: "error" }).pipe(
      Effect.flatMap((payload) => dispatch(config, payload)),
      (effect) => observeJob(effect, { queue: deliveryQueue, jobId: job.id }),
    ),
  [cleanupQueue]: (job: ClaimedJob) =>
    observeJob(maintain(config), { queue: cleanupQueue, jobId: job.id }),
  [notificationQueue]: (job: ClaimedJob) =>
    Schema.decodeUnknownEffect(NotificationJob)(job.data).pipe(
      Effect.flatMap(({ eventId }) => notifyEvent(config, eventId)),
      (effect) => observeJob(effect, { queue: notificationQueue, jobId: job.id }),
    ),
  [expiryQueue]: (job: ClaimedJob) =>
    Schema.decodeUnknownEffect(ExpiryJob)(job.data).pipe(
      Effect.flatMap(({ operationId }) => deliveryStatus(config, operationId)),
      Effect.asVoid,
      (effect) => observeJob(effect, { queue: expiryQueue, jobId: job.id }),
    ),
});
