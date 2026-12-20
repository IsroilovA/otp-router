import type { PgClient } from "@effect/sql-pg";
import { Context, Data, Effect, Layer, Schema, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import { assertCapabilities } from "../config/deployment.js";
import type { RuntimeConfiguration } from "../config/config.js";
import { RouterConfig } from "../config/runtime.js";
import { rows } from "../database/query.js";
import { transaction } from "../database/transaction.js";
import { count } from "../diagnostics/metrics.js";
import { canonical } from "../crypto.js";
import type {
  CallbackError,
  CallbackInput,
  CallbackResult,
  NormalizedDeliveryEvent,
} from "../providers/contract.js";
import type { Queue } from "../queue/client.js";
import { InstanceSettings } from "../runtime/contracts.js";
import { secretVersion } from "../runtime/providers.js";
import { findAccount, findInstance } from "../runtime/store.js";
import { ingestEvents, type CallbackEvidence } from "./callbacks.js";
import type { DeliveryOwner } from "./owner.js";
export interface ProviderCallbackRequest {
  readonly providerInstanceId: string;
  readonly callback: CallbackInput;
}
export class ProviderCallbackError extends Data.TaggedError("ProviderCallbackError")<{
  readonly code: "invalid" | "unauthorized" | "unknown_instance" | "temporarily_unavailable";
}> {}
export class ProviderCallbacks extends Context.Service<
  ProviderCallbacks,
  {
    readonly decode: (
      input: ProviderCallbackRequest,
    ) => Effect.Effect<CallbackResult, ProviderCallbackError>;
    readonly ingest: (input: ProviderCallbackRequest) => Effect.Effect<void, ProviderCallbackError>;
  }
>()("otp-router/ProviderCallbacks") {}

// Callback traffic is unauthenticated until checked. It may occupy only part of the ten-connection
// pool, and the timeout also bounds how long a waiting request keeps its body in memory.
const CALLBACK_CONCURRENCY = 4;
const CALLBACK_TIMEOUT = "10 seconds";

const loadCallback = (config: RuntimeConfiguration, instanceId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* assertCapabilities(config);
    const instance = yield* findInstance(instanceId);
    const account = yield* findAccount(instance.data.accountId);
    const adapter = config.adapters.get(account.data.adapterId);
    if (adapter === undefined)
      return yield* new ProviderCallbackError({ code: "unknown_instance" });
    const versions = yield* rows(
      Schema.Struct({ id: Schema.String }),
      sql`SELECT id FROM otp_router.account_secret_versions WHERE account_id = ${account.id} AND purpose = 'callback' AND NOT revoked AND ciphertext IS NOT NULL ORDER BY created_at DESC`,
    );
    const secrets = yield* Effect.forEach(versions, ({ id }) =>
      secretVersion(config, account.id, "callback", id),
    );
    const revisions = yield* rows(
      Schema.Struct({ revision: Schema.Int, settings: InstanceSettings }),
      sql`SELECT v.revision,v.settings FROM otp_router.instance_revisions v
        WHERE v.instance_id = ${instance.id}
          AND ((${instance.state !== "retired"} AND v.revision = ${instance.configuration_revision})
            OR EXISTS (SELECT 1 FROM otp_router.operation_route_steps s WHERE s.provider_instance_id = v.instance_id AND s.instance_revision = v.revision)
            OR EXISTS (SELECT 1 FROM otp_router.callback_inbox i WHERE i.provider_instance_id = v.instance_id AND i.instance_revisions @> jsonb_build_array(v.revision)))
        ORDER BY v.revision DESC`,
    );
    return { adapter, identity: account.data.identity, secrets, revisions };
  });

export const ProviderCallbacksLive = Layer.effect(
  ProviderCallbacks,
  Effect.gen(function* () {
    const config = yield* RouterConfig;
    const context = yield* Effect.context<
      PgClient.PgClient | SqlClient.SqlClient | Queue | DeliveryOwner
    >();
    const permits = yield* Semaphore.make(CALLBACK_CONCURRENCY);
    const bounded = <A, E>(work: Effect.Effect<A, E>) =>
      permits.withPermit(work).pipe(
        Effect.timeoutOrElse({
          duration: CALLBACK_TIMEOUT,
          orElse: () => new ProviderCallbackError({ code: "temporarily_unavailable" }),
        }),
      );
    // Anyone can call this endpoint, so check signatures only after releasing the connection.
    const authenticate = (input: ProviderCallbackRequest) =>
      Effect.gen(function* () {
        const { adapter, identity, secrets, revisions } = yield* transaction(
          loadCallback(config, input.providerInstanceId),
        );
        const candidates = [];
        for (const callbackSecrets of secrets)
          for (const { revision, settings } of revisions) {
            const callback = yield* adapter.makeCallback({
              identity,
              execution: settings.execution,
              callbackSecrets,
            });
            if (callback !== undefined) candidates.push({ revision, callback });
          }
        if (candidates.length === 0 && secrets.length > 0)
          return yield* new ProviderCallbackError({ code: "unknown_instance" });
        return yield* decodeCandidates(input.callback, candidates);
      }).pipe(
        Effect.provide(context),
        Effect.mapError((error) =>
          error instanceof ProviderCallbackError
            ? error
            : new ProviderCallbackError({
                code:
                  error._tag === "DomainError" && error.code === "resource_not_found"
                    ? "unknown_instance"
                    : "temporarily_unavailable",
              }),
        ),
      );
    return {
      decode: (input) => bounded(authenticate(input).pipe(Effect.map(({ result }) => result))),
      ingest: (input) =>
        bounded(
          Effect.gen(function* () {
            const { result, events } = yield* authenticate(input);
            if (result._tag !== "Events")
              return yield* new ProviderCallbackError({ code: "invalid" });
            yield* ingestEvents(config, input.providerInstanceId, events).pipe(
              Effect.provide(context),
              Effect.mapError(() => new ProviderCallbackError({ code: "temporarily_unavailable" })),
            );
            yield* count("callback", "ingested");
          }),
        ),
    };
  }),
);

const decodeCandidates = (
  input: CallbackInput,
  candidates: readonly {
    readonly revision: number;
    readonly callback: (input: CallbackInput) => Effect.Effect<CallbackResult, CallbackError>;
  }[],
) =>
  Effect.gen(function* () {
    const evidence = new Map<
      string,
      { readonly event: NormalizedDeliveryEvent; readonly revisions: Set<number> }
    >();
    let handshake: Extract<CallbackResult, { _tag: "Handshake" }> | undefined;
    let authenticated = false;
    let invalid = false;
    for (const candidate of candidates) {
      const decoded = yield* candidate.callback(input).pipe(
        Effect.map((result) => ({ status: "matched" as const, result })),
        Effect.catchTags({
          CallbackAuthenticationError: () => Effect.succeed({ status: "unauthorized" as const }),
          CallbackFormatError: () => Effect.succeed({ status: "invalid" as const }),
        }),
      );
      if (decoded.status !== "matched") {
        invalid ||= decoded.status === "invalid";
        continue;
      }
      authenticated = true;
      if (decoded.result._tag === "Handshake") {
        handshake ??= decoded.result;
        continue;
      }
      for (const event of decoded.result.events) {
        const key = canonical(event);
        const match = evidence.get(key) ?? { event, revisions: new Set<number>() };
        match.revisions.add(candidate.revision);
        evidence.set(key, match);
      }
    }
    if (!authenticated)
      return yield* new ProviderCallbackError({ code: invalid ? "invalid" : "unauthorized" });
    const events: readonly CallbackEvidence[] = [...evidence.values()].map(
      ({ event, revisions }) => ({ ...event, instanceRevisions: [...revisions] }),
    );
    const result: CallbackResult = handshake ?? {
      _tag: "Events",
      events: [...evidence.values()].map(({ event }) => event),
    };
    return { result, events };
  });
