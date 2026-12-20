import { revalidateRoute, type PreparedRoute } from "../runtime/resolve.js";
import { randomUUID } from "node:crypto";
import { PgClient } from "@effect/sql-pg";
import { Effect } from "effect";
import type { RuntimeConfiguration } from "../config/config.js";
import { databaseTime } from "../database/transaction.js";
import { digest, equalDigest, encrypt, recipientToken } from "../crypto.js";
import { DomainError } from "../errors.js";
import { enqueueExpiry } from "../queue/jobs.js";
import { cooldownEnd } from "./actions.js";
import type { PrepareInput } from "./contracts.js";
import type { Operation } from "./records.js";
import { availableProviders, loadSendFacts, resolveChoice } from "./eligibility.js";
import { admissionLimit, countQuotas, lockQuotas, quotaRetryAt, recipientLimit } from "./quotas.js";
import { findSecrets, lockOperation } from "./store.js";
import { lockOperationProject } from "./read.js";
import { deliveryTransaction } from "./transaction.js";
import { createIntent, schedule } from "./schedule.js";
import { register, requireWork, updateOperation, type LockedOperation } from "./work.js";

const insertOperation = (operation: Operation) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient;
    const { snapshot } = operation;
    yield* sql`INSERT INTO otp_router.delivery_operations(id,project_id,owner,purpose,context_id,integration_reference,recipient_token,policy_id,policy_revision,authorization_required,state,created_at,expires_at,initial_position,next_user_send_at) VALUES (${operation.id},${operation.project_id},${operation.owner},${operation.purpose},${operation.context_id},${operation.integration_reference},${operation.recipient_token},${operation.policy_id},${snapshot.policyRevision},${snapshot.authorizationRequired},${operation.state},${operation.created_at},${operation.expires_at},${operation.initial_position},${operation.next_user_send_at})`;
    const steps = snapshot.providers.map((provider, position) => ({ ...provider, position }));
    // A template can be JSON null, which a record set would turn into an SQL null.
    yield* sql`INSERT INTO otp_router.operation_route_steps(operation_id,position,provider_instance_id,label,plugin_id,contract_version,channel,resolved_locale,template,send_timeout_ms,min_delivery_window_ms,account_id,instance_revision,min_code_length,max_code_length,manual_selection_allowed)
      SELECT ${operation.id}::uuid,s.position,s."providerInstanceId",s.label,s."pluginId",s."contractVersion",s.channel,s."resolvedLocale",COALESCE(s.template,'null'::jsonb),s."sendTimeoutMs",s."minDeliveryWindowMs",s."accountId",s."instanceRevision",s."minCodeLength",s."maxCodeLength",s."manualSelectionAllowed"
      FROM jsonb_to_recordset(${JSON.stringify(steps)}::jsonb) AS s(position integer,"providerInstanceId" text,label text,"pluginId" text,"contractVersion" integer,channel text,"resolvedLocale" text,template jsonb,"sendTimeoutMs" bigint,"minDeliveryWindowMs" bigint,"accountId" text,"instanceRevision" integer,"minCodeLength" integer,"maxCodeLength" integer,"manualSelectionAllowed" boolean)`;
  });

export interface Admission {
  readonly route: PreparedRoute;
  readonly projectId: string;
  readonly owner: Operation["owner"];
  // Admission time starts the lifetime, after waiting for the quota locks.
  readonly expiresAt: (time: Date) => Date;
}
export const admitOperation = (
  config: RuntimeConfiguration,
  input: Omit<PrepareInput, "expiresAt">,
  admission: Admission,
) =>
  Effect.gen(function* () {
    const { projectId, owner } = admission;
    const route = yield* revalidateRoute(projectId, admission.route);
    const { policyId, policyRevision, policy, providers } = admission.route;
    if (owner === "external" && !policy.external)
      return yield* new DomainError({ code: "policy_not_allowed" });
    const token = recipientToken(config.settings.crypto, projectId, input.recipient.phoneNumber);
    const limits = [
      recipientLimit(token, "create", config.settings.recipientCreateLimit15m),
      admissionLimit(token),
    ];
    yield* lockQuotas(limits);
    const readAt = performance.now();
    const time = yield* databaseTime;
    const expiresAt = admission.expiresAt(time);
    if (
      expiresAt <= time ||
      expiresAt.getTime() - time.getTime() > policy.maxLifetimeSeconds * 1000
    )
      return yield* new DomainError({ code: "invalid_request" });
    const facts = yield* loadSendFacts(config.settings, token, { route, time, also: limits });
    const limited = quotaRetryAt(facts.blocks, limits);
    if (limited !== undefined)
      return yield* new DomainError({ code: "rate_limited", retryAt: limited });
    const snapshot = {
      policyId,
      policyRevision,
      policy,
      authorizationRequired: route.project.authorizationRequired,
      providers,
    };
    const target = yield* resolveChoice(
      policy,
      input.deliveryChoice,
      availableProviders(facts, { snapshot, recipient_token: token, expires_at: expiresAt }),
      { earliest: time, expiresAt },
    );
    const operation: Operation = {
      id: randomUUID(),
      project_id: projectId,
      owner,
      purpose: input.purpose,
      context_id: input.contextId,
      integration_reference: input.integrationReference ?? null,
      recipient_token: token,
      policy_id: policyId,
      snapshot,
      state: "prepared",
      created_at: time,
      expires_at: expiresAt,
      terminal_at: null,
      history_updated_at: time,
      public_revision: 0,
      public_snapshot: null,
      processing_started: false,
      routing_revision: 1,
      automatic_stopped: false,
      recipient_invalid: false,
      current_attempt_id: null,
      initial_position: target.position,
      next_user_send_at: time,
    };
    yield* insertOperation(operation);
    const sql = yield* PgClient.PgClient;
    yield* sql`INSERT INTO otp_router.delivery_secrets(operation_id,phone) VALUES (${operation.id},${sql.json(encrypt(config.settings.crypto, { projectId, operationId: operation.id }, "phone", input.recipient.phoneNumber))})`;
    yield* countQuotas(limits, operation.id, time);
    yield* enqueueExpiry(operation.id, expiresAt);
    const locked = register(yield* requireWork, operation, { attempts: [], time, readAt, route });
    locked.stale = true;
    return locked;
  });
const codeFingerprint = (
  config: RuntimeConfiguration,
  operation: Operation,
  code: string,
  keyId?: string,
) =>
  digest(
    config.settings.crypto.fingerprint,
    [
      1,
      "delivery-code",
      config.settings.crypto.deploymentId,
      operation.project_id,
      operation.id,
      code,
    ],
    keyId,
  );
/** Attach the only code this operation will ever deliver and queue its first send. */
export const attachCode = (
  config: RuntimeConfiguration,
  locked: LockedOperation,
  code: string,
  principalGrantId: string,
) =>
  Effect.gen(function* () {
    const { operation, time } = locked;
    if (operation.state === "closed" || operation.state === "expired")
      return yield* new DomainError({ code: "operation_unavailable" });
    if (operation.state === "active") {
      const saved = (yield* findSecrets(operation.id)).code_fingerprint;
      if (
        saved === null ||
        !equalDigest(codeFingerprint(config, operation, code, saved.keyId).value, saved.value)
      )
        return yield* new DomainError({ code: "operation_state_conflict" });
      return;
    }
    // Provider changes affect new attachments, not comparison with a saved code.
    for (const provider of operation.snapshot.providers) {
      if (code.length < provider.minCodeLength || code.length > provider.maxCodeLength)
        return yield* new DomainError({ code: "invalid_request" });
    }
    const intentId = yield* createIntent(locked, "initial", principalGrantId);
    const sql = yield* PgClient.PgClient;
    yield* sql`UPDATE otp_router.delivery_secrets SET code = ${sql.json(encrypt(config.settings.crypto, { projectId: operation.project_id, operationId: operation.id }, "code", code))}, code_fingerprint = ${sql.json(codeFingerprint(config, operation, code))} WHERE operation_id = ${operation.id} AND code IS NULL`;
    updateOperation(locked, { state: "active", next_user_send_at: cooldownEnd(operation, time) });
    yield* schedule(locked, {
      position: operation.initial_position,
      reason: "initial",
      intentId,
    });
  });
/** Apply a due expiry. Earlier wakeups and repeats change nothing. */
export const expireOperation = (config: RuntimeConfiguration, id: string) =>
  deliveryTransaction(
    config,
    lockOperationProject(id).pipe(Effect.andThen(lockOperation(id)), Effect.asVoid),
  );
