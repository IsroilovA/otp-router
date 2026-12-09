import { Data, Schema } from "effect";
export const ErrorCode = Schema.Literals([
  "invalid_request",
  "project_not_found",
  "project_access_denied",
  "project_inactive",
  "admin_forbidden",
  "revision_conflict",
  "project_conflict",
  "resource_not_found",
  "resource_conflict",
  "history_cursor_expired",
  "operation_not_found",
  "operation_unavailable",
  "operation_state_conflict",
  "managed_operation",
  "challenge_not_found",
  "idempotency_conflict",
  "request_in_progress",
  "challenge_state_conflict",
  "challenge_unavailable",
  "incorrect_code",
  "invalid_recipient",
  "delivery_option_not_allowed",
  "policy_not_allowed",
  "delivery_unavailable",
  "rate_limited",
  "cooldown_active",
  "temporarily_unavailable",
]);
export type ErrorCode = typeof ErrorCode.Type;
// Subject-scoped refusals carry the current challenge or operation snapshot after the
// caller has passed access and binding checks; unknown or unbound subjects never do.
export class DomainError<
  Code extends ErrorCode = ErrorCode,
  Subject = never,
> extends Data.TaggedError("DomainError")<{
  readonly code: Code;
  readonly retryAt?: string;
  readonly snapshot?: Subject | undefined;
}> {}
// Codes that describe the subject's state or send availability rather than the request itself.
export const SubjectRefusalCode = Schema.Literals([
  "challenge_unavailable",
  "challenge_state_conflict",
  "operation_unavailable",
  "operation_state_conflict",
  "delivery_unavailable",
  "delivery_option_not_allowed",
  "rate_limited",
  "cooldown_active",
]);
export const isSubjectRefusal = (error: unknown): error is DomainError =>
  error instanceof DomainError && Schema.is(SubjectRefusalCode)(error.code);
// Retry hints derive from the embedded forecast so the error and snapshot never disagree.
export const retryHint = (
  action: { readonly availableAt: string | null },
  serverTime: string,
): { readonly retryAt?: string } =>
  action.availableAt !== null && Date.parse(action.availableAt) > Date.parse(serverTime)
    ? { retryAt: action.availableAt }
    : {};
