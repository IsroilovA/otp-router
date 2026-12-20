import { randomUUID } from "node:crypto";
import { Effect, Layer } from "effect";
import { HttpApiBuilder, HttpApiMiddleware } from "effect/http-api";
import { HttpRouter, HttpServerResponse } from "effect/http";
import type { Principals } from "../config/config.js";
import { OtpRouterApi } from "./api.js";
import { RequestValidation } from "./contracts.js";
import { errorResponse } from "./errors.js";
import { makeAdminAuth, makeApplicationAuth } from "./authentication.js";
import { makeApplicationHandlers } from "./application/handlers.js";
import { makeHistoryHandlers } from "./history/handlers.js";
import { makeAdminHandlers } from "./projects/handlers.js";
import { makeRuntimeHandlers } from "./runtime/handlers.js";
import { providerCallbackHandlers } from "./callbacks/handlers.js";

export interface HttpTransportOptions {
  readonly principals: typeof Principals.Type;
  readonly administrators: typeof Principals.Type;
}

const invalidRequestValidation = HttpApiMiddleware.layerSchemaErrorTransform(
  RequestValidation,
  () => errorResponse("invalid_request", randomUUID()),
);
const applicationValidation = HttpApiMiddleware.layerSchemaErrorTransform(
  RequestValidation,
  (error) =>
    errorResponse(
      error.kind === "Body" || error.kind === "ResponseHeaders"
        ? "internal_error"
        : "invalid_request",
      randomUUID(),
    ),
);

const httpResponseMiddleware = <E, R>(
  app: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  app.pipe(
    Effect.map((response) => HttpServerResponse.setHeader(response, "cache-control", "no-store")),
  );

// The public HTTP API over engine services. The server listener and in-process embeddings share it.
export const makeApplicationHttpLayer = (options: HttpTransportOptions) => {
  const auth = makeApplicationAuth(options.principals);
  const handlers = Layer.mergeAll(
    makeApplicationHandlers.pipe(Layer.provide(Layer.merge(auth, applicationValidation))),
    makeHistoryHandlers.pipe(Layer.provide(Layer.merge(auth, invalidRequestValidation))),
    Layer.merge(makeAdminHandlers, makeRuntimeHandlers).pipe(
      Layer.provide(Layer.merge(makeAdminAuth(options.administrators), invalidRequestValidation)),
    ),
    providerCallbackHandlers,
  );
  return HttpApiBuilder.layer(OtpRouterApi).pipe(
    Layer.provide(handlers),
    Layer.provide(HttpRouter.middleware(httpResponseMiddleware).layer),
  );
};
