import {
  createAdminClient,
  type CreateProjectTransferDto,
  type RuntimeCommandDto,
} from "@otp-router/client";
import { testAdapterId } from "./provider.js";

/** Routing policy fields; omitted fields take the defaults below. Validated by the real admin API. */
export interface TestPolicySeed {
  /** Ordered test-provider instances. Defaults to every seeded provider. */
  readonly providerInstanceIds?: readonly string[];
  /** Defaults to `["login"]`. */
  readonly purposes?: readonly string[];
  /** Managed verification bounds, or `null` for an external-code-only policy. */
  readonly managed?: {
    readonly codeLength?: number;
    readonly lifetimeSeconds?: number;
    readonly maxIncorrectGuesses?: number;
  } | null;
  readonly external?: boolean;
  readonly maxLifetimeSeconds?: number;
  readonly maxSends?: number;
  readonly resendCooldownSeconds?: number;
  readonly fallback?: "disabled" | "confirmed_failure";
  readonly manualSelectionEnabled?: boolean;
  readonly manualProviderIds?: readonly string[];
}

export interface TestProjectSeed {
  readonly sendLimit15m?: number;
  readonly sendLimit24h?: number;
  /** Assigned policies. Defaults to every seeded policy. */
  readonly policies?: readonly string[];
  /** Assigned test-provider instances. Defaults to every seeded provider. */
  readonly providers?: readonly string[];
}

/** Declarative runtime data, applied through the administration API before the router starts. */
export interface TestSeed {
  /** Test-provider instance IDs, each under its own account. Defaults to `["primary", "secondary"]`. */
  readonly providers?: readonly string[];
  /** Defaults to one `login` policy. */
  readonly policies?: Readonly<Record<string, TestPolicySeed>>;
  /** Defaults to one `demo` project. The first project is `router.projectId`. */
  readonly projects?: Readonly<Record<string, TestProjectSeed>>;
}

/** Deployment safety settings from the engine configuration. Omitted fields use engine defaults. */
export interface TestSettings {
  readonly recipientCreateLimit15m?: number;
  readonly recipientSendLimit15m?: number;
  /** `null` disables the rolling recipient guess quota. */
  readonly recipientGuessLimit15m?: number | null;
  /** Defaults to 10000. */
  readonly deploymentSendLimit15m?: number;
  /** Defaults to 100000. */
  readonly deploymentSendLimit24h?: number;
}

export interface SeedPlan {
  readonly projects: readonly CreateProjectTransferDto[];
  readonly commands: readonly RuntimeCommandDto[];
}

const policyCommand = (
  id: string,
  seed: TestPolicySeed,
  providers: readonly string[],
): RuntimeCommandDto => {
  const managed = seed.managed === undefined ? {} : seed.managed;
  return {
    action: "create",
    id,
    data: {
      kind: "policy",
      settings: {
        providerInstanceIds: [...(seed.providerInstanceIds ?? providers)],
        purposes: [...(seed.purposes ?? ["login"])],
        external: seed.external ?? true,
        ...(managed === null
          ? {}
          : {
              managed: {
                codeLength: managed.codeLength ?? 6,
                lifetimeSeconds: managed.lifetimeSeconds ?? 300,
                maxIncorrectGuesses: managed.maxIncorrectGuesses ?? 5,
              },
            }),
        maxLifetimeSeconds: seed.maxLifetimeSeconds ?? 900,
        maxSends: seed.maxSends ?? 5,
        resendCooldownSeconds: seed.resendCooldownSeconds ?? 30,
        manualSelectionEnabled: seed.manualSelectionEnabled ?? false,
        manualProviderIds: [...(seed.manualProviderIds ?? [])],
        fallback: seed.fallback ?? "confirmed_failure",
        defaultLocale: "en",
        fallbackLocales: [],
      },
    },
  };
};

// Expected revisions are filled in while applying, from each preceding response.
const lifecycle = (kind: "account" | "instance" | "policy", id: string): RuntimeCommandDto => ({
  action: "lifecycle",
  kind,
  id,
  expectedRevision: 0,
  state: "enabled",
});

// Resolves defaults into the exact administration requests, which also identify the snapshot.
export const planSeed = (seed: TestSeed = {}): SeedPlan => {
  const providers = seed.providers ?? ["primary", "secondary"];
  const policies = Object.entries(seed.policies ?? { login: {} });
  const projects = Object.entries(seed.projects ?? { demo: {} });
  const commands: RuntimeCommandDto[] = [];
  for (const provider of providers) {
    const account = `${provider}-account`;
    commands.push(
      {
        action: "create",
        id: account,
        data: {
          kind: "account",
          adapterId: testAdapterId,
          schemaVersion: "1",
          identity: { account },
          scopeIds: [],
        },
        firstInstance: {
          id: provider,
          settings: { label: provider, execution: {}, templates: {}, sendTimeoutMs: 1_000 },
          scopeIds: [],
        },
      },
      {
        action: "rotate",
        kind: "account",
        id: account,
        expectedRevision: 0,
        purpose: "send",
        secrets: {},
      },
      lifecycle("account", account),
      lifecycle("instance", provider),
    );
  }
  for (const [id, policy] of policies)
    commands.push(policyCommand(id, policy, providers), lifecycle("policy", id));
  for (const [projectId, project] of projects) {
    for (const id of project.providers ?? providers)
      commands.push({ action: "grant", kind: "instance", id, expectedRevision: 0, projectId });
    for (const id of project.policies ?? policies.map(([policy]) => policy))
      commands.push({ action: "grant", kind: "policy", id, expectedRevision: 0, projectId });
  }
  return {
    projects: projects.map(([id, project]) => ({
      id,
      settings: {
        authorizationRequired: false,
        sendLimit15m: project.sendLimit15m ?? 1_000,
        sendLimit24h: project.sendLimit24h ?? 10_000,
      },
      principalIds: ["backend"],
    })),
    commands,
  };
};

export const applySeed = async (
  plan: SeedPlan,
  connection: {
    readonly baseUrl: string;
    readonly adminToken: string;
    readonly fetch: typeof fetch;
  },
): Promise<void> => {
  const administrator = createAdminClient({
    baseUrl: connection.baseUrl,
    bearerToken: connection.adminToken,
    fetch: connection.fetch,
  });
  for (const [index, project] of plan.projects.entries())
    await administrator.createProject(project, { idempotencyKey: `seed-project-${index}` });
  const revisions = new Map<string, number>();
  for (const [index, command] of plan.commands.entries()) {
    const current =
      command.action === "create"
        ? command
        : { ...command, expectedRevision: revisions.get(`${command.kind}:${command.id}`) ?? 1 };
    const result = await administrator.mutateRuntime(current, {
      idempotencyKey: `seed-runtime-${index}`,
    });
    revisions.set(`${result.data.data.kind}:${result.data.id}`, result.data.revision);
  }
};
