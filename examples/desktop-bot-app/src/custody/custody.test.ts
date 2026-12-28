import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ModelProviderSecretName,
  type ProviderConfiguration,
  ProviderRegistry,
  type ProviderStatus,
  SqliteProviderProfileStore,
  modelProviderSecretName,
} from '@byok-sdk/device';
import {
  InMemorySecretStore,
  LinuxSecretServiceSecretStore,
  type SecretStore,
} from '@byok-sdk/platform';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import { MODEL_PROFILES } from '../host/keys/model-profiles.ts';
import type { ExecutionTemplate } from '@byok-sdk/host';
import { executionCatalog } from '../host/conversation/catalog.ts';
import { CREATE_BOT_GUIDANCE } from '../host/conversation/create-bot-guidance.ts';
import { INSTALL_PLUGIN_GUIDANCE } from '../host/plugins/creator-protocol.ts';
import { WIDGET_GUIDANCE, WIDGET_TOOLSET_ID } from '../host/widgets/protocol.ts';
import { catalogEntryFor, ProviderProfiles } from '../host/keys/catalog.ts';
import { refusalReceipt, runCustody } from './child.ts';
import { CustodyError, type CustodyAnswer, type CustodyChange, type CustodyReceipt, type CustodyRequest, type CustodyStatusOf } from './protocol.ts';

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
async function custody(secrets: SecretStore<ModelProviderSecretName>, request: CustodyRequest | string, receipts: string[] = []): Promise<CustodyAnswer> {
  const stdin = new PassThrough();
  stdin.end(typeof request === 'string' ? request : JSON.stringify(request));
  const receipt: CustodyReceipt = await runCustody(stdin, keysDb, secrets).then(result => ({ ok: true as const, ...result }), refusalReceipt);
  receipts.push(`${JSON.stringify(receipt)}\n`);
  if (!receipt.ok) throw new CustodyError(receipt.code, receipt.message);
  return receipt;
}

async function submitToCustody<C extends CustodyChange>(secrets: SecretStore<ModelProviderSecretName>, change: C, receipts?: string[]): Promise<CustodyStatusOf<C>> {
  const answer = await custody(secrets, change, receipts);
  if (!('status' in answer)) throw new Error('Custody answered a change with a list');
  return answer.status as CustodyStatusOf<C>;
}

async function listFromCustody(secrets: SecretStore<ModelProviderSecretName>, receipts?: string[]): Promise<readonly ProviderStatus[]> {
  const answer = await custody(secrets, { op: 'list' }, receipts);
  if (!('statuses' in answer)) throw new Error('Custody answered a list with a change');
  return answer.statuses;
}

describe('custody child', () => {
  it('commits the profile and key from one stdin request and returns a receipt without the secret', async () => {
    const secrets = new InMemorySecretStore<ModelProviderSecretName>();
    const receipts: string[] = [];
    const status = await submitToCustody(secrets, { op: 'configure', configuration: CONFIGURATION, secret: SECRET });

    expect(status).toMatchObject({ profile_ref: 'writer', secret_configured: true, configuration_pending: false });
    const store = new SqliteProviderProfileStore({ path: keysDb, readOnly: true });
    const name = modelProviderSecretName('writer');
    try {
      expect(await secrets.scope(store.credentialNamespaceId).get(name)).toBe(SECRET);
      expect(await secrets.get(name)).toBeUndefined();
    } finally {
      await store.close();
    }
    expect(receipts.join('')).not.toContain(SECRET);
    expect((await readFile(keysDb)).includes(SECRET)).toBe(false);

    // A non-default profile pins the catalog entry with the registry's own binding; a key rotation keeps it valid.
    const profiles = new ProviderProfiles(keysDb);
    const seen: string[] = [];
    profiles.subscribe(next => seen.push(...next.map(profile => profile.profile_ref)));
    const base = { deviceId: 'device', payload: { target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, instruction: 'reply' } } as unknown as ExecutionTemplate;
    const [profile] = await profiles.load();
    expect(catalogEntryFor(profile!, base)?.payload.target).toEqual({
      lane: 'harness',
      harnessId: 'pi',
      selection: { mode: 'byok-profile', providerProfile: { profileRef: 'writer', profileRevision: status.profile_revision, profileHash: status.profile_hash,
        requiredCapabilities: [] } },
    });
    expect(catalogEntryFor({ ...profile!, model: 'zai/glm-5.3-flash' }, base)).toMatchObject({
      logicalModelId: 'glm-5.3-flash',
      modelProfile: MODEL_PROFILES['glm-5.3-flash'],
    });
    expect(catalogEntryFor(profile!, base)?.modelProfile).toBeUndefined();
    // K8's catalog: the composed runtimes, then one pinned Pi entry per profile Pi can launch; nothing for a profile without
    // pi_model, and none at all without the Pi adapter.
    const { pi_model: _piModel, ...withoutPi } = profile!;
    const pi = { descriptor: { id: 'pi', selectionModes: ['device-default'], capabilities: { mcpToolsets: true } } } as unknown as Pick<RuntimeAdapter, 'descriptor'>;
    const claude = { descriptor: { id: 'claude', selectionModes: ['device-default'], capabilities: {} } } as unknown as Pick<RuntimeAdapter, 'descriptor'>;
    const brand = { instruction: 'reply', models: { pi: { label: 'Pi' } } };
    const catalog = executionCatalog(brand, 'device', [pi], [profile!, { ...withoutPi, profile_ref: 'no-pi' }]);
    expect(catalog.choices).toEqual([{ id: 'pi', label: 'Pi', runtime: 'pi', mcpToolsets: true, skills: false, resources: false, keyProfile: false }, { id: 'pi:writer', label: 'Writer model', runtime: 'pi', mcpToolsets: true, skills: false, resources: false, keyProfile: true }]);
    expect(catalog.models['pi:writer']).toEqual(catalogEntryFor(profile!, catalog.models.pi!));
    expect(executionCatalog(brand, 'device', [claude], [profile!]).choices.map(choice => choice.id)).toEqual(['claude']);
    // ADR-064 D2: a harness taking `subscription` selections adds one classified thread provider per built-in route on it,
    // outside the Bot picker, so main can open threads on a fresh install.
    const subscribed = { descriptor: { ...claude.descriptor, selectionModes: ['device-default', 'subscription'] } } as unknown as Pick<RuntimeAdapter, 'descriptor'>;
    const withProviders = executionCatalog(brand, 'device', [subscribed], []);
    expect(withProviders.choices.map(choice => choice.id)).toEqual(['claude']);
    expect(withProviders.providers.map(choice => choice.id)).toEqual(['claude:opus', 'claude:sonnet', 'claude:fable', 'claude:haiku']);
    expect(withProviders.models['claude:opus']).toMatchObject({ logicalModelId: 'opus', modelProfile: MODEL_PROFILES.opus,
      payload: { target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'subscription', modelId: 'opus' } } } });
    expect(withProviders.models.claude!.logicalModelId).toBeUndefined();
    expect(withProviders.models.claude!.modelProfile).toBeUndefined();
    expect((withProviders.models['claude:opus']!.payload.target as { effort?: string }).effort).toBeUndefined();
    const effortful = { descriptor: { ...subscribed.descriptor, supportsEffort: true } } as unknown as Pick<RuntimeAdapter, 'descriptor'>;
    expect(executionCatalog(brand, 'device', [effortful], []).models['claude:opus']!.payload.target).toMatchObject({ effort: 'high' });
    expect(executionCatalog(brand, 'device', [claude], []).providers).toEqual([]);
    // #2922: every template, Bot model and thread provider alike, carries the widget guidance after the brand instruction
    // when the Host has its widget toolset, so main and every thread present figures in widgets on any runtime.
    const widgets = executionCatalog(brand, 'device', [subscribed], [], [WIDGET_TOOLSET_ID]);
    for (const template of Object.values(widgets.models)) expect(template.payload.instruction).toBe(`reply\n\n${CREATE_BOT_GUIDANCE}\n\n${INSTALL_PLUGIN_GUIDANCE}\n\n${WIDGET_GUIDANCE}`);
    expect(catalog.models.pi!.payload.instruction).toBe(`reply\n\n${CREATE_BOT_GUIDANCE}\n\n${INSTALL_PLUGIN_GUIDANCE}`);
    const colliding = { descriptor: { ...pi.descriptor, id: 'pi:writer' } } as unknown as Pick<RuntimeAdapter, 'descriptor'>;
    expect(() => executionCatalog(brand, 'device', [pi, colliding], [profile!])).toThrow('Runtime pi:writer collides with the keys profile writer');
    // A store that is neither absent nor accepted refuses with the store's own reason.
    await expect(new ProviderProfiles(root).load()).rejects.toThrow(`Keys store ${root} is rejected: The store path is not a regular file`);
    const rotated = await submitToCustody(secrets, { op: 'replace_secret', profileRef: 'writer', secret: `${SECRET}-2` });
    expect([rotated.profile_revision, rotated.profile_hash]).toEqual([status.profile_revision, status.profile_hash]);
    await profiles.changed();
    expect(seen).toEqual(['writer']);
  });

  it('removes a profile and its key together, and answers whether the store held it (#2840)', async () => {
    const secrets = new InMemorySecretStore<ModelProviderSecretName>();
    const receipts: string[] = [];
    await submitToCustody(secrets, { op: 'configure', configuration: CONFIGURATION, secret: SECRET });
    expect(await submitToCustody(secrets, { op: 'remove', profileRef: 'writer' }, receipts)).toEqual({ profileRef: 'writer', removed: true });
    expect(await listFromCustody(secrets)).toEqual([]);
    const store = new SqliteProviderProfileStore({ path: keysDb, readOnly: true });
    try {
      expect(await secrets.scope(store.credentialNamespaceId).get(modelProviderSecretName('writer'))).toBeUndefined();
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
    const secrets = new InMemorySecretStore<ModelProviderSecretName>();
    await secrets.set(modelProviderSecretName('writer'), SECRET);
    await expect(submitToCustody(secrets, { op: 'configure', configuration: CONFIGURATION }))
      .rejects.toMatchObject({ code: 'custody_request_invalid' });
    expect(await listFromCustody(secrets)).toEqual([]);
  });

  it('lists every stored profile with the registry\'s own secret and pending state, and no secret', async () => {
    const secrets = new InMemorySecretStore<ModelProviderSecretName>();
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
    const missingTool = new LinuxSecretServiceSecretStore<ModelProviderSecretName>({
      platform: 'linux', commandRunner: async () => { throw Object.assign(new Error('spawn secret-tool ENOENT'), { code: 'ENOENT' }); },
    });
    const refused = submitToCustody(missingTool, { op: 'configure', configuration: CONFIGURATION, secret: SECRET });
    await expect(refused).rejects.toMatchObject({ code: 'KEYCHAIN_UNAVAILABLE', message: expect.stringContaining('install secret-tool') });
  });

  it('refuses a malformed request without quoting it', async () => {
    const receipts: string[] = [];
    await expect(custody(new InMemorySecretStore(), `{"op":"configure","secret":"${SECRET}"`, receipts)).rejects.toMatchObject({ code: 'custody_request_invalid' });
    expect(JSON.parse(receipts[0]!)).toEqual(refusalReceipt(new CustodyError('custody_request_invalid', 'Request is not JSON')));
  });

  it('holds the configuration lock until the OS-store helper has written', { timeout: 30_000 }, async () => {
    // A real custody process whose OS store writes through a slow helper process, as `security` and `secret-tool` do.
    const osStore = path.join(root, 'os-store');
    const helper = `process.stdin.setEncoding('utf8'); let v = ''; process.stdin.on('data', c => { v += c; });
      process.stdin.on('end', () => setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(osStore)}, v), 1500));`;
    const script = `import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { runCommand } from '@byok-sdk/platform';
      import { runCustodyCommand } from ${JSON.stringify(path.resolve('src/custody/child.ts'))};
      const store = { providerLabel: 'test', available: async () => true, delete: async () => false,
        get: async () => (existsSync(${JSON.stringify(osStore)}) ? readFileSync(${JSON.stringify(osStore)}, 'utf8') : undefined),
        has: async () => existsSync(${JSON.stringify(osStore)}), scope() { return store; },
        set: async (_name, secret) => { writeFileSync(${JSON.stringify(`${osStore}.started`)}, ''); await runCommand(process.execPath, ['-e', ${JSON.stringify(helper)}], secret); } };
      process.exitCode = await runCustodyCommand(${JSON.stringify(keysDb)}, () => store);`;
    await new ProviderProfiles(keysDb).load();
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['pipe', 'pipe', 'inherit'] });
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.stdin.end(JSON.stringify({ op: 'configure', configuration: CONFIGURATION, secret: 'sk-first-synthetic' }));
    while (!existsSync(`${osStore}.started`)) await sleep(20);
    const later = new ProviderRegistry({ profileStore: new SqliteProviderProfileStore({ path: keysDb, configurationLockWaitMs: 0 }), secretStore: {
      providerLabel: 'test', available: async () => true, delete: async () => false, has: async () => existsSync(osStore), scope() { return this; },
      get: async () => (existsSync(osStore) ? readFileSync(osStore, 'utf8') : undefined), set: async (_name, secret) => writeFileSync(osStore, secret) } });
    try {
      await expect(later.configure(CONFIGURATION, 'sk-later-synthetic')).rejects.toMatchObject({ code: 'PROVIDER_CONFIGURATION_BUSY' });
      await exited;
      expect(readFileSync(osStore, 'utf8')).toBe('sk-first-synthetic');
      await later.configure(CONFIGURATION, 'sk-later-synthetic');
      await sleep(2000);
      expect(readFileSync(osStore, 'utf8')).toBe('sk-later-synthetic');
    } finally {
      await later.close();
    }
  });
});
