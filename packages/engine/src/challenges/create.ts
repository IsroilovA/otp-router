import { requireAccess, requireActiveProject } from "../projects/store.js";
import { randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { digest, generateCode } from "../crypto.js";
import { DomainError } from "../errors.js";
import { normalizePhone, prepareRoute } from "../delivery/prepare.js";
import { admitOperation, attachCode } from "../delivery/lifecycle.js";
import { verifierInput } from "./crypto.js";
import { type CreateInput, type Mutation, CreateResult } from "./contracts.js";
import { replay, requestIdentity, saveResult } from "../requests/idempotency.js";
import { snapshot } from "./publication.js";
import { deliveryTransaction } from "../delivery/transaction.js";
export const createChallenge = (config: RuntimeConfiguration, request: Mutation<CreateInput>) =>
  Effect.gen(function* () {
    const { crypto } = config.settings;
    const phone = yield* normalizePhone(request.input.recipient.phoneNumber);
    const input = { ...request.input, recipient: { type: "phone" as const, phoneNumber: phone } };
    const identity = requestIdentity(crypto, "managed", { ...request, input, action: "create" });
    // Route preparation calls selectors and adapters outside any transaction, so admission
    // repeats this check under its own locks.
    const admit = Effect.gen(function* () {
      const access = yield* requireAccess(request.projectId, request.principalId);
      const previous = yield* replay(crypto, identity, CreateResult);
      if (previous === undefined) yield* requireActiveProject(access.project);
      return { grantId: access.grantId, previous };
    });
    const { previous } = yield* deliveryTransaction(config, admit);
    if (previous !== undefined) return previous;
    const route = yield* prepareRoute(config, input, request.projectId);
    const { managed } = route.policy;
    const { verification } = crypto;
    if (managed === undefined || verification === undefined)
      return yield* new DomainError({ code: "policy_not_allowed" });
    return yield* deliveryTransaction(
      config,
      Effect.gen(function* () {
        const { grantId, previous } = yield* admit;
        if (previous !== undefined) return previous;
        const delivery = yield* admitOperation(config, input, {
          route,
          projectId: request.projectId,
          owner: "challenge",
          expiresAt: (time) => new Date(time.getTime() + managed.lifetimeSeconds * 1000),
        });
        const id = randomUUID(),
          code = generateCode(managed.codeLength);
        const verifier = digest(
          verification,
          verifierInput(
            crypto,
            {
              id,
              projectId: request.projectId,
              purpose: input.purpose,
              contextId: input.contextId,
            },
            code,
          ),
        );
        const sql = yield* PgClient.PgClient;
        yield* sql`WITH created AS (INSERT INTO otp_router.challenges(id,operation_id,code_length,max_incorrect_guesses,verification_state)
            VALUES (${id},${delivery.operation.id},${managed.codeLength},${managed.maxIncorrectGuesses},'active') RETURNING id)
          INSERT INTO otp_router.challenge_secrets(challenge_id,verifier) SELECT id,${sql.json(verifier)} FROM created`;
        yield* attachCode(config, delivery, code, grantId);
        const response: CreateResult = {
          outcome: "created",
          body: yield* snapshot(config, delivery),
          replayed: false,
        };
        return yield* saveResult(crypto, identity, delivery, response);
      }),
    );
  });
