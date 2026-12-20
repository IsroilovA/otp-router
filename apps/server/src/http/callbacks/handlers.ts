import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { type HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  type ProviderCallbackError,
  type ProviderCallbackRequest,
  ProviderCallbacks,
} from "@otp-router/engine";
import { OtpRouterApi } from "../api.js";
import { type BodyTooLarge, type InvalidRequest, readBody } from "../body.js";

const CALLBACK_BODY_LIMIT = 256 * 1024;

// Repeated parameters are ambiguous, so adapters see only single-valued ones.
const singleValuedQuery = (request: HttpServerRequest.HttpServerRequest) => {
  const { searchParams } = new URL(request.url, "http://localhost");
  return Object.fromEntries(
    [...searchParams].filter(([key]) => searchParams.getAll(key).length === 1),
  );
};

const callbackRequest = (
  providerInstanceId: string,
  request: HttpServerRequest.HttpServerRequest,
  message: { readonly method: "GET" | "POST"; readonly body: Uint8Array },
): ProviderCallbackRequest => ({
  providerInstanceId,
  callback: {
    ...message,
    path: `/webhooks/${providerInstanceId}`,
    headers: request.headers,
    query: singleValuedQuery(request),
  },
});

const callbackStatus = (code: ProviderCallbackError["code"]): number => {
  switch (code) {
    case "invalid":
      return 400;
    case "unauthorized":
      return 401;
    case "unknown_instance":
      return 404;
    case "temporarily_unavailable":
      return 503;
  }
};
const failureStatus = (error: BodyTooLarge | InvalidRequest | ProviderCallbackError): number => {
  switch (error._tag) {
    case "BodyTooLarge":
      return 413;
    case "InvalidRequest":
      return 400;
    case "ProviderCallbackError":
      return callbackStatus(error.code);
  }
};
const failureResponse = (error: BodyTooLarge | InvalidRequest | ProviderCallbackError) =>
  HttpServerResponse.empty({ status: failureStatus(error) });

export const providerCallbackHandlers = HttpApiBuilder.group(
  OtpRouterApi,
  "providerCallbacks",
  (handlers) =>
    handlers
      .handleRaw("providerHandshake", ({ params: path, request }) =>
        Effect.gen(function* () {
          const callbacks = yield* ProviderCallbacks;
          return yield* callbacks
            .decode(
              callbackRequest(path.providerInstanceId, request, {
                method: "GET",
                body: new Uint8Array(),
              }),
            )
            .pipe(
              Effect.match({
                onFailure: failureResponse,
                onSuccess: (result) =>
                  result._tag === "Handshake"
                    ? HttpServerResponse.uint8Array(result.body, {
                        status: result.status,
                        contentType: result.contentType,
                      })
                    : HttpServerResponse.empty({ status: callbackStatus("invalid") }),
              }),
            );
        }),
      )
      .handleRaw("providerCallback", ({ params: path, request }) =>
        Effect.gen(function* () {
          const callbacks = yield* ProviderCallbacks;
          return yield* readBody(request, CALLBACK_BODY_LIMIT).pipe(
            Effect.flatMap((body) =>
              callbacks.ingest(
                callbackRequest(path.providerInstanceId, request, { method: "POST", body }),
              ),
            ),
            Effect.match({
              onFailure: failureResponse,
              onSuccess: () => HttpServerResponse.empty({ status: 200 }),
            }),
          );
        }),
      ),
);
