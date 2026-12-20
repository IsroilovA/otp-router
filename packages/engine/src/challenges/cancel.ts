import { requireAccess } from "../projects/store.js";
import { domainTransaction } from "../delivery/transaction.js";
import { terminate } from "../delivery/store.js";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { type ChallengeMutation, StatusResult } from "./contracts.js";
import { DomainError } from "../errors.js";
import { replay, requestIdentity, saveResult } from "../requests/idempotency.js";
import { withSubjectSnapshot } from "../requests/refusal.js";
import { findReference, lockChallenge } from "./store.js";
import { snapshot } from "./publication.js";
export const cancelChallenge = (
  config: RuntimeConfiguration,
  request: ChallengeMutation<Record<string, never>>,
) =>
  domainTransaction(
    config,
    Effect.gen(function* () {
      const { crypto } = config.settings;
      yield* requireAccess(request.projectId, request.principalId);
      const identity = requestIdentity(crypto, "managed", {
        ...request,
        action: "cancel",
        target: request.challengeId,
      });
      const previous = yield* replay(crypto, identity, StatusResult);
      if (previous !== undefined) return previous;
      const reference = yield* findReference(request.projectId, request.challengeId);
      return yield* Effect.gen(function* () {
        const { challenge, delivery } = yield* lockChallenge(reference.operation_id);
        if (
          challenge.verification_state !== "active" &&
          challenge.verification_state !== "cancelled"
        )
          return yield* new DomainError({ code: "challenge_state_conflict" });
        // Closing delivery cancels the challenge that owns it.
        yield* terminate(delivery, "closed");
        const response: StatusResult = {
          outcome: "completed",
          replayed: false,
          body: yield* snapshot(config, delivery, challenge.public_snapshot),
        };
        return yield* saveResult(crypto, identity, delivery, response);
      }).pipe(
        withSubjectSnapshot({
          operationId: reference.operation_id,
          snapshot: (locked) => snapshot(config, locked),
          requested: ({ actions }) => actions.cancel,
        }),
      );
    }),
  );
