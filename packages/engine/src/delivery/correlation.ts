import { createHmac } from "node:crypto";
import type { CryptoConfig } from "../crypto.js";
import { Data, Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { CorrelationReference } from "../providers/contract.js";
import { rows, single } from "../database/query.js";

export class CorrelationConflict extends Data.TaggedError("CorrelationConflict")<{}> {}
export const attemptReference = (id: string) => `attempt:${id}`;
const privateReference = (config: CryptoConfig, purpose: string, value: string) =>
  createHmac("sha256", Buffer.from(config.recipientKey, "base64url"))
    .update(JSON.stringify([purpose, config.deploymentId, value]))
    .digest("hex");
export const providerReference = (config: CryptoConfig, id: string) =>
  `provider:${privateReference(config, "provider-reference", id)}`;
export const callbackIdentity = (config: CryptoConfig, id: string) =>
  privateReference(config, "callback-deduplication", id);
export const correlationKey = (config: CryptoConfig, reference: CorrelationReference) => {
  switch (reference._tag) {
    case "Attempt":
      return attemptReference(reference.attemptId);
    case "ProviderRequest":
      return providerReference(config, reference.providerRequestId);
  }
};
export const findCorrelation = (providerId: string, reference: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return (yield* rows(
      Schema.Struct({ attempt_id: Schema.String }),
      sql`SELECT attempt_id FROM otp_router.provider_correlations WHERE provider_instance_id = ${providerId} AND reference = ${reference}`,
    ))[0]?.attempt_id;
  });
// The caller holds the provider inbox lock before adding an alias.
export const registerCorrelation = (providerId: string, reference: string, attemptId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const stored = yield* single(
      Schema.Struct({ attempt_id: Schema.String }),
      sql`INSERT INTO otp_router.provider_correlations(provider_instance_id,reference,attempt_id) VALUES (${providerId},${reference},${attemptId})
        ON CONFLICT (provider_instance_id,reference) DO SELECT RETURNING attempt_id`,
    );
    if (stored.attempt_id !== attemptId) return yield* Effect.fail(new CorrelationConflict());
  });
