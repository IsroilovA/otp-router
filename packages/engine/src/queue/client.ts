import { Cause, Context, Data, Effect, Exit, Layer, Redacted } from "effect";
import { SqlClient } from "effect/sql";
import { PgBoss, type JobInsert, type SendOptions } from "pg-boss";
import { makeConsumers } from "./consumers.js";
import {
  cleanupQueue,
  deliveryQueue,
  expiryQueue,
  notificationQueue,
  QueueOperationError,
  type DeliveryJob,
  type JobHandler,
  type QueueName,
} from "./contracts.js";

export class QueueLifecycleError extends Data.TaggedError("QueueLifecycleError")<{
  readonly operation: "create" | "start" | "stop";
}> {}

const jobDefaults = {
  retryLimit: 20,
  retryDelay: 5,
  expireInSeconds: 90,
  deleteAfterSeconds: 86400,
};

const inTransaction = (write: (db: NonNullable<SendOptions["db"]>) => Promise<unknown>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Capture the current transaction connection here; this adapter never escapes this call.
    const runtime = yield* Effect.context<never>();
    yield* Effect.tryPromise({
      try: () =>
        write({
          executeSql: async (text, values) => ({
            rows: Array.from(
              await Effect.runPromiseWith(runtime)(
                sql.unsafe<Record<string, unknown>>(text, values).withoutTransform,
              ),
            ),
          }),
        }),
      catch: () => new QueueOperationError(),
    }).pipe(Effect.uninterruptible);
  });

const enqueue = (boss: PgBoss, name: QueueName, job: object, options: SendOptions = {}) =>
  inTransaction((db) => boss.send(name, job, { ...jobDefaults, ...options, db }));

// One statement for the whole batch. Singleton conflicts skip only the conflicting jobs.
const enqueueAll = (boss: PgBoss, name: QueueName, jobs: ReadonlyArray<JobInsert>) =>
  inTransaction((db) =>
    boss.insert(
      name,
      jobs.map((job) => ({ ...jobDefaults, ...job })),
      { db },
    ),
  );

const initialize = (boss: PgBoss) =>
  Effect.tryPromise({
    try: async () => {
      await boss.createQueue(deliveryQueue, { notify: true });
      await boss.createQueue(notificationQueue, { policy: "short", notify: true });
      await boss.createQueue(expiryQueue, { policy: "short", notify: true });
      await boss.createQueue(cleanupQueue, { notify: true });
    },
    catch: () => new QueueOperationError(),
  }).pipe(Effect.uninterruptible);

// Claims due jobs one at a time on the calling fiber and settles each before claiming the next.
const runDue = <R>(boss: PgBoss, name: QueueName, handler: JobHandler<R>) =>
  Effect.gen(function* () {
    const settled = { processed: 0, failed: 0 };
    for (;;) {
      const [job] = yield* Effect.tryPromise({
        try: () => boss.fetch<unknown>(name),
        catch: () => new QueueOperationError(),
      });
      if (job === undefined) return settled;
      // Settle the claim even when the handler is interrupted, so retry policy owns the job.
      const exit = yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(restore(Effect.suspend(() => handler(job))));
          yield* Effect.tryPromise({
            try: () => (Exit.isSuccess(exit) ? boss.complete(name, job) : boss.fail(name, job)),
            catch: () => new QueueOperationError(),
          });
          return exit;
        }),
      );
      settled.processed += 1;
      if (Exit.isSuccess(exit)) continue;
      if (Cause.hasInterrupts(exit.cause)) return yield* Effect.interrupt;
      settled.failed += 1;
    }
  });

export interface QueueOptions {
  // Disable pg-boss supervision, monitoring, cron scheduling and instance registration when the
  // embedding runs jobs itself through runDue instead of background workers.
  readonly background: boolean;
}

const makeQueue = (url: Redacted.Redacted<string>, options: QueueOptions) =>
  Effect.gen(function* () {
    const runtime = yield* Effect.context<never>();
    // EventEmitter callbacks are an external runtime boundary. Never log raw errors.
    const onError = () => Effect.runSyncWith(runtime)(Effect.logError("pg-boss background error"));
    const onWarning = () => Effect.runSyncWith(runtime)(Effect.logWarning("pg-boss warning"));
    const client = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const boss = new PgBoss({
            connectionString: Redacted.value(url),
            application_name: "otp_router_queue",
            max: 6,
            connectionTimeoutMillis: 5000,
            monitorIntervalSeconds: 10,
            ...(options.background
              ? { useListenNotify: true }
              : { supervise: false, schedule: false, registerInstance: false }),
          });
          boss.on("error", onError);
          boss.on("warning", onWarning);
          return boss;
        },
        catch: () => new QueueLifecycleError({ operation: "create" }),
      }),
      (boss) =>
        Effect.tryPromise({
          try: () => boss.stop({ graceful: true, close: true, timeout: 30_000 }),
          catch: () => new QueueLifecycleError({ operation: "stop" }),
        }).pipe(
          Effect.orDie,
          Effect.ensuring(
            Effect.sync(() => {
              boss.off("error", onError);
              boss.off("warning", onWarning);
            }),
          ),
        ),
    );
    // pg-boss start cannot be aborted; await it before allowing scope cleanup.
    yield* Effect.tryPromise({
      try: () => client.start(),
      catch: () => new QueueLifecycleError({ operation: "start" }),
    }).pipe(Effect.uninterruptible);
    return {
      initialize: initialize(client),
      enqueueDelivery: (job: DeliveryJob, time?: Date) =>
        enqueue(client, deliveryQueue, job, time === undefined ? {} : { startAfter: time }),
      enqueueAll: (name: QueueName, jobs: ReadonlyArray<JobInsert>) =>
        enqueueAll(client, name, jobs),
      enqueueExpiry: (operationId: string, time: Date) =>
        enqueue(
          client,
          expiryQueue,
          { operationId },
          { startAfter: time, singletonKey: operationId },
        ),
      openConsumers: (shutdownGraceMs: number) =>
        options.background
          ? makeConsumers(client, shutdownGraceMs)
          : Effect.die(new Error("Background job processing is disabled")),
      runDue: <R>(name: QueueName, handler: JobHandler<R>) => runDue(client, name, handler),
    };
  });

export class Queue extends Context.Service<Queue, Effect.Success<ReturnType<typeof makeQueue>>>()(
  "otp-router/Queue",
) {}

export const makeQueueLayer = (
  url: Redacted.Redacted<string>,
  options: QueueOptions = { background: true },
) => Layer.effect(Queue, makeQueue(url, options));
