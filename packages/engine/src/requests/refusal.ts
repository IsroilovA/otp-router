import { Effect } from "effect";
import { DomainError, type ErrorCode, isSubjectRefusal, retryHint } from "../errors.js";
import { lockOperation } from "../delivery/store.js";
import type { LockedOperation } from "../delivery/work.js";

/**
 * Attach the subject's current snapshot to a refusal that describes its state. Apply only after
 * project access, ownership and, for verification, the purpose/context binding pass.
 */
export const withSubjectSnapshot =
  <S extends { readonly serverTime: string }, E2, R2>(subject: {
    readonly operationId: string;
    readonly snapshot: (locked: LockedOperation) => Effect.Effect<S, E2, R2>;
    readonly requested: (snapshot: S) => { readonly availableAt: string | null };
  }) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (!isSubjectRefusal(error)) return yield* Effect.fail(error);
          const locked = yield* lockOperation(subject.operationId);
          // Quotas may have changed since publication. The snapshot must explain this refusal.
          locked.stale = true;
          const current = yield* subject.snapshot(locked);
          return yield* new DomainError<ErrorCode, S>({
            code: error.code,
            snapshot: current,
            ...retryHint(subject.requested(current), current.serverTime),
          });
        }),
      ),
    );
