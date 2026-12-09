import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { databaseTime } from "../database/transaction.js";
import { changed } from "../delivery/changes.js";
import { DomainError, type ErrorCode, isSubjectRefusal, retryHint } from "../errors.js";
import type { Snapshot } from "./contracts.js";
import { snapshot } from "./publication.js";
import { findChallenge } from "./store.js";

// Apply only after project access and, for verification, the purpose/context binding pass.
// Republishing first makes the embedded snapshot match the committed state behind the refusal.
export const withChallengeSnapshot =
  (
    config: RuntimeConfiguration,
    challengeId: string,
    requested: (actions: Snapshot["actions"]) => { readonly availableAt: string | null },
  ) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (!isSubjectRefusal(error)) return yield* Effect.fail(error);
          const time = yield* databaseTime;
          const challenge = yield* findChallenge(challengeId);
          yield* changed(challenge.operation_id);
          const current = yield* snapshot(config, challenge, time);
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
