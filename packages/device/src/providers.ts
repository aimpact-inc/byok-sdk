import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { hash as canonicalHash } from '@byok-sdk/kernel';
import { ByokKeysError, MAX_SECRET_BYTES, type KeyStore } from '@byok-sdk/platform';
import { atomicWriteFile, secretStoreCall } from '@byok-sdk/platform/internal';
import {
  MODEL_PROVIDER_KINDS,
  ProviderModelCapabilitySchema,
  ProviderProfileRefSchema,
  exactProviderProfileBinding,
  parseModelProviderProfile,
  type ModelProviderAdapter,
  type ModelProviderKind,
  type ModelProviderProfile,
  type PiModelConfig,
  type ProviderAuthMode,
} from '@byok-sdk/runtime';
import type {
  ProviderModelCapability,
  ProviderProfileBinding,
  ProviderProfileRef,
} from '@byok-sdk/wire';
import { configurationPendingError, withConfigurationLock } from './custody.js';
import type { DeviceRoot } from './homes.js';
import type { ProviderProfileStore } from './profile-store.js';
import {
  bindProviderCredentialStore,
  modelProviderSecretName,
  type ModelProviderSecretName,
} from './provider-credential-store.js';
import { ProviderRegistry, type ModelProviderClient, type ProviderStatus } from './registry.js';

export type { ProviderModelCapability, ProviderProfileBinding, ProviderProfileRef };

const INDEX_FILE = 'provider-profiles';
const MAX_CUSTOM_HEADERS = 32;
const MAX_HEADER_NAME_BYTES = 128;
const MAX_HEADER_VALUE_BYTES = 4096;
const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'cf-aig-authorization',
  'cookie',
  'set-cookie',
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'te',
  'upgrade',
  'anthropic-version',
  'anthropic-beta',
  'x-magpie-session',
]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const KNOWN_VENDOR_KINDS = new Set<string>(MODEL_PROVIDER_KINDS);

export type Protocol =
  | 'openai_chat'
  | 'openai_responses'
  | 'anthropic_messages'
  | 'google_generative_ai';

export type CacheRetention = 'short' | 'long' | 'off';

export type KeyState = 'stored' | 'missing' | 'not_needed';

export type KeyChange =
  | { readonly kind: 'set'; readonly key: string }
  | { readonly kind: 'keep' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not_needed' };

export type Place =
  | { readonly kind: 'system' }
  | { readonly kind: 'file'; readonly path: string };

export interface Provider {
  readonly protocol: Protocol;
  readonly vendor?: string;
  readonly plan?: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly contextTokens: number;
  readonly outputTokens: number;
  readonly cacheRetention?: CacheRetention;
  readonly temperature?: number;
  readonly allowLanHttp?: boolean;
  readonly caCertPath?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly piModel?: PiModelConfig;
}

export interface Profile {
  readonly binding: ProviderProfileBinding;
  readonly provider: Provider;
  readonly key: KeyState;
}

export interface Resolved {
  readonly provider: Provider;
  readonly key: string | undefined;
  readonly seesImages: boolean;
}

export type RefusalKind =
  | 'unknown_profile'
  | 'other_revision'
  | 'other_hash'
  | 'missing_capability'
  | 'other_model'
  | 'missing_key';

const REFUSAL_CODES: Readonly<Record<RefusalKind, string>> = {
  unknown_profile: 'provider_profile_unknown',
  other_revision: 'provider_profile_revision_mismatch',
  other_hash: 'provider_profile_hash_mismatch',
  missing_capability: 'provider_profile_capability_missing',
  other_model: 'provider_profile_model_mismatch',
  missing_key: 'provider_profile_key_missing',
};

export function refusalCode(refusal: RefusalKind): string {
  return REFUSAL_CODES[refusal];
}

export type ProviderErrorCode =
  | 'refused'
  | 'base_url'
  | 'headers'
  | 'ca_cert'
  | 'temperature'
  | 'tokens'
  | 'key'
  | 'nothing_to_keep'
  | 'too_long'
  | 'entry'
  | 'index'
  | 'random'
  | 'key_store';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly refusal?: RefusalKind;
  readonly refusalCode?: string;

  constructor(
    code: ProviderErrorCode,
    message: string,
    options?: ErrorOptions & { readonly refusal?: RefusalKind },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ProviderError';
    this.code = code;
    if (options?.refusal !== undefined) {
      this.refusal = options.refusal;
      this.refusalCode = REFUSAL_CODES[options.refusal];
    }
  }
}

interface ProviderExtras {
  readonly protocol?: Protocol;
  readonly plan?: string;
  readonly cacheRetention?: CacheRetention;
  readonly temperature?: number;
  readonly allowLanHttp?: boolean;
  readonly caCertPath?: string;
  readonly headers?: Record<string, string>;
}

interface IndexSlot {
  readonly random: string;
  readonly stores: Place[];
  readonly extras?: ProviderExtras;
}

interface ProviderIndex {
  lastRevision: number;
  entries: Record<string, IndexSlot>;
}

function samePlace(a: Place, b: Place): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'system' || (b.kind === 'file' && a.path === b.path);
}

function parseIpv4(ip: string): [number, number, number, number] | undefined {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return undefined;
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

function canonicalIpv4FromHost(rawHost: string): string | undefined {
  const bare = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const kind = isIP(bare);
  if (kind === 4) return bare;
  if (kind === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(bare);
    if (mapped?.[1] !== undefined) return mapped[1];
  }
  return undefined;
}

function isIpv4Private(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return (
    a === 0 ||
    a === 10 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isIpv4Lan(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  return isIpv4Private(octets) || (a === 100 && b >= 64 && b <= 127);
}

function isIpv6UlaOrLinkLocal(bare: string): boolean {
  const lower = bare.toLowerCase();
  const first = lower.split(':')[0] ?? '';
  if (!/^[0-9a-f]{1,4}$/u.test(first)) return false;
  const word = Number.parseInt(first, 16);
  return (word & 0xfe00) === 0xfc00 || (word & 0xffc0) === 0xfe80;
}

function isUnspecifiedIp(rawHost: string): boolean {
  const bare = (rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost).toLowerCase();
  if (bare === '0.0.0.0' || bare === '::') return true;
  if (isIP(bare) === 6) {
    try {
      const normalized = new URL(`http://[${bare}]/`).hostname;
      return normalized === '[::]' || normalized === '[::ffff:0.0.0.0]' || normalized === '[::ffff:0:0]';
    } catch {
      return false;
    }
  }
  return false;
}

function isLoopbackHost(rawHost: string): boolean {
  const bare = (rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost).toLowerCase();
  if (bare === 'localhost' || bare === '::1') return true;
  const v4 = canonicalIpv4FromHost(bare);
  if (v4 !== undefined) return v4.startsWith('127.');
  return false;
}

/**
 * Whether `host` belongs to a private LAN, Tailscale CGNAT/`.ts.net`, or mDNS
 * `.local` address. Matches Rust `byok_runtime::Provider::is_lan_host`.
 */
export function isLanHost(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const v4 = canonicalIpv4FromHost(bare);
  if (v4 !== undefined) {
    const octets = parseIpv4(v4);
    return octets !== undefined && isIpv4Lan(octets);
  }
  if (isIP(bare) === 6) return isIpv6UlaOrLinkLocal(bare);
  const lower = bare.replace(/\.+$/u, '').toLowerCase();
  const hasValidPrefix = (suffix: string): boolean => {
    if (!lower.endsWith(suffix)) return false;
    const prefix = lower.slice(0, -suffix.length);
    return prefix.length > 0 && !prefix.startsWith('.') && !prefix.endsWith('.') && !prefix.includes('..');
  };
  return hasValidPrefix('.local') || hasValidPrefix('.ts.net');
}

/**
 * Validates a provider endpoint URL against SSRF and plaintext-transport rules.
 * Matches Rust `byok_device::providers::check_address`.
 */
export function checkAddress(baseUrl: string, allowLanHttp: boolean): void {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new ProviderError('base_url', 'the address of the service is not a URL');
  }
  if (url.username.length > 0 || url.password.length > 0 || url.search.length > 0 || url.hash.length > 0) {
    throw new ProviderError(
      'base_url',
      'the address of the service must not contain a user name, a password, a query or a fragment',
    );
  }
  if (isUnspecifiedIp(url.hostname)) {
    throw new ProviderError('base_url', 'the address of the service must not be an unspecified IP address');
  }
  const v4 = canonicalIpv4FromHost(url.hostname);
  const bare = url.hostname.startsWith('[') && url.hostname.endsWith(']')
    ? url.hostname.slice(1, -1)
    : url.hostname;
  const isPrivateIp = v4 !== undefined
    ? (() => {
      const octets = parseIpv4(v4);
      return octets !== undefined && isIpv4Private(octets);
    })()
    : isIP(bare) === 6 && isIpv6UlaOrLinkLocal(bare);
  if (!allowLanHttp && isPrivateIp) {
    throw new ProviderError(
      'base_url',
      'the address of the service must not be an IP address of a private network',
    );
  }
  const httpAllowed = url.protocol === 'http:' && (isLoopbackHost(url.hostname) || (allowLanHttp && isLanHost(url.hostname)));
  if (url.protocol !== 'https:' && !httpAllowed) {
    throw new ProviderError(
      'base_url',
      'the address of the service must use https, or http on this machine (or LAN with allow_lan_http)',
    );
  }
}

export function checkCaCert(caCertPath: string | undefined): void {
  if (caCertPath === undefined) return;
  if (
    caCertPath.length === 0 ||
    /[\u0000-\u001f\u007f]/u.test(caCertPath) ||
    !path.isAbsolute(caCertPath)
  ) {
    throw new ProviderError('ca_cert', 'the CA certificate path of the service must be an absolute path without control characters');
  }
}

/** Matches Rust `byok_runtime::Provider::check_temperature` (63597647). */
export function checkTemperature(temperature: number | undefined): void {
  if (temperature !== undefined && !Number.isFinite(temperature)) {
    throw new ProviderError('temperature', 'the temperature of the service must be a finite number');
  }
}

export function checkHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  key: string | undefined,
): void {
  if (headers === undefined) return;
  const entries = Object.entries(headers);
  if (entries.length > MAX_CUSTOM_HEADERS) {
    throw new ProviderError('headers', 'the custom headers of the service: too many custom headers');
  }
  const seen = new Set<string>();
  const secrets = key !== undefined && key.length > 0 ? [key] : [];
  for (const [name, value] of entries) {
    if (
      name.length === 0 ||
      Buffer.byteLength(name, 'utf8') > MAX_HEADER_NAME_BYTES ||
      Buffer.byteLength(value, 'utf8') > MAX_HEADER_VALUE_BYTES
    ) {
      throw new ProviderError('headers', 'the custom headers of the service: invalid custom header size');
    }
    if (!HEADER_NAME_RE.test(name)) {
      throw new ProviderError('headers', 'the custom headers of the service: invalid custom header name');
    }
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code !== 0x09 && (code < 0x20 || code === 0x7f)) {
        throw new ProviderError('headers', 'the custom headers of the service: invalid custom header value');
      }
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) {
      throw new ProviderError('headers', 'the custom headers of the service: duplicate custom header name');
    }
    seen.add(lower);
    if (FORBIDDEN_CUSTOM_HEADERS.has(lower)) {
      throw new ProviderError('headers', 'the custom headers of the service: custom header name is not permitted');
    }
    if (secrets.some((secret) => name.includes(secret) || value.includes(secret))) {
      throw new ProviderError('headers', 'the custom headers of the service: custom headers must not contain a credential');
    }
  }
}

function checkKey(key: string): string {
  if (key.length === 0 || /[\u0000\r\n]/u.test(key)) {
    throw new ProviderError('key', 'the key is empty or contains a line break or NUL');
  }
  return key;
}

function checkTokens(contextTokens: number, outputTokens: number): void {
  if (
    !Number.isSafeInteger(contextTokens) || contextTokens < 0 ||
    !Number.isSafeInteger(outputTokens) || outputTokens < 0
  ) {
    throw new ProviderError('tokens', 'a token limit is over 2^53 - 1');
  }
}

function extractExtras(provider: Provider): ProviderExtras | undefined {
  const extras: {
    protocol?: Protocol;
    plan?: string;
    cacheRetention?: CacheRetention;
    temperature?: number;
    allowLanHttp?: boolean;
    caCertPath?: string;
    headers?: Record<string, string>;
  } = {};
  if (provider.protocol === 'google_generative_ai') extras.protocol = provider.protocol;
  if (provider.plan !== undefined) extras.plan = provider.plan;
  if (provider.cacheRetention !== undefined) extras.cacheRetention = provider.cacheRetention;
  if (provider.temperature !== undefined) extras.temperature = provider.temperature + 0;
  if (provider.allowLanHttp === true) extras.allowLanHttp = true;
  if (provider.caCertPath !== undefined) extras.caCertPath = provider.caCertPath;
  if (provider.headers !== undefined && Object.keys(provider.headers).length > 0) {
    extras.headers = Object.fromEntries(
      Object.entries(provider.headers).sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  return Object.keys(extras).length > 0 ? extras : undefined;
}

function sameExtras(a: ProviderExtras | undefined, b: ProviderExtras | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function adapterForProtocol(protocol: Protocol): ModelProviderAdapter {
  return protocol === 'anthropic_messages' ? 'anthropic' : 'openai_compatible';
}

function protocolOf(modelProfile: ModelProviderProfile, extras: ProviderExtras | undefined): Protocol {
  if (extras?.protocol !== undefined) return extras.protocol;
  if (modelProfile.adapter === 'anthropic') return 'anthropic_messages';
  return modelProfile.pi_model?.api === 'openai-responses' ? 'openai_responses' : 'openai_chat';
}

function providerOf(modelProfile: ModelProviderProfile, extras: ProviderExtras | undefined): Provider {
  return {
    protocol: protocolOf(modelProfile, extras),
    ...(modelProfile.provider_kind === 'custom' ? {} : { vendor: modelProfile.provider_kind }),
    ...(extras?.plan === undefined ? {} : { plan: extras.plan }),
    baseUrl: modelProfile.base_url,
    model: modelProfile.model,
    contextTokens: modelProfile.pi_model?.contextWindow ?? 0,
    outputTokens: modelProfile.pi_model?.maxTokens ?? 0,
    ...(extras?.cacheRetention === undefined ? {} : { cacheRetention: extras.cacheRetention }),
    ...(extras?.temperature === undefined ? {} : { temperature: extras.temperature }),
    ...(extras?.allowLanHttp === undefined ? {} : { allowLanHttp: extras.allowLanHttp }),
    ...(extras?.caCertPath === undefined ? {} : { caCertPath: extras.caCertPath }),
    ...(extras?.headers === undefined ? {} : { headers: { ...extras.headers } }),
    displayName: modelProfile.display_name,
    enabled: modelProfile.enabled,
    ...(modelProfile.pi_model === undefined ? {} : { piModel: modelProfile.pi_model }),
  };
}

function bindingOf(
  modelProfile: ModelProviderProfile,
  extras: ProviderExtras | undefined,
): ProviderProfileBinding {
  const base = exactProviderProfileBinding(modelProfile, [...modelProfile.capabilities]);
  const requiredCapabilities = [...base.requiredCapabilities];
  if (extras === undefined) {
    return {
      profileRef: base.profileRef,
      profileRevision: base.profileRevision,
      profileHash: base.profileHash,
      requiredCapabilities,
    };
  }
  const canonicalExtras = extras.temperature === undefined
    ? extras
    : { ...extras, temperature: String(extras.temperature) };
  const combined = createHash('sha256')
    .update(base.profileHash, 'utf8')
    .update('\0', 'utf8')
    .update(canonicalHash(canonicalExtras), 'utf8')
    .digest('hex');
  return {
    profileRef: base.profileRef,
    profileRevision: base.profileRevision,
    profileHash: `sha256:${combined}`,
    requiredCapabilities,
  };
}

async function readIndex(rootPath: string): Promise<ProviderIndex> {
  const indexPath = path.join(rootPath, INDEX_FILE);
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(indexPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { lastRevision: 0, entries: {} };
    }
    throw new ProviderError('index', `the file \`${INDEX_FILE}\` of the device root: ${String(error)}`, { cause: error });
  }
  try {
    const raw = await handle.readFile('utf8');
    const parsed = JSON.parse(raw) as Partial<ProviderIndex>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.lastRevision !== 'number' ||
      typeof parsed.entries !== 'object' ||
      parsed.entries === null
    ) {
      throw new Error('invalid index shape');
    }
    return { lastRevision: parsed.lastRevision, entries: { ...parsed.entries } };
  } catch (error) {
    throw new ProviderError('index', `the file \`${INDEX_FILE}\` of the device root: ${String(error)}`, { cause: error });
  } finally {
    await handle.close();
  }
}

async function writeIndex(rootPath: string, index: ProviderIndex): Promise<void> {
  try {
    await atomicWriteFile(path.join(rootPath, INDEX_FILE), JSON.stringify(index), { mode: 0o600, fsync: true });
  } catch (error) {
    throw new ProviderError('index', `the file \`${INDEX_FILE}\` of the device root: ${String(error)}`, { cause: error });
  }
}

function mapStoreError(error: unknown, profileRef: string): ProviderError {
  if (error instanceof ProviderError) return error;
  if (error instanceof Error && error.name === 'ProviderProfileError') {
    const code = 'code' in error ? error.code : undefined;
    return new ProviderError(code === 'PROVIDER_URL_INVALID' ? 'base_url' : 'entry', error.message, { cause: error });
  }
  if (error instanceof ByokKeysError) {
    if (error.code === 'SECRET_VALUE_INVALID') return new ProviderError('key', error.message, { cause: error });
    if (error.code === 'KEYCHAIN_SECRET_CORRUPTED' || error.code === 'KEYCHAIN_SECRET_DECODE_FAILED') {
      return new ProviderError('entry', `the entry of the profile \`${profileRef}\` is not one that this version wrote`, { cause: error });
    }
    return new ProviderError('key_store', error.message, { cause: error });
  }
  return new ProviderError('key_store', error instanceof Error ? error.message : String(error), { cause: error });
}

export interface ProvidersOpenOptions {
  readonly profileStore: ProviderProfileStore;
  readonly secretStore: KeyStore<ModelProviderSecretName>;
  readonly place?: Place;
  readonly now?: () => Date;
  readonly fetchImpl?: ConstructorParameters<typeof ProviderRegistry>[0]['fetchImpl'];
}

/**
 * Rust-aligned `Providers` over the 0.57.1 `ProviderProfileStore`,
 * `KeyStore<ModelProviderSecretName>`, and `ProviderRegistry`. Preserves the
 * 0.57.1 SQLite schema and keychain entry names.
 */
export class Providers {
  readonly #rootPath: string;
  readonly #profiles: ProviderProfileStore;
  readonly #secrets: KeyStore<ModelProviderSecretName>;
  readonly #registry: ProviderRegistry;
  readonly #place: Place;
  readonly #now: () => Date;

  private constructor(
    rootPath: string,
    options: ProvidersOpenOptions,
  ) {
    this.#rootPath = rootPath;
    this.#profiles = options.profileStore;
    this.#secrets = bindProviderCredentialStore(options.secretStore, options.profileStore.credentialNamespaceId);
    this.#place = options.place ?? { kind: 'system' };
    this.#now = options.now ?? (() => new Date());
    this.#registry = new ProviderRegistry({
      profileStore: options.profileStore,
      secretStore: options.secretStore,
      now: this.#now,
      fetchImpl: options.fetchImpl,
    });
  }

  static open(root: DeviceRoot, options: ProvidersOpenOptions): Providers {
    return new Providers(root.path, options);
  }

  async put(
    profileRef: ProviderProfileRef,
    providerInput: Provider,
    capabilities: readonly ProviderModelCapability[],
    keyChange: KeyChange,
  ): Promise<Profile> {
    const ref = ProviderProfileRefSchema.parse(profileRef);
    const caps = capabilities.map((item) => ProviderModelCapabilitySchema.parse(item));
    if (new Set(caps).size !== caps.length) {
      throw new ProviderError('entry', 'duplicate provider capability');
    }
    checkAddress(providerInput.baseUrl, providerInput.allowLanHttp === true);
    checkCaCert(providerInput.caCertPath);
    checkTemperature(providerInput.temperature);
    checkTokens(providerInput.contextTokens, providerInput.outputTokens);
    const normalizedProvider: Provider = providerInput.temperature === undefined
      ? providerInput
      : { ...providerInput, temperature: providerInput.temperature + 0 };
    const extras = extractExtras(normalizedProvider);
    const adapter = adapterForProtocol(normalizedProvider.protocol);
    const providerKind: ModelProviderKind =
      normalizedProvider.vendor !== undefined && KNOWN_VENDOR_KINDS.has(normalizedProvider.vendor)
        ? normalizedProvider.vendor as ModelProviderKind
        : 'custom';

    return withConfigurationLock(this.#profiles, async () => {
      const index = await readIndex(this.#rootPath);
      const previous = await this.#profiles.get(ref);
      const previousExtras = index.entries[ref]?.extras;
      const previousProvider = previous === undefined ? undefined : providerOf(previous, previousExtras);
      const secretName = modelProviderSecretName(ref);

      let authMode: ProviderAuthMode;
      let secretToWrite: string | undefined;
      let keyState: KeyState;
      let deleteSecret = false;

      if (keyChange.kind === 'set') {
        secretToWrite = checkKey(keyChange.key);
        authMode = adapter === 'anthropic' ? 'x_api_key' : 'bearer';
        keyState = 'stored';
      } else if (keyChange.kind === 'keep') {
        if (
          previous === undefined ||
          previousProvider === undefined ||
          previous.base_url !== normalizedProvider.baseUrl.replace(/\/+$/u, '') ||
          previousProvider.protocol !== normalizedProvider.protocol ||
          previousProvider.vendor !== normalizedProvider.vendor ||
          previousProvider.plan !== normalizedProvider.plan
        ) {
          throw new ProviderError(
            'nothing_to_keep',
            'the profile is new or has another address or protocol, so it has no key to keep',
          );
        }
        authMode = previous.auth_mode;
        const existingSecret = await secretStoreCall(() => this.#secrets.read(secretName))
          .catch((error) => { throw mapStoreError(error, ref); });
        secretToWrite = existingSecret;
        keyState = authMode === 'none'
          ? 'not_needed'
          : existingSecret === undefined
            ? 'missing'
            : 'stored';
      } else if (keyChange.kind === 'missing') {
        authMode = adapter === 'anthropic' ? 'x_api_key' : 'bearer';
        keyState = 'missing';
        deleteSecret = true;
      } else {
        if (adapter === 'anthropic') {
          throw new ProviderError('key', 'Anthropic requires x_api_key authentication');
        }
        authMode = 'none';
        keyState = 'not_needed';
        deleteSecret = true;
      }

      checkHeaders(normalizedProvider.headers, secretToWrite);

      const candidateBaseUrl = normalizedProvider.baseUrl.replace(/\/+$/u, '');
      const baseTime = this.#now().getTime();
      const prevTime = previous === undefined ? undefined : Date.parse(previous.updated_at);
      const changed =
        previous === undefined ||
        previous.adapter !== adapter ||
        previous.auth_mode !== authMode ||
        previous.base_url !== candidateBaseUrl ||
        previous.model !== normalizedProvider.model ||
        previous.provider_kind !== providerKind ||
        previous.display_name !== (normalizedProvider.displayName ?? normalizedProvider.model) ||
        JSON.stringify([...previous.capabilities].sort()) !== JSON.stringify([...caps].sort()) ||
        JSON.stringify(previous.pi_model ?? null) !== JSON.stringify(normalizedProvider.piModel ?? null) ||
        !sameExtras(previousExtras, extras);
      const timestamp = new Date(
        !changed && previous !== undefined
          ? prevTime!
          : prevTime === undefined
            ? baseTime
            : Math.max(baseTime, prevTime + 1),
      ).toISOString();

      let modelProfile: ModelProviderProfile;
      try {
        modelProfile = parseModelProviderProfile({
          adapter,
          auth_mode: authMode,
          base_url: normalizedProvider.baseUrl,
          capabilities: [...caps],
          created_at: previous?.created_at ?? timestamp,
          display_name: normalizedProvider.displayName ?? normalizedProvider.model,
          enabled: normalizedProvider.enabled ?? previous?.enabled ?? true,
          kind: 'model',
          model: normalizedProvider.model,
          ...(normalizedProvider.piModel === undefined ? {} : { pi_model: normalizedProvider.piModel }),
          profile_ref: ref,
          provider_kind: providerKind,
          updated_at: timestamp,
        });
      } catch (error) {
        throw mapStoreError(error, ref);
      }

      const encodedBytes = Buffer.byteLength(
        JSON.stringify({ record: modelProfile, extras, key: secretToWrite ?? null }),
        'utf8',
      );
      if (encodedBytes > MAX_SECRET_BYTES) {
        throw new ProviderError('too_long', `the profile and its key take more than ${MAX_SECRET_BYTES} bytes`);
      }

      let slot = index.entries[ref];
      if (slot === undefined) {
        let random: string;
        try {
          random = randomBytes(16).toString('hex');
        } catch (error) {
          throw new ProviderError('random', 'the system gives no random numbers', { cause: error });
        }
        slot = { random, stores: [], ...(extras === undefined ? {} : { extras }) };
      } else {
        slot = { ...slot, stores: [...slot.stores], ...(extras === undefined ? {} : { extras }) };
        if (extras === undefined) delete (slot as { extras?: ProviderExtras }).extras;
      }
      if (!slot.stores.some((place) => samePlace(place, this.#place))) {
        slot.stores.push(this.#place);
      }
      if (changed) index.lastRevision += 1;
      index.entries[ref] = slot;

      // Write index before credential so a crash between them never orphans an untraceable key.
      await writeIndex(this.#rootPath, index);
      try {
        if (secretToWrite !== undefined && keyChange.kind === 'set') {
          await secretStoreCall(() => this.#secrets.write(secretName, secretToWrite));
        } else if (deleteSecret) {
          await secretStoreCall(() => this.#secrets.delete(secretName));
        }
        await this.#profiles.commitCustody({
          profileRef: ref,
          mutation: changed ? { kind: 'save', profile: modelProfile } : { kind: 'none' },
          clearPending: true,
        });
      } catch (error) {
        throw mapStoreError(error, ref);
      }

      return {
        binding: bindingOf(modelProfile, extras),
        provider: providerOf(modelProfile, extras),
        key: keyState,
      };
    });
  }

  async elsewhere(profileRef: ProviderProfileRef): Promise<Place[]> {
    const ref = ProviderProfileRefSchema.parse(profileRef);
    const index = await readIndex(this.#rootPath);
    const stores = index.entries[ref]?.stores ?? [];
    return stores.filter((place) => !samePlace(place, this.#place));
  }

  async remove(profileRef: ProviderProfileRef): Promise<boolean> {
    const ref = ProviderProfileRefSchema.parse(profileRef);
    return withConfigurationLock(this.#profiles, async () => {
      const index = await readIndex(this.#rootPath);
      const slot = index.entries[ref];
      const existing = await this.#profiles.get(ref);
      if (slot === undefined && existing === undefined) return false;
      const secretName = modelProviderSecretName(ref);
      const hadSecret = (await secretStoreCall(() => this.#secrets.read(secretName))
        .catch((error) => { throw mapStoreError(error, ref); })) !== undefined;
      let deleteRow = true;
      if (slot !== undefined) {
        const remaining = slot.stores.filter((place) => !samePlace(place, this.#place));
        if (remaining.length === slot.stores.length && !hadSecret && existing === undefined) {
          return false;
        }
        await secretStoreCall(() => this.#secrets.delete(secretName))
          .catch((error) => { throw mapStoreError(error, ref); });
        if (remaining.length === 0) {
          delete index.entries[ref];
        } else {
          index.entries[ref] = { ...slot, stores: remaining };
          deleteRow = false;
        }
        await writeIndex(this.#rootPath, index);
      } else {
        await secretStoreCall(() => this.#secrets.delete(secretName))
          .catch((error) => { throw mapStoreError(error, ref); });
      }
      if (deleteRow && existing !== undefined) {
        await this.#profiles.commitCustody({ profileRef: ref, mutation: { kind: 'delete' }, clearPending: true });
      }
      return true;
    });
  }

  async get(profileRef: ProviderProfileRef): Promise<Profile | undefined> {
    const ref = ProviderProfileRefSchema.parse(profileRef);
    return withConfigurationLock(this.#profiles, async () => {
      const index = await readIndex(this.#rootPath);
      const profile = await this.#profiles.get(ref);
      if (profile === undefined) return undefined;
      return this.#readProfile(profile, index.entries[ref]?.extras);
    });
  }

  async list(): Promise<Profile[]> {
    return withConfigurationLock(this.#profiles, async () => {
      const index = await readIndex(this.#rootPath);
      const profiles = await this.#profiles.list();
      profiles.sort((a, b) => a.profile_ref.localeCompare(b.profile_ref));
      const out: Profile[] = [];
      for (const profile of profiles) {
        out.push(await this.#readProfile(profile, index.entries[profile.profile_ref]?.extras));
      }
      return out;
    });
  }

  async resolve(binding: ProviderProfileBinding, modelId?: string): Promise<Resolved> {
    return withConfigurationLock(this.#profiles, async () => {
      const index = await readIndex(this.#rootPath);
      const profile = await this.#profiles.get(binding.profileRef);
      if (profile === undefined) {
        throw new ProviderError('refused', 'this device has no such provider profile', {
          refusal: 'unknown_profile',
        });
      }
      if ((await this.#profiles.getPending(binding.profileRef)) !== undefined) {
        throw configurationPendingError();
      }
      const extras = index.entries[binding.profileRef]?.extras;
      const own = await this.#readProfile(profile, extras);
      if (own.binding.profileRevision !== binding.profileRevision) {
        throw new ProviderError('refused', 'the provider profile has another revision', {
          refusal: 'other_revision',
        });
      }
      if (own.binding.profileHash !== binding.profileHash) {
        throw new ProviderError('refused', 'the provider profile has another content', {
          refusal: 'other_hash',
        });
      }
      const supported = new Set(own.binding.requiredCapabilities);
      if (binding.requiredCapabilities.some((cap) => !supported.has(cap))) {
        throw new ProviderError('refused', 'the provider profile lacks a capability that the task requires', {
          refusal: 'missing_capability',
        });
      }
      if (modelId !== undefined && modelId !== own.provider.model) {
        throw new ProviderError('refused', 'the provider profile is for another model', {
          refusal: 'other_model',
        });
      }
      if (own.key === 'missing') {
        throw new ProviderError('refused', 'the user has not given the key of the provider profile', {
          refusal: 'missing_key',
        });
      }
      const key = own.key === 'not_needed'
        ? undefined
        : await secretStoreCall(() => this.#secrets.read(modelProviderSecretName(binding.profileRef)))
          .catch((error) => { throw mapStoreError(error, binding.profileRef); });
      return {
        provider: own.provider,
        key,
        seesImages: binding.requiredCapabilities.includes('image-input'),
      };
    });
  }

  /** Product helper: mark an existing profile as the default via `ProviderRegistry`. */
  async setDefault(profileRef: ProviderProfileRef): Promise<ProviderStatus> {
    return this.#registry.setDefaultModelProvider(profileRef);
  }

  /** Product helper: construct a direct HTTP client for the default profile. */
  async resolveDefault(): Promise<ModelProviderClient | undefined> {
    return this.#registry.resolveDefaultModelProvider();
  }

  async close(): Promise<void> {
    await this.#registry.close();
  }

  async #readProfile(profile: ModelProviderProfile, extras: ProviderExtras | undefined): Promise<Profile> {
    const keyState: KeyState = profile.auth_mode === 'none'
      ? 'not_needed'
      : (await secretStoreCall(() => this.#secrets.read(modelProviderSecretName(profile.profile_ref)))
        .catch((error) => { throw mapStoreError(error, profile.profile_ref); })) === undefined
        ? 'missing'
        : 'stored';
    return {
      binding: bindingOf(profile, extras),
      provider: providerOf(profile, extras),
      key: keyState,
    };
  }
}
