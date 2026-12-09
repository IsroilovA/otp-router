import { Clock, Effect } from "effect";
import { HttpServerResponse } from "effect/http";
import type { Snapshot } from "@otp-router/engine/challenges";
import type { Snapshot as DeliverySnapshot } from "@otp-router/engine/delivery";
import { statusForError, type ErrorCode } from "./responses.js";

export const errorMessages = {
  project_not_found: "The project was not found.",
  project_access_denied: "Project access is denied.",
  project_inactive: "The project is not active.",
  admin_forbidden: "Administration permission is denied.",
  revision_conflict: "The resource revision has changed.",
  resource_not_found: "The runtime resource was not found.",
  resource_conflict: "The runtime resource identity is already reserved.",
  project_conflict: "The project state conflicts with this request.",
  invalid_request: "The request is invalid.",
  history_cursor_expired: "The history cursor is outside the reconciliation window.",
  operation_not_found: "The delivery operation was not found.",
  operation_unavailable: "The delivery operation is no longer available.",
  operation_state_conflict: "The code is already attached.",
  managed_operation: "Use the owning challenge API.",
  unauthorized: "Authentication failed.",
  challenge_not_found: "The challenge was not found.",
  idempotency_conflict: "The idempotency key was already used with different input.",
  request_in_progress: "A request with this idempotency key is still in progress.",
  challenge_state_conflict: "The challenge state does not allow this operation.",
  challenge_unavailable: "The challenge is no longer available.",
  request_too_large: "The request body is too large.",
  incorrect_code: "The submitted code is incorrect.",
  invalid_recipient: "The recipient is invalid.",
  delivery_option_not_allowed: "The delivery option is not allowed.",
  policy_not_allowed: "The policy is not allowed for this purpose.",
  delivery_unavailable: "No eligible delivery route is available.",
  rate_limited: "The request is rate limited.",
  cooldown_active: "The delivery cooldown is active.",
  internal_error: "The request could not be completed.",
  temporarily_unavailable: "The service is temporarily unavailable.",
} satisfies Record<ErrorCode, string>;

export type ErrorSubject =
  | { readonly challenge: Snapshot }
  | { readonly operation: DeliverySnapshot };

const retryAfter = (retryAt: string, now: number): string | undefined => {
  const timestamp = Date.parse(retryAt);
  if (!Number.isFinite(timestamp)) return undefined;
  return String(Math.max(0, Math.ceil((timestamp - now) / 1000)));
};

// Retry-After counts down on the Effect clock, so an embedding that shifts router time shifts it too.
export const responseHeaders = (replayed: boolean, retryAt?: string) =>
  Effect.map(Clock.currentTimeMillis, (now) => {
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (replayed) headers["idempotency-replayed"] = "true";
    const delay = retryAt === undefined ? undefined : retryAfter(retryAt, now);
    if (delay !== undefined) headers["retry-after"] = delay;
    return headers;
  });
export const errorResponse = (
  code: ErrorCode,
  requestId: string,
  detail: {
    readonly retryAt?: string | undefined;
    readonly subject?: ErrorSubject | undefined;
  } = {},
) =>
  Effect.map(responseHeaders(false, detail.retryAt), (headers) =>
    HttpServerResponse.jsonUnsafe(
      {
        error: {
          code,
          message: errorMessages[code],
          requestId,
          ...(detail.retryAt === undefined ? {} : { retryAt: detail.retryAt }),
          ...detail.subject,
        },
      },
      { status: statusForError(code), headers },
    ),
  );
