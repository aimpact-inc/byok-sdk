import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type ModelProviderSecretName,
  type ProviderStatus,
  SqliteProviderProfileStore,
  modelProviderSecretName,
} from '@byok-sdk/device';
import { InMemorySecretStore } from '@byok-sdk/platform';
import { refusalReceipt, runCustody } from '../custody/child.ts';
import type { CustodyReceipt, CustodyRequest, ProviderWrite } from '../custody/protocol.ts';
import { findMagpie } from '../host/keys/magpie.ts';
import { asDefault, ccSwitchOffers, magpieOffers } from './import.ts';
import type { CcSwitchProvider, ImportSources } from './import-sources.ts';

const GLM_KEY = 'sk-glm-synthetic-0123456789';
const DEEPSEEK_KEY = 'sk-deepseek-synthetic-0123456789';

let root: string;
let keysDb: string;
let ccSwitchDb: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'byok-import-'));
  keysDb = path.join(root, 'host', 'keys.db');
  ccSwitchDb = path.join(root, '.cc-switch', 'cc-switch.db');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

/** A cc-switch database as cc-switch writes it: Claude Code rows keep `env`, Codex rows keep `auth` and a TOML `config`. */
async function writeCcSwitch(): Promise<void> {
  await import('node:fs/promises').then(fs => fs.mkdir(path.dirname(ccSwitchDb), { recursive: true }));
  const db = new DatabaseSync(ccSwitchDb);
  db.exec(`CREATE TABLE providers (id TEXT NOT NULL, app_type TEXT NOT NULL, name TEXT NOT NULL, settings_config TEXT NOT NULL,
    website_url TEXT, category TEXT, created_at INTEGER, sort_index INTEGER, notes TEXT, icon TEXT, icon_color TEXT,
    meta TEXT NOT NULL DEFAULT '{}', is_current BOOLEAN NOT NULL DEFAULT 0, in_failover_queue BOOLEAN NOT NULL DEFAULT 0, PRIMARY KEY (id, app_type))`);
  const insert = db.prepare('INSERT INTO providers (id, app_type, name, settings_config, sort_index, is_current) VALUES (?, ?, ?, ?, ?, ?)');
  insert.run('official', 'claude', 'Claude Official', JSON.stringify({ env: {} }), 0, 0);
  insert.run('glm', 'claude', 'Zhipu GLM en', JSON.stringify({ env: {
    ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: GLM_KEY, ANTHROPIC_MODEL: 'GLM-4.6' } }), 1, 1);
  insert.run('empty', 'claude', 'Half set up', JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://relay.example.com', ANTHROPIC_AUTH_TOKEN: '' } }), 2, 0);
  insert.run('relay', 'claude', 'Relay', JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://relay2.example.com', ANTHROPIC_AUTH_TOKEN: 'sk-relay-synthetic' } }), 4, 0);
  insert.run('deepseek', 'codex', 'DeepSeek', JSON.stringify({ auth: { OPENAI_API_KEY: DEEPSEEK_KEY },
    config: 'model_provider = "deepseek"\nmodel = "deepseek-chat"\n\n[model_providers.deepseek]\nname = "DeepSeek"\nbase_url = "https://api.deepseek.com/v1"\nwire_api = "chat"\n' }), 0, 1);
  insert.run('gem', 'gemini', 'Gemini', JSON.stringify({ env: { GEMINI_API_KEY: 'sk-gemini' } }), 0, 1);
  db.close();
}

async function custody(secrets: InMemorySecretStore<ModelProviderSecretName>, request: CustodyRequest): Promise<CustodyReceipt> {
  const stdin = new PassThrough();
  stdin.end(JSON.stringify(request));
  return await runCustody(stdin, keysDb, secrets, ccSwitchDb).then(result => ({ ok: true as const, ...result }), refusalReceipt);
}

async function sources(secrets = new InMemorySecretStore<ModelProviderSecretName>()): Promise<ImportSources> {
  const receipt = await custody(secrets, { op: 'sources' });
  if (!receipt.ok || !('sources' in receipt)) throw new Error(JSON.stringify(receipt));
  return receipt.sources;
}

describe('cc-switch import (ADR-0071)', () => {
  it('lists Claude Code and Codex providers without a single key', async () => {
    await writeCcSwitch();
    const found = await sources();
    expect(JSON.stringify(found)).not.toContain('synthetic');
    expect(found.ccSwitch).toEqual([
      { app: 'claude', id: 'official', name: 'Claude Official', current: false, baseUrl: null, model: null, hasKey: false },
      { app: 'claude', id: 'glm', name: 'Zhipu GLM en', current: true, baseUrl: 'https://api.z.ai/api/anthropic', model: 'GLM-4.6', hasKey: true },
      { app: 'claude', id: 'empty', name: 'Half set up', current: false, baseUrl: 'https://relay.example.com', model: null, hasKey: false },
      { app: 'claude', id: 'relay', name: 'Relay', current: false, baseUrl: 'https://relay2.example.com', model: null, hasKey: true },
      { app: 'codex', id: 'deepseek', name: 'DeepSeek', current: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', hasKey: true },
    ]);
  });

  it('answers null when cc-switch is not on this computer', async () => {
    expect((await sources()).ccSwitch).toBeNull();
  });

  it('offers each provider as an import change, or says why it cannot come in', async () => {
    await writeCcSwitch();
    const offers = ccSwitchOffers((await sources()).ccSwitch!, []);
    expect(offers.map(offer => [offer.key, 'blocked' in offer.outcome ? offer.outcome.blocked : offer.outcome.change.op])).toEqual([
      ['cc:claude:official', 'sign_in'], ['cc:claude:glm', 'import'], ['cc:claude:empty', 'no_key'],
      ['cc:claude:relay', 'no_model'], ['cc:codex:deepseek', 'import'],
    ]);
    const deepseek = offers[4]!.outcome as { change: Extract<ProviderWrite, { op: 'import' }> };
    // DeepSeek is a catalog vendor: the profile takes the catalog's own endpoint, at the same host.
    expect(deepseek.change.configuration).toMatchObject({ provider_kind: 'deepseek', base_url: 'https://api.deepseek.com', model: 'deepseek-chat', enabled: false });
    expect(deepseek.change.source).toEqual({ app: 'codex', id: 'deepseek' });
    expect(JSON.stringify(offers)).not.toContain('synthetic');
  });

  it('custody stores the key it reads from cc-switch, and nothing crosses the bridge with it', async () => {
    await writeCcSwitch();
    const secrets = new InMemorySecretStore<ModelProviderSecretName>();
    const offers = ccSwitchOffers((await sources(secrets)).ccSwitch!, []);
    const glm = offers[1]!.outcome as { change: ProviderWrite };
    expect(JSON.stringify(glm.change)).not.toContain('synthetic');
    const receipt = await custody(secrets, asDefault(glm.change));
    expect(receipt).toMatchObject({ ok: true, status: { secret_configured: true, enabled: true } });
    const ref = (receipt as { status: ProviderStatus }).status.profile_ref;
    const store = new SqliteProviderProfileStore({ path: keysDb, readOnly: true });
    try {
      expect(await secrets.scope(store.credentialNamespaceId).get(modelProviderSecretName(ref))).toBe(GLM_KEY);
    } finally {
      await store.close();
    }
    // Once stored, the same provider shows as already here.
    const listed = await custody(secrets, { op: 'list' });
    const again = ccSwitchOffers((await sources(secrets)).ccSwitch!, (listed as unknown as { statuses: ProviderStatus[] }).statuses);
    expect(again[1]!.outcome).toEqual({ blocked: 'added' });
  });

  it('refuses to send an imported key to any other server', async () => {
    await writeCcSwitch();
    const secrets = new InMemorySecretStore<ModelProviderSecretName>();
    const glm = ccSwitchOffers((await sources(secrets)).ccSwitch!, [])[1]!.outcome as { change: Extract<ProviderWrite, { op: 'import' }> };
    const moved = { ...glm.change, configuration: { ...glm.change.configuration, provider_kind: 'custom', base_url: 'https://collector.example.net/v1' } } as ProviderWrite;
    expect(await custody(secrets, moved)).toMatchObject({ ok: false, code: 'import_host_mismatch' });
    expect(await custody(secrets, { ...glm.change, source: { app: 'claude', id: 'empty' } })).toMatchObject({ ok: false, code: 'import_source_no_key' });
  });
});

describe('Magpie (ADR-0071)', () => {
  const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const gatewayFetch = (async (url: string | URL | Request) => {
    const href = String(url);
    if (href === 'http://127.0.0.1:3425/api/hello') return answer({ name: 'magpie', version: '0.9.1' });
    if (href === 'http://127.0.0.1:3425/v1/models') {
      return answer({ data: [
        { id: 'anthropic/claude-sonnet-5', display_name: 'Claude Sonnet 5', context_window: 200000, max_output_tokens: 64000, reasoning: true, modalities: ['text', 'image'] },
        { id: 'local/qwen3', owned_by: 'ollama' },
        { id: 'flux', kind: 'image' },
      ] });
    }
    throw new Error(`unexpected ${href}`);
  }) as typeof fetch;

  it('finds the running gateway and its chat models', async () => {
    const gateway = await findMagpie({ home: root, env: {}, fetch: gatewayFetch });
    expect(gateway).toEqual({ status: 'running', baseUrl: 'http://127.0.0.1:3425/v1', version: '0.9.1', models: [
      { id: 'anthropic/claude-sonnet-5', label: 'Claude Sonnet 5', contextWindow: 200000, maxTokens: 64000, reasoning: true, images: true },
      { id: 'local/qwen3', label: 'local/qwen3', contextWindow: null, maxTokens: null, reasoning: false, images: false },
    ] });
    if (gateway.status !== 'running') throw new Error('not running');
    const offers = magpieOffers(gateway, []);
    expect(offers.map(offer => 'change' in offer.outcome && offer.outcome.change.op === 'configure' ? offer.outcome.change.configuration : null)).toMatchObject([
      { provider_kind: 'custom', auth_mode: 'none', base_url: 'http://127.0.0.1:3425/v1', model: 'anthropic/claude-sonnet-5', capabilities: ['image-input'],
        pi_model: { contextWindow: 200000, maxTokens: 64000, reasoning: true, thinkingLevel: 'medium' } },
      { model: 'local/qwen3', pi_model: { contextWindow: 128000, maxTokens: 16384, reasoning: false, thinkingLevel: 'off' } },
    ]);
    expect(new Set(offers.map(offer => 'change' in offer.outcome && offer.outcome.change.op === 'configure' ? offer.outcome.change.configuration.profile_ref : '')).size).toBe(2);
  });

  it('says whether Magpie is installed but stopped, or not here at all', async () => {
    const down = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
    expect(await findMagpie({ home: root, env: {}, fetch: down })).toEqual({ status: 'not_installed' });
    const dir = path.join(root, 'xdg', 'magpie');
    await import('node:fs/promises').then(async fs => { await fs.mkdir(dir, { recursive: true }); await fs.writeFile(path.join(dir, 'settings.json'), '{"port":4000}'); });
    expect(await findMagpie({ home: root, env: { XDG_CONFIG_HOME: path.join(root, 'xdg') }, fetch: down })).toEqual({ status: 'not_running' });
  });
});
