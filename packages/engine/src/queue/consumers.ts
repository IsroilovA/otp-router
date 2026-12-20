import { Effect } from "effect";
import type { PgBoss } from "pg-boss";
import {
  cleanupQueue,
  deliveryQueue,
  expiryQueue,
  notificationQueue,
  QueueOperationError,
  type JobHandler,
  type QueueName,
} from "./contracts.js";

type Registration = {
  readonly queue: QueueName;
  readonly concurrency: number;
};

export const makeConsumers = (boss: PgBoss, shutdownGraceMs: number) =>
  Effect.gen(function* () {
    const shutdown = new AbortController();
    const running = new Set<Promise<void>>();
    let healthy = false;
    let closing = false;
    const stopped = () => {
      healthy = false;
      closing = true;
    };
    const interrupt = () => shutdown.abort();
    const stopClaims = Effect.tryPromise({
      try: async () => {
        stopped();
        const results = await Promise.allSettled(
          [deliveryQueue, cleanupQueue, notificationQueue, expiryQueue].map((queue) =>
            boss.offWork(queue, { wait: false }),
          ),
        );
        if (results.some((result) => result.status === "rejected")) throw new QueueOperationError();
      },
      catch: () => new QueueOperationError(),
    }).pipe(Effect.uninterruptible);
    const awaitRunning = Effect.promise(() => Promise.allSettled(running)).pipe(Effect.asVoid);
    const drain = awaitRunning.pipe(
      Effect.timeoutOrElse({
        duration: shutdownGraceMs,
        orElse: () => Effect.sync(interrupt).pipe(Effect.andThen(awaitRunning)),
      }),
    );
    yield* Effect.acquireRelease(
      Effect.sync(() => boss.on("stopped", stopped)),
      () =>
        stopClaims.pipe(
          Effect.orDie,
          Effect.ensuring(drain),
          Effect.ensuring(Effect.sync(() => boss.off("stopped", stopped))),
        ),
    );

    return {
      isRunning: () => healthy,
      interrupt,
      stopClaims,
      ready: Effect.sync(() => {
        healthy = !closing;
      }),
      register: <R>(registration: Registration, handler: JobHandler<R>) =>
        Effect.gen(function* () {
          const runtime = yield* Effect.context<R>();
          yield* Effect.tryPromise({
            try: () =>
              boss.work<unknown, void>(
                registration.queue,
                {
                  batchSize: 1,
                  localConcurrency: registration.concurrency,
                  burstWhenBatchFull: true,
                  pollingIntervalSeconds: 0.5,
                  // Notifications wake workers when jobs are created or become due. Keep this
                  // fallback short: pg-boss misses a job that becomes due between a worker's empty
                  // fetch and its lookup of the next deferred job.
                  notifyPollingIntervalSeconds: 1,
                },
                async (jobs) => {
                  for (const job of jobs) {
                    // A claim can arrive after offWork or lose ownership before its handler starts.
                    if (closing || shutdown.signal.aborted || job.signal.aborted) {
                      throw new QueueOperationError();
                    }
                    const promise = Effect.runPromiseWith(runtime)(
                      Effect.suspend(() => handler(job)),
                      {
                        signal: AbortSignal.any([shutdown.signal, job.signal]),
                      },
                    );
                    running.add(promise);
                    try {
                      await promise;
                    } finally {
                      running.delete(promise);
                    }
                  }
                },
              ),
            catch: () => new QueueOperationError(),
          }).pipe(Effect.uninterruptible);
        }),
      scheduleCleanup: Effect.tryPromise({
        try: () => boss.schedule(cleanupQueue, "* * * * *", { version: 1 }),
        catch: () => new QueueOperationError(),
      }).pipe(Effect.uninterruptible),
    };
  });
