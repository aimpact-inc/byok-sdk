/**
 * The custody child: the Host executable re-entered with `CUSTODY_COMMAND`.
 * It reads one request from stdin, writes the provider profile and the OS
 * credential through `Providers` (or lists every profile's status),
 * prints one secret-free receipt line and exits. Only this process and main
 * ever hold the secret.
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import {
  type DeviceRoot,
  type KeyChange,
  type ModelProviderSecretName,
  type Profile,
  type Provider,
  ProviderError,
  Providers,
  SqliteProviderProfileStore,
  inspectProviderProfileStore,
} from '@byok-sdk/device';
import { ByokKeysError, type KeyStore } from '@byok-sdk/platform';
import { ProviderProfileRefSchema } from '@byok-sdk/runtime';
import { storeToolKey, storeToolToken } from './tool.ts';
import { ccSwitchDbPath, ccSwitchKey, readCcSwitch } from './cc-switch.ts';
import { CustodyError, type CustodyReceipt, type CustodyRequest, type CustodyResult, type ProviderConfiguration, type ProviderStatus } from './protocol.ts';
import { credentialEntry, WATCH_CREDENTIAL_NAMESPACE, type WatchCredential } from '../watch/custody/protocol.ts';

const REQUEST_MAX_BYTES = 64 * 1024;

async function readRequest(input: Readable): Promise<CustodyRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    size += (chunk as Buffer).length;
    if (size > REQUEST_MAX_BYTES) throw new CustodyError('custody_request_invalid', `Request exceeds ${REQUEST_MAX_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    // JSON.parse quotes the input in its message, and the input holds the secret.
    throw new CustodyError('custody_request_invalid', 'Request is not JSON');
  }
  return parseRequest(value);
}

function parseRequest(value: unknown): CustodyRequest {
  const request = value as Record<string, unknown> | null;
  const invalid = (reason: string) => new CustodyError('custody_request_invalid', reason);
  if (typeof request !== 'object' || request === null) throw invalid('Request must be an object');
  if (request.op === 'list' || request.op === 'sources') {
    if (Object.keys(request).length !== 1) throw invalid(`${request.op} takes no field but op`);
    return { op: request.op };
  }
  if (request.secret !== undefined && typeof request.secret !== 'string') throw invalid('secret must be a string');
  if (request.op === 'configure') {
    if (typeof request.configuration !== 'object' || request.configuration === null) throw invalid('configuration must be an object');
    return { op: 'configure', configuration: request.configuration as ProviderConfiguration,
      ...(request.secret === undefined ? {} : { secret: request.secret as string }) };
  }
  if (request.op === 'import') {
    if (Object.keys(request).some(key => !['op', 'configuration', 'source'].includes(key))) throw invalid('import takes op, configuration and source');
    if (typeof request.configuration !== 'object' || request.configuration === null) throw invalid('configuration must be an object');
    const source = request.source as Record<string, unknown> | null;
    if (typeof source !== 'object' || source === null || (source.app !== 'claude' && source.app !== 'codex')
      || typeof source.id !== 'string' || source.id === '' || Object.keys(source).length !== 2) {
      throw invalid('source must name a cc-switch app and provider id');
    }
    return { op: 'import', configuration: request.configuration as ProviderConfiguration, source: { app: source.app, id: source.id } };
  }
  if (request.op === 'replace_secret') {
    if (typeof request.secret !== 'string') throw invalid('replace_secret requires a secret');
    const profileRef = ProviderProfileRefSchema.safeParse(request.profileRef);
    if (!profileRef.success) throw invalid('profileRef is not a provider profile ref');
    return { op: 'replace_secret', profileRef: profileRef.data, secret: request.secret };
  }
  if (request.op === 'remove') {
    if (Object.keys(request).some(key => !['op', 'profileRef'].includes(key))) throw invalid('remove takes op and profileRef');
    const profileRef = ProviderProfileRefSchema.safeParse(request.profileRef);
    if (!profileRef.success) throw invalid('profileRef is not a provider profile ref');
    return { op: 'remove', profileRef: profileRef.data };
  }
  if (request.op === 'tool_credential' || request.op === 'tool_token') {
    if (Object.keys(request).length !== 3 || typeof request.revision !== 'string' || !/^[0-9a-f]{64}$/u.test(request.revision)
      || typeof request.secret !== 'string' || request.secret.trim() === '' || /[\0\r\n]/u.test(request.secret)) {
      throw invalid(`${request.op} requires a revision and a single-line secret`);
    }
    return { op: request.op, revision: request.revision, secret: request.secret.trim() };
  }
  if (request.op === 'watch_credential') {
    if (typeof request.secret !== 'string' || request.secret.trim() === '') throw invalid('watch_credential requires a secret');
    if (Object.keys(request).some(key => !['op', 'credential', 'secret'].includes(key))) throw invalid('watch_credential takes op, credential and secret');
    try {
      credentialEntry(request.credential as WatchCredential);
    } catch {
      throw invalid('credential is not a watch credential');
    }
    return { op: 'watch_credential', credential: request.credential as WatchCredential, secret: request.secret.trim() };
  }
  throw invalid('op must be configure, import, replace_secret, remove, tool_credential, tool_token, watch_credential, list or sources');
}

/**
 * Applies one request to the keys store. The Host migrates that store before
 * any custody child starts, so any verdict but `accepted` or `absent` refuses.
 * An absent store has no profiles to list, and listing does not create it.
 */
export async function runCustody(
  input: Readable, keysDb: string, secretStore: KeyStore<ModelProviderSecretName>, ccSwitchDb: string = ccSwitchDbPath(),
): Promise<CustodyResult> {
  const request = await readRequest(input);
  if (request.op === 'tool_credential') {
    return { status: await storeToolKey(secretStore as unknown as KeyStore, request.revision, request.secret) };
  }
  if (request.op === 'tool_token') {
    return { status: await storeToolToken(secretStore as unknown as KeyStore, request.revision, request.secret) };
  }
  // ADR-0071: the owner's other setups are read here, the one process besides main that may hold a key.
  if (request.op === 'sources') return { sources: { ccSwitch: readCcSwitch(ccSwitchDb) } };
  if (request.op === 'watch_credential') {
    // ADR-058 D7: only the Cloudflare custody role reads these entries; nothing here touches the provider keys store.
    await (secretStore as unknown as KeyStore<string>).scope(WATCH_CREDENTIAL_NAMESPACE).write(credentialEntry(request.credential), request.secret);
    return { status: { credential: request.credential, stored: true } };
  }
  const store = await inspectProviderProfileStore(keysDb);
  if (store.verdict !== 'accepted' && store.verdict !== 'absent') {
    throw new CustodyError('keys_store_refused', `Keys store at ${keysDb} is ${store.verdict}: ${store.reason}`);
  }
  if (request.op === 'list' && store.verdict === 'absent') return { statuses: [] };
  await mkdir(path.dirname(keysDb), { recursive: true, mode: 0o700 });
  const profileStore = new SqliteProviderProfileStore({ path: keysDb });
  const registry = Providers.open({ path: path.dirname(keysDb) } as DeviceRoot, { profileStore, secretStore });
  const toStatus = async (profile: Profile): Promise<ProviderStatus> => {
    const raw = await profileStore.get(profile.binding.profileRef);
    const pending = await profileStore.getPending(profile.binding.profileRef);
    const protocol = profile.provider.protocol;
    const adapter = protocol === 'anthropic_messages' ? 'anthropic' : 'openai_compatible';
    const auth_mode = raw?.auth_mode ?? (adapter === 'anthropic' ? 'x_api_key' : 'bearer');
    return {
      ...(profile.provider.piModel === undefined ? {} : { pi_model: profile.provider.piModel }),
      adapter,
      auth_mode,
      base_url: profile.provider.baseUrl,
      capabilities: [...profile.binding.requiredCapabilities],
      created_at: raw?.created_at ?? '',
      display_name: profile.provider.displayName ?? profile.binding.profileRef,
      enabled: profile.provider.enabled ?? true,
      model: profile.provider.model,
      profile_ref: profile.binding.profileRef,
      profile_revision: profile.binding.profileRevision,
      profile_hash: profile.binding.profileHash,
      provider_kind: (profile.provider.vendor ?? raw?.provider_kind ?? 'custom') as ProviderStatus['provider_kind'],
      secret_configured: profile.key === 'stored',
      configuration_pending: pending !== undefined,
      updated_at: raw?.updated_at ?? '',
    };
  };
  const toProvider = (cfg: ProviderConfiguration): Provider => ({
    protocol: cfg.adapter === 'anthropic' ? 'anthropic_messages' : cfg.pi_model?.api === 'openai-responses' ? 'openai_responses' : 'openai_chat',
    ...(cfg.provider_kind === 'custom' ? {} : { vendor: cfg.provider_kind }),
    baseUrl: cfg.base_url,
    model: cfg.model,
    contextTokens: cfg.pi_model?.contextWindow ?? 0,
    outputTokens: cfg.pi_model?.maxTokens ?? 0,
    displayName: cfg.display_name,
    ...(cfg.enabled === undefined ? {} : { enabled: cfg.enabled }),
    ...(cfg.pi_model === undefined ? {} : { piModel: cfg.pi_model }),
  });
  const keyChangeOf = (cfg: ProviderConfiguration, secret: string | undefined): KeyChange =>
    cfg.auth_mode === 'none'
      ? { kind: 'not_needed' }
      : secret !== undefined
        ? { kind: 'set', key: secret }
        : { kind: 'keep' };
  try {
    switch (request.op) {
      case 'list': return { statuses: await Promise.all((await registry.list()).map(toStatus)) };
      case 'configure': {
        // A profile the store does not hold brings its own secret. The OS store may still hold one under the same ref,
        // left by stores that start fresh moved aside, and that secret belongs to the old profile, not this one.
        const ref = ProviderProfileRefSchema.safeParse(request.configuration.profile_ref);
        if (request.secret === undefined && request.configuration.auth_mode !== 'none' && ref.success && await registry.get(ref.data) === undefined) {
          throw new CustodyError('custody_request_invalid', 'A new provider profile needs its secret');
        }
        const saved = await registry.put(request.configuration.profile_ref, toProvider(request.configuration), request.configuration.capabilities, keyChangeOf(request.configuration, request.secret));
        return { status: await toStatus(saved) };
      }
      case 'import': {
        // ADR-0071 D2: the key goes only to the host the owner already sent it to from cc-switch.
        const { key, baseUrl } = ccSwitchKey(ccSwitchDb, request.source.app, request.source.id);
        if (hostOf(baseUrl) !== hostOf(request.configuration.base_url)) {
          throw new CustodyError('import_host_mismatch', 'An imported key is stored only for the server cc-switch sends it to.');
        }
        const saved = await registry.put(request.configuration.profile_ref, toProvider(request.configuration), request.configuration.capabilities, keyChangeOf(request.configuration, key));
        return { status: await toStatus(saved) };
      }
      case 'replace_secret': {
        const existing = await registry.get(request.profileRef);
        if (existing === undefined) throw new CustodyError('custody_request_invalid', 'No such provider profile');
        const saved = await registry.put(request.profileRef, existing.provider, existing.binding.requiredCapabilities, { kind: 'set', key: request.secret });
        return { status: await toStatus(saved) };
      }
      // The registry deletes the key from the OS store, then the profile, through its pending/commit path (#2840).
      case 'remove': return { status: { profileRef: request.profileRef, removed: await registry.remove(request.profileRef) } };
    }
  } finally {
    await registry.close();
  }
}

/** A URL's host name, or a value no URL has when it does not parse. */
function hostOf(url: string): string {
  return URL.parse(url)?.hostname.toLowerCase() ?? '\u0000';
}

/** The receipt for a refusal: codes and messages only, never the request. */
export function refusalReceipt(error: unknown): CustodyReceipt {
  if (error instanceof ProviderError) {
    if (error.cause instanceof ByokKeysError) return { ok: false, code: error.cause.code, message: error.cause.message };
    return { ok: false, code: error.code, message: error.message };
  }
  if (error instanceof CustodyError || error instanceof ByokKeysError) return { ok: false, code: error.code, message: error.message };
  return { ok: false, code: 'custody_failed', message: error instanceof Error ? error.message : String(error) };
}

/** The re-entered command: one receipt line on stdout; exit 0 only when the change committed or the list was read. */
export async function runCustodyCommand(keysDb: string, secretStore: () => KeyStore<ModelProviderSecretName>): Promise<number> {
  let receipt: CustodyReceipt;
  try {
    receipt = { ok: true, ...await runCustody(process.stdin, keysDb, secretStore()) };
  } catch (error) {
    receipt = refusalReceipt(error);
  }
  await new Promise<void>((resolve, reject) => process.stdout.write(`${JSON.stringify(receipt)}\n`, error => (error ? reject(error) : resolve())));
  return receipt.ok ? 0 : 1;
}
