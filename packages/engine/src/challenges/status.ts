import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import type { StatusResult } from "./contracts.js";
import { domainTransaction } from "../delivery/transaction.js";
import { findReference, lockChallenge } from "./store.js";
import { snapshot } from "./publication.js";

/** The caller has established the principal's access to the project. */
export const challengeStatus = (config: RuntimeConfiguration, projectId: string, id: string) =>
  domainTransaction(
    config,
    Effect.gen(function* () {
      const reference = yield* findReference(projectId, id);
      const { challenge, delivery } = yield* lockChallenge(reference.operation_id);
      const stored = challenge.public_snapshot;
      // Removing the guess limit lifts a published verification block without any other change.
      if (
        config.settings.recipientGuessLimit15m === null &&
        challenge.verification_state === "active" &&
        stored?.actions.verify.reason === "rate_limited"
      )
        delivery.stale = true;
      return {
        outcome: "completed",
        replayed: false,
        body: yield* snapshot(config, delivery, stored),
      } satisfies StatusResult;
    }),
  );
