import {
  ChallengeSnapshot,
  DeliverySnapshot,
  ErrorBody,
  ProjectSnapshot,
  VerificationResult,
  errorMessages,
  responseHeaders,
  statusForError,
} from "@otp-router/server/api";
import { Effect, Schema } from "effect";
import type {
  ApiErrorDto,
  ChallengeDecodeDto,
  DeliveryDecodeDto,
  ErrorCode,
  ProjectDecodeDto,
  VerificationDecodeDto,
} from "./contracts.js";

/** Nested objects merge into the defaults; arrays, `null`, and scalars replace them. */
export type Overrides<T> =
  T extends ReadonlyArray<unknown>
    ? T
    : T extends object
      ? { readonly [K in keyof T]?: Overrides<T[K]> }
      : T;

export interface ApiErrorBody {
  readonly error: ApiErrorDto;
}

export interface ApiErrorOverrides {
  readonly message?: string;
  readonly requestId?: string;
  readonly retryAt?: string;
  readonly challenge?: Overrides<ChallengeDecodeDto>;
  readonly operation?: Overrides<DeliveryDecodeDto>;
}

export interface ProjectFixture {
  readonly body: ProjectDecodeDto;
  readonly etag: string;
}

export interface ResponseOptions {
  /** Defaults to 200, or to the router's status for an error body's code. */
  readonly status?: number;
  readonly etag?: string;
  readonly replayed?: boolean;
  readonly requestId?: string;
}

const projectId = "demo";
const serverTime = "2026-01-01T00:00:00.000Z";
const expiresAt = "2026-01-01T00:05:00.000Z";
const available = { allowed: true, availableAt: serverTime } as const;
const sms = { providerInstanceId: "sms-main", channel: "sms", label: "SMS" } as const;
const subject = {
  projectId,
  operationId: "op_test",
  revision: 1,
  reason: null,
  channel: "sms",
  provider: { id: "sms-main", label: "SMS" },
  expiresAt,
  serverTime,
} as const;
const deliveryActions = {
  resend: { ...available, target: sms },
  select: { ...available, choices: [{ ...sms, ...available }] },
} as const;
const subjectCodes: Partial<Record<ErrorCode, "challenge" | "operation">> = {
  incorrect_code: "challenge",
  challenge_unavailable: "challenge",
  challenge_state_conflict: "challenge",
  operation_unavailable: "operation",
  operation_state_conflict: "operation",
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const merge = (base: unknown, overrides: unknown): unknown => {
  if (overrides === undefined) return base;
  if (!isRecord(base) || !isRecord(overrides)) return overrides;
  const keys = new Set([...Object.keys(base), ...Object.keys(overrides)]);
  return Object.fromEntries([...keys].map((key) => [key, merge(base[key], overrides[key])]));
};

const validate = <S extends Schema.Decoder<unknown>>(
  name: string,
  schema: S,
  value: unknown,
): S["Type"] => {
  const result = Schema.decodeUnknownResult(schema)(value);
  if (result._tag === "Failure")
    throw new TypeError(`Invalid ${name} fixture: ${result.failure.message}`);
  return result.success;
};

export const challengeSnapshot = (
  overrides: Overrides<ChallengeDecodeDto> = {},
): ChallengeDecodeDto =>
  validate(
    "challenge snapshot",
    ChallengeSnapshot,
    merge(
      {
        ...subject,
        challengeId: "ch_test",
        state: "accepted",
        actions: { verify: available, cancel: available, ...deliveryActions },
      },
      overrides,
    ),
  );

/** An external-code delivery operation. */
export const deliverySnapshot = (overrides: Overrides<DeliveryDecodeDto> = {}): DeliveryDecodeDto =>
  validate(
    "delivery snapshot",
    DeliverySnapshot,
    merge(
      {
        ...subject,
        state: "accepted",
        actions: { submitCode: available, close: available, ...deliveryActions },
      },
      overrides,
    ),
  );

export const verificationReceipt = (
  overrides: Overrides<VerificationDecodeDto> = {},
): VerificationDecodeDto =>
  validate(
    "verification receipt",
    VerificationResult,
    merge(
      {
        projectId,
        verificationId: "ver_test",
        challengeId: "ch_test",
        purpose: "login",
        contextId: "session",
        verifiedAt: serverTime,
      },
      overrides,
    ),
  );

/**
 * A router error envelope. Codes the router only raises for a resolved subject embed a default
 * snapshot; pass `challenge` or `operation` to embed one for other refusals.
 */
export const apiError = (code: ErrorCode, overrides: ApiErrorOverrides = {}): ApiErrorBody => {
  const { challenge, operation, ...fields } = overrides;
  const embedded = subjectCodes[code];
  return validate("API error", ErrorBody, {
    error: {
      code,
      message: errorMessages[code],
      requestId: "req_test",
      ...fields,
      ...(challenge !== undefined || embedded === "challenge"
        ? { challenge: challengeSnapshot(challenge) }
        : {}),
      ...(operation !== undefined || embedded === "operation"
        ? { operation: deliverySnapshot(operation) }
        : {}),
    },
  });
};

/** An administration project resource and the ETag the router returns with it. */
export const project = (overrides: Overrides<ProjectDecodeDto> = {}): ProjectFixture => {
  const body = validate(
    "project",
    ProjectSnapshot,
    merge(
      {
        id: projectId,
        state: "active",
        revision: 1,
        settings: { authorizationRequired: true, sendLimit15m: 5, sendLimit24h: 20 },
        grants: [{ id: "grant_test", principalId: "backend", grantedAt: serverTime }],
        createdAt: serverTime,
      },
      overrides,
    ),
  );
  return { body, etag: `"${String(body.revision)}"` };
};

/**
 * A wire response for a `fetch` stub. An error body gets its code's status and a `Retry-After`
 * derived from `retryAt`, as the router sends them.
 */
export const toResponse = (body: unknown, options: ResponseOptions = {}): Response => {
  const error = Schema.is(ErrorBody)(body) ? body.error : undefined;
  const headers = new Headers(
    Effect.runSync(responseHeaders(options.replayed ?? false, error?.retryAt)),
  );
  headers.set("x-request-id", options.requestId ?? error?.requestId ?? "req_test");
  if (options.etag !== undefined) headers.set("etag", options.etag);
  return Response.json(body, {
    status: options.status ?? (error === undefined ? 200 : statusForError(error.code)),
    headers,
  });
};
