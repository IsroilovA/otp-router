import { recoverAuthorizations } from "../delivery/authorization.js";
import { Effect, Schema } from "effect";
import { RouterConfig } from "../config/runtime.js";
import { recoverDispatches } from "../delivery/recovery.js";
import { recoverNotifications } from "../notifications/send.js";
import { Queue } from "../queue/client.js";
import { cleanupQueue, deliveryQueue, expiryQueue, notificationQueue } from "../queue/contracts.js";
import { jobHandlers, maintain } from "./handlers.js";

export const WorkerSettings = Schema.Struct({
  concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 })),
  shutdownGraceMs: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 120000 })),
});
export const startWorkers = (options: typeof WorkerSettings.Type) =>
  Effect.gen(function* () {
    const settings = yield* Schema.decodeUnknownEffect(WorkerSettings)(options);
    const queue = yield* Queue;
    const config = yield* RouterConfig;
    const handlers = jobHandlers(config);
    const consumers = yield* queue.openConsumers(settings.shutdownGraceMs);
    yield* consumers.register(
      { queue: deliveryQueue, concurrency: settings.concurrency, pollingIntervalSeconds: 0.5 },
      handlers[deliveryQueue],
    );
    yield* consumers.register(
      { queue: cleanupQueue, concurrency: 1, pollingIntervalSeconds: 1 },
      handlers[cleanupQueue],
    );
    yield* recoverDispatches(config);
    yield* recoverAuthorizations(config);
    yield* recoverNotifications;
    yield* consumers.register(
      { queue: notificationQueue, concurrency: settings.concurrency, pollingIntervalSeconds: 0.5 },
      handlers[notificationQueue],
    );
    yield* consumers.register(
      { queue: expiryQueue, concurrency: 1, pollingIntervalSeconds: 0.5 },
      handlers[expiryQueue],
    );
    yield* consumers.scheduleCleanup;
    yield* consumers.ready;
    return {
      isRunning: consumers.isRunning,
      interrupt: consumers.interrupt,
      stopClaims: consumers.stopClaims,
    };
  });

// Runs due jobs on the calling fiber until none remain, for embeddings without background workers.
// Each job completes, or fails into pg-boss retry so its retry delay applies; a job scheduled for
// later, including a retry, waits for a later drain. `maintenance` runs the scheduled cleanup once
// first, in place of the cron job, so recovered work is drained in the same call.
export const drainJobs = (options: { readonly maintenance?: boolean } = {}) =>
  Effect.gen(function* () {
    const queue = yield* Queue;
    const config = yield* RouterConfig;
    const handlers = jobHandlers(config);
    if (options.maintenance === true) yield* maintain(config);
    const total = { processed: 0, failed: 0 };
    for (;;) {
      const passes = [
        yield* queue.runDue(deliveryQueue, handlers[deliveryQueue]),
        yield* queue.runDue(notificationQueue, handlers[notificationQueue]),
        yield* queue.runDue(expiryQueue, handlers[expiryQueue]),
        yield* queue.runDue(cleanupQueue, handlers[cleanupQueue]),
      ];
      // Handlers enqueue work on other queues, so repeat until a whole pass finds nothing due.
      if (passes.every((pass) => pass.processed === 0)) return total;
      for (const pass of passes) {
        total.processed += pass.processed;
        total.failed += pass.failed;
      }
    }
  });
