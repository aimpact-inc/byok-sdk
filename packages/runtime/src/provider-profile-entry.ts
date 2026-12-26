// Portable, zero-Node provider-profile and Pi model configuration surface
// (`@byok-sdk/runtime/provider-profile`), safe for QuickJS / NSH UI bundles
// and Cloudflare Workers.
export { piApiOf } from './pi-api.js';
export {
  PI_ANTHROPIC_PROFILE_COMPAT_KEYS,
  PI_COMPAT_KEYS_BY_API,
  PI_MODEL_APIS,
  PI_OPENAI_COMPATIBLE_APIS,
  PI_PREPARED_COMPAT_KEYS,
  PI_THINKING_LEVELS,
  PiModelConfigSchema,
  piClampThinkingLevel,
  piCompatIssues,
  piSupportedThinkingLevels,
} from './pi-model-config.js';
export type {
  PiCompatKey,
  PiModelApi,
  PiModelConfig,
  PiOpenAICompatibleApi,
  PiThinkingLevel,
} from './pi-model-config.js';
export { ProviderProfileError } from './provider-profile-error.js';
export {
  MODEL_PROVIDER_ADAPTERS,
  MODEL_PROVIDER_KINDS,
  MODEL_PROVIDER_VENDOR_IDS,
  ModelProviderProfileSchema,
  PROVIDER_AUTH_MODES,
  PROVIDER_MODEL_CAPABILITIES,
  PROVIDER_PROFILE_REF_PATTERN,
  ProviderModelCapabilitySchema,
  ProviderProfileRefSchema,
  parseModelProviderProfile,
  providerAuthModesForAdapter,
  providerProfileRouteIssues,
} from './provider-profile.js';
export type {
  ModelProviderAdapter,
  ModelProviderKind,
  ModelProviderProfile,
  ModelProviderProfileInput,
  ModelProviderVendorId,
  ProviderAuthMode,
  ProviderModelCapability,
  ProviderProfileRef,
  ProviderProfileRoute,
  ProviderProfileRouteIssue,
} from './provider-profile.js';
export {
  isLoopbackHost,
  isLoopbackProviderUrl,
  modelApiUrl,
  normalizeProviderUrl,
} from './url.js';

// Mirrors packages/platform/src/secret-value.ts without pulling Node OS backends
// into QuickJS / browser bundles (platform has internal=[] so neither can import
// the other).
const MAX_PORTABLE_SECRET_BYTES = 2560;
const utf8Encoder = new TextEncoder();

/** A key every supported OS store accepts: non-empty, no NUL/CR/LF, <= 2560 UTF-8 bytes. */
export function isPortableSecretValue(secret: string): boolean {
  return secret.length > 0
    && !/[\u0000\r\n]/u.test(secret)
    && utf8Encoder.encode(secret).byteLength <= MAX_PORTABLE_SECRET_BYTES;
}
