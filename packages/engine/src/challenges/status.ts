import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { databaseTime } from "../database/transaction.js";
import type { StatusResult } from "./contracts.js";
import { domainTransaction } from "../delivery/transaction.js";
import { expire, findChallenge } from "./store.js";
import { publish, snapshot } from "./publication.js";

export const challengeStatus = (config: RuntimeConfiguration, id: string) =>
  domainTransaction(
    config,
    Effect.gen(function* () {
      const locked = yield* findChallenge(id, true);
      const time = yield* databaseTime;
      const challenge = yield* expire(locked, time);
      const delivery = challenge.delivery.public_snapshot;
      if (
        config.settings.recipientGuessLimit15m === null &&
        challenge.verification_state === "active" &&
        challenge.public_snapshot?.actions.verify.reason === "rate_limited" &&
        delivery !== null
      )
        yield* publish(config, challenge, delivery, time);
      return {
        outcome: "completed",
        replayed: false,
        body: yield* snapshot(config, challenge, time),
      } satisfies StatusResult;
    }),
  );
