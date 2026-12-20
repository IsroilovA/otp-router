import { Effect, Layer, Schema } from "effect";
import {
  type CallbackInput,
  type CallbackResult,
  type CallbackError,
  ProviderConfigurationError,
  ProviderContractVersion,
  ProviderInstance,
  type ProviderDefinition,
  type ProviderInstanceId,
  type ReadyProvider,
} from "./contract.js";
import {
  isSafeIntegerAtLeast,
  makeTemplateResolver,
  readyMetadata,
  resolveNoTemplate,
  validateAllTemplates,
  validateProviderConfiguration,
  validateTimeout,
} from "./internal.js";

type ProviderBehavior = Pick<ReadyProvider, "send"> &
  Partial<Pick<ReadyProvider, "resolveTemplate">>;

type ProviderSpecification<A, AI, S, SI, C, CI, E, EI, T extends Schema.Json, TI> = Omit<
  ProviderDefinition,
  | "make"
  | "makeCallback"
  | "identitySchema"
  | "secretsSchema"
  | "callbackSecretsSchema"
  | "executionSchema"
  | "templateSchema"
> & {
  readonly identitySchema: Schema.Codec<A, AI>;
  readonly secretsSchema: Schema.Codec<S, SI>;
  readonly callbackSecretsSchema: Schema.Codec<C, CI>;
  readonly executionSchema: Schema.Codec<E, EI>;
  readonly templateSchema: Schema.Codec<T, TI> | null;
  readonly create: (config: {
    readonly instanceId: ProviderInstanceId;
    readonly identity: A;
    readonly secrets: S;
    readonly execution: E;
  }) => ProviderBehavior;
  readonly callback?: (config: {
    readonly identity: A;
    readonly callbackSecrets: C;
    readonly execution: E;
  }) => (input: CallbackInput) => Effect.Effect<CallbackResult, CallbackError>;
};

/** Startup checks registered definitions once; constructing an instance validates only its settings. */
export const isValidDefinition = (definition: ProviderDefinition): boolean => {
  const { constraints } = definition;
  return (
    definition.version.length > 0 &&
    Schema.is(Schema.Literal(ProviderContractVersion))(definition.contractVersion) &&
    definition.schemaVersion.length > 0 &&
    isSafeIntegerAtLeast(definition.defaultSendTimeoutMs, 1) &&
    isSafeIntegerAtLeast(constraints.minCodeLength, 1) &&
    isSafeIntegerAtLeast(constraints.maxCodeLength, constraints.minCodeLength) &&
    isSafeIntegerAtLeast(constraints.minDeliveryWindowMs, 0) &&
    definition.diagnosticCodes.every((code) => /^[a-z][a-z0-9_]{0,127}$/u.test(code))
  );
};

/** Builds an adapter that decodes its deployment settings before constructing an instance. */
export const defineProvider = <
  A,
  AI,
  S,
  SI,
  C,
  CI,
  E,
  EI,
  T extends Schema.Json = Schema.Json,
  TI = T,
>(
  specification: ProviderSpecification<A, AI, S, SI, C, CI, E, EI, T, TI>,
): ProviderDefinition => {
  const decodeSettings = (options: { readonly identity: unknown; readonly execution: unknown }) =>
    Effect.all({
      identity: validateProviderConfiguration(specification.identitySchema, options.identity),
      execution: validateProviderConfiguration(specification.executionSchema, options.execution),
    });
  return {
    ...specification,
    makeCallback: (options) =>
      Effect.gen(function* () {
        if (specification.callback === undefined) return undefined;
        const settings = yield* decodeSettings(options);
        const callbackSecrets = yield* validateProviderConfiguration(
          specification.callbackSecretsSchema,
          options.callbackSecrets,
        );
        return specification.callback({ ...settings, callbackSecrets });
      }),
    make: (options) =>
      Layer.effect(
        ProviderInstance,
        Effect.gen(function* () {
          const settings = yield* decodeSettings(options);
          const secrets = yield* validateProviderConfiguration(
            specification.secretsSchema,
            options.secrets,
          );
          const sendTimeoutMs = yield* validateTimeout(
            options.sendTimeoutMs,
            specification.defaultSendTimeoutMs,
          );
          if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(options.revision)) {
            return yield* new ProviderConfigurationError({
              diagnosticCode: "invalid_revision",
            });
          }
          const schema = specification.templateSchema;
          if (schema !== null) yield* validateAllTemplates(schema, options.templates);
          const behavior = specification.create({
            instanceId: options.instanceId,
            ...settings,
            secrets,
          });
          return {
            ...readyMetadata(specification, options, sendTimeoutMs),
            ...behavior,
            resolveTemplate:
              behavior.resolveTemplate ??
              (schema === null
                ? resolveNoTemplate
                : makeTemplateResolver(schema, options.templates)),
          };
        }),
      ),
  };
};
