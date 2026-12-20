import { requireAccess } from "../projects/store.js";
import { domainTransaction } from "../delivery/transaction.js";
import { observeOperation } from "../diagnostics/operation.js";
import type { DeliveryOwner } from "../delivery/owner.js";
import type { SqlClient } from "effect/sql";
import type { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Schema } from "effect";
import { RouterConfig } from "../config/runtime.js";

import type { Queue } from "../queue/client.js";
import { requestDelivery } from "./deliver.js";
import {
  Router,
  CreateRequest,
  VerifyRequest,
  DeliveryRequest,
  CancelRequest,
} from "./contracts.js";
import { decodeRequest } from "../requests/input.js";
import { createChallenge } from "./create.js";
import { verifyChallenge } from "./verify.js";
import { cancelChallenge } from "./cancel.js";
import { challengeStatus } from "./status.js";

export const RouterLive = Layer.effect(
  Router,
  Effect.gen(function* () {
    const config = yield* RouterConfig;
    const context = yield* Effect.context<
      PgClient.PgClient | SqlClient.SqlClient | Queue | DeliveryOwner
    >();
    const provide = Effect.provide(context);
    return {
      create: (request) =>
        observeOperation(
          "create",
          decodeRequest(CreateRequest, request).pipe(
            Effect.flatMap((valid) => createChallenge(config, valid).pipe(provide)),
          ),
          request.requestId,
        ),
      status: (projectId, id, principalId) =>
        observeOperation(
          "status",
          decodeRequest(Schema.String, id).pipe(
            Effect.flatMap((valid) =>
              domainTransaction(
                config,
                requireAccess(projectId, principalId).pipe(
                  Effect.andThen(challengeStatus(config, projectId, valid)),
                ),
              ).pipe(provide),
            ),
          ),
        ),
      verify: (request) =>
        observeOperation(
          "verify",
          decodeRequest(VerifyRequest, request).pipe(
            Effect.flatMap((valid) => verifyChallenge(config, valid).pipe(provide)),
          ),
          request.requestId,
        ),
      cancel: (request) =>
        observeOperation(
          "cancel",
          decodeRequest(CancelRequest, request).pipe(
            Effect.flatMap((valid) => cancelChallenge(config, valid).pipe(provide)),
          ),
          request.requestId,
        ),
      deliver: (request) =>
        observeOperation(
          "deliver",
          decodeRequest(DeliveryRequest, request).pipe(
            Effect.flatMap((valid) => requestDelivery(config, valid).pipe(provide)),
          ),
          request.requestId,
        ),
    };
  }),
);
