import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { Principals } from "../config/config.js";
import { ApplicationAuth, RequestContext, AdminAuth, AdminContext } from "./contracts.js";
import { errorMessages } from "./errors.js";

const digest = (key: string): Buffer => createHash("sha256").update(key, "utf8").digest();

const unauthorized = (requestId: string) =>
  Effect.fail({
    error: { code: "unauthorized" as const, message: errorMessages.unauthorized, requestId },
  });

// Every configured key is compared so timing does not reveal which identity matched.
const makeAuthenticator = (identities: typeof Principals.Type) => {
  const expected = Schema.decodeUnknownSync(Principals)(identities).flatMap(({ id, keys }) =>
    keys.map((key) => ({ id, digest: digest(key) })),
  );
  return (credential: Redacted.Redacted) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const token = Redacted.value(credential);
      const supplied = digest(token);
      let id: string | undefined;
      for (const candidate of expected)
        if (timingSafeEqual(supplied, candidate.digest)) id = candidate.id;
      const requestId = randomUUID();
      if (id === undefined || request.headers["authorization"] !== `Bearer ${token}`)
        return yield* unauthorized(requestId);
      return { id, requestId, url: request.url };
    });
};

export const makeApplicationAuth = (principals: typeof Principals.Type) => {
  const authenticate = makeAuthenticator(principals);
  return Layer.succeed(ApplicationAuth, {
    bearer: (httpEffect, { credential }) =>
      Effect.gen(function* () {
        const { id, requestId, url } = yield* authenticate(credential);
        const projectId = /^\/v1\/projects\/([a-zA-Z0-9_-]+)(?:\/|$)/u.exec(url)?.[1];
        if (projectId === undefined) return yield* unauthorized(requestId);
        return yield* Effect.provideService(httpEffect, RequestContext, {
          requestId,
          projectId,
          principalId: id,
        });
      }),
  });
};
export const makeAdminAuth = (administrators: typeof Principals.Type) => {
  const authenticate = makeAuthenticator(administrators);
  return Layer.succeed(AdminAuth, {
    bearer: (httpEffect, { credential }) =>
      Effect.gen(function* () {
        const { id, requestId } = yield* authenticate(credential);
        return yield* Effect.provideService(httpEffect, AdminContext, { actorId: id, requestId });
      }),
  });
};
