import { Schema } from "effect";
import { adminToken, backendToken } from "./configuration.js";
import { advanceClock, installClock, startEngine, type SettleResult } from "./engine.js";
import { makeTestProvider, type TestOutcome } from "./provider.js";
import { applySeed, planSeed, type SeedPlan, type TestSeed, type TestSettings } from "./seed.js";
import { startSession } from "./session.js";

export type { SettleResult } from "./engine.js";
export type { TestOutcome } from "./provider.js";
export type { TestPolicySeed, TestProjectSeed, TestSeed, TestSettings } from "./seed.js";

/** A lost request or response. `after` lets the router commit the request before losing it. */
export interface TestFault {
  readonly kind: "transport" | "timeout";
  readonly when: "before" | "after";
}

export interface TestRequest {
  readonly method: string;
  readonly path: string;
  readonly idempotencyKey: string | null;
  /** The router's status, or `null` when a fault stopped the request before the router. */
  readonly status: number | null;
  readonly replayed: boolean;
  readonly fault: TestFault | null;
}

export interface TestRouterOptions {
  readonly seed?: TestSeed;
  readonly settings?: TestSettings;
}

export interface TestRouter extends AsyncDisposable {
  /** Pass to `createClient` and `createAdminClient` from `@otp-router/client`. */
  readonly fetch: typeof fetch;
  readonly baseUrl: string;
  readonly backendToken: string;
  readonly adminToken: string;
  /** The first seeded project. */
  readonly projectId: string;
  /** Runs due jobs, such as provider sends and expiry, until none remain. */
  readonly settle: (options?: { readonly maintenance?: boolean }) => Promise<SettleResult>;
  /** Router time. Use it for any time-based input or assertion. */
  readonly now: () => Date;
  /** Moves router time forward. Jobs that become due run on the next `settle`. */
  readonly advance: (milliseconds: number) => Promise<void>;
  readonly codes: {
    /** The code the test provider delivered for a challenge or delivery operation. */
    readonly latest: (challengeOrOperationId: string) => Promise<string>;
  };
  readonly provider: {
    /** Queues the outcome of the next provider send; unqueued sends are accepted. */
    readonly next: (outcome: TestOutcome) => void;
  };
  readonly faults: {
    /** Queues a fault for the next `fetch` call. */
    readonly next: (fault: TestFault) => void;
  };
  readonly requests: readonly TestRequest[];
  readonly close: () => Promise<void>;
}

const baseUrl = "http://otp-router.test";
const OperationRows = Schema.Array(Schema.Struct({ operation_id: Schema.String }));

// Installed and seeded data directories, keyed by the exact seed requests and settings.
const snapshots = new Map<string, Promise<Blob>>();

const buildSnapshot = async (plan: SeedPlan, settings: TestSettings): Promise<Blob> => {
  const session = await startSession();
  try {
    const provider = makeTestProvider(() => new Date());
    const engine = await startEngine(session, {
      settings,
      adapter: provider.definition,
      offset: () => 0,
    });
    try {
      await session.exclusive((database) => database.exec(installClock));
      await applySeed(plan, {
        baseUrl,
        adminToken,
        fetch: (input, init) => engine.handle(new Request(input, init)),
      });
    } finally {
      await engine.close();
    }
    return await session.dump();
  } finally {
    await session.close();
  }
};

const snapshotFor = (plan: SeedPlan, settings: TestSettings): Promise<Blob> => {
  const key = JSON.stringify([
    plan,
    Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)),
  ]);
  const cached = snapshots.get(key);
  if (cached !== undefined) return cached;
  const building = (async () => {
    try {
      return await buildSnapshot(plan, settings);
    } catch (error) {
      snapshots.delete(key);
      throw error;
    }
  })();
  snapshots.set(key, building);
  return building;
};

// The router has lost the request or its response; mirror what `fetch` reports to its caller.
const lose = (fault: TestFault, signal: AbortSignal): Promise<never> =>
  fault.kind === "transport"
    ? Promise.reject(new TypeError("fetch failed"))
    : new Promise((_, reject) => {
        const abort = () => {
          reject(signal.reason);
        };
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      });

/** Starts an in-memory router: the real engine and HTTP API on PGlite, with a test provider. */
export const createTestRouter = async (options: TestRouterOptions = {}): Promise<TestRouter> => {
  const plan = planSeed(options.seed);
  const projectId = plan.projects[0]?.id;
  if (projectId === undefined) throw new TypeError("Seed at least one project");
  const settings = options.settings ?? {};
  const session = await startSession(await snapshotFor(plan, settings));
  let offset = 0;
  const now = () => new Date(Date.now() + offset);
  const provider = makeTestProvider(now);
  const engine = await startEngine(session, {
    settings,
    adapter: provider.definition,
    offset: () => offset,
  }).catch(async (error: unknown) => {
    await session.close();
    throw error;
  });
  const faults: TestFault[] = [];
  const requests: TestRequest[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const fault = faults.shift() ?? null;
    const entry = {
      method: request.method,
      path: `${url.pathname}${url.search}`,
      idempotencyKey: request.headers.get("idempotency-key"),
      fault,
    };
    if (fault?.when === "before") {
      requests.push({ ...entry, status: null, replayed: false });
      return lose(fault, request.signal);
    }
    const response = await engine.handle(request);
    requests.push({
      ...entry,
      status: response.status,
      replayed: response.headers.get("idempotency-replayed") === "true",
    });
    if (fault === null) return response;
    await response.arrayBuffer();
    return lose(fault, request.signal);
  };
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      try {
        await engine.close();
      } finally {
        await session.close();
      }
    })();
    return closing;
  };
  return {
    fetch,
    baseUrl,
    backendToken,
    adminToken,
    projectId,
    settle: (drain = {}) => engine.settle(drain),
    now,
    advance: async (milliseconds) => {
      if (!Number.isSafeInteger(milliseconds) || milliseconds < 0)
        throw new RangeError("advance() takes a non-negative integer of milliseconds");
      await session.exclusive((database) => database.query(advanceClock, [milliseconds]));
      offset += milliseconds;
    },
    codes: {
      latest: async (id) => {
        const rows = await session.exclusive((database) =>
          database.query(
            "SELECT operation_id::text FROM otp_router.challenges WHERE id::text = $1",
            [id],
          ),
        );
        const operationId = Schema.decodeUnknownSync(OperationRows)(rows.rows)[0]?.operation_id;
        const code = provider.codes.get(operationId ?? id);
        if (code === undefined) throw new Error(`No code was delivered for ${id}`);
        return code;
      },
    },
    provider: {
      next: (outcome) => {
        provider.outcomes.push(outcome);
      },
    },
    faults: {
      next: (fault) => {
        faults.push(fault);
      },
    },
    requests,
    close,
    [Symbol.asyncDispose]: close,
  };
};
