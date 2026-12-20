import { findProject } from "../projects/store.js";
import { SqlClient } from "effect/sql";
import { Effect, Schema } from "effect";
import { rows } from "../database/query.js";
import { DomainError } from "../errors.js";
import type { Settings } from "../config/config.js";
export interface QuotaScope {
  readonly scope: "recipient" | "project" | "shared" | "deployment";
  readonly scopeId: string;
}
export interface Limit extends QuotaScope {
  readonly kind: "create" | "send" | "guess" | "admission";
  readonly maximum: number;
  readonly windowMs: number;
}
export const recipientLimit = (token: string, kind: Limit["kind"], maximum: number): Limit => ({
  scope: "recipient",
  scopeId: token,
  kind,
  maximum,
  windowMs: 900000,
});
export const recipientGuessLimits = (settings: Settings, token: string): readonly Limit[] =>
  settings.recipientGuessLimit15m === null
    ? []
    : [recipientLimit(token, "guess", settings.recipientGuessLimit15m)];
export const commonSendLimits = (settings: Settings, token: string, projectId: string) =>
  Effect.gen(function* () {
    const project = yield* findProject(projectId);
    return [
      {
        scope: "project",
        scopeId: projectId,
        kind: "send",
        maximum: project.send_limit_15m,
        windowMs: 900000,
      },
      {
        scope: "project",
        scopeId: projectId,
        kind: "send",
        maximum: project.send_limit_24h,
        windowMs: 86400000,
      },
      recipientLimit(token, "send", settings.recipientSendLimit15m),
      {
        scope: "deployment",
        scopeId: "",
        kind: "send",
        maximum: settings.deploymentSendLimit15m,
        windowMs: 900000,
      },
      {
        scope: "deployment",
        scopeId: "",
        kind: "send",
        maximum: settings.deploymentSendLimit24h,
        windowMs: 86400000,
      },
    ] satisfies readonly Limit[];
  });
export const providerSendLimits = (providerId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const instance = (yield* rows(
      Schema.Struct({ account_id: Schema.String }),
      sql`SELECT account_id FROM otp_router.provider_instances WHERE id = ${providerId}`,
    ))[0];
    if (instance === undefined) return yield* new DomainError({ code: "resource_not_found" });
    const scopes = yield* rows(
      Schema.Struct({ id: Schema.String, send_limit_15m: Schema.Int, send_limit_24h: Schema.Int }),
      sql`SELECT id,send_limit_15m,send_limit_24h FROM otp_router.allowance_scopes WHERE id IN (
        SELECT scope_id FROM otp_router.instance_allowances WHERE instance_id = ${providerId}
        UNION SELECT scope_id FROM otp_router.account_allowances WHERE account_id = ${instance.account_id}
      )`,
    );
    const limits: Limit[] = [];
    for (const scope of scopes) {
      limits.push(
        {
          scope: "shared",
          scopeId: scope.id,
          kind: "send",
          maximum: scope.send_limit_15m,
          windowMs: 900000,
        },
        {
          scope: "shared",
          scopeId: scope.id,
          kind: "send",
          maximum: scope.send_limit_24h,
          windowMs: 86400000,
        },
      );
    }
    return limits;
  });
export const sendLimits = (
  settings: Settings,
  token: string,
  providerId: string,
  projectId: string,
) =>
  Effect.gen(function* () {
    return [
      ...(yield* commonSendLimits(settings, token, projectId)),
      ...(yield* providerSendLimits(providerId)),
    ];
  });
// Lock order: project, request idempotency, sorted quota identities, operation, then challenge.
// Callers must acquire quotas before row locks to avoid cross-operation deadlocks.
export const lockQuotas = (scopes: readonly QuotaScope[]) =>
  Effect.gen(function* () {
    const keys = [
      ...new Set(scopes.map(({ scope, scopeId }) => `quota:${JSON.stringify([scope, scopeId])}`)),
    ].sort();
    if (keys.length === 0) return;
    const sql = yield* SqlClient.SqlClient;
    // The ordered subquery fixes acquisition order before the volatile lock calls run.
    yield* sql`SELECT pg_advisory_xact_lock(hashtextextended(key,0)) FROM (
      SELECT key FROM jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb) WITH ORDINALITY AS k(key,position)
      ORDER BY position OFFSET 0) ordered`;
  });
export const quotaBlocks = (limits: readonly Limit[], time: Date) =>
  Effect.gen(function* () {
    if (limits.length === 0) return [];
    const sql = yield* SqlClient.SqlClient;
    return yield* rows(
      Schema.Struct({ scope: Schema.String, scope_id: Schema.String, retry_at: Schema.Date }),
      sql`SELECT l.scope, l."scopeId" AS scope_id,
        max(blocking.occurred_at + l."windowMs" * interval '1 millisecond') AS retry_at
      FROM jsonb_to_recordset(${JSON.stringify(limits)}::jsonb)
        AS l(scope text, "scopeId" text, kind text, maximum integer, "windowMs" integer)
      CROSS JOIN LATERAL (
        SELECT u.occurred_at FROM otp_router.quota_usage u
        WHERE u.scope = l.scope AND u.scope_id = l."scopeId" AND u.kind = l.kind
          AND u.occurred_at > ${time}::timestamptz - l."windowMs" * interval '1 millisecond'
        ORDER BY u.occurred_at DESC OFFSET l.maximum - 1 LIMIT 1
      ) blocking GROUP BY l.scope,l."scopeId"`,
    );
  });
export const quotaRetryAt = (limits: readonly Limit[], time: Date) =>
  quotaBlocks(limits, time).pipe(
    Effect.map((blocks) =>
      blocks
        .map((block) => block.retry_at.toISOString())
        .sort()
        .at(-1),
    ),
  );
export const checkQuotas = (limits: readonly Limit[], time: Date) =>
  Effect.gen(function* () {
    const retryAt = yield* quotaRetryAt(limits, time);
    if (retryAt !== undefined) return yield* new DomainError({ code: "rate_limited", retryAt });
  });
// One event counts once per scope even when several windows cover that scope. Recording the same
// event again moves its usage to the later time, so dispatch extends the admission that led to it.
export const countQuotas = (limits: readonly Limit[], eventId: string, time: Date) =>
  Effect.gen(function* () {
    const usage = new Map(
      limits.map(({ scope, scopeId, kind }) => [
        JSON.stringify([scope, scopeId, kind]),
        { scope, scope_id: scopeId, kind },
      ]),
    );
    if (usage.size === 0) return;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO otp_router.quota_usage(scope,scope_id,kind,event_id,occurred_at)
      SELECT u.scope,u.scope_id,u.kind,${eventId}::uuid,${time}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify([...usage.values()])}::jsonb) AS u(scope text,scope_id text,kind text)
      ON CONFLICT (scope,scope_id,kind,event_id) DO UPDATE SET occurred_at = GREATEST(quota_usage.occurred_at,EXCLUDED.occurred_at)`;
  });

export const admissionLimit = (token: string): Limit => ({
  scope: "recipient",
  scopeId: token,
  kind: "admission",
  maximum: 1,
  windowMs: 30000,
});
