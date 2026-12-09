import { requireAccess } from "../projects/store.js";
import { terminate as closeOperation } from "../delivery/store.js";
import { verifierInput } from "./crypto.js";
import { changed } from "../delivery/changes.js";
import { domainTransaction } from "../delivery/transaction.js";
import { randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { databaseTime } from "../database/transaction.js";
import { type ChallengeMutation, VerifyResult, type VerifyInput } from "./contracts.js";
import { DomainError, retryHint } from "../errors.js";
import { digest, equalDigest } from "../crypto.js";
import { lockOperation, operation, replay, saveResult } from "./idempotency.js";
import { checkQuotas, countQuotas, lockQuotas, recipientGuessLimits } from "../delivery/quotas.js";
import {
  eraseSecrets,
  expire,
  findChallenge,
  findSecrets,
  requireActive,
  terminate,
} from "./store.js";
import { findProjectChallenge } from "./store.js";
import type { Challenge } from "./records.js";
import { snapshot } from "./publication.js";
import { withChallengeSnapshot } from "./refusal.js";

const checkBinding = (challenge: Challenge, input: VerifyInput) =>
  challenge.delivery.purpose === input.purpose && challenge.delivery.context_id === input.contextId
    ? Effect.void
    : Effect.fail(new DomainError({ code: "challenge_not_found" }));
export const verifyChallenge = (
  config: RuntimeConfiguration,
  request: ChallengeMutation<VerifyInput>,
) =>
  domainTransaction(
    config,
    Effect.gen(function* () {
      yield* requireAccess(request.projectId, request.principalId, false);
      const op = {
        ...operation(
          config.settings.crypto,
          {
            ...request,
            input: { purpose: request.input.purpose, contextId: request.input.contextId },
          },
          "verify",
        ),
        code: request.input.code,
      };
      yield* lockOperation(op);
      const initial = yield* findProjectChallenge(request.projectId, request.challengeId).pipe(
        Effect.catchTag("DomainError", () => Effect.succeed(undefined)),
      );
      if (initial !== undefined) yield* checkBinding(initial, request.input);
      const previous = yield* replay(config.settings.crypto, op, VerifyResult);
      if (previous !== undefined) return previous;
      if (initial === undefined)
        return yield* Effect.fail(new DomainError({ code: "challenge_not_found" }));
      return yield* Effect.gen(function* () {
        const limits = recipientGuessLimits(config.settings, initial.delivery.recipient_token);
        if (limits.length > 0) yield* lockQuotas(limits);
        const locked = yield* findChallenge(request.challengeId, true);
        const time = yield* databaseTime;
        const challenge = yield* expire(locked, time);
        yield* checkBinding(challenge, request.input);
        yield* requireActive(challenge);
        if (request.input.code.length !== challenge.code_length)
          return yield* Effect.fail(new DomainError({ code: "invalid_request" }));
        if (limits.length > 0) yield* checkQuotas(limits, time);
        const secret = yield* findSecrets(challenge.id);
        if (config.settings.crypto.verification === undefined)
          return yield* Effect.die(new Error("Verification key missing"));
        const candidate = digest(
          config.settings.crypto.verification,
          verifierInput(
            config.settings.crypto,
            {
              id: challenge.id,
              projectId: challenge.delivery.project_id,
              purpose: challenge.delivery.purpose,
              contextId: challenge.delivery.context_id,
            },
            request.input.code,
          ),
          secret.verifier.keyId,
        );
        const sql = yield* PgClient.PgClient;
        if (equalDigest(candidate.value, secret.verifier.value)) {
          const verificationId = randomUUID();
          yield* sql`UPDATE otp_router.challenges SET verification_state = 'verified', verification_id = ${verificationId} WHERE id = ${challenge.id} AND verification_state = 'active'`;
          yield* closeOperation(challenge.delivery, "closed", time);
          yield* eraseSecrets(challenge.id);
          const response: VerifyResult = {
            outcome: "completed",
            replayed: false,
            body: {
              projectId: challenge.delivery.project_id,
              verificationId,
              ...(challenge.delivery.integration_reference === null
                ? {}
                : { integrationReference: challenge.delivery.integration_reference }),
              challengeId: challenge.id,
              purpose: challenge.delivery.purpose,
              contextId: challenge.delivery.context_id,
              verifiedAt: time.toISOString(),
            },
          };
          return yield* saveResult(config.settings.crypto, op, {
            challengeId: challenge.id,
            response,
            active: false,
            time,
          });
        }
        yield* sql`UPDATE otp_router.challenges SET incorrect_guesses = incorrect_guesses + 1 WHERE id = ${challenge.id} AND verification_state = 'active'`;
        if (limits.length > 0) yield* countQuotas(limits, randomUUID(), time);
        yield* changed(challenge.operation_id);
        const active = challenge.incorrect_guesses + 1 < challenge.max_incorrect_guesses;
        if (!active) yield* terminate(challenge, "locked", time);
        const current = yield* snapshot(config, yield* findChallenge(challenge.id), time);
        const response: VerifyResult = {
          outcome: "incorrect_code",
          replayed: false,
          body: {
            error: {
              code: "incorrect_code",
              requestId: request.requestId,
              ...retryHint(current.actions.verify, current.serverTime),
              challenge: current,
            },
          },
        };
        return yield* saveResult(config.settings.crypto, op, {
          challengeId: challenge.id,
          response,
          active,
          time,
        });
      }).pipe(withChallengeSnapshot(config, initial.id, (actions) => actions.verify));
    }),
  );
