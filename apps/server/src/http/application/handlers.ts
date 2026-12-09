import { Cause, Effect, Schema } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  Delivery,
  PrepareInput,
  CreateInput as ExternalCreateInput,
  SubmitInput,
  type OperationResult as ExternalResult,
  type Snapshot as DeliverySnapshot,
} from "@otp-router/engine/delivery";
import {
  Router,
  CreateInput as CreateInputSchema,
  DeliveryInput as DeliveryInputSchema,
  VerifyInput as VerifyInputSchema,
  type Mutation,
  type Snapshot,
  type OperationResult,
} from "@otp-router/engine/challenges";
import { OtpRouterApi } from "../api.js";
import { RequestContext } from "../contracts.js";
import { errorResponse, responseHeaders, type ErrorSubject } from "../errors.js";
import {
  statusForOutcome,
  type ErrorCode,
  ResponseBody as ResponseBodySchema,
} from "../responses.js";
import { readApplicationJson, transportFailure } from "../body.js";

const operationResponse = (result: OperationResult | ExternalResult) =>
  Schema.encodeEffect(ResponseBodySchema)(
    result.outcome === "incorrect_code"
      ? { error: { ...result.body.error, message: "The code is incorrect." } }
      : result.body,
  ).pipe(
    Effect.zip(
      responseHeaders(
        result.replayed,
        result.outcome === "incorrect_code" ? result.body.error.retryAt : undefined,
      ),
    ),
    Effect.map(([body, headers]) =>
      HttpServerResponse.jsonUnsafe(body, { status: statusForOutcome(result.outcome), headers }),
    ),
  );
type Refusal<S> = {
  readonly _tag: "DomainError";
  readonly code: ErrorCode;
  readonly retryAt?: string;
  readonly snapshot?: S | undefined;
};
// Each endpoint family names its embedded subject; plain refusals carry none.
type Embed<S> = (snapshot: S) => ErrorSubject;
const asChallenge: Embed<Snapshot> = (challenge) => ({ challenge });
const asOperation: Embed<DeliverySnapshot> = (operation) => ({ operation });
const plain: Embed<never> = (snapshot) => snapshot;
const complete = <S>(
  effect: Effect.Effect<OperationResult | ExternalResult, Refusal<S>>,
  requestId: string,
  embed: Embed<S>,
) =>
  effect.pipe(
    Effect.flatMap(operationResponse),
    Effect.catchTag("DomainError", (error) =>
      errorResponse(error.code, requestId, {
        retryAt: error.retryAt,
        subject: error.snapshot === undefined ? undefined : embed(error.snapshot),
      }),
    ),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logError("http_request_failed").pipe(
            Effect.annotateLogs({
              requestId,
              reason: "internal_error",
            }),
            Effect.andThen(errorResponse("internal_error", requestId)),
          ),
    ),
  );
const completeMutation =
  <S>(embed: Embed<S>) =>
  <A, I>(
    request: HttpServerRequest.HttpServerRequest,
    headers: { readonly "idempotency-key": string },
    schema: Schema.Codec<A, I>,
    run: (mutation: Mutation<A>) => Effect.Effect<OperationResult | ExternalResult, Refusal<S>>,
  ) =>
    Effect.gen(function* () {
      const { requestId, projectId, principalId } = yield* RequestContext;
      const input = yield* readApplicationJson(request, schema).pipe(
        Effect.catch((error) => transportFailure(error, requestId)),
      );
      if (HttpServerResponse.isHttpServerResponse(input)) return input;
      return yield* complete(
        run({ principalId, projectId, key: headers["idempotency-key"], input, requestId }),
        requestId,
        embed,
      );
    });
const creationMutation = completeMutation(plain);
const operationMutation = completeMutation(asOperation);
const challengeMutation = completeMutation(asChallenge);
export const makeApplicationHandlers = HttpApiBuilder.group(
  OtpRouterApi,
  "application",
  (handlers) =>
    handlers
      .handleRaw("prepareDelivery", ({ request, headers }) =>
        Effect.gen(function* () {
          const delivery = yield* Delivery;
          return yield* creationMutation(request, headers, PrepareInput, (mutation) =>
            delivery.prepare(mutation),
          );
        }),
      )
      .handleRaw("createDelivery", ({ request, headers }) =>
        Effect.gen(function* () {
          const delivery = yield* Delivery;
          return yield* creationMutation(request, headers, ExternalCreateInput, (mutation) =>
            delivery.create(mutation),
          );
        }),
      )
      .handleRaw("submitDeliveryCode", ({ request, headers, params: path }) =>
        Effect.gen(function* () {
          const delivery = yield* Delivery;
          return yield* operationMutation(request, headers, SubmitInput, (mutation) =>
            delivery.submitCode({ ...mutation, operationId: path.operationId }),
          );
        }),
      )
      .handleRaw("sendDelivery", ({ request, headers, params: path }) =>
        Effect.gen(function* () {
          const delivery = yield* Delivery;
          return yield* operationMutation(request, headers, DeliveryInputSchema, (mutation) =>
            delivery.deliver({ ...mutation, operationId: path.operationId }),
          );
        }),
      )
      .handleRaw("closeDelivery", ({ request, headers, params: path }) =>
        Effect.gen(function* () {
          const delivery = yield* Delivery;
          return yield* operationMutation(request, headers, Schema.Struct({}), (mutation) =>
            delivery.close({ ...mutation, operationId: path.operationId }),
          );
        }),
      )
      .handleRaw("getDelivery", ({ params: path }) =>
        Effect.gen(function* () {
          const { requestId, projectId, principalId } = yield* RequestContext;
          const delivery = yield* Delivery;
          return yield* complete(
            delivery.status(projectId, path.operationId, principalId),
            requestId,
            plain,
          );
        }),
      )
      .handleRaw("createChallenge", ({ request, headers }) =>
        Effect.gen(function* () {
          const router = yield* Router;
          return yield* creationMutation(request, headers, CreateInputSchema, (mutation) =>
            router.create(mutation),
          );
        }),
      )
      .handleRaw("getChallengeStatus", ({ params: path }) =>
        Effect.gen(function* () {
          const { requestId, projectId, principalId } = yield* RequestContext;
          const router = yield* Router;
          return yield* complete(
            router.status(projectId, path.challengeId, principalId),
            requestId,
            plain,
          );
        }),
      )
      .handleRaw("verifyChallenge", ({ params: path, request, headers }) =>
        Effect.gen(function* () {
          const router = yield* Router;
          return yield* challengeMutation(request, headers, VerifyInputSchema, (mutation) =>
            router.verify({ ...mutation, challengeId: path.challengeId }),
          );
        }),
      )
      .handleRaw("scheduleDelivery", ({ params: path, request, headers }) =>
        Effect.gen(function* () {
          const router = yield* Router;
          return yield* challengeMutation(request, headers, DeliveryInputSchema, (mutation) =>
            router.deliver({ ...mutation, challengeId: path.challengeId }),
          );
        }),
      )
      .handleRaw("cancelChallenge", ({ params: path, request, headers }) =>
        Effect.gen(function* () {
          const router = yield* Router;
          return yield* challengeMutation(request, headers, Schema.Struct({}), (mutation) =>
            router.cancel({ ...mutation, challengeId: path.challengeId }),
          );
        }),
      ),
);
