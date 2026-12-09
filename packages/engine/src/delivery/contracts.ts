import { Context, Schema, type Effect } from "effect";
import {
  Identifier,
  Opaque,
  Locale,
  Code,
  RoutingContext,
  Choice,
  DeliveryInput,
  IntegrationReference,
} from "./input.js";
import type { DomainError, ErrorCode } from "../errors.js";
export const PrepareInput = Schema.Struct({
  recipient: Schema.Struct({
    type: Schema.Literal("phone"),
    phoneNumber: Schema.String.check(Schema.isMaxLength(64)),
  }),
  purpose: Identifier,
  contextId: Opaque,
  integrationReference: Schema.optionalKey(IntegrationReference),
  policyId: Identifier,
  expiresAt: Schema.String.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u),
  ).check(Schema.makeFilter((value) => Number.isFinite(Date.parse(value)))),
  locale: Schema.optionalKey(Locale),
  deliveryChoice: Schema.optionalKey(Choice),
  routingContext: Schema.optionalKey(RoutingContext),
});
export type PrepareInput = typeof PrepareInput.Type;
export const CreateInput = Schema.Struct({ ...PrepareInput.fields, code: Code });
export const SubmitInput = Schema.Struct({ code: Code });
export const Action = Schema.Struct({
  allowed: Schema.Boolean,
  reason: Schema.optionalKey(
    Schema.Literals([
      "operation_unavailable",
      "code_required",
      "cooldown_active",
      "rate_limited",
      "manual_selection_disabled",
      "provider_unavailable",
      "delivery_unavailable",
    ]),
  ),
  // Now when allowed; a known time before expiry when denied; otherwise null.
  availableAt: Schema.NullOr(Schema.String),
});
const DeliveryTarget = Schema.Struct({
  providerInstanceId: Identifier,
  channel: Identifier,
  label: Schema.String,
});
// Delivery actions shared with managed challenges, which narrow the denial reasons.
export const deliveryActions = <F extends Schema.Struct.Fields>(action: F) => ({
  // The provider a resend would use now, or null when none can be targeted.
  resend: Schema.Struct({ ...action, target: Schema.NullOr(DeliveryTarget) }),
  select: Schema.Struct({
    ...action,
    // Each choice forecasts its own availability; the action summarizes the best choice.
    choices: Schema.Array(Schema.Struct({ ...DeliveryTarget.fields, ...action })),
  }),
});
export const Snapshot = Schema.Struct({
  projectId: Identifier,
  operationId: Schema.String,
  integrationReference: Schema.optionalKey(IntegrationReference),
  revision: Schema.Int.check(Schema.isGreaterThan(0)),
  state: Schema.Literals([
    "prepared",
    "queued",
    "sending",
    "accepted",
    "uncertain",
    "failed",
    "closed",
    "expired",
  ]),
  reason: Schema.NullOr(
    Schema.Literals([
      "delivery_failed",
      "authorization_pending",
      "authorization_denied",
      "authorization_expired",
      "delivery_uncertain",
      "invalid_recipient",
      "rate_limited",
      "provider_unavailable",
    ]),
  ),
  channel: Schema.NullOr(Identifier),
  provider: Schema.NullOr(Schema.Struct({ id: Identifier, label: Schema.String })),
  expiresAt: Schema.String,
  serverTime: Schema.String,
  actions: Schema.Struct({
    submitCode: Action,
    close: Action,
    ...deliveryActions(Action.fields),
  }),
});
export type Snapshot = typeof Snapshot.Type;
export const DeliveryEvent = Schema.Struct({
  projectId: Identifier,
  sequence: Schema.String,
  eventId: Schema.String.check(Schema.isUUID()),
  type: Schema.Literal("delivery.updated"),
  occurredAt: Schema.String,
  delivery: Snapshot,
});
export type DeliveryEvent = typeof DeliveryEvent.Type;
export type Refusal = DomainError<ErrorCode, Snapshot>;
export const OperationResult = Schema.Struct({
  outcome: Schema.Literals(["prepared", "created", "completed", "delivery_queued"]),
  body: Snapshot,
  replayed: Schema.Boolean,
});
export type OperationResult = typeof OperationResult.Type;
const mutation = <S extends Schema.Top>(input: S) =>
  Schema.Struct({
    principalId: Identifier,
    projectId: Identifier,
    key: Opaque,
    requestId: Opaque,
    input,
  });
const targeted = <S extends Schema.Top>(input: S) =>
  Schema.Struct({ ...mutation(input).fields, operationId: Schema.String });
export const PrepareRequest = mutation(PrepareInput);
export const CreateRequest = mutation(CreateInput);
export const SubmitRequest = targeted(SubmitInput);
export const DeliverRequest = targeted(DeliveryInput);
export const CloseRequest = targeted(Schema.Struct({}));
export class Delivery extends Context.Service<
  Delivery,
  {
    readonly prepare: (
      request: typeof PrepareRequest.Type,
    ) => Effect.Effect<OperationResult, DomainError>;
    readonly create: (
      request: typeof CreateRequest.Type,
    ) => Effect.Effect<OperationResult, DomainError>;
    readonly submitCode: (
      request: typeof SubmitRequest.Type,
    ) => Effect.Effect<OperationResult, Refusal>;
    readonly status: (
      projectId: string,
      id: string,
      principalId: string,
    ) => Effect.Effect<OperationResult, DomainError>;
    readonly deliver: (
      request: typeof DeliverRequest.Type,
    ) => Effect.Effect<OperationResult, Refusal>;
    readonly close: (request: typeof CloseRequest.Type) => Effect.Effect<OperationResult, Refusal>;
  }
>()("otp-router/Delivery") {}
