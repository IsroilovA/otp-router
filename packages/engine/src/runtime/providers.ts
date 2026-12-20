import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { RuntimeConfiguration } from "../config/config.js";
import { Ciphertext, type CryptoConfig, decrypt, encrypt } from "../crypto.js";
import { rows } from "../database/query.js";
import { DomainError } from "../errors.js";
import { validateProviderConfiguration } from "../providers/internal.js";
import { ProviderInstance, ProviderInstanceIdSchema } from "../providers/contract.js";
import type { InstanceSettings } from "./contracts.js";

export const encryptAccountSecret = (
  crypto: CryptoConfig,
  {
    accountId,
    purpose,
    version,
  }: { readonly accountId: string; readonly purpose: string; readonly version: string },
  secret: Schema.Json,
) =>
  encrypt(
    crypto,
    { projectId: `account:${accountId}`, operationId: version },
    `runtime:${purpose}`,
    JSON.stringify(secret),
  );
const decryptSecret = (
  config: RuntimeConfiguration,
  ciphertext: Ciphertext,
  secret: { readonly accountId: string; readonly purpose: string; readonly version: string },
) =>
  decrypt(
    config.settings.crypto,
    { projectId: `account:${secret.accountId}`, operationId: secret.version },
    `runtime:${secret.purpose}`,
    ciphertext,
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))));
export const secretVersion = (
  config: RuntimeConfiguration,
  accountId: string,
  purpose: string,
  version: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const record = (yield* rows(
      Schema.Struct({ ciphertext: Ciphertext }),
      sql`SELECT ciphertext FROM otp_router.account_secret_versions WHERE id = ${version} AND account_id = ${accountId} AND purpose = ${purpose} AND NOT revoked AND ciphertext IS NOT NULL`,
    ))[0];
    if (record === undefined) return yield* new DomainError({ code: "delivery_unavailable" });
    return yield* decryptSecret(config, record.ciphertext, { accountId, purpose, version });
  });
const SendAccount = Schema.Struct({
  id: Schema.String,
  adapter_id: Schema.String,
  schema_version: Schema.String,
  identity: Schema.Json,
  send_version: Schema.NullOr(Schema.String),
  ciphertext: Schema.NullOr(Ciphertext),
});
export type SendAccount = typeof SendAccount.Type;
/** Provider accounts with their current send credential, keyed by account ID. */
export const loadSendAccounts = (accountIds: readonly string[]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const accounts = yield* rows(
      SendAccount,
      sql`SELECT a.id,a.adapter_id,a.schema_version,a.identity,c.version_id AS send_version,v.ciphertext
        FROM otp_router.provider_accounts a
        LEFT JOIN otp_router.account_current_secrets c ON c.account_id = a.id AND c.purpose = 'send'
        LEFT JOIN otp_router.account_secret_versions v ON v.id = c.version_id AND NOT v.revoked
        WHERE a.id IN (SELECT jsonb_array_elements_text(${JSON.stringify(accountIds)}::jsonb))`,
    );
    return new Map(accounts.map((account) => [account.id, account]));
  });
export const providerConfiguration = (
  config: RuntimeConfiguration,
  account: SendAccount | undefined,
  options: {
    readonly instanceId: string;
    readonly revision: number;
    readonly settings: typeof InstanceSettings.Type;
  },
) =>
  Effect.gen(function* () {
    const adapter = account === undefined ? undefined : config.adapters.get(account.adapter_id);
    if (
      account === undefined ||
      adapter === undefined ||
      adapter.schemaVersion !== account.schema_version ||
      account.send_version === null ||
      account.ciphertext === null
    )
      return yield* new DomainError({ code: "delivery_unavailable" });
    const secrets = yield* decryptSecret(config, account.ciphertext, {
      accountId: account.id,
      purpose: "send",
      version: account.send_version,
    });
    const prepared = {
      instanceId: yield* Schema.decodeEffect(ProviderInstanceIdSchema)(options.instanceId),
      revision: String(options.revision),
      identity: account.identity,
      secrets,
      execution: options.settings.execution,
      templates: options.settings.templates,
      sendTimeoutMs: options.settings.sendTimeoutMs,
    };
    // Reject an incompatible stored secret before a send is committed against it.
    yield* validateProviderConfiguration(adapter.secretsSchema, secrets).pipe(
      Effect.mapError(() => new DomainError({ code: "delivery_unavailable" })),
    );
    return { definition: adapter, options: prepared };
  });
// Layer resources belong to the caller's preparation/dispatch scope, never a
// scope that ends before template resolution or the committed invocation.
export const constructProvider = (
  prepared: Effect.Success<ReturnType<typeof providerConfiguration>>,
) =>
  Layer.build(prepared.definition.make(prepared.options)).pipe(
    Effect.map((context) => Context.get(context, ProviderInstance)),
    Effect.catchTag("ProviderConfigurationError", () =>
      Effect.fail(new DomainError({ code: "delivery_unavailable" })),
    ),
  );
