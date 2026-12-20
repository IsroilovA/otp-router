import { PgClient } from "@effect/sql-pg";
import { Effect, Schema } from "effect";
import { Digest, digest, equalDigest, operationIdentity, type CryptoConfig } from "../crypto.js";
import { rows } from "../database/query.js";
import { isOpen, lockOperation } from "../delivery/store.js";
import type { LockedOperation } from "../delivery/work.js";
import { DomainError } from "../errors.js";

type Capability = "managed" | "external";
const retentionDays = { managed: 1, external: 7 } satisfies Record<Capability, number>;
const Response = Schema.Struct({ outcome: Schema.String, body: Schema.Unknown });
const Receipt = Schema.Struct({
  operation_id: Schema.String,
  fingerprint: Digest,
  code_fingerprint: Schema.NullOr(Digest),
  response: Response,
});

/** One idempotent mutation. A code is fingerprinted apart from the other input, so it can be erased. */
export interface RequestIdentity {
  readonly identity: string;
  readonly capability: Capability;
  readonly input: object;
  readonly code: string | undefined;
}
export const requestIdentity = (
  config: CryptoConfig,
  capability: Capability,
  request: {
    readonly projectId: string;
    readonly key: string;
    readonly action: string;
    readonly target?: string;
    readonly input: object;
    readonly code?: string | undefined;
  },
): RequestIdentity => ({
  identity: operationIdentity(config.deploymentId, request.projectId, {
    name: `${capability}:${request.action}`,
    target: request.target ?? "",
    key: request.key,
  }),
  capability,
  input: request.input,
  code: request.code,
});
const fingerprint = (config: CryptoConfig, request: RequestIdentity, keyId?: string) =>
  digest(
    config.fingerprint,
    [1, "request", config.deploymentId, request.identity, request.input],
    keyId,
  );
const codeFingerprint = (config: CryptoConfig, request: RequestIdentity, keyId?: string) =>
  digest(
    config.fingerprint,
    [1, "request-code", config.deploymentId, request.identity, request.code],
    keyId,
  );
const readReceipt = ({ identity, capability }: RequestIdentity) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    return (yield* rows(
      Receipt,
      sql`SELECT operation_id,fingerprint,code_fingerprint,response FROM otp_router.request_receipts WHERE identity = ${identity} AND capability = ${capability}`,
    ))[0];
  });

/** Serialize this request with its repeats, then return the result an earlier one committed. */
export const replay = <A extends object, I>(
  config: CryptoConfig,
  request: RequestIdentity,
  schema: Schema.Codec<A, I>,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    // hashtextextended collisions serialize requests, but cannot merge their SHA-256 identities.
    yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(${request.identity},0))`.pipe(
      Effect.mapError((error) =>
        error.reason._tag === "LockTimeoutError"
          ? new DomainError({ code: "request_in_progress" })
          : error,
      ),
    );
    const found = yield* readReceipt(request);
    if (found === undefined) return undefined;
    // Closing or expiring the operation erases the code fingerprint, so compare only after its
    // lock is held. The receipt outlives deleted history.
    yield* lockOperation(found.operation_id).pipe(
      Effect.catchTag("DomainError", () => Effect.undefined),
    );
    const receipt = yield* readReceipt(request);
    if (receipt === undefined) return undefined;
    const matches =
      equalDigest(
        fingerprint(config, request, receipt.fingerprint.keyId).value,
        receipt.fingerprint.value,
      ) &&
      (receipt.code_fingerprint === null ||
        equalDigest(
          codeFingerprint(config, request, receipt.code_fingerprint.keyId).value,
          receipt.code_fingerprint.value,
        ));
    if (!matches) return yield* new DomainError({ code: "idempotency_conflict" });
    return yield* Schema.decodeUnknownEffect(schema)({ ...receipt.response, replayed: true });
  });
export const saveResult = <A extends typeof Response.Type>(
  config: CryptoConfig,
  request: RequestIdentity,
  { operation, time }: LockedOperation,
  response: A,
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const retainUntil = new Date(time.getTime() + retentionDays[request.capability] * 86400000);
    const code =
      request.code !== undefined && isOpen(operation)
        ? sql.json(codeFingerprint(config, request))
        : null;
    yield* sql`INSERT INTO otp_router.request_receipts(identity,capability,project_id,operation_id,fingerprint,code_fingerprint,response,created_at,retain_until)
      VALUES (${request.identity},${request.capability},${operation.project_id},${operation.id},${sql.json(fingerprint(config, request))},${code},${sql.json({ outcome: response.outcome, body: response.body })},${time},${retainUntil})`;
    return response;
  });
