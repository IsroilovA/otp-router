import { defineConfig } from "@otp-router/server/config";
import {
  makeTelegramDefinition,
  MetaProvider,
  PlayMobileProvider,
} from "@otp-router/engine/providers";

const required = (name: string): string => {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`Missing ${name}`);
  return value;
};
const keyRing = (name: string) => ({ active: "v1", keys: { v1: required(name) } });

const webhookUrl = process.env["OTP_ROUTER_WEBHOOK_URL"];

export default defineConfig({
  engine: {
    settings: {
      ...(webhookUrl === undefined
        ? {}
        : {
            webhook: {
              url: webhookUrl,
              signingSecret: required("OTP_ROUTER_WEBHOOK_SIGNING_SECRET"),
            },
          }),
      crypto: {
        deploymentId: required("OTP_ROUTER_DEPLOYMENT_ID"),
        encryption: keyRing("OTP_ROUTER_ENCRYPTION_KEY"),
        verification: keyRing("OTP_ROUTER_VERIFICATION_KEY"),
        fingerprint: keyRing("OTP_ROUTER_FINGERPRINT_KEY"),
        recipientKey: required("OTP_ROUTER_RECIPIENT_KEY"),
      },
      administration: {
        principalIds: ["backend"],
        administrators: {
          // Holds provider credentials but cannot change where or how they are used.
          credentials: {
            runtimeActions: ["read", "rotate", "audit"],
            resourceIds: [],
            resourcePrefixes: ["demo"],
            actions: [],
            projectIds: [],
            creationPrefixes: [],
            grantablePrincipalIds: [],
            editableSettings: [],
            sendLimit15mCeiling: 1,
            sendLimit24hCeiling: 1,
            mayDisableAuthorization: false,
          },
          admin: {
            runtimeActions: ["read", "manage", "policy", "assign", "audit"],
            resourceIds: [],
            resourcePrefixes: ["demo"],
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
            creationPrefixes: ["demo"],
            grantablePrincipalIds: ["backend"],
            editableSettings: ["authorizationRequired", "sendLimit15m", "sendLimit24h"],
            sendLimit15mCeiling: 100,
            sendLimit24hCeiling: 1_000,
            mayDisableAuthorization: true,
          },
        },
        authorizationFloor: false,
      },
      deploymentSendLimit15m: 100,
      deploymentSendLimit24h: 1_000,
    },
    adapters: [
      makeTelegramDefinition({
        callbackBaseUrl: required("OTP_ROUTER_TELEGRAM_CALLBACK_BASE_URL"),
      }),
      MetaProvider,
      PlayMobileProvider,
    ],
  },
  settings: {
    databaseUrl: required("DATABASE_URL"),
    administrators: [
      { id: "admin", keys: [required("OTP_ROUTER_ADMIN_KEY")] },
      { id: "credentials", keys: [required("OTP_ROUTER_CREDENTIALS_KEY")] },
    ],
    principals: [{ id: "backend", keys: [required("OTP_ROUTER_API_KEY")] }],
    host: process.env["OTP_ROUTER_HOST"] ?? "127.0.0.1",
    internalHost: process.env["OTP_ROUTER_INTERNAL_HOST"] ?? "127.0.0.1",
  },
});
