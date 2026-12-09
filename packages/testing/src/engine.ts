import { Clock, Context, type Duration, Effect, Layer, ManagedRuntime, References } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { EngineControl, makeEngineLayer } from "@otp-router/engine";
import type { ProviderDefinition } from "@otp-router/engine/providers";
import { loadConfiguration } from "@otp-router/server/config";
import { makeApplicationHttpLayer } from "@otp-router/server/http";
import { configuration } from "./configuration.js";
import type { Session } from "./session.js";
import type { TestSettings } from "./seed.js";

// Router SQL and pg-boss read time only through these functions. Replacing their bodies moves
// expiry, cooldowns, quotas and job due times together; offsets live in the database.
export const installClock = `
  CREATE SCHEMA otp_router_testing;
  CREATE TABLE otp_router_testing.clock (
    singleton boolean PRIMARY KEY CHECK (singleton), offset_ms bigint NOT NULL
  );
  INSERT INTO otp_router_testing.clock VALUES (true, 0);
  CREATE OR REPLACE FUNCTION otp_router.now() RETURNS timestamptz LANGUAGE sql VOLATILE PARALLEL SAFE
    AS $$ SELECT clock_timestamp() + (SELECT offset_ms FROM otp_router_testing.clock) * interval '1 millisecond' $$;
  CREATE OR REPLACE FUNCTION pgboss.job_now() RETURNS timestamptz LANGUAGE sql STABLE
    AS $$ SELECT pg_catalog.now() + (SELECT offset_ms FROM otp_router_testing.clock) * interval '1 millisecond' $$;
`;
export const advanceClock =
  "UPDATE otp_router_testing.clock SET offset_ms = offset_ms + $1 WHERE singleton";

// The HTTP layer derives Retry-After from the Effect clock; keep it on router time.
const offsetClock = (offset: () => number): Clock.Clock => {
  const system = Clock.Clock.defaultValue();
  const millis = () => system.currentTimeMillisUnsafe() + offset();
  return {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: () => BigInt(millis()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(millis()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => system.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: system.monotonicTimeNanos,
    sleep: (duration: Duration.Duration) => system.sleep(duration),
  };
};

export interface SettleResult {
  readonly processed: number;
  readonly failed: number;
}

export interface Engine {
  readonly handle: (request: Request) => Promise<Response>;
  readonly settle: (options: { readonly maintenance?: boolean }) => Promise<SettleResult>;
  readonly close: () => Promise<void>;
}

// The real engine without background workers, behind the server's complete HTTP application.
export const startEngine = async (
  session: Session,
  options: {
    readonly settings: TestSettings;
    readonly adapter: ProviderDefinition;
    readonly offset: () => number;
  },
): Promise<Engine> => {
  const config = await Effect.runPromise(
    Effect.scoped(loadConfiguration(configuration(session.url, options.settings, options.adapter))),
  );
  const runtime = ManagedRuntime.make(
    makeEngineLayer({
      databaseUrl: config.settings.databaseUrl,
      configuration: config.engine,
      jobExecution: "drain",
    }).pipe(Layer.provideMerge(Layer.succeed(References.MinimumLogLevel, "Warn"))),
  );
  try {
    const context = await runtime.context();
    const web = HttpRouter.toWebHandler(
      makeApplicationHttpLayer({
        principals: config.settings.principals,
        administrators: config.settings.administrators,
      }).pipe(
        HttpRouter.provideRequest(
          Layer.succeedContext(Context.add(context, Clock.Clock, offsetClock(options.offset))),
        ),
        Layer.provide(Layer.mergeAll(Layer.succeedContext(context), HttpServer.layerServices)),
      ),
      { disableLogger: true },
    );
    return {
      handle: (request) => web.handler(request),
      settle: (drain) =>
        runtime.runPromise(
          Effect.gen(function* () {
            const control = yield* EngineControl;
            return yield* control.drainJobs(drain);
          }),
        ),
      close: async () => {
        await web.dispose();
        await runtime.dispose();
      },
    };
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
};
