import { SqlClient } from "effect/sql";
import { Effect, Schema } from "effect";
import { rows } from "../database/query.js";
import type { Settings } from "../config/config.js";
import type { RouteFacts, RouteStep } from "../runtime/route.js";
export interface QuotaScope {
  readonly scope: "recipient" | "project" | "shared" | "deployment";
  readonly scopeId: string;
}
export interface Limit extends QuotaScope {
  readonly kind: "create" | "send" | "guess" | "admission";
  readonly maximum: number;
  readonly windowMs: number;
}
const window15m = 900000;
const window24h = 86400000;
export const recipientLimit = (token: string, kind: Limit["kind"], maximum: number): Limit => ({
  scope: "recipient",
  scopeId: token,
  kind,
  maximum,
  windowMs: window15m,
});
export const recipientGuessLimits = (settings: Settings, token: string): readonly Limit[] =>
  settings.recipientGuessLimit15m === null
    ? []
    : [recipientLimit(token, "guess", settings.recipientGuessLimit15m)];
export const admissionLimit = (token: string): Limit => ({
  scope: "recipient",
  scopeId: token,
  kind: "admission",
  maximum: 1,
  windowMs: 30000,
});
const sendWindows = (
  scope: QuotaScope,
  limits: { readonly sendLimit15m: number; readonly sendLimit24h: number },
): readonly Limit[] => [
  { ...scope, kind: "send", maximum: limits.sendLimit15m, windowMs: window15m },
  { ...scope, kind: "send", maximum: limits.sendLimit24h, windowMs: window24h },
];
/** Limits every send of this project to this recipient shares, whichever provider it uses. */
export const commonSendLimits = (
  settings: Settings,
  token: string,
  project: RouteFacts["project"],
): readonly Limit[] => [
  ...sendWindows({ scope: "project", scopeId: project.id }, project),
  recipientLimit(token, "send", settings.recipientSendLimit15m),
  ...sendWindows(
    { scope: "deployment", scopeId: "" },
    {
      sendLimit15m: settings.deploymentSendLimit15m,
      sendLimit24h: settings.deploymentSendLimit24h,
    },
  ),
];
export const providerSendLimits = (step: RouteStep): readonly Limit[] =>
  step.allowances.flatMap((allowance) =>
    sendWindows({ scope: "shared", scopeId: allowance.id }, allowance),
  );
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
const Block = Schema.Struct({
  scope: Schema.String,
  scope_id: Schema.String,
  kind: Schema.String,
  retry_at: Schema.Date,
});
/** Exhausted limits and provider restrictions that delay a send, read in one statement. */
export type Block = typeof Block.Type;
export const loadBlocks = (
  limits: readonly Limit[],
  time: Date,
  providerIds: readonly string[] = [],
) =>
  Effect.gen(function* () {
    if (limits.length === 0 && providerIds.length === 0) return [];
    const unique = [...new Map(limits.map((limit) => [JSON.stringify(limit), limit])).values()];
    const sql = yield* SqlClient.SqlClient;
    return yield* rows(
      Block,
      sql`SELECT l.scope,l."scopeId" AS scope_id,l.kind,
        max(blocking.occurred_at + l."windowMs" * interval '1 millisecond') AS retry_at
      FROM jsonb_to_recordset(${JSON.stringify(unique)}::jsonb)
        AS l(scope text, "scopeId" text, kind text, maximum integer, "windowMs" integer)
      CROSS JOIN LATERAL (
        SELECT u.occurred_at FROM otp_router.quota_usage u
        WHERE u.scope = l.scope AND u.scope_id = l."scopeId" AND u.kind = l.kind
          AND u.occurred_at > ${time}::timestamptz - l."windowMs" * interval '1 millisecond'
        ORDER BY u.occurred_at DESC OFFSET l.maximum - 1 LIMIT 1
      ) blocking GROUP BY l.scope,l."scopeId",l.kind
      UNION ALL SELECT 'provider',provider_instance_id,'send',retry_at FROM otp_router.provider_restrictions
        WHERE retry_at > ${time} AND provider_instance_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(providerIds)}::jsonb))`,
    );
  });
const latest = (blocks: readonly Block[]) =>
  blocks.length === 0
    ? undefined
    : new Date(Math.max(...blocks.map((block) => block.retry_at.getTime()))).toISOString();
/** When every given limit next admits an event, or undefined when all admit one now. */
export const quotaRetryAt = (blocks: readonly Block[], limits: readonly Limit[]) =>
  latest(
    blocks.filter((block) =>
      limits.some(
        (limit) =>
          limit.scope === block.scope &&
          limit.scopeId === block.scope_id &&
          limit.kind === block.kind,
      ),
    ),
  );
export const restrictedUntil = (blocks: readonly Block[], providerId: string) =>
  latest(blocks.filter((block) => block.scope === "provider" && block.scope_id === providerId));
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
