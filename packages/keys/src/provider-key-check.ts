import packageManifest from '../package.json' with { type: 'json' };
import { AnthropicMessagesClient } from './anthropic-client.js';
import { ByokKeysError } from './errors.js';
import { isProviderTransportError, type ProviderFetch } from './http.js';
import { OpenAiCompatibleChatClient } from './openai-client.js';
import type { ModelProviderProfile } from './provider-profile.js';

/**
 * Closed set of key-check outcomes (D13, A10), using the protocol key-check
 * strings 1:1 (proven by the same alignment check). `credential_rejected`
 * means only an explicit credential rejection (HTTP 401); a check is a hint
 * and never a readiness decision.
 */
export const PROVIDER_KEY_CHECK_OUTCOMES = [
  'not_run',
  'ok',
  'credential_rejected',
  'rate_limited',
  'quota_or_billing',
  'model_not_permitted',
  'unreachable',
  'timeout',
  'provider_error',
] as const;
export type ProviderKeyCheckOutcome = (typeof PROVIDER_KEY_CHECK_OUTCOMES)[number];

/** Default bound on one key check, below the transport's own 15 s ceiling. */
export const PROVIDER_KEY_CHECK_TIMEOUT_MS = 10_000;

export interface ProviderKeyCheckOptions {
  readonly fetchImpl?: ProviderFetch;
  readonly timeoutMs?: number;
}

/**
 * A bounded live check with a just-provisioned key (plan D13, A10). An
 * OpenAI-compatible reasoning-only length response can cause one retry.
 * Both requests share this check's deadline. The result
 * is a hint for the UI, never a readiness decision, and is a closed-set code:
 *
 * - `credential_rejected` only for an explicit credential rejection (HTTP 401);
 * - 403 and model-not-found → `model_not_permitted`;
 * - billing/quota → `quota_or_billing`, 429 → `rate_limited`;
 * - this check's own deadline or the transport timeout → `timeout`;
 * - abort or network failure → `unreachable`;
 * - anything else (5xx, malformed or oversize response) → `provider_error`.
 *
 * Bounded by `timeoutMs` and by the transport's response size ceiling; the
 * request refuses redirects so the key never follows one. No provider body,
 * header, or error text leaves this function.
 */
export async function checkProviderKey(
  profile: ModelProviderProfile,
  secret: string,
  options: ProviderKeyCheckOptions = {},
): Promise<Exclude<ProviderKeyCheckOutcome, 'not_run'>> {
  const sessionId = profile.provider_kind === 'opencode-go' ? crypto.randomUUID() : undefined;
  const fetchImpl: ProviderFetch | undefined = sessionId === undefined ? options.fetchImpl : (input, init) => {
    const headers = new Headers(init?.headers);
    // Pi's withOpenCodeSessionHeader sends the session id for OpenCode Go routing.
    headers.set('x-opencode-session', sessionId);
    headers.set('user-agent', `@byok-sdk/keys/${packageManifest.version}`);
    return (options.fetchImpl ?? fetch)(input, { ...init, headers });
  };
  const client = profile.adapter === 'anthropic'
    ? new AnthropicMessagesClient({ fetchImpl, profile, secret })
    : new OpenAiCompatibleChatClient({ fetchImpl, profile, secret });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('provider_key_check_timeout'), options.timeoutMs ?? PROVIDER_KEY_CHECK_TIMEOUT_MS);
  try {
    await client.testConnection(controller.signal);
    return 'ok';
  } catch (error) {
    return classifyProviderKeyCheckFailure(error, controller.signal.aborted);
  } finally {
    clearTimeout(timer);
  }
}

export function classifyProviderKeyCheckFailure(
  error: unknown,
  timedOut: boolean,
): Exclude<ProviderKeyCheckOutcome, 'not_run' | 'ok'> {
  if (timedOut) return 'timeout';
  if (error instanceof ByokKeysError) {
    switch (error.code) {
      case 'MODEL_PROVIDER_AUTH_FAILED':
        return error.httpStatus === 401 ? 'credential_rejected' : 'model_not_permitted';
      case 'MODEL_PROVIDER_BALANCE_INSUFFICIENT':
        return 'quota_or_billing';
      case 'MODEL_PROVIDER_RATE_LIMITED':
        return 'rate_limited';
      case 'MODEL_PROVIDER_MODEL_NOT_FOUND':
        return 'model_not_permitted';
      case 'PROVIDER_REQUEST_TIMEOUT':
        return 'timeout';
      default:
        return 'provider_error';
    }
  }
  if (isProviderTransportError(error)) return 'unreachable';
  const name = (error as { name?: unknown } | null)?.name;
  if (name === 'TimeoutError') return 'timeout';
  if (name === 'AbortError') return 'unreachable';
  return 'provider_error';
}
