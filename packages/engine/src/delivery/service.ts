import { requireAccess, requireActiveProject } from "../projects/store.js";
import type { ApplicationOperation } from "../diagnostics/log.js";
import { observeOperation, type InfrastructureError } from "../diagnostics/operation.js";
import { admissionLimit, lockQuotas } from "./quotas.js";
import type { PgClient } from "@effect/sql-pg";
import { Effect, Layer, Schema } from "effect";
import type { SqlClient } from "effect/sql";
import { RouterConfig } from "../config/runtime.js";
import { DomainError, type ErrorCode } from "../errors.js";
import type { Queue } from "../queue/client.js";
import {
  Delivery,
  PrepareRequest,
  CreateRequest,
  SubmitRequest,
  DeliverRequest,
  CloseRequest,
  OperationResult,
  type Snapshot,
} from "./contracts.js";
import type { DeliveryOwner } from "./owner.js";
import { domainTransaction, deliveryTransaction } from "./transaction.js";
import { prepareRoute, normalizePhone } from "./prepare.js";
import { admitOperation, attachCode } from "./lifecycle.js";
import { lockOperation, terminate } from "./store.js";
import { findReference } from "./read.js";
import type { LockedOperation } from "./work.js";
import { snapshot } from "./publication.js";
import { decodeRequest } from "../requests/input.js";
import { replay, requestIdentity, saveResult } from "../requests/idempotency.js";
import { withSubjectSnapshot } from "../requests/refusal.js";
import { requestSend } from "./actions.js";
import { requestedForecast } from "./snapshot.js";
import type { RuntimeConfiguration } from "../config/config.js";

const prepare = (
  config: RuntimeConfiguration,
  request: typeof PrepareRequest.Type,
  code?: string,
) =>
  Effect.gen(function* () {
    const { crypto } = config.settings;
    const phone = yield* normalizePhone(request.input.recipient.phoneNumber);
    const input = { ...request.input, recipient: { type: "phone" as const, phoneNumber: phone } };
    const identity = requestIdentity(crypto, "external", {
      ...request,
      input,
      action: code === undefined ? "prepare" : "create",
      code,
    });
    // Route preparation calls selectors and adapters outside any transaction, so admission
    // repeats this check under its own locks.
    const admit = Effect.gen(function* () {
      const access = yield* requireAccess(request.projectId, request.principalId);
      const previous = yield* replay(crypto, identity, OperationResult);
      if (previous === undefined) yield* requireActiveProject(access.project);
      return { grantId: access.grantId, previous };
    });
    const { previous } = yield* domainTransaction(config, admit);
    if (previous !== undefined) return previous;
    const route = yield* prepareRoute(config, input, request.projectId);
    return yield* deliveryTransaction(
      config,
      Effect.gen(function* () {
        const { grantId, previous } = yield* admit;
        if (previous !== undefined) return previous;
        const locked = yield* admitOperation(config, input, {
          route,
          projectId: request.projectId,
          owner: "external",
          expiresAt: () => new Date(input.expiresAt),
        });
        if (code !== undefined) yield* attachCode(config, locked, code, grantId);
        const response: OperationResult = {
          outcome: code === undefined ? "prepared" : "created",
          body: yield* snapshot(config, locked),
          replayed: false,
        };
        return yield* saveResult(crypto, identity, locked, response);
      }),
    );
  });
type Mutation =
  | { readonly action: "submit"; readonly request: typeof SubmitRequest.Type }
  | { readonly action: "deliver"; readonly request: typeof DeliverRequest.Type }
  | { readonly action: "close"; readonly request: typeof CloseRequest.Type };

const requestedAction = (command: Mutation, actions: Snapshot["actions"]) => {
  switch (command.action) {
    case "submit":
      return actions.submitCode;
    case "deliver":
      return requestedForecast(actions, command.request.input);
    case "close":
      return actions.close;
  }
};
const apply = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  command: Mutation,
  principalGrantId: string,
) =>
  Effect.gen(function* () {
    switch (command.action) {
      case "submit": {
        const { state } = locked.operation;
        yield* attachCode(config, locked, command.request.input.code, principalGrantId);
        // Submitting the same code again queues nothing.
        return state === "active" ? "completed" : "delivery_queued";
      }
      case "deliver":
        yield* requestSend(config, locked, command.request.input, principalGrantId);
        return "delivery_queued";
      case "close":
        yield* terminate(locked, "closed");
        return "completed";
    }
  });
const mutate = (config: RuntimeConfiguration, command: Mutation) =>
  domainTransaction(
    config,
    Effect.gen(function* () {
      const { crypto } = config.settings;
      const { request, action } = command;
      const access = yield* requireAccess(request.projectId, request.principalId);
      const identity = requestIdentity(crypto, "external", {
        ...request,
        action,
        target: request.operationId,
        ...(command.action === "submit" ? { input: {}, code: command.request.input.code } : {}),
      });
      // The receipt identity includes the project and remains valid after history cleanup.
      // Existing results have no new send effects, including after terminal fingerprint erasure.
      const previous = yield* replay(crypto, identity, OperationResult);
      if (previous !== undefined) return previous;
      if (action !== "close") yield* requireActiveProject(access.project);
      const reference = yield* findReference(request.projectId, request.operationId);
      if (reference.owner !== "external")
        return yield* new DomainError({ code: "managed_operation" });
      return yield* Effect.gen(function* () {
        if (action === "deliver") yield* lockQuotas([admissionLimit(reference.recipient_token)]);
        const locked = yield* lockOperation(reference.id);
        const outcome = yield* apply(config, locked, command, access.grantId);
        const response: OperationResult = {
          outcome,
          body: yield* snapshot(config, locked),
          replayed: false,
        };
        return yield* saveResult(crypto, identity, locked, response);
      }).pipe(
        withSubjectSnapshot({
          operationId: reference.id,
          snapshot: (locked) => snapshot(config, locked),
          requested: ({ actions }) => requestedAction(command, actions),
        }),
      );
    }),
  );
const status = (
  config: RuntimeConfiguration,
  request: { readonly projectId: string; readonly principalId: string; readonly id: string },
) =>
  domainTransaction(
    config,
    Effect.gen(function* () {
      yield* requireAccess(request.projectId, request.principalId);
      const reference = yield* findReference(request.projectId, request.id);
      const locked = yield* lockOperation(reference.id);
      return {
        outcome: "completed",
        body: yield* snapshot(config, locked),
        replayed: false,
      } satisfies OperationResult;
    }),
  );
export const DeliveryLive = Layer.effect(
  Delivery,
  Effect.gen(function* () {
    const config = yield* RouterConfig;
    const context = yield* Effect.context<
      PgClient.PgClient | SqlClient.SqlClient | Queue | DeliveryOwner
    >();
    const run = <E extends DomainError<ErrorCode, Snapshot>>(
      operation: ApplicationOperation,
      effect: Effect.Effect<
        OperationResult,
        E | InfrastructureError,
        PgClient.PgClient | SqlClient.SqlClient | Queue | DeliveryOwner
      >,
      requestId?: string,
    ) => observeOperation(operation, effect.pipe(Effect.provide(context)), requestId);
    return {
      prepare: (request) =>
        run(
          "delivery.prepare",
          decodeRequest(PrepareRequest, request).pipe(
            Effect.flatMap((value) => prepare(config, value)),
          ),
          request.requestId,
        ),
      create: (request) =>
        run(
          "delivery.create",
          decodeRequest(CreateRequest, request).pipe(
            Effect.flatMap((value) => {
              const { code, ...input } = value.input;
              return prepare(config, { ...value, input }, code);
            }),
          ),
          request.requestId,
        ),
      submitCode: (request) =>
        run(
          "delivery.submitCode",
          decodeRequest(SubmitRequest, request).pipe(
            Effect.flatMap((value) => mutate(config, { action: "submit", request: value })),
          ),
          request.requestId,
        ),
      deliver: (request) =>
        run(
          "delivery.deliver",
          decodeRequest(DeliverRequest, request).pipe(
            Effect.flatMap((value) => mutate(config, { action: "deliver", request: value })),
          ),
          request.requestId,
        ),
      close: (request) =>
        run(
          "delivery.close",
          decodeRequest(CloseRequest, request).pipe(
            Effect.flatMap((value) => mutate(config, { action: "close", request: value })),
          ),
          request.requestId,
        ),
      status: (projectId, id, principalId) =>
        run(
          "delivery.status",
          decodeRequest(Schema.String, id).pipe(
            Effect.flatMap((value) => status(config, { projectId, principalId, id: value })),
          ),
        ),
    };
  }),
);
