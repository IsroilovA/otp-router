import { ErrorBody, OtpRouterApi } from "@otp-router/server/api";
import { Cause, Duration, Effect, Exit, Option, Random, Schedule, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";
import { HttpApiClient } from "effect/http-api";
import type {
  AdminClientOptions,
  ClientResponse,
  ErrorCode,
  RequestOptions,
  ResponseMetadata,
} from "./contracts.js";
import { OtpRouterApiError, OtpRouterClientError } from "./errors.js";

type GeneratedClient = HttpApiClient.ForApi<typeof OtpRouterApi, never, HttpClient.HttpClient>;
const Timeout = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_147_483_647 }));
const Retry = Schema.Struct({
  attempts: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10 })),
});
const Configuration = Schema.Struct({
  bearerToken: Schema.String.check(Schema.isPattern(/^[\x21-\x7e]+$/u)),
});
const metadata = (response: HttpClientResponse.HttpClientResponse): ResponseMetadata => ({
  status: response.status,
  etag: response.headers["etag"] ?? null,
  requestId: response.headers["x-request-id"] ?? null,
  replayed: response.headers["idempotency-replayed"] === "true",
  retryAfter: response.headers["retry-after"] ?? null,
});

const baseUrl = (input: string | URL): string => {
  try {
    const url = new URL(input);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username !== "" ||
      url.password !== "" ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      throw new OtpRouterClientError("configuration");
    }
    return url.href.replace(/\/+$/u, "");
  } catch {
    throw new OtpRouterClientError("configuration");
  }
};

type Failure = OtpRouterApiError | OtpRouterClientError;

const classify = (error: unknown, response: ResponseMetadata | undefined): Failure => {
  if (response === undefined) {
    return new OtpRouterClientError(Schema.isSchemaError(error) ? "invalid_request" : "transport");
  }
  return Schema.is(ErrorBody)(error)
    ? new OtpRouterApiError(error.error, response)
    : new OtpRouterClientError("invalid_response", response);
};

// Outcomes that leave the server-side effect unknown or not yet committed.
const retryableCodes: ReadonlySet<ErrorCode> = new Set([
  "internal_error",
  "temporarily_unavailable",
  "request_in_progress",
]);
const retryable = (failure: Failure): boolean => {
  if (failure instanceof OtpRouterApiError) return retryableCodes.has(failure.code);
  switch (failure.kind) {
    case "transport":
    case "timeout":
      return true;
    case "invalid_response":
      // Proxies and load balancers answer 5xx without a router error envelope.
      return (failure.response?.status ?? 0) >= 500;
    case "configuration":
    case "invalid_request":
    case "aborted":
    case "defect":
      return false;
  }
};

/** Milliseconds the server asked to wait, from `Retry-After` or the router's `retryAt`. */
const retryAfterMillis = (failure: Failure, now: number): number => {
  const header =
    failure instanceof OtpRouterApiError
      ? failure.retryAfter
      : (failure.response?.retryAfter ?? null);
  if (header !== null && /^\d+$/u.test(header)) return Number(header) * 1000;
  const date = header ?? (failure instanceof OtpRouterApiError ? failure.retryAt : undefined);
  const at = date === undefined ? Number.NaN : Date.parse(date);
  return Number.isNaN(at) ? 0 : Math.max(0, at - now);
};

const backoffBaseMillis = 100;
const backoffCapMillis = 2_000;
// Give up instead of sleeping when the server asks for a longer pause.
const maxRetryAfterMillis = 30_000;

/** Exponential backoff with full jitter that never retries sooner than the server asked. */
const backoff = (attempts: number) =>
  Schedule.exponential(backoffBaseMillis).pipe(
    Schedule.setInputType<Failure>(),
    Schedule.while(
      ({ input, attempt, now }) =>
        attempt <= attempts &&
        retryable(input) &&
        retryAfterMillis(input, now) <= maxRetryAfterMillis,
    ),
    Schedule.modifyDelay(({ duration, input, now }) =>
      Effect.map(Random.next, (random) =>
        Math.max(
          random * Math.min(backoffCapMillis, Duration.toMillis(duration)),
          retryAfterMillis(input, now),
        ),
      ),
    ),
  );

export const makeTransport = (options: AdminClientOptions) => {
  const url = baseUrl(options.baseUrl);
  const defaultRetry = options.retry ?? { attempts: 0 };
  if (
    !Schema.is(Configuration)(options) ||
    !Schema.is(Timeout)(options.timeoutMs ?? 30_000) ||
    !Schema.is(Retry)(defaultRetry)
  ) {
    throw new OtpRouterClientError("configuration");
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  const fetch = options.fetch ?? globalThis.fetch;
  // Compile endpoint codecs once; resolve the HTTP transport in each request's context.
  const generated = Effect.runSync(
    HttpApiClient.makeWith(OtpRouterApi, {
      baseUrl: url,
      httpClient: HttpClient.makeWith(
        (request: Effect.Effect<HttpClientRequest.HttpClientRequest>) =>
          Effect.flatMap(request, HttpClient.execute),
        Effect.succeed,
      ),
    }),
  );
  return async <A, E>(
    action: (
      client: GeneratedClient,
    ) => Effect.Effect<
      readonly [A, HttpClientResponse.HttpClientResponse],
      E,
      HttpClient.HttpClient
    >,
    request: RequestOptions,
  ): Promise<ClientResponse<A>> => {
    const duration = request.timeoutMs ?? timeoutMs;
    const retry = request.retry ?? defaultRetry;
    if (!Schema.is(Timeout)(duration) || !Schema.is(Retry)(retry)) {
      throw new OtpRouterClientError("configuration");
    }
    if (request.signal?.aborted === true) throw new OtpRouterClientError("aborted");
    // Metadata of the response received by the in-flight attempt, if any.
    let response: ResponseMetadata | undefined;
    const send = Effect.flatMap(HttpClient.HttpClient, (client) =>
      action(generated).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          client.pipe(
            HttpClient.mapRequest(
              HttpClientRequest.setHeader("authorization", `Bearer ${options.bearerToken}`),
            ),
            HttpClient.transformResponse(
              Effect.tap((value) =>
                Effect.sync(() => {
                  response = metadata(value);
                }),
              ),
            ),
          ),
        ),
      ),
    );
    const attempt = Effect.suspend(() => {
      response = undefined;
      return send;
    }).pipe(
      Effect.mapError((error) => classify(error, response)),
      Effect.timeoutOrElse({
        duration: Duration.millis(duration),
        orElse: () =>
          Effect.suspend(() => Effect.fail(new OtpRouterClientError("timeout", response))),
      }),
      Effect.tapError(() =>
        Effect.sync(() => {
          response = undefined;
        }),
      ),
    );
    const program = attempt.pipe(
      Effect.retry(backoff(retry.attempts)),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error", cache: "no-store" }),
    );
    const exit = await Effect.runPromiseExit(
      program,
      request.signal === undefined ? undefined : { signal: request.signal },
    );
    if (Exit.isSuccess(exit)) {
      const [data, raw] = exit.value;
      return { data, ...metadata(raw) };
    }
    if (Cause.hasInterrupts(exit.cause)) throw new OtpRouterClientError("aborted", response);
    const failure = Cause.findErrorOption(exit.cause);
    if (Option.isNone(failure)) throw new OtpRouterClientError("defect", response);
    throw failure.value;
  };
};
