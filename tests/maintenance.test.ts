import type { FixtureConfiguration as Configuration } from "./fixture.js";
import { randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleanup, invalidateRestoredOperations } from "../packages/engine/src/maintenance.js";
import { createChallenge } from "../packages/engine/src/challenges/create.js";
import type { KeyRing } from "../packages/engine/src/crypto.js";
import {
  commonSendLimits,
  loadBlocks,
  quotaRetryAt,
} from "../packages/engine/src/delivery/quotas.js";
import type { RuntimeConfiguration, Settings } from "../packages/engine/src/config/config.js";
import {
  validateDeploymentIdentity,
  validateStoredKeys,
} from "../packages/engine/src/database/compatibility.js";
import { rows } from "../packages/engine/src/database/query.js";
import { FakeProvider, ProviderInstanceIdSchema } from "../packages/engine/src/providers/index.js";
import {
  challengeIdFrom,
  type IntegrationRuntime,
  type PostgresFixture,
  startPostgres,
  startRuntime,
} from "./fixture.js";

const key = (byte: number): string => Buffer.alloc(32, byte).toString("base64url");
const keyRing = (id: string, byte: number) => ({ active: id, keys: { [id]: key(byte) } });

const configuration: Configuration = {
  settings: {
    crypto: {
      deploymentId: "maintenance-tests",
      encryption: keyRing("enc-old", 1),
      verification: keyRing("verify-old", 2),
      fingerprint: keyRing("fingerprint-old", 3),
      recipientKey: key(4),
    },
    administration: {
      principalIds: ["backend"],
      administrators: {
        admin: {
          runtimeActions: ["read", "manage", "rotate", "policy", "assign", "audit"],
          resourceIds: [],
          resourcePrefixes: [
            "restricted",
            "managed",
            "external",
            "benchmark",
            "fault",
            "fake",
            "primary",
            "secondary",
            "first",
            "second",
            "login",
            "default",
            "demo",
            "process",
            "text",
            "scope",
            "account",
            "telegram",
            "whatsapp",
            "sms",
          ],
          actions: [
            "create",
            "read",
            "list",
            "update",
            "suspend",
            "reactivate",
            "retire",
            "grant",
            "revoke",
            "audit",
          ],
          projectIds: [],
          creationPrefixes: ["demo", "alpha", "beta"],
          grantablePrincipalIds: ["backend"],
          editableSettings: ["authorizationRequired", "sendLimit15m", "sendLimit24h"],
          sendLimit15mCeiling: 1000000,
          sendLimit24hCeiling: 1000000,
          mayDisableAuthorization: true,
        },
      },
      authorizationFloor: false,
    },
    deploymentSendLimit15m: 2,
    deploymentSendLimit24h: 3,
    recipientCreateLimit15m: 5,
    recipientSendLimit15m: 10,
    recipientGuessLimit15m: 10,
  },
  fixtures: {
    defaultLocale: "en",
    fallbackLocales: [],
    policies: { login: { managed: {}, providerInstanceIds: ["fake"] } },
    purposes: { login: ["login"] },
  },
  providerFixtures: [
    FakeProvider.make({
      instanceId: Schema.decodeSync(ProviderInstanceIdSchema)("fake"),
      revision: "maintenance-fake-v1",
      identity: { account: "fixture" },
      secrets: {},
      execution: { outcome: "accepted" },
      templates: {},
    }),
  ],
};

const rotatedSettings = (settings: Settings): Settings => ({
  ...settings,
  crypto: {
    ...settings.crypto,
    encryption: {
      active: "enc-new",
      keys: { ...settings.crypto.encryption.keys, "enc-new": key(11) },
    },
    verification: {
      active: "verify-new",
      keys: { ...settings.crypto.verification?.keys, "verify-new": key(12) },
    },
    fingerprint: {
      active: "fingerprint-new",
      keys: { ...settings.crypto.fingerprint.keys, "fingerprint-new": key(13) },
    },
  },
});

const activeOnly = (ring: KeyRing): KeyRing => {
  const value = ring.keys[ring.active];
  if (value === undefined) throw new Error("The active test key is missing");
  return { active: ring.active, keys: { [ring.active]: value } };
};

const omitRetainedKey = (
  settings: Settings,
  purpose: "encryption" | "verification" | "fingerprint",
): Settings => {
  const rotated = rotatedSettings(settings);
  switch (purpose) {
    case "encryption":
      return {
        ...rotated,
        crypto: { ...rotated.crypto, encryption: activeOnly(rotated.crypto.encryption) },
      };
    case "verification":
      return {
        ...rotated,
        crypto: {
          ...rotated.crypto,
          verification: activeOnly(rotated.crypto.verification ?? { active: "", keys: {} }),
        },
      };
    case "fingerprint":
      return {
        ...rotated,
        crypto: { ...rotated.crypto, fingerprint: activeOnly(rotated.crypto.fingerprint) },
      };
  }
};

const createInput = {
  recipient: { type: "phone" as const, phoneNumber: "+998901234567" },
  purpose: "login",
  contextId: "maintenance-session",
  policyId: "login",
};

describe("database compatibility and maintenance", () => {
  let database: PostgresFixture | undefined;
  let runtime: IntegrationRuntime | undefined;

  const current = (): IntegrationRuntime => {
    if (runtime === undefined) throw new Error("Maintenance runtime is not initialized");
    return runtime;
  };

  const create = (operationKey: string) =>
    Effect.runPromise(
      current().router.create({
        principalId: "backend",
        projectId: "demo",
        key: operationKey,
        input: createInput,
        requestId: randomUUID(),
      }),
    );

  beforeAll(async () => {
    database = await startPostgres();
    runtime = await startRuntime(database.databaseUrl, configuration);
  }, 120_000);

  afterAll(async () => {
    await runtime?.close();
    await database?.close();
  });

  beforeEach(async () => {
    const harness = current();
    await harness.reset();
    await harness.run(
      harness.pg`DELETE FROM otp_router.deployment_identity WHERE singleton = true`,
    );
  });

  it("rejects removal of every retained crypto key purpose", async () => {
    await create("retained-key-references");
    for (const purpose of ["encryption", "verification", "fingerprint"] as const) {
      const result = await current().run(
        Effect.result(
          validateStoredKeys(omitRetainedKey(current().configuration.settings, purpose)),
        ),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { reason: "retained_key_missing" },
      });
    }
  });

  it("replays an operation after fingerprint rotation while the old key is retained", async () => {
    const operationKey = "fingerprint-rotation-replay";
    const first = await create(operationKey);
    const rotated: RuntimeConfiguration = {
      ...current().configuration,
      settings: rotatedSettings(current().configuration.settings),
    };
    await current().run(validateStoredKeys(rotated.settings));
    const replay = await current().run(
      createChallenge(rotated, {
        principalId: "backend",
        projectId: "demo",
        key: operationKey,
        input: createInput,
        requestId: randomUUID(),
      }),
    );
    expect(replay.replayed).toBe(true);
    expect(replay.body).toEqual(first.body);
    expect(challengeIdFrom(replay)).toBe(challengeIdFrom(first));
  });

  it("requires invalidation and an elapsed quota window before adopting a recipient key", async () => {
    const harness = current();
    await harness.run(validateDeploymentIdentity(harness.configuration.settings));
    await create("recipient-key-adoption");
    const changed: Settings = {
      ...harness.configuration.settings,
      crypto: { ...harness.configuration.settings.crypto, recipientKey: key(20) },
    };

    expect(await harness.run(Effect.result(validateDeploymentIdentity(changed)))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "recipient_key_changed_requires_incident_procedure" },
    });
    expect(
      await harness.run(Effect.result(validateDeploymentIdentity(changed, true))),
    ).toMatchObject({
      _tag: "Failure",
      failure: { reason: "recipient_key_change_requires_invalidation_and_quota_wait" },
    });

    expect(await harness.run(invalidateRestoredOperations(harness.configuration))).toBe(1);
    expect(
      await harness.run(Effect.result(validateDeploymentIdentity(changed, true))),
    ).toMatchObject({
      _tag: "Failure",
      failure: { reason: "recipient_key_change_requires_invalidation_and_quota_wait" },
    });
    expect(
      await harness.run(
        rows(
          Schema.Struct({ verification_state: Schema.String }),
          harness.pg`SELECT verification_state FROM otp_router.challenges`,
        ),
      ),
    ).toEqual([{ verification_state: "cancelled" }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ state: Schema.String }),
          harness.pg`SELECT state FROM otp_router.delivery_attempts`,
        ),
      ),
    ).toEqual([{ state: "suppressed" }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ count: Schema.Int }),
          harness.pg`SELECT count(*)::integer AS count FROM otp_router.challenge_secrets`,
        ),
      ),
    ).toEqual([{ count: 0 }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ count: Schema.Int }),
          harness.pg`SELECT count(*)::integer AS count FROM otp_router.quota_usage WHERE kind = 'create'`,
        ),
      ),
    ).toEqual([{ count: 1 }]);

    await harness.run(
      harness.pg`UPDATE otp_router.quota_usage SET occurred_at = clock_timestamp() - interval '24 hours 1 second' WHERE kind IN ('create','admission')`,
    );
    await harness.run(validateDeploymentIdentity(changed, true));
    await harness.run(validateDeploymentIdentity(changed));
  });

  it("expires challenges during cleanup while retaining live quota usage", async () => {
    const harness = current();
    const created = await create("cleanup-expiry");
    const challengeId = challengeIdFrom(created);
    await harness.run(
      harness.pg`UPDATE otp_router.delivery_operations SET created_at = clock_timestamp() - interval '1 day', expires_at = clock_timestamp() - interval '1 second' WHERE id IN (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${challengeId})`,
    );
    await harness.run(cleanup(harness.configuration));

    expect(
      await harness.run(
        rows(
          Schema.Struct({ verification_state: Schema.String }),
          harness.pg`SELECT verification_state FROM otp_router.challenges WHERE id::text = ${challengeId}`,
        ),
      ),
    ).toEqual([{ verification_state: "expired" }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ state: Schema.String }),
          harness.pg`SELECT state FROM otp_router.delivery_attempts WHERE operation_id IN (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${challengeId})`,
        ),
      ),
    ).toEqual([{ state: "suppressed" }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ count: Schema.Int }),
          harness.pg`SELECT count(*)::integer AS count FROM otp_router.challenge_secrets WHERE challenge_id::text = ${challengeId}`,
        ),
      ),
    ).toEqual([{ count: 0 }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ count: Schema.Int }),
          harness.pg`SELECT count(*)::integer AS count FROM otp_router.quota_usage WHERE kind = 'create'`,
        ),
      ),
    ).toEqual([{ count: 1 }]);
  });

  it("drains every full cleanup batch in one sweep", async () => {
    const harness = current();
    const created = await create("cleanup-full-batches");
    const sourceChallengeId = challengeIdFrom(created);
    const contextPrefix = `cleanup-batch-${randomUUID()}-`;
    const quotaIdentity = `cleanup-batch-${randomUUID()}`;

    await harness.run(
      harness.pg`
        WITH source AS (
          SELECT o.* FROM otp_router.delivery_operations o
          JOIN otp_router.challenges c ON c.operation_id = o.id
          WHERE c.id::text = ${sourceChallengeId}
        ), operations AS (
          INSERT INTO otp_router.delivery_operations(id,project_id,owner,purpose,context_id,recipient_token,policy_id,policy_revision,authorization_required,state,created_at,expires_at,initial_position,next_user_send_at)
          SELECT gen_random_uuid(),project_id,'challenge',purpose,${contextPrefix} || value::text,recipient_token,policy_id,policy_revision,authorization_required,'prepared',clock_timestamp()-interval '36 days',clock_timestamp()-interval '36 days'+interval '1 minute',0,clock_timestamp()
          FROM source CROSS JOIN generate_series(1,205) AS series(value)
          RETURNING id,context_id
        ), routes AS (
          INSERT INTO otp_router.operation_route_steps(operation_id,position,provider_instance_id,label,plugin_id,contract_version,channel,resolved_locale,template,send_timeout_ms,min_delivery_window_ms,instance_revision,account_id,min_code_length,max_code_length,manual_selection_allowed)
          SELECT o.id,r.position,r.provider_instance_id,r.label,r.plugin_id,r.contract_version,r.channel,r.resolved_locale,r.template,r.send_timeout_ms,r.min_delivery_window_ms,r.instance_revision,r.account_id,r.min_code_length,r.max_code_length,r.manual_selection_allowed FROM operations o CROSS JOIN otp_router.operation_route_steps r WHERE r.operation_id = (SELECT id FROM source)
        ), challenges AS (
          INSERT INTO otp_router.challenges(id,operation_id,code_length,max_incorrect_guesses,verification_state)
          SELECT o.id,o.id,c.code_length,c.max_incorrect_guesses,'active'
          FROM operations o CROSS JOIN otp_router.challenges c WHERE c.id::text = ${sourceChallengeId}
          RETURNING id
        )
        INSERT INTO otp_router.challenge_secrets(challenge_id,verifier)
        SELECT c.id,s.verifier FROM challenges c CROSS JOIN otp_router.challenge_secrets s WHERE s.challenge_id::text = ${sourceChallengeId}
      `,
    );
    await harness.run(
      harness.pg`
        INSERT INTO otp_router.quota_usage(scope,scope_id,kind,event_id,occurred_at)
        SELECT 'shared',${quotaIdentity},'send',gen_random_uuid(),clock_timestamp() - interval '25 hours' FROM generate_series(1,1005)
        UNION ALL SELECT 'shared',${quotaIdentity},'send',gen_random_uuid(),clock_timestamp()
      `,
    );

    await harness.run(cleanup(harness.configuration));

    expect(
      await harness.run(
        rows(
          Schema.Struct({ active_expired: Schema.Int, expired_clones: Schema.Int }),
          harness.pg`
            SELECT
              count(*) FILTER (
                WHERE verification_state = 'active' AND (SELECT expires_at FROM otp_router.delivery_operations WHERE id=challenges.operation_id) <= clock_timestamp()
              )::integer AS active_expired,
              count(*) FILTER (
                WHERE verification_state = 'expired' AND (SELECT context_id FROM otp_router.delivery_operations WHERE id = challenges.operation_id) LIKE ${`${contextPrefix}%`}
              )::integer AS expired_clones
            FROM otp_router.challenges
          `,
        ),
      ),
    ).toEqual([{ active_expired: 0, expired_clones: 205 }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ count: Schema.Int }),
          harness.pg`
            SELECT count(*)::integer AS count
            FROM otp_router.challenge_secrets s
            JOIN otp_router.challenges c ON c.id = s.challenge_id
            JOIN otp_router.delivery_operations o ON o.id = c.operation_id
            WHERE o.context_id LIKE ${`${contextPrefix}%`}
          `,
        ),
      ),
    ).toEqual([{ count: 0 }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ old_count: Schema.Int, live_count: Schema.Int }),
          harness.pg`
            SELECT
              count(*) FILTER (
                WHERE occurred_at <= clock_timestamp() - interval '24 hours'
              )::integer AS old_count,
              count(*) FILTER (
                WHERE occurred_at > clock_timestamp() - interval '24 hours'
              )::integer AS live_count
            FROM otp_router.quota_usage
            WHERE scope_id = ${quotaIdentity}
          `,
        ),
      ),
    ).toEqual([{ old_count: 0, live_count: 1 }]);
  });

  it("advances each project's replay floor across event batches without lowering it later", async () => {
    const harness = current();
    const suffix = randomUUID();
    const first = `events-a-${suffix}`;
    const second = `events-b-${suffix}`;
    const pendingEvent = randomUUID();
    await harness.run(
      harness.pg`INSERT INTO otp_router.project_streams(project_id,head) VALUES (${first},1006),(${second},4)`,
    );
    await harness.run(
      harness.pg`
        INSERT INTO otp_router.events(id,subject_id,kind,revision,project_id,operation_id,stream_sequence,occurred_at,body)
        SELECT CASE WHEN project = ${second} AND sequence = 2 THEN ${pendingEvent}::uuid ELSE gen_random_uuid() END,
          gen_random_uuid(),'delivery.updated',1,project,gen_random_uuid(),sequence,
          clock_timestamp() - CASE WHEN sequence = last THEN interval '0 days' ELSE interval '31 days' END,'{}'
        FROM (VALUES (${first},1006),(${second},4)) AS streams(project,last)
        CROSS JOIN LATERAL generate_series(1,last) AS series(sequence)
      `,
    );
    await harness.run(
      harness.pg`INSERT INTO otp_router.notifications(event_id,next_attempt_at) VALUES (${pendingEvent},clock_timestamp())`,
    );
    const streams = () =>
      harness.run(
        rows(
          Schema.Struct({ floor: Schema.String, retained: Schema.Array(Schema.Int) }),
          harness.pg`
            SELECT s.floor::text,ARRAY(
              SELECT stream_sequence::integer FROM otp_router.events e WHERE e.project_id = s.project_id ORDER BY stream_sequence
            ) AS retained
            FROM otp_router.project_streams s WHERE s.project_id IN (${first},${second}) ORDER BY s.project_id
          `,
        ),
      );

    await harness.run(cleanup(harness.configuration));
    expect(await streams()).toEqual([
      { floor: "1005", retained: [1006] },
      { floor: "3", retained: [2, 4] },
    ]);

    await harness.run(
      harness.pg`UPDATE otp_router.notifications SET state = 'delivered', delivered_at = clock_timestamp() - interval '31 days' WHERE event_id = ${pendingEvent}`,
    );
    await harness.run(cleanup(harness.configuration));
    expect(await streams()).toEqual([
      { floor: "1005", retained: [1006] },
      { floor: "3", retained: [4] },
    ]);
  });

  it("retains expired operation results for live work and safely reuses the key after cleanup", async () => {
    const harness = current();
    const operationKey = "retained-create-operation";
    const first = await create(operationKey);
    const firstChallengeId = challengeIdFrom(first);
    await harness.run(
      harness.pg`UPDATE otp_router.request_receipts SET created_at = clock_timestamp() - interval '25 hours', retain_until = clock_timestamp() - interval '1 hour' WHERE operation_id = (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId})`,
    );

    await harness.run(cleanup(harness.configuration));
    const activeReplay = await create(operationKey);
    expect(activeReplay.replayed).toBe(true);
    expect(challengeIdFrom(activeReplay)).toBe(firstChallengeId);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ count: Schema.Int }),
          harness.pg`SELECT count(*)::integer AS count FROM otp_router.request_receipts WHERE operation_id = (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId})`,
        ),
      ),
    ).toEqual([{ count: 1 }]);

    await harness.run(
      harness.pg`UPDATE otp_router.delivery_attempts SET invocation = 'committed', recovery_at = clock_timestamp() + interval '5 minutes', committed_at = clock_timestamp(), state = 'dispatching', acceptance = 'unknown' WHERE operation_id IN (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId}) AND state = 'pending'`,
    );
    await Effect.runPromise(
      harness.router.cancel({
        principalId: "backend",
        projectId: "demo",
        key: "cancel-retained-operation",
        challengeId: firstChallengeId,
        requestId: randomUUID(),
        input: {},
      }),
    );
    await harness.run(
      harness.pg`UPDATE otp_router.delivery_operations SET terminal_at = clock_timestamp() - interval '31 days', history_updated_at = clock_timestamp() - interval '31 days' WHERE id IN (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId})`,
    );
    await harness.run(
      harness.pg`UPDATE otp_router.request_receipts SET created_at = clock_timestamp() - interval '25 hours', retain_until = clock_timestamp() - interval '1 hour' WHERE operation_id = (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId})`,
    );

    await harness.run(cleanup(harness.configuration));
    expect(
      await harness.run(
        rows(
          Schema.Struct({ verification_state: Schema.String }),
          harness.pg`SELECT verification_state FROM otp_router.challenges WHERE id::text = ${firstChallengeId}`,
        ),
      ),
    ).toEqual([{ verification_state: "cancelled" }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ count: Schema.Int }),
          harness.pg`SELECT count(*)::integer AS count FROM otp_router.request_receipts WHERE operation_id = (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId})`,
        ),
      ),
    ).toEqual([{ count: 2 }]);

    await harness.run(
      harness.pg`UPDATE otp_router.delivery_attempts SET state = 'failed', acceptance = 'not_accepted' WHERE operation_id IN (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId}) AND state = 'dispatching'`,
    );
    // Resolving the dispatch is new evidence and starts a fresh history window.
    await harness.run(
      harness.pg`UPDATE otp_router.delivery_operations SET history_updated_at = clock_timestamp() - interval '31 days' WHERE id IN (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId})`,
    );
    await harness.run(cleanup(harness.configuration));
    expect(
      await harness.run(
        rows(
          Schema.Struct({ challenges: Schema.Int, operations: Schema.Int }),
          harness.pg`SELECT (SELECT count(*) FROM otp_router.challenges WHERE id::text = ${firstChallengeId})::integer AS challenges, (SELECT count(*) FROM otp_router.request_receipts WHERE operation_id = (SELECT operation_id FROM otp_router.challenges WHERE id::text = ${firstChallengeId}))::integer AS operations`,
        ),
      ),
    ).toEqual([{ challenges: 0, operations: 0 }]);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ count: Schema.Int }),
          harness.pg`SELECT count(*)::integer AS count FROM otp_router.quota_usage WHERE kind = 'create'`,
        ),
      ),
    ).toEqual([{ count: 1 }]);

    await harness.run(
      harness.pg`UPDATE otp_router.quota_usage SET occurred_at = clock_timestamp() - interval '31 seconds' WHERE kind = 'admission'`,
    );
    const reused = await create(operationKey);
    expect(reused.replayed).toBe(false);
    expect(challengeIdFrom(reused)).not.toBe(firstChallengeId);
    expect(
      await harness.run(
        rows(
          Schema.Struct({ id: Schema.String, verification_state: Schema.String }),
          harness.pg`SELECT id, verification_state FROM otp_router.challenges`,
        ),
      ),
    ).toEqual([{ id: challengeIdFrom(reused), verification_state: "active" }]);
  });

  it("uses the latest retry time across the 15-minute and 24-hour deployment windows", async () => {
    const harness = current();
    const now = new Date("2030-01-02T12:00:00.000Z");
    for (const occurredAt of [
      new Date(now.getTime() - 86_400_000),
      new Date(now.getTime() - 23 * 3_600_000),
      new Date(now.getTime() - 10 * 60_000),
      new Date(now.getTime() - 5 * 60_000),
    ]) {
      await harness.run(
        harness.pg`INSERT INTO otp_router.quota_usage(scope,scope_id,kind,event_id,occurred_at) VALUES ('deployment','','send',${randomUUID()},${occurredAt})`,
      );
    }
    const { settings } = harness.configuration;
    const limits = commonSendLimits(settings, "unused-recipient", {
      id: "demo",
      state: "active",
      sendEpoch: 1,
      authorizationRequired: false,
      sendLimit15m: 100,
      sendLimit24h: 100,
    });
    const retryAt = async (time: Date) =>
      quotaRetryAt(await harness.run(loadBlocks(limits, time)), limits);
    expect(await retryAt(now)).toBe("2030-01-02T13:00:00.000Z");
    expect(await retryAt(new Date("2030-01-02T13:00:00.000Z"))).toBeUndefined();
  });
});
