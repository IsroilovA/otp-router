import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { ConfigurationError, type RuntimeConfiguration } from "../config/config.js";
import { rows } from "../database/query.js";
import { InstanceSettings } from "../runtime/contracts.js";
import { validateJson } from "../runtime/validation.js";

const incompatible = () => new ConfigurationError({ reason: "incompatible_capabilities" });
const Acquired = Schema.Array(Schema.Tuple([Schema.Boolean]));

// The registration connection keeps a shared session lock on the capability contract for the
// process lifetime. Only a process that finds no live registration may store a new fingerprint.
// Registration locks are taken on that connection before and after the validation transaction,
// never while it is open: a single-session database (an embedded engine) serves every pooled
// connection from one backend, so waiting on another connection inside a transaction never ends.
export const validateCapabilities = (config: RuntimeConfiguration) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const registration = yield* sql.reserve;
    const lock = (statement: string) => registration.executeValues(statement, []);
    const release = lock("SELECT pg_advisory_unlock_all()").pipe(Effect.orDie, Effect.asVoid);
    yield* Effect.addFinalizer(() => release);
    yield* Effect.gen(function* () {
      // Serializes registrations, so no other process holds the exclusive contract lock below.
      yield* lock("SELECT pg_advisory_lock(715736294140)");
      const exclusive =
        (yield* Schema.decodeUnknownEffect(Acquired)(
          yield* lock("SELECT pg_try_advisory_lock(715736294141)"),
        ))[0]?.[0] === true;
      yield* sql.withTransaction(validateStoredCapabilities(config, exclusive));
      yield* lock("SELECT pg_advisory_lock_shared(715736294141)");
      if (exclusive) yield* lock("SELECT pg_advisory_unlock(715736294141)");
      yield* lock("SELECT pg_advisory_unlock(715736294140)");
    }).pipe(Effect.onError(() => release));
  });
const validateStoredCapabilities = (config: RuntimeConfiguration, exclusive: boolean) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (exclusive)
      yield* sql`INSERT INTO otp_router.deployment_capabilities(singleton,fingerprint) VALUES (true,${config.capabilityFingerprint}) ON CONFLICT (singleton) DO UPDATE SET fingerprint = EXCLUDED.fingerprint`;
    else yield* assertCapabilities(config);
    yield* validateRetained(config).pipe(Effect.mapError(incompatible));
    const invalid = yield* rows(
      Schema.Struct({ invalid: Schema.Boolean }),
      sql`SELECT
  EXISTS (SELECT 1 FROM otp_router.project_principal_grants WHERE revoked_at IS NULL AND principal_id NOT IN (SELECT jsonb_array_elements_text(${JSON.stringify(config.settings.administration.principalIds)}::jsonb)))
  OR (${config.authorizer === undefined} AND (EXISTS (SELECT 1 FROM otp_router.projects WHERE authorization_required) OR EXISTS (SELECT 1 FROM otp_router.delivery_operations WHERE authorization_required AND state IN ('prepared','active'))))
  OR (${config.settings.administration.authorizationFloor} AND EXISTS (SELECT 1 FROM otp_router.projects WHERE NOT authorization_required)) AS invalid`,
    );
    if (invalid[0]?.invalid !== false) return yield* incompatible();
  });
// A process that lost its registration connection cannot keep using an obsolete capability contract.
export const assertCapabilities = (config: RuntimeConfiguration, exclusiveRuntime = false) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // Runtime authority precedes project, request identity, sorted quotas, operation, and event
    // locks. Shared readers commit concurrently; administration serializes authority changes.
    // The fingerprint is read in its own statement, after both locks are held.
    yield* exclusiveRuntime
      ? sql`SELECT pg_advisory_xact_lock_shared(715736294141),pg_advisory_xact_lock(715736294142)`
      : sql`SELECT pg_advisory_xact_lock_shared(715736294141),pg_advisory_xact_lock_shared(715736294142)`;
    const stored = yield* rows(
      Schema.Struct({ fingerprint: Schema.String }),
      sql`SELECT fingerprint FROM otp_router.deployment_capabilities WHERE singleton`,
    );
    if (stored[0]?.fingerprint !== config.capabilityFingerprint) return yield* incompatible();
  });

// Configuration that can still send, or that a saved route or unmatched callback still refers to.
const validateRetained = (config: RuntimeConfiguration) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const adapterFor = (record: {
      readonly adapter_id: string;
      readonly schema_version: string;
    }) => {
      const adapter = config.adapters.get(record.adapter_id);
      return adapter === undefined || adapter.schemaVersion !== record.schema_version
        ? Effect.fail(incompatible())
        : Effect.succeed(adapter);
    };
    const accounts = yield* rows(
      Schema.Struct({
        adapter_id: Schema.String,
        schema_version: Schema.String,
        identity: Schema.Json,
      }),
      sql`SELECT a.adapter_id,a.schema_version,a.identity FROM otp_router.provider_accounts a WHERE a.state <> 'retired'
        OR EXISTS (SELECT 1 FROM otp_router.operation_route_steps s WHERE s.account_id = a.id)
        OR EXISTS (SELECT 1 FROM otp_router.callback_inbox c JOIN otp_router.provider_instances i ON i.id = c.provider_instance_id WHERE i.account_id = a.id)`,
    );
    for (const account of accounts)
      yield* validateJson((yield* adapterFor(account)).identitySchema, account.identity);
    const instances = yield* rows(
      Schema.Struct({
        adapter_id: Schema.String,
        schema_version: Schema.String,
        settings: InstanceSettings,
      }),
      sql`SELECT a.adapter_id,a.schema_version,v.settings FROM otp_router.instance_revisions v
        JOIN otp_router.provider_instances i ON i.id = v.instance_id JOIN otp_router.provider_accounts a ON a.id = i.account_id
        WHERE (i.state <> 'retired' AND v.revision = i.configuration_revision)
        OR EXISTS (SELECT 1 FROM otp_router.operation_route_steps s WHERE (s.provider_instance_id,s.instance_revision) = (v.instance_id,v.revision))
        OR EXISTS (SELECT 1 FROM otp_router.callback_inbox c WHERE c.provider_instance_id = v.instance_id AND c.instance_revisions @> jsonb_build_array(v.revision))`,
    );
    for (const { settings, ...account } of instances) {
      const adapter = yield* adapterFor(account);
      yield* validateJson(adapter.executionSchema, settings.execution);
      if (adapter.templateSchema !== null)
        for (const template of Object.values(settings.templates))
          yield* validateJson(adapter.templateSchema, template);
    }
    const selectors = yield* rows(
      Schema.Struct({ id: Schema.String }),
      sql`SELECT DISTINCT v.settings->>'selectorId' AS id FROM otp_router.policy_revisions v JOIN otp_router.routing_policies p ON p.id = v.policy_id
        WHERE v.settings ? 'selectorId' AND ((p.state <> 'retired' AND v.revision = p.configuration_revision)
        OR EXISTS (SELECT 1 FROM otp_router.delivery_operations o WHERE (o.policy_id,o.policy_revision) = (v.policy_id,v.revision)))`,
    );
    if (selectors.some(({ id }) => !config.selectors.has(id))) return yield* incompatible();
  });
