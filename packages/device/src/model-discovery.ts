import { ByokKeysError } from '@byok-sdk/platform';
import { providerHeaders, requiredProviderSecret } from './headers.js';
import { fetchWithProviderGuards, isProviderTransportError, objectValue, parseBoundedJsonResponseWithReadError, PROVIDER_TIMEOUT_MS, type ProviderFetch } from './http.js';
import type { DiscoveredModel, Protocol, ProviderAuthMode } from '@byok-sdk/runtime';
import { normalizeProviderUrl } from '@byok-sdk/runtime';

export type { DiscoveredModel };

export interface ModelDiscoveryConnection {
  adapter: 'openai_compatible' | 'anthropic';
  auth_mode: ProviderAuthMode;
  base_url: string;
}

const KNOWN_PROTOCOLS = new Set<Protocol>([
  'openai-chat',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
]);

function optionalPositiveInt(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  }
  return undefined;
}

function optionalBoolean(record: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function optionalProtocol(value: unknown): Protocol | undefined {
  return typeof value === 'string' && KNOWN_PROTOCOLS.has(value as Protocol) ? (value as Protocol) : undefined;
}

function optionalProtocolList(record: Record<string, unknown>, ...keys: string[]): Protocol[] | undefined {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      const parsed = value.map(optionalProtocol).filter((item): item is Protocol => item !== undefined);
      if (parsed.length > 0) return parsed;
    }
  }
  return undefined;
}

function optionalStringList(record: Record<string, unknown>, ...keys: string[]): string[] | undefined {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value) && value.every((item): item is string => typeof item === 'string')) {
      return value;
    }
  }
  return undefined;
}

const MAX_MODELS = 2_000;
const MAX_PAGES = 20;

export async function discoverProviderModels(
  connection: ModelDiscoveryConnection,
  secret: string | undefined,
  fetchImpl: ProviderFetch = fetch,
): Promise<DiscoveredModel[]> {
  const base = URL.parse(normalizeProviderUrl(connection.base_url));
  if (base === null) throw new ByokKeysError('PROVIDER_URL_INVALID', 'Provider URL is not valid');
  base.pathname = base.pathname.replace(/\/$/u, '') + '/models';
  const auth = { kind: 'model', auth_mode: connection.auth_mode };
  const headers = providerHeaders(auth, requiredProviderSecret(auth, secret));
  if (connection.adapter === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  const models = new Map<string, DiscoveredModel>();
  const cursors = new Set<string>();
  let afterId: string | undefined;
  const signal = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
  for (let page = 0; page < MAX_PAGES; page += 1) {
    let response: Response;
    try {
      const target = new URL(base);
      if (afterId !== undefined) target.searchParams.set('after_id', afterId);
      response = await fetchWithProviderGuards((_url, init) => fetchImpl(target.href, init), base.href,
        { method: 'GET', headers, redirect: 'error' }, signal);
    } catch (error) {
      throw mapModelListTransportError(error);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const code = response.status === 401 || response.status === 403 ? 'MODEL_LIST_AUTH_FAILED'
        : response.status === 404 || response.status === 405 ? 'MODEL_LIST_UNSUPPORTED' : 'MODEL_LIST_HTTP_ERROR';
      throw new ByokKeysError(code, `Model list request failed (HTTP ${response.status})`, { httpStatus: response.status });
    }
    let body: unknown;
    try {
      body = await parseBoundedJsonResponseWithReadError(response, mapModelListTransportError);
    } catch (error) {
      if (error instanceof ByokKeysError && error.code === 'PROVIDER_RESPONSE_INVALID') {
        throw new ByokKeysError('MODEL_LIST_INVALID_RESPONSE', 'Invalid model list response', { cause: error });
      }
      throw error;
    }
    const payload = objectValue(body);
    if (!Array.isArray(payload?.data) || payload.data.length > MAX_MODELS) {
      throw new ByokKeysError('MODEL_LIST_INVALID_RESPONSE', 'Invalid model list response');
    }
    for (const item of payload.data) {
      const model = objectValue(item);
      if (typeof model?.id !== 'string' || !model.id.trim() || model.id.length > 256 || /[\u0000-\u001f\u007f]/u.test(model.id)) {
        throw new ByokKeysError('MODEL_LIST_INVALID_IDENTIFIER', 'Invalid model identifier');
      }
      const id = model.id.trim();
      const label = typeof model.display_name === 'string' ? model.display_name : model.name;
      const contextWindow = optionalPositiveInt(model, 'contextWindow', 'context_window');
      const maxTokens = optionalPositiveInt(model, 'maxTokens', 'max_tokens');
      const supportsTools = optionalBoolean(model, 'supportsTools', 'supports_tools');
      const inputModalities = optionalStringList(model, 'inputModalities', 'input_modalities');
      const supportsReasoning = optionalBoolean(model, 'supportsReasoning', 'supports_reasoning');
      const nativeApis = optionalProtocolList(model, 'nativeApis', 'native_apis');
      const recommended = optionalProtocol(model.recommended);
      models.set(id, {
        id,
        name: typeof label === 'string' && label.length <= 256 ? label : id,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(supportsTools === undefined ? {} : { supportsTools }),
        ...(inputModalities === undefined ? {} : { inputModalities }),
        ...(supportsReasoning === undefined ? {} : { supportsReasoning }),
        ...(nativeApis === undefined ? {} : { nativeApis }),
        ...(recommended === undefined ? {} : { recommended }),
      });
      if (models.size > MAX_MODELS) throw new ByokKeysError('MODEL_LIST_INVALID_RESPONSE', 'Model list is too large');
    }
    if (connection.adapter === 'openai_compatible' || payload.has_more !== true) {
      return [...models.values()].sort((a, b) => a.id.localeCompare(b.id));
    }
    const cursor = payload.last_id;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 256 || cursors.has(cursor)) {
      throw new ByokKeysError('MODEL_LIST_INVALID_PAGINATION', 'Invalid model list pagination');
    }
    cursors.add(cursor);
    afterId = cursor;
  }
  throw new ByokKeysError('MODEL_LIST_INVALID_PAGINATION', 'Model list has too many pages');
}

function mapModelListTransportError(error: unknown) {
  return isProviderTransportError(error)
    ? new ByokKeysError('MODEL_LIST_UNREACHABLE', 'Model list provider is unreachable', { cause: error })
    : error;
}
