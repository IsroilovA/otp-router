import {
  Snapshot as DeliverySnapshot,
  type OperationResult as ExternalResult,
} from "@otp-router/engine/delivery";
import { Schema } from "effect";
import {
  ErrorCode as DomainErrorCode,
  Snapshot,
  SubjectRefusalCode,
  VerificationResult,
  DeliveryResult,
  type OperationResult,
} from "@otp-router/engine/challenges";
export const ErrorCode = Schema.Literals([
  ...DomainErrorCode.literals,
  "unauthorized",
  "request_too_large",
  "internal_error",
]);
export type ErrorCode = typeof ErrorCode.Type;
const ErrorFields = {
  message: Schema.String,
  requestId: Schema.String,
  retryAt: Schema.optionalKey(Schema.String),
};
// These codes are raised only after the subject is resolved, so they always embed it.
const SubjectOnlyCode = Schema.Literals([
  "incorrect_code",
  "challenge_unavailable",
  "challenge_state_conflict",
  "operation_unavailable",
  "operation_state_conflict",
]);
const isPlain = (code: ErrorCode): code is Exclude<ErrorCode, typeof SubjectOnlyCode.Type> =>
  !Schema.is(SubjectOnlyCode)(code);
const PlainCode = Schema.Literals(ErrorCode.literals.filter(isPlain));
const PlainErrorDetail = Schema.Struct({ ...ErrorFields, code: PlainCode });
// Refusals after access and binding checks embed the current subject snapshot.
const ChallengeRefusalDetail = <Codes extends Schema.Top & { readonly Type: ErrorCode }>(
  codes: Codes,
) => Schema.Struct({ ...ErrorFields, code: codes, challenge: Snapshot });
const OperationRefusalDetail = <Codes extends Schema.Top & { readonly Type: ErrorCode }>(
  codes: Codes,
) => Schema.Struct({ ...ErrorFields, code: codes, operation: DeliverySnapshot });
const IncorrectCodeDetail = ChallengeRefusalDetail(Schema.Literal("incorrect_code"));
const errorEnvelope = <Codes extends Schema.Top & { readonly Type: typeof PlainCode.Type }>(
  identifier: string,
  codes: Codes,
) =>
  Schema.Struct({
    error: Schema.Struct({
      ...PlainErrorDetail.fields,
      code: codes,
    }),
  }).annotate({ identifier });
const challengeEnvelope = <Codes extends Schema.Top & { readonly Type: ErrorCode }>(
  identifier: string,
  codes: Codes,
) => Schema.Struct({ error: ChallengeRefusalDetail(codes) }).annotate({ identifier });
const operationEnvelope = <Codes extends Schema.Top & { readonly Type: ErrorCode }>(
  identifier: string,
  codes: Codes,
) => Schema.Struct({ error: OperationRefusalDetail(codes) }).annotate({ identifier });

export const InvalidRequestError = errorEnvelope(
  "InvalidRequestError",
  Schema.Literal("invalid_request"),
);
export const UnauthorizedError = errorEnvelope("UnauthorizedError", Schema.Literal("unauthorized"));
export const NotFoundError = errorEnvelope(
  "NotFoundError",
  Schema.Literals(["challenge_not_found", "operation_not_found"]),
);
export const ConflictError = errorEnvelope(
  "ConflictError",
  Schema.Literals(["idempotency_conflict", "request_in_progress", "managed_operation"]),
);
export const RequestTooLargeError = errorEnvelope(
  "RequestTooLargeError",
  Schema.Literal("request_too_large"),
);
export const UnprocessableError = errorEnvelope(
  "UnprocessableError",
  Schema.Literals([
    "invalid_recipient",
    "delivery_option_not_allowed",
    "policy_not_allowed",
    "delivery_unavailable",
  ]),
);
export const RateLimitError = errorEnvelope(
  "RateLimitError",
  Schema.Literals(["rate_limited", "cooldown_active"]),
);
const SendRefusalCode = Schema.Literals(["delivery_unavailable", "delivery_option_not_allowed"]);
const LimitCode = Schema.Literals(["rate_limited", "cooldown_active"]);
export const ChallengeConflictError = challengeEnvelope(
  "ChallengeConflictError",
  Schema.Literal("challenge_state_conflict"),
);
export const ChallengeUnavailableError = challengeEnvelope(
  "ChallengeUnavailableError",
  Schema.Literal("challenge_unavailable"),
);
export const IncorrectCodeError = Schema.Struct({ error: IncorrectCodeDetail }).annotate({
  identifier: "IncorrectCodeError",
});
export const ChallengeSendError = challengeEnvelope("ChallengeSendError", SendRefusalCode);
export const ChallengeRateLimitError = challengeEnvelope("ChallengeRateLimitError", LimitCode);
export const OperationConflictError = operationEnvelope(
  "OperationConflictError",
  Schema.Literal("operation_state_conflict"),
);
export const OperationUnavailableError = operationEnvelope(
  "OperationUnavailableError",
  Schema.Literal("operation_unavailable"),
);
export const OperationSendError = operationEnvelope("OperationSendError", SendRefusalCode);
export const OperationRateLimitError = operationEnvelope("OperationRateLimitError", LimitCode);
export const InternalError = errorEnvelope("InternalError", Schema.Literal("internal_error"));
export const TemporarilyUnavailableError = errorEnvelope(
  "TemporarilyUnavailableError",
  Schema.Literal("temporarily_unavailable"),
);

export const HistoryCursorExpiredError = errorEnvelope(
  "HistoryCursorExpired",
  Schema.Literal("history_cursor_expired"),
);
// Snapshot-bearing members come first so decoding keeps the embedded subject.
export const ErrorBody = Schema.Struct({
  error: Schema.Union([
    IncorrectCodeDetail,
    ChallengeRefusalDetail(SubjectRefusalCode),
    OperationRefusalDetail(SubjectRefusalCode),
    PlainErrorDetail,
  ]),
});
export const ResponseBody = Schema.Union([
  DeliverySnapshot,
  Snapshot,
  VerificationResult,
  DeliveryResult,
  ErrorBody,
]);

export const statusForError = (code: ErrorCode): number => {
  switch (code) {
    case "project_access_denied":
    case "admin_forbidden":
      return 403;
    case "revision_conflict":
      return 412;
    case "resource_conflict":
    case "project_conflict":
    case "project_inactive":
      return 409;
    case "resource_not_found":
    case "project_not_found":
      return 404;
    case "invalid_request":
      return 400;
    case "unauthorized":
      return 401;
    case "operation_not_found":
    case "challenge_not_found":
      return 404;
    case "idempotency_conflict":
    case "request_in_progress":
    case "managed_operation":
    case "operation_state_conflict":
    case "challenge_state_conflict":
      return 409;
    case "history_cursor_expired":
    case "operation_unavailable":
    case "challenge_unavailable":
      return 410;
    case "request_too_large":
      return 413;
    case "incorrect_code":
    case "invalid_recipient":
    case "delivery_option_not_allowed":
    case "policy_not_allowed":
    case "delivery_unavailable":
      return 422;
    case "rate_limited":
    case "cooldown_active":
      return 429;
    case "internal_error":
      return 500;
    case "temporarily_unavailable":
      return 503;
  }
};

export const statusForOutcome = (
  outcome: OperationResult["outcome"] | ExternalResult["outcome"],
): number => {
  switch (outcome) {
    case "prepared":
    case "created":
      return 201;
    case "completed":
      return 200;
    case "delivery_queued":
      return 202;
    case "incorrect_code":
      return 422;
  }
};

export const ForbiddenError = errorEnvelope(
  "ForbiddenError",
  Schema.Literals(["project_access_denied", "admin_forbidden"]),
);
export const ProjectConflictError = errorEnvelope(
  "ProjectConflictError",
  Schema.Literals(["project_conflict", "project_inactive"]),
);
export const RevisionConflictError = errorEnvelope(
  "RevisionConflictError",
  Schema.Literal("revision_conflict"),
);
export const ProjectNotFoundError = errorEnvelope(
  "ProjectNotFoundError",
  Schema.Literal("project_not_found"),
);

export const ResourceNotFoundError = errorEnvelope(
  "ResourceNotFoundError",
  Schema.Literal("resource_not_found"),
);
export const ResourceConflictError = errorEnvelope(
  "ResourceConflictError",
  Schema.Literal("resource_conflict"),
);
