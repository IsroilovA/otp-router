import type { ProviderDefinition } from "@otp-router/engine/providers";
import type { ConfigurationInput } from "@otp-router/server/config";
import type { TestSettings } from "./seed.js";

export const backendToken = "otp-router-testing-backend-token-0001";
export const adminToken = "otp-router-testing-admin-token-000001";

// Fixed test keys: snapshots keep the deployment identity they were seeded with.
const ring = (byte: number) => ({
  active: "v1",
  keys: { v1: Buffer.alloc(32, byte).toString("base64url") },
});
// Literal prefixes covering every identifier, so the administrator can seed any ID.
const everyIdentifier = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-".split(
  "",
);

export const configuration = (
  databaseUrl: string,
  settings: TestSettings,
  adapter: ProviderDefinition,
): ConfigurationInput => ({
  engine: {
    settings: {
      crypto: {
        deploymentId: "otp-router-testing",
        encryption: ring(1),
        verification: ring(2),
        fingerprint: ring(3),
        recipientKey: Buffer.alloc(32, 4).toString("base64url"),
      },
      administration: {
        principalIds: ["backend"],
        administrators: {
          admin: {
            runtimeActions: ["read", "manage", "rotate", "policy", "assign", "audit"],
            resourceIds: [],
            resourcePrefixes: everyIdentifier,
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
            creationPrefixes: everyIdentifier,
            grantablePrincipalIds: ["backend"],
            editableSettings: ["authorizationRequired", "sendLimit15m", "sendLimit24h"],
            sendLimit15mCeiling: 2_147_483_647,
            sendLimit24hCeiling: 2_147_483_647,
            mayDisableAuthorization: true,
          },
        },
        authorizationFloor: false,
      },
      deploymentSendLimit15m: 10_000,
      deploymentSendLimit24h: 100_000,
      ...settings,
    },
    adapters: [adapter],
  },
  settings: {
    databaseUrl,
    principals: [{ id: "backend", keys: [backendToken] }],
    administrators: [{ id: "admin", keys: [adminToken] }],
  },
});
