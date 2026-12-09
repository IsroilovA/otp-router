import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { databaseTime } from "../database/transaction.js";
import { DomainError, type ErrorCode, isSubjectRefusal, retryHint } from "../errors.js";
import { changed } from "./changes.js";
import type { Snapshot } from "./contracts.js";
import { snapshot } from "./publication.js";
import { findOperation } from "./store.js";

// Apply only after project access and operation ownership checks pass. Republishing first
// makes the embedded snapshot match the committed state and quotas behind the refusal.
export const withOperationSnapshot =
  (
    config: RuntimeConfiguration,
    operationId: string,
    requested: (actions: Snapshot["actions"]) => { readonly availableAt: string | null },
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (!isSubjectRefusal(error)) return yield* Effect.fail(error);
          const time = yield* databaseTime;
          yield* changed(operationId);
          const current = yield* snapshot(config, yield* findOperation(operationId), time);
          return yield* Effect.fail(
            new DomainError<ErrorCode, Snapshot>({
              code: error.code,
              snapshot: current,
              ...retryHint(requested(current.actions), current.serverTime),
            }),
          );
        }),
      ),
    );
