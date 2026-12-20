import { requireAccess } from "../projects/store.js";
import { terminate } from "../delivery/store.js";
import { verifierInput } from "./crypto.js";
import { domainTransaction } from "../delivery/transaction.js";
import type { LockedOperation } from "../delivery/work.js";
import { randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { type ChallengeMutation, VerifyResult, type VerifyInput } from "./contracts.js";
import { DomainError, retryHint } from "../errors.js";
import { digest, equalDigest } from "../crypto.js";
import {
  countQuotas,
  loadBlocks,
  lockQuotas,
  quotaRetryAt,
  recipientGuessLimits,
} from "../delivery/quotas.js";
import { replay, requestIdentity, saveResult } from "../requests/idempotency.js";
import { withSubjectSnapshot } from "../requests/refusal.js";
import { findReference, findSecrets, lockChallenge, requireActive } from "./store.js";
import type { Challenge } from "./records.js";
import { snapshot } from "./publication.js";

const matches = (
  config: RuntimeConfiguration,
  { operation }: LockedOperation,
  challengeId: string,
  code: string,
) =>
  Effect.gen(function* () {
    const { crypto } = config.settings;
    const { verifier } = yield* findSecrets(challengeId);
    if (crypto.verification === undefined)
      return yield* Effect.die(new Error("Verification key missing"));
    const candidate = digest(
      crypto.verification,
      verifierInput(
        crypto,
        {
          id: challengeId,
          projectId: operation.project_id,
          purpose: operation.purpose,
          contextId: operation.context_id,
        },
        code,
      ),
      verifier.keyId,
    );
    return equalDigest(candidate.value, verifier.value);
  });
const recordVerified = (locked: LockedOperation, challenge: Challenge) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const { operation, time } = locked;
    const verificationId = randomUUID();
    yield* sql`UPDATE otp_router.challenges SET verification_state = 'verified', verification_id = ${verificationId} WHERE id = ${challenge.id}`;
    yield* terminate(locked, "closed");
    return {
      outcome: "completed",
      replayed: false,
      body: {
        projectId: operation.project_id,
        verificationId,
        ...(operation.integration_reference === null
          ? {}
          : { integrationReference: operation.integration_reference }),
        challengeId: challenge.id,
        purpose: operation.purpose,
        contextId: operation.context_id,
        verifiedAt: time.toISOString(),
      },
    } satisfies VerifyResult;
  });
const recordIncorrect = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  challenge: Challenge,
  requestId: string,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const guesses = challenge.incorrect_guesses + 1;
    const exhausted = guesses >= challenge.max_incorrect_guesses;
    yield* sql`UPDATE otp_router.challenges SET incorrect_guesses = ${guesses}, verification_state = ${exhausted ? "locked" : "active"} WHERE id = ${challenge.id}`;
    yield* countQuotas(
      recipientGuessLimits(config.settings, locked.operation.recipient_token),
      randomUUID(),
      locked.time,
    );
    if (exhausted) yield* terminate(locked, "closed");
    locked.stale = true;
    const current = yield* snapshot(config, locked);
    return {
      outcome: "incorrect_code",
      replayed: false,
      body: {
        error: {
          code: "incorrect_code",
          requestId,
          ...retryHint(current.actions.verify, current.serverTime),
          challenge: current,
        },
      },
    } satisfies VerifyResult;
  });
export const verifyChallenge = (
  config: RuntimeConfiguration,
  request: ChallengeMutation<VerifyInput>,
) =>
  domainTransaction(
    config,
    Effect.gen(function* () {
      const { crypto } = config.settings;
      const { purpose, contextId, code } = request.input;
      yield* requireAccess(request.projectId, request.principalId);
      const identity = requestIdentity(crypto, "managed", {
        ...request,
        action: "verify",
        target: request.challengeId,
        input: { purpose, contextId },
        code,
      });
      // A retained result replays after its challenge is deleted, but never across a binding.
      const reference = yield* findReference(request.projectId, request.challengeId).pipe(
        Effect.catchTag("DomainError", () => Effect.undefined),
      );
      if (
        reference !== undefined &&
        (reference.purpose !== purpose || reference.context_id !== contextId)
      )
        return yield* new DomainError({ code: "challenge_not_found" });
      const previous = yield* replay(crypto, identity, VerifyResult);
      if (previous !== undefined) return previous;
      if (reference === undefined) return yield* new DomainError({ code: "challenge_not_found" });
      return yield* Effect.gen(function* () {
        const limits = recipientGuessLimits(config.settings, reference.recipient_token);
        yield* lockQuotas(limits);
        const { challenge, delivery } = yield* lockChallenge(reference.operation_id);
        yield* requireActive(challenge);
        if (code.length !== challenge.code_length)
          return yield* new DomainError({ code: "invalid_request" });
        const retryAt = quotaRetryAt(yield* loadBlocks(limits, delivery.time), limits);
        if (retryAt !== undefined) return yield* new DomainError({ code: "rate_limited", retryAt });
        const response: VerifyResult = (yield* matches(config, delivery, challenge.id, code))
          ? yield* recordVerified(delivery, challenge)
          : yield* recordIncorrect(config, delivery, challenge, request.requestId);
        return yield* saveResult(crypto, identity, delivery, response);
      }).pipe(
        withSubjectSnapshot({
          operationId: reference.operation_id,
          snapshot: (locked) => snapshot(config, locked),
          requested: ({ actions }) => actions.verify,
        }),
      );
    }),
  );
