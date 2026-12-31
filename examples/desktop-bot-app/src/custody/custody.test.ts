import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type DeviceRoot,
  type ModelProviderSecretName,
  Providers,
  SqliteProviderProfileStore,
  modelProviderSecretName,
} from '@byok-sdk/device';
import { ByokKeysError, InMemoryKeyStore, type KeyStore } from '@byok-sdk/platform';
import { MODEL_PROFILES } from '../host/keys/model-profiles.ts';
import { modelCatalog } from '../host/conversation/catalog.ts';
import { ProviderProfiles } from '../host/keys/catalog.ts';
import { refusalReceipt, runCustody } from './child.ts';
import { CustodyError, type CustodyAnswer, type CustodyChange, type CustodyReceipt, type CustodyRequest, type CustodyStatusOf, type ProviderConfiguration, type ProviderStatus } from './protocol.ts';

const SECRET = 'sk-custody-test-secret-0123456789';
const CONFIGURATION: ProviderConfiguration = {
  adapter: 'openai_compatible', auth_mode: 'bearer', base_url: 'https://models.example.com/v1', capabilities: [],
  display_name: 'Writer model', enabled: false, model: 'writer-model', profile_ref: 'writer', provider_kind: 'custom',
  pi_model: { contextWindow: 8192, maxTokens: 1024, reasoning: false, thinkingLevel: 'off',
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsUsageInStreaming: true, maxTokensField: 'max_tokens' } },
};

let root: string;
let keysDb: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'byok-custody-'));
  keysDb = path.join(root, 'host', 'keys.db');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** The custody child in process: one request on its stdin, around `runCustody` with an injected store; a refusal rejects with its code. */
async function custody(secrets: KeyStore<ModelProviderSecretName>, request: CustodyRequest | string, receipts: string[] = []): Promise<CustodyAnswer> {
  const stdin = new PassThrough();
  stdin.end(typeof request === 'string' ? request : JSON.stringify(request));
  const receipt: CustodyReceipt = await runCustody(stdin, keysDb, secrets).then(result => ({ ok: true as const, ...result }), refusalReceipt);
  receipts.push(`${JSON.stringify(receipt)}\n`);
  if (!receipt.ok) throw new CustodyError(receipt.code, receipt.message);
  return receipt;
}

async function submitToCustody<C extends CustodyChange>(secrets: KeyStore<ModelProviderSecretName>, change: C, receipts?: string[]): Promise<CustodyStatusOf<C>> {
  const answer = await custody(secrets, change, receipts);
  if (!('status' in answer)) throw new Error('Custody answered a change with a list');
  return answer.status as CustodyStatusOf<C>;
}

async function listFromCustody(secrets: KeyStore<ModelProviderSecretName>, receipts?: string[]): Promise<readonly ProviderStatus[]> {
  const answer = await custody(secrets, { op: 'list' }, receipts);
  if (!('statuses' in answer)) throw new Error('Custody answered a list with a change');
  return answer.statuses;
}

describe('custody child', () => {
  it('commits the profile and key from one stdin request and returns a receipt without the secret', async () => {
    const secrets = new InMemoryKeyStore<ModelProviderSecretName>();
    const receipts: string[] = [];
    const status = await submitToCustody(secrets, { op: 'configure', configuration: CONFIGURATION, secret: SECRET });

    expect(status).toMatchObject({ profile_ref: 'writer', secret_configured: true, configuration_pending: false });
    const store = new SqliteProviderProfileStore({ path: keysDb, readOnly: true });
    const name = modelProviderSecretName('writer');
    try {
      expect(await secrets.scope(store.credentialNamespaceId).read(name)).toBe(SECRET);
      expect(await secrets.read(name)).toBeUndefined();
    } finally {
      await store.close();
    }
    expect(receipts.join('')).not.toContain(SECRET);
    expect((await readFile(keysDb)).includes(SECRET)).toBe(false);

    // A non-default profile pins the catalog entry with the registry's own binding; a key rotation keeps it valid.
    const profiles = new ProviderProfiles(keysDb);
    const seen: string[] = [];
    profiles.subscribe(next => seen.push(...next.map(profile => profile.profile_ref)));
    const [profile] = await profiles.load();
    const target = {
      lane: 'harness',
      harnessId: 'pi',
      selection: { mode: 'byok-profile', providerProfile: { profileRef: 'writer', profileRevision: status.profile_revision, profileHash: status.profile_hash,
        requiredCapabilities: [] } },
    };
    // The runtimes of the app, then one model for each key that Pi can use. Without Pi there is none.
    const { pi_model: _piModel, ...withoutPi } = profile!;
    const mkDesc = (id: string, opts: { subscription?: boolean; provider?: boolean; effort?: boolean; mcpServers?: boolean } = {}) => () => ({
      id, steer: false, resume: false, mcpServers: Boolean(opts.mcpServers), toolGate: false, providerKey: false,
      effort: Boolean(opts.effort), instructions: true, fileScope: false, readOnly: false, provider: Boolean(opts.provider),
      usagePerRequest: false, subscription: Boolean(opts.subscription), images: false, skills: false, search: false,
      prepareInput: false, onlyWithoutAsking: false,
    });
    const pi = { descriptor: mkDesc('pi', { mcpServers: true }) } as unknown as Parameters<typeof modelCatalog>[1][number];
    const claude = { descriptor: mkDesc('claude') } as unknown as Parameters<typeof modelCatalog>[1][number];
    const labels = { pi: { label: 'Pi' } };
    const catalog = modelCatalog(labels, [pi], [profile!, { ...withoutPi, profile_ref: 'no-pi' }]);
    expect(catalog.choices).toEqual([
      { id: 'pi', label: 'Pi', runtime: 'pi', coordinator: 'tools-off', mcpToolsets: true, skills: false, resources: false, keyProfile: false },
      { id: 'pi:writer', label: 'Writer model', runtime: 'pi', coordinator: 'tools-off', mcpToolsets: true, skills: false, resources: false, keyProfile: true },
    ]);
    expect(catalog.models.get('pi:writer')?.target).toEqual(target);
    expect(catalog.models.get('pi:writer')?.modelProfile).toBeUndefined();
    expect(modelCatalog(labels, [pi], [{ ...profile!, model: 'zai/glm-5.3-flash' }]).models.get('pi:writer')).toMatchObject({
      logicalModelId: 'glm-5.3-flash',
      modelProfile: MODEL_PROFILES['glm-5.3-flash'],
    });
    expect(modelCatalog(labels, [claude], [profile!]).choices.map(choice => choice.id)).toEqual(['claude']);
    // A subscription brings each model that the desktop knows. Only threads beside the main one have them, so a new app can open threads.
    const subscribed = { descriptor: mkDesc('claude', { subscription: true }) } as unknown as Parameters<typeof modelCatalog>[1][number];
    const withProviders = modelCatalog(labels, [subscribed], []);
    expect(withProviders.choices.map(choice => choice.id)).toEqual(['claude']);
    expect(withProviders.providers.map(choice => choice.id)).toEqual(['claude:opus', 'claude:sonnet', 'claude:fable', 'claude:haiku']);
    expect(withProviders.models.get('claude:opus')).toMatchObject({ logicalModelId: 'opus', modelProfile: MODEL_PROFILES.opus });
    expect(withProviders.models.get('claude:opus')?.target).toEqual({ lane: 'harness', harnessId: 'claude', selection: { mode: 'subscription', modelId: 'opus' } });
    expect(withProviders.models.get('claude')?.logicalModelId).toBeUndefined();
    expect(withProviders.models.get('claude')?.modelProfile).toBeUndefined();
    const effortful = { descriptor: mkDesc('claude', { subscription: true, effort: true }) } as unknown as Parameters<typeof modelCatalog>[1][number];
    expect(modelCatalog(labels, [effortful], []).models.get('claude:opus')?.target).toMatchObject({ effort: 'high' });
    expect(modelCatalog(labels, [claude], []).providers).toEqual([]);
    const colliding = { descriptor: mkDesc('pi:writer', { mcpServers: true }) } as unknown as Parameters<typeof modelCatalog>[1][number];
    expect(() => modelCatalog(labels, [pi, colliding], [profile!])).toThrow('Two models have the id pi:writer');
    // A store that is neither absent nor accepted refuses with the store's own reason.
    await expect(new ProviderProfiles(root).load()).rejects.toThrow(`Keys store ${root} is rejected: The store path is not a regular file`);
    const rotated = await submitToCustody(secrets, { op: 'replace_secret', profileRef: 'writer', secret: `${SECRET}-2` });
    expect([rotated.profile_revision, rotated.profile_hash]).toEqual([status.profile_revision, status.profile_hash]);
    await profiles.changed();
    expect(seen).toEqual(['writer']);
  });

  it('removes a profile and its key together, and answers whether the store held it (#2840)', async () => {
    const secrets = new InMemoryKeyStore<ModelProviderSecretName>();
    const receipts: string[] = [];
    await submitToCustody(secrets, { op: 'configure', configuration: CONFIGURATION, secret: SECRET });
    expect(await submitToCustody(secrets, { op: 'remove', profileRef: 'writer' }, receipts)).toEqual({ profileRef: 'writer', removed: true });
    expect(await listFromCustody(secrets)).toEqual([]);
    const store = new SqliteProviderProfileStore({ path: keysDb, readOnly: true });
    try {
      expect(await secrets.scope(store.credentialNamespaceId).read(modelProviderSecretName('writer'))).toBeUndefined();
    } finally {
      await store.close();
    }
    expect(await submitToCustody(secrets, { op: 'remove', profileRef: 'writer' })).toEqual({ profileRef: 'writer', removed: false });
    expect(receipts.join('')).not.toContain(SECRET);
    await expect(custody(secrets, { op: 'remove', profileRef: 'writer', secret: SECRET } as unknown as CustodyRequest))
      .rejects.toMatchObject({ code: 'custody_request_invalid' });
    await expect(custody(secrets, { op: 'remove', profileRef: '../x' })).rejects.toMatchObject({ code: 'custody_request_invalid' });
  });

  it('refuses a new profile without its secret even when the OS store still holds one under its ref', async () => {
    // As after start fresh: the keys store moved aside, its secret stayed in the OS store.
    const secrets = new InMemoryKeyStore<ModelProviderSecretName>();
    await secrets.write(modelProviderSecretName('writer'), SECRET);
    await expect(submitToCustody(secrets, { op: 'configure', configuration: CONFIGURATION }))
      .rejects.toMatchObject({ code: 'custody_request_invalid' });
    expect(await listFromCustody(secrets)).toEqual([]);
  });

  it('lists every stored profile with the registry\'s own secret and pending state, and no secret', async () => {
    const secrets = new InMemoryKeyStore<ModelProviderSecretName>();
    expect(await listFromCustody(secrets)).toEqual([]);
    await submitToCustody(secrets, { op: 'configure', configuration: CONFIGURATION, secret: SECRET });
    await submitToCustody(secrets, { op: 'configure', configuration: { ...CONFIGURATION, auth_mode: 'none', profile_ref: 'local' } });
    const receipts: string[] = [];
    const statuses = await listFromCustody(secrets, receipts);
    expect(statuses.map(status => [status.profile_ref, status.secret_configured, status.configuration_pending]))
      .toEqual([['local', false, false], ['writer', true, false]]);
    expect(receipts.join('')).not.toContain(SECRET);

    // A credential change that never finished: the registry reports it, and the list shows it.
    const store = new SqliteProviderProfileStore({ path: keysDb });
    await store.markPending({ profileRef: 'writer', operation: 'configure', since: new Date().toISOString() });
    await store.close();
    expect((await listFromCustody(secrets)).find(status => status.profile_ref === 'writer')?.configuration_pending).toBe(true);
  });

  it('fails closed on Linux without secret-tool and names the missing tool', async () => {
    // What the Linux store reports when `secret-tool` is absent (packages/platform/src/secret-store.test.ts).
    const absent = async (): Promise<never> => { throw new ByokKeysError('KEYCHAIN_UNAVAILABLE', 'spawn secret-tool ENOENT'); };
    const missingTool: KeyStore<ModelProviderSecretName> = { read: absent, write: absent, delete: absent, scope() { return this; } };
    const refused = submitToCustody(missingTool, { op: 'configure', configuration: CONFIGURATION, secret: SECRET });
    await expect(refused).rejects.toMatchObject({ code: 'KEYCHAIN_UNAVAILABLE', message: expect.stringContaining('install secret-tool') });
  });

  it('refuses a malformed request without quoting it', async () => {
    const receipts: string[] = [];
    await expect(custody(new InMemoryKeyStore(), `{"op":"configure","secret":"${SECRET}"`, receipts)).rejects.toMatchObject({ code: 'custody_request_invalid' });
    expect(JSON.parse(receipts[0]!)).toEqual(refusalReceipt(new CustodyError('custody_request_invalid', 'Request is not JSON')));
  });

  it('holds the configuration lock until the OS-store helper has written', { timeout: 30_000 }, async () => {
    // A real custody process whose OS store writes through a slow helper process, as `security` and `secret-tool` do.
    const osStore = path.join(root, 'os-store');
    const helper = `process.stdin.setEncoding('utf8'); let v = ''; process.stdin.on('data', c => { v += c; });
      process.stdin.on('end', () => setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(osStore)}, v), 1500));`;
    const script = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { runCommand } from '@byok-sdk/platform';
      import { runCustodyCommand } from ${JSON.stringify(path.resolve(import.meta.dirname, 'child.ts'))};
      const store = { delete: async () => false,
        read: async () => (existsSync(${JSON.stringify(osStore)}) ? readFileSync(${JSON.stringify(osStore)}, 'utf8') : undefined),
        scope() { return store; },
        write: async (_name, secret) => { writeFileSync(${JSON.stringify(`${osStore}.started`)}, ''); await runCommand(process.execPath, ['-e', ${JSON.stringify(helper)}], secret); } };
      process.exitCode = await runCustodyCommand(${JSON.stringify(keysDb)}, () => store);`;
    await new ProviderProfiles(keysDb).load();
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.resolve(import.meta.dirname, '../..'),
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.stdin.end(JSON.stringify({ op: 'configure', configuration: CONFIGURATION, secret: 'sk-first-synthetic' }));
    while (!existsSync(`${osStore}.started`)) await sleep(20);
    const later = Providers.open({ path: path.dirname(keysDb) } as DeviceRoot, { profileStore: new SqliteProviderProfileStore({ path: keysDb, configurationLockWaitMs: 0 }), secretStore: {
      delete: async () => false, scope() { return this; },
      read: async () => (existsSync(osStore) ? readFileSync(osStore, 'utf8') : undefined), write: async (_name: string, secret: string) => writeFileSync(osStore, secret) } });
    const laterProvider = {
      protocol: 'openai_chat' as const, baseUrl: CONFIGURATION.base_url, model: CONFIGURATION.model,
      contextTokens: CONFIGURATION.pi_model!.contextWindow, outputTokens: CONFIGURATION.pi_model!.maxTokens,
      displayName: CONFIGURATION.display_name, enabled: false, piModel: CONFIGURATION.pi_model,
    };
    try {
      await expect(later.put(CONFIGURATION.profile_ref, laterProvider, [], { kind: 'set', key: 'sk-later-synthetic' })).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_BUSY' });
      await exited;
      expect(readFileSync(osStore, 'utf8')).toBe('sk-first-synthetic');
      await later.put(CONFIGURATION.profile_ref, laterProvider, [], { kind: 'set', key: 'sk-later-synthetic' });
      await sleep(2000);
      expect(readFileSync(osStore, 'utf8')).toBe('sk-later-synthetic');
    } finally {
      await later.close();
    }
  });
});
