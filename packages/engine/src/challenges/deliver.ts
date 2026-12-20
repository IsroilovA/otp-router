import { requireAccess, requireActiveProject } from "../projects/store.js";
import { admissionLimit, lockQuotas } from "../delivery/quotas.js";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import type { DeliveryInput } from "../delivery/input.js";
import { requestSend } from "../delivery/actions.js";
import { requestedForecast } from "../delivery/snapshot.js";
import { type ChallengeMutation, SendResult } from "./contracts.js";
import { replay, requestIdentity, saveResult } from "../requests/idempotency.js";
import { withSubjectSnapshot } from "../requests/refusal.js";
import { findReference, lockChallenge, requireActive } from "./store.js";
import { snapshot } from "./publication.js";
import { domainTransaction } from "../delivery/transaction.js";
export const requestDelivery = (
  config: RuntimeConfiguration,
  request: ChallengeMutation<DeliveryInput>,
) =>
  domainTransaction(
    config,
    Effect.gen(function* () {
      const { crypto } = config.settings;
      const access = yield* requireAccess(request.projectId, request.principalId);
      const identity = requestIdentity(crypto, "managed", {
        ...request,
        action: "deliver",
        target: request.challengeId,
      });
      const previous = yield* replay(crypto, identity, SendResult);
      if (previous !== undefined) return previous;
      yield* requireActiveProject(access.project);
      const reference = yield* findReference(request.projectId, request.challengeId);
      return yield* Effect.gen(function* () {
        yield* lockQuotas([admissionLimit(reference.recipient_token)]);
        const { challenge, delivery } = yield* lockChallenge(reference.operation_id);
        yield* requireActive(challenge);
        const attemptId = yield* requestSend(config, delivery, request.input, access.grantId);
        const response: SendResult = {
          outcome: "delivery_queued",
          replayed: false,
          body: { attemptId, challenge: yield* snapshot(config, delivery) },
        };
        return yield* saveResult(crypto, identity, delivery, response);
      }).pipe(
        withSubjectSnapshot({
          operationId: reference.operation_id,
          snapshot: (locked) => snapshot(config, locked),
          requested: ({ actions }) => requestedForecast(actions, request.input),
        }),
      );
    }),
  );
