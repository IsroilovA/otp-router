import { Effect, Schema } from "effect";
import {
  defineProvider,
  ProviderContractVersion,
  ProviderRejected,
  ProviderUncertain,
  IsoDateTimeSchema,
  type SendAccepted,
  type ProviderSendError,
} from "@otp-router/engine/providers";

/** What the test provider reports for one send. Each maps to a provider-contract result. */
export type TestOutcome = "accepted" | "failed" | "uncertain" | "throttled" | "invalid_recipient";

export const testAdapterId = "otp-router-testing";
// A throttled send restricts its instance for this long on the router clock.
const throttleMs = 60_000;

const result = (
  outcome: TestOutcome,
  requestId: string,
  now: () => Date,
): Effect.Effect<SendAccepted, ProviderSendError> => {
  switch (outcome) {
    case "accepted":
      return Effect.succeed({ providerRequestId: requestId });
    case "failed":
      return Effect.fail(
        new ProviderRejected({ reason: "recipient_unavailable", diagnosticCode: "test_failed" }),
      );
    case "uncertain":
      return Effect.fail(new ProviderUncertain({ diagnosticCode: "test_uncertain" }));
    case "throttled":
      return Effect.fail(
        new ProviderRejected({
          reason: "throttled",
          diagnosticCode: "test_throttled",
          retryAt: Schema.decodeSync(IsoDateTimeSchema)(
            new Date(now().getTime() + throttleMs).toISOString(),
          ),
        }),
      );
    case "invalid_recipient":
      return Effect.fail(
        new ProviderRejected({
          reason: "invalid_recipient",
          diagnosticCode: "test_invalid_recipient",
        }),
      );
  }
};

// One provider definition per router, so queued outcomes and delivered codes stay isolated.
export const makeTestProvider = (now: () => Date) => {
  const outcomes: TestOutcome[] = [];
  const codes = new Map<string, string>();
  const definition = defineProvider({
    id: testAdapterId,
    version: "1.0.0",
    contractVersion: ProviderContractVersion,
    schemaVersion: "1",
    channel: "test",
    identitySchema: Schema.Struct({ account: Schema.NonEmptyString }),
    secretsSchema: Schema.Struct({}),
    callbackSecretsSchema: Schema.Struct({}),
    executionSchema: Schema.Struct({}),
    templateSchema: null,
    constraints: { minCodeLength: 4, maxCodeLength: 8, minDeliveryWindowMs: 0 },
    defaultSendTimeoutMs: 1_000,
    diagnosticCodes: ["test_failed", "test_invalid_recipient", "test_throttled", "test_uncertain"],
    idempotency: { supported: false },
    create: () => ({
      send: (input) =>
        Effect.suspend(() => {
          const outcome = outcomes.shift() ?? "accepted";
          // An uncertain send may still reach the recipient; a rejected one does not.
          if (outcome === "accepted" || outcome === "uncertain")
            codes.set(input.operationId, input.code);
          return result(outcome, `test:${input.attemptId}`, now);
        }),
    }),
  });
  return { definition, outcomes, codes };
};
