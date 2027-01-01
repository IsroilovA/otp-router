import { Effect } from "effect";
import type { PgBoss, Warning } from "pg-boss";

const errorReason = (error: Error) =>
  "code" in error && error.code === "PGBOSS_VERSION_ROW_LOCKED" ? "version_row_locked" : "unknown";

/** Logs pg-boss events until the scope closes. Messages and data can hold secrets; log only labels. */
export const observeQueue = (boss: PgBoss) =>
  Effect.gen(function* () {
    // EventEmitter callbacks are an external runtime boundary.
    const log = Effect.runSyncWith(yield* Effect.context<never>());
    const onError = (error: Error) =>
      log(
        Effect.logError("queue_background_error").pipe(
          Effect.annotateLogs("reason", errorReason(error)),
        ),
      );
    const onWarning = (warning: Warning) =>
      log(Effect.logWarning("queue_warning").pipe(Effect.annotateLogs("type", warning.type)));
    const onListening = () => log(Effect.logInfo("queue_listener_connected"));
    const onNotListening = () => log(Effect.logWarning("queue_listener_disconnected"));
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        boss.on("error", onError);
        boss.on("warning", onWarning);
        boss.on("listening", onListening);
        boss.on("notListening", onNotListening);
      }),
      () =>
        Effect.sync(() => {
          boss.off("error", onError);
          boss.off("warning", onWarning);
          boss.off("listening", onListening);
          boss.off("notListening", onNotListening);
        }),
    );
  });
