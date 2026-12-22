import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  connectMcpHttp, startMcpLoopbackGateway, type McpRemoteClient, type McpToolsetConnection,
} from '@byok-sdk/client';
import clientPackage from '@byok-sdk/client/package.json' with { type: 'json' };
import {
  pluginOperationReviewKey, snapshotPluginBundle, type CompositionGenerationParticipant, type PluginGenUiValidator,
} from '@byok-sdk/client/plugin-profile';
import { InMemorySecretStore } from '@byok-sdk/keys';
import type { ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import nshPin from '../../../scripts/nsh-pin.json' with { type: 'json' };
import { PLUGIN_SECRET_SCOPE } from '../../custody/tool.ts';
import {
  BOT, PLUGIN_ID, pluginToolsetKey, registry, renewalsManifest, startToolServer, TOOLSET_ID, type ToolServer,
} from './http-toolsets.test-support.ts';
import { pluginMetricsFile, PluginMetrics } from './metrics.ts';
import { installPilot, PILOTS_ROOT, snapshotPilot, startPilotMcpServer } from './pilot-server.test-support.ts';
import { desktopPluginPolicy, pluginSnapshotStoreRoot } from './policy.ts';
import { PluginService } from './service.ts';
import { installedPluginsFile, installedPluginsStore } from './store.ts';

const PRODUCT = 'desktop-test';
const OTHER_ID = 'local.creator.other-renewals';
const OTHER_TOOLSET = pluginToolsetKey(OTHER_ID, 'renewals');
const DEV_UI = 'aimpact-inc/nsh-dev-ui/dev/v1';

let root: string;
let server: ToolServer;
const cleanups: (() => Promise<unknown>)[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'plugin-service-'));
  server = await startToolServer();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  reviewed.clear();
  await server.close();
  await rm(root, { recursive: true, force: true });
});

/** Read operations the Host reviewed as read-only, by snapshot: a test reviews each folder it installs. */
const reviewed = new Set<string>();

async function review(folder: string, trustDomain: 'local-creator' | 'official-index' = 'local-creator'): Promise<void> {
  const captured = await snapshotPluginBundle(folder, { trustDomain });
  if (!captured.ok) throw new Error(`snapshot failed: ${JSON.stringify(captured.issues)}`);
  const manifest = JSON.parse(await readFile(path.join(folder, 'byok.plugin.json'), 'utf8')) as ByokPluginManifest;
  for (const operation of manifest.operations ?? []) {
    if (operation.effect === 'read') reviewed.add(pluginOperationReviewKey(captured.snapshot, operation));
  }
}

/** Write a plugin folder the person could choose, and review its reads. */
async function folder(name: string, manifest: ByokPluginManifest): Promise<string> {
  const directory = path.join(root, 'sources', name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'byok.plugin.json'), JSON.stringify(manifest));
  await review(directory);
  return directory;
}

/** Answers every GenUI check: these tests install plugins, they do not render them. */
const ANY_GEN_UI: PluginGenUiValidator = {
  catalogs: new Map([[DEV_UI, new Set(['StructuredDetails', 'MetricCards'])]]),
  checkSurfaces: () => ({ ok: false, detail: 'no surfaces' }),
  checkLeafProps: () => undefined,
};

interface BootOptions {
  readonly secrets?: InMemorySecretStore<string>;
  /** Tools whose answer is lost on the way back, after the server ran them. */
  readonly lose?: ReadonlySet<string>;
  readonly slots?: CompositionGenerationParticipant;
  readonly genUi?: boolean;
  readonly bundled?: boolean;
  /** Set `fail` to make every save of the record fail, as a full disk would. */
  readonly saves?: { fail: boolean };
  /** The Host's clock; a fixed time by default. */
  readonly now?: () => number;
  /** The MCP URLs the person signed in to in Settings › Tools. */
  readonly signedIn?: ReadonlySet<string>;
}

/** A Host start: a fresh daemon registry and Skills over the same data folder. */
async function boot(options: BootOptions = {}) {
  const shutdown = new AbortController();
  const logs: string[] = [];
  const changed = vi.fn();
  const skills: { current: Readonly<Record<string, unknown>> } = { current: {} };
  const connectHttp = vi.fn(async (config: Parameters<typeof connectMcpHttp>[0], signal?: AbortSignal): Promise<McpRemoteClient> => {
    const client = await connectMcpHttp(config, signal);
    return {
      serverInfo: () => client.serverInfo(),
      listTools: listSignal => client.listTools(listSignal),
      close: () => client.close(),
      async callTool(name, args, callOptions) {
        const result = await client.callTool(name, args, callOptions);
        if (options.lose?.has(name)) throw new Error('the connection dropped before the answer arrived');
        return result;
      },
    };
  });
  const store = installedPluginsStore(installedPluginsFile(root));
  const now = options.now ?? (() => 1_000);
  const service: PluginService = new PluginService({
    store: {
      file: store.file,
      read: () => store.read(),
      write: async next => {
        if (options.saves?.fail === true) throw new Error('the disk is full');
        await store.write(next);
      },
    },
    policy: () => desktopPluginPolicy({
      productId: PRODUCT, profileId: 'profile-1', hostByokVersion: clientPackage.version, nshRuntimeVersion: nshPin.version,
      hostStorageRoot: root, reviewedReadBindings: reviewed, reviewedSnapshotBindings: [], reservedSkillIds: [],
      reservedToolsetIds: [], reservedReportKinds: [], ...(options.genUi === true ? { genUi: ANY_GEN_UI } : {}),
    }),
    ...(options.bundled === true ? { bundledRoot: PILOTS_ROOT } : {}),
    secretStore: options.secrets ?? new InMemorySecretStore<string>(),
    oauth: {
      status: async url => (options.signedIn?.has(url) ? 'connected' : 'none'),
      connect: () => Promise.reject(new Error('no grant')),
      probe: async (url, probe) => ((await fetch(url, { method: 'POST', body: '{}', ...probe })).status === 401 ? 'token' : 'none'),
    },
    connectHttp,
    shutdown: shutdown.signal,
    log: line => logs.push(line),
    changed,
    metrics: await PluginMetrics.open(pluginMetricsFile(root), { now, log: line => logs.push(line) }),
    now,
  });
  const daemon = registry(path.join(root, 'daemon'), ref => service.toolsets.resolve(ref));
  await mkdir(path.join(root, 'daemon'), { recursive: true });
  const skillsParticipant: CompositionGenerationParticipant = {
    name: 'daemon-skills',
    prepare: async (next, previous) => ({
      commit: async () => { skills.current = next.profile.daemonSkills; },
      rollback: async () => { skills.current = previous?.profile.daemonSkills ?? {}; },
      discard: async () => {},
    }),
  };
  await service.start({ registry: daemon.controller, skills: skillsParticipant, ...(options.slots === undefined ? {} : { slots: options.slots }) });
  const stop = async () => {
    shutdown.abort();
    await service.close();
  };
  cleanups.push(stop);
  return {
    service, logs, changed, skills, connectHttp, stop,
    /** The connection the daemon registry holds for one plugin toolset now. */
    connection: (toolsetId = TOOLSET_ID): string | undefined => {
      const config = daemon.configs()[toolsetId]?.mcpServers[toolsetId];
      return config !== undefined && 'connectionId' in config ? config.connectionId : undefined;
    },
  };
}

type Host = Awaited<ReturnType<typeof boot>>;

const ref = (connectionId: string | undefined, toolsetId = TOOLSET_ID) => ({ toolsetId, serverName: toolsetId, connectionId: connectionId ?? '' });

/** Install from a folder and approve the card for one Bot. */
async function install(host: Host, directory: string, bots: readonly string[] = [BOT]) {
  const card = await host.service.install({ kind: 'folder', path: directory });
  if (!card.ok) throw new Error(`install refused: ${card.code}`);
  const approved = await host.service.approve({ reviewId: card.reviewId, bots });
  if (!approved.ok) throw new Error(`approve refused: ${approved.code} ${host.logs.join('\n')}`);
  return { card: card.card, view: approved.view };
}

/** What a task's loopback gateway does with a resolved connection: the model talks only to this URL. */
async function task(connection: McpToolsetConnection | undefined, toolsetId = TOOLSET_ID): Promise<McpRemoteClient> {
  if (connection === undefined) throw new Error('the connection did not resolve');
  const gateway = await startMcpLoopbackGateway({
    servers: { [toolsetId]: { kind: 'connection', connection, authorize: async () => ({ decision: 'allow' }) } },
  });
  cleanups.push(() => gateway.close());
  const client = await connectMcpHttp({ url: gateway.servers[toolsetId]!.url });
  cleanups.push(() => client.close());
  return client;
}

const saved = () => readFile(installedPluginsFile(root), 'utf8');
const settle = <T>(promise: Promise<T>, ms = 5_000) =>
  Promise.race([promise, new Promise<'still running'>(resolve => setTimeout(() => resolve('still running'), ms))]);

describe('plugin service', () => {
  it('shows a card, saves nothing until it is approved, then switches the plugin on and loads it again at start', async () => {
    const host = await boot();
    const directory = await folder('renewals', renewalsManifest(server.url));

    const card = await host.service.install({ kind: 'folder', path: directory });
    expect(card).toMatchObject({
      ok: true,
      card: {
        pluginId: PLUGIN_ID, name: 'Renewals', version: '0.1.0', official: false, choosesBots: true, chosenBots: [], partial: false,
        consequences: [{ kind: 'reads', source: '127.0.0.1' }, { kind: 'asks', action: 'Create a renewal note' }],
        details: { hosts: ['127.0.0.1'], skills: [], slots: [] },
      },
    });
    await expect(saved()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(host.connection()).toBeUndefined();

    if (!card.ok) throw new Error('unreachable');
    const approved = await host.service.approve({ reviewId: card.reviewId, bots: [BOT] });
    expect(approved).toMatchObject({ ok: true, view: { state: 'ready', plugins: [{ pluginId: PLUGIN_ID, status: 'on', bots: [BOT], version: '0.1.0' }] } });
    // A card is answered once.
    expect(await host.service.approve({ reviewId: card.reviewId, bots: [BOT] })).toEqual({ ok: false, code: 'review_expired' });

    const record = JSON.parse(await saved()) as { plugins: Record<string, { approval: unknown; bots: unknown; writeConfirmations: Record<string, unknown> }> };
    expect(record.plugins[PLUGIN_ID]).toMatchObject({
      approval: { networkHosts: ['127.0.0.1'], secretRefsByToolset: { renewals: [] }, slotIds: [] },
      bots: { renewals: [BOT] },
    });
    expect(Object.values(record.plugins[PLUGIN_ID]!.writeConfirmations)).toEqual([{ operationId: 'create-note', confirmedAt: 1_000 }]);
    const connectionId = host.connection();
    expect(host.service.toolsets.resolve(ref(connectionId))?.signal.aborted).toBe(false);
    expect(host.service.toolsets.authorizeMcpToolCall({
      taskId: 't', agentRef: { agentId: 'another-bot', profileRevision: 'r' }, server: TOOLSET_ID, tool: 'renewals_due', arguments: {},
      signal: new AbortController().signal,
    })).toMatchObject({ decision: 'deny' });

    await host.stop();
    const again = await boot();
    expect((await again.service.view()).plugins).toMatchObject([{ pluginId: PLUGIN_ID, status: 'on' }]);
    expect(again.connection()).toBe(connectionId);
    const model = await task(again.service.toolsets.resolve(ref(connectionId)));
    expect((await model.callTool('renewals_due', { days: 7 })).isError).toBeFalsy();
  });

  it('names each host once, with the existing sign-in when the person already has a readable one', async () => {
    const signedIn = new Set<string>();
    const host = await boot({ signedIn });
    const manifest = renewalsManifest(server.url, { auth: { kind: 'oauth-dcr' } });
    const directory = await folder('renewals', {
      ...manifest,
      toolsets: [...manifest.toolsets!, { id: 'archive', transport: 'http', url: server.url, auth: { kind: 'none' } }],
      operations: [...manifest.operations!, { ...manifest.operations![0]!, id: 'archive-due', toolset: 'archive' }],
    } as ByokPluginManifest);
    const consequences = async () => {
      const card = await host.service.install({ kind: 'folder', path: directory });
      if (!card.ok) throw new Error(`install refused: ${card.code}`);
      return card.card.consequences;
    };
    expect(await consequences()).toContainEqual({ kind: 'signIn', source: '127.0.0.1' });
    signedIn.add(server.url);
    const signed = await consequences();
    expect(signed).toContainEqual({ kind: 'usesSignIn', source: '127.0.0.1' });
    expect(signed.filter(item => item.kind === 'reads')).toEqual([{ kind: 'reads', source: '127.0.0.1' }]);
    vi.spyOn(signedIn, 'has').mockImplementation(() => { throw new Error('the stored sign-in is damaged'); });
    expect(await consequences()).toContainEqual({ kind: 'signIn', source: '127.0.0.1' });
  });

  it('installs the contract renewals pilot and serves its data through a task gateway', async () => {
    const snapshot = await snapshotPilot('contract-renewals');
    const pilots = await startPilotMcpServer([snapshot]);
    cleanups.push(() => pilots.close());
    const directory = installPilot('contract-renewals', path.join(root, 'sources'), pilots);
    await review(directory);
    const host = await boot({ genUi: true });

    const { card, view } = await install(host, directory, ['bot-1']);
    expect(card.consequences).toEqual([
      { kind: 'reads', source: '127.0.0.1' },
      {
        kind: 'runs', title: 'Weekday renewal check', on: false,
        schedule: { minute: 30, hour: 9, daysOfWeek: ['mon', 'tue', 'wed', 'thu', 'fri'], tz: 'Asia/Shanghai' },
        prompt: 'List contracts due for renewal in the next 30 days and summarize what needs attention.',
      },
    ]);
    expect(card.details).toEqual({ hosts: ['127.0.0.1'], skills: ['renewal-summary'], slots: ['renewals-card'] });
    expect(view.plugins).toMatchObject([{ pluginId: 'local.creator.contract-renewals', name: 'Contract renewals', status: 'on' }]);
    expect(Object.keys(host.skills.current)).toEqual(['local.creator.contract-renewals.renewal-summary']);

    const toolsetId = pluginToolsetKey('local.creator.contract-renewals', 'renewals');
    const model = await task(host.service.toolsets.resolve(ref(host.connection(toolsetId), toolsetId)), toolsetId);
    const result = await model.callTool('renewals_due', { days: 1 });
    expect(result.structuredContent).toMatchObject({ contracts: [] });
  });

  it('lists the plugins this app ships and installs an official one from the official index', async () => {
    const host = await boot({ bundled: true, genUi: true });
    expect((await host.service.view()).bundled).toEqual([
      { name: 'cn-equity-research', title: expect.any(String), installed: false },
      { name: 'cn-equity-research-local', title: expect.any(String), installed: false },
      { name: 'contract-renewals', title: 'Contract renewals', installed: false },
    ]);
    const card = await host.service.install({ kind: 'bundled', name: 'cn-equity-research' });
    expect(card).toMatchObject({ ok: true, card: { pluginId: 'com.aimpact.ext.cn-equity-research', official: true } });
    expect(await host.service.install({ kind: 'bundled', name: '../contract-renewals' })).toEqual({ ok: false, code: 'unreadable' });
  });

  it('keeps the previous version and the saved record when the switch fails', async () => {
    let refuse = false;
    const slots: CompositionGenerationParticipant = {
      name: 'plugin-slots',
      prepare: async () => ({
        commit: async () => { if (refuse) throw new Error('the slots refused'); },
        rollback: async () => {}, discard: async () => {},
      }),
    };
    const host = await boot({ slots });
    const directory = await folder('renewals', renewalsManifest(server.url));
    await install(host, directory);
    const before = await saved();
    const connectionId = host.connection();

    refuse = true;
    await folder('renewals', renewalsManifest(server.url, { version: '0.2.0' }));
    expect(await host.service.upgrade(PLUGIN_ID)).toEqual({ ok: false, code: 'install_failed' });
    expect(await saved()).toBe(before);
    expect((await host.service.view()).plugins).toMatchObject([{ version: '0.1.0', status: 'on' }]);
    expect(host.connection()).toBe(connectionId);
    expect(host.service.toolsets.resolve(ref(connectionId))?.signal.aborted).toBe(false);

    // A new plugin that fails to switch on is not saved at all.
    const other = await folder('other', { ...renewalsManifest(server.url), id: OTHER_ID, name: 'Other renewals' } as ByokPluginManifest);
    const card = await host.service.install({ kind: 'folder', path: other });
    if (!card.ok) throw new Error('install refused');
    expect(await host.service.approve({ reviewId: card.reviewId, bots: [BOT] })).toEqual({ ok: false, code: 'install_failed' });
    expect(await saved()).toBe(before);
    expect(host.logs.some(line => line.includes('the slots refused'))).toBe(true);
  });

  it('updates without a card when nothing new is asked, and shows only what is new otherwise', async () => {
    const host = await boot();
    const directory = await folder('renewals', renewalsManifest(server.url));
    await install(host, directory);
    expect(await host.service.upgrade(PLUGIN_ID)).toMatchObject({ ok: true, outcome: 'current' });

    await folder('renewals', renewalsManifest(server.url, { version: '0.2.0', description: 'List contracts that renew soon.' }));
    const first = host.connection();
    expect(await host.service.upgrade(PLUGIN_ID)).toMatchObject({
      ok: true, outcome: 'upgraded', view: { plugins: [{ version: '0.2.0', status: 'on', bots: [BOT] }] },
    });
    expect(host.connection()).not.toBe(first);

    const moved = server.url.replace('127.0.0.1', 'localhost');
    await folder('renewals', renewalsManifest(moved, { version: '0.3.0' }));
    const update = await host.service.upgrade(PLUGIN_ID);
    expect(update).toMatchObject({
      ok: true, outcome: 'review',
      card: { version: '0.3.0', previousVersion: '0.2.0', chosenBots: [BOT], consequences: [{ kind: 'reads', source: 'localhost' }] },
    });
    // Until it is approved, the version in use stays.
    expect((await host.service.view()).plugins).toMatchObject([{ version: '0.2.0', status: 'on' }]);
    if (!update.ok || update.outcome !== 'review') throw new Error('unreachable');
    expect(await host.service.approve({ reviewId: update.reviewId, bots: [BOT] })).toMatchObject({
      ok: true, view: { plugins: [{ version: '0.3.0', status: 'on' }] },
    });
  });

  it('lets a running task finish on its version, and cuts it off at once when the plugin is revoked', async () => {
    const host = await boot();
    const directory = await folder('renewals', renewalsManifest(server.url));
    await install(host, directory);
    const first = host.connection();
    const model = await task(host.service.toolsets.resolve(ref(first)));
    const running = model.callTool('wait_for_release', {}).then(() => 'answered', () => 'failed');
    await server.waiting.started;

    await folder('renewals', renewalsManifest(server.url, { version: '0.2.0' }));
    expect(await host.service.upgrade(PLUGIN_ID)).toMatchObject({ ok: true, outcome: 'upgraded' });
    const second = host.connection();
    expect(second).not.toBe(first);
    // The task still holds the version it started on.
    expect(host.service.toolsets.resolve(ref(first))?.signal.aborted).toBe(false);

    const revoked = await host.service.revoke(PLUGIN_ID);
    expect(await settle(running)).toBe('failed');
    expect(host.service.toolsets.resolve(ref(first))).toBeUndefined();
    expect(host.service.toolsets.resolve(ref(second))).toBeUndefined();
    expect(host.connection()).toBeUndefined();
    expect(revoked).toMatchObject({ ok: true, view: { plugins: [{ pluginId: PLUGIN_ID, status: 'off', bots: [BOT] }] } });
    const record = JSON.parse(await saved()) as { plugins: Record<string, Record<string, unknown>> };
    expect(record.plugins[PLUGIN_ID]).not.toHaveProperty('approval');
    expect(record.plugins[PLUGIN_ID]).toMatchObject({ bots: { renewals: [BOT] }, writeConfirmations: {} });

    // Turning it back on takes the card again and opens a new connection.
    const card = await host.service.inspect(PLUGIN_ID);
    if (!card.ok) throw new Error('inspect refused');
    expect(card.card).toMatchObject({ version: '0.2.0', chosenBots: [BOT] });
    expect(card.card).not.toHaveProperty('previousVersion');
    expect(await host.service.approve({ reviewId: card.reviewId, bots: [BOT] })).toMatchObject({ ok: true, view: { plugins: [{ status: 'on' }] } });
    expect([first, second]).not.toContain(host.connection());
    expect(host.service.toolsets.resolve(ref(host.connection()))?.signal.aborted).toBe(false);
  });

  it('gives its toolsets to the Bots the person chose, from the generation in use', async () => {
    const host = await boot();
    await install(host, await folder('renewals', renewalsManifest(server.url)));
    const base = renewalsManifest(server.url);
    const http = { transport: 'http', url: server.url, auth: { kind: 'none' } };
    const two = {
      ...base, id: OTHER_ID, name: 'Renewals and notes',
      toolsets: [{ id: 'renewals', label: 'Due dates', ...http }, { id: 'notes', label: 'Notes', ...http }],
      operations: (base.operations ?? []).filter(operation => operation.id === 'renewals-due' || operation.id === 'note-status')
        .map(operation => (operation.id === 'note-status' ? { ...operation, toolset: 'notes' } : operation)),
    } as unknown as ByokPluginManifest;
    await install(host, await folder('two', two), [BOT, 'bot-b']);
    const rows = (botId: string) => [...host.service.botToolsets(botId)].sort((a, b) => a.id.localeCompare(b.id));
    const due = { id: OTHER_TOOLSET, plugin: 'Renewals and notes', label: 'Due dates' };
    const notes = { id: pluginToolsetKey(OTHER_ID, 'notes'), plugin: 'Renewals and notes', label: 'Notes' };
    // A plugin with one toolset is named by its title alone.
    expect(rows(BOT)).toEqual([{ id: TOOLSET_ID, plugin: 'Renewals' }, due, notes].sort((a, b) => a.id.localeCompare(b.id)));
    expect(rows('bot-b')).toEqual([due, notes].sort((a, b) => a.id.localeCompare(b.id)));
    expect(rows('bot-unchosen')).toEqual([]);

    // Revoking closes the connections at once; removing publishes a generation without the plugin.
    expect(await host.service.revoke(OTHER_ID)).toMatchObject({ ok: true });
    expect(rows('bot-b')).toEqual([]);
    expect(rows(BOT)).toEqual([{ id: TOOLSET_ID, plugin: 'Renewals' }]);
    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: false })).toMatchObject({ ok: true });
    expect(rows(BOT)).toEqual([]);
  });

  it('keeps a revocation across a restart: the plugin does not load again and its connections never reopen', async () => {
    const host = await boot();
    await install(host, await folder('renewals', renewalsManifest(server.url)));
    const revoked = host.connection();
    expect(await host.service.revoke(PLUGIN_ID)).toMatchObject({ ok: true });
    await host.stop();

    const again = await boot();
    expect((await again.service.view()).plugins).toMatchObject([{ pluginId: PLUGIN_ID, status: 'off' }]);
    expect(again.connection()).toBeUndefined();
    expect(again.service.toolsets.resolve(ref(revoked))).toBeUndefined();
    // An update does not bring it back without the card, and the card opens a new connection.
    await folder('renewals', renewalsManifest(server.url, { version: '0.2.0' }));
    const update = await again.service.upgrade(PLUGIN_ID);
    expect(update).toMatchObject({ ok: true, outcome: 'review', card: { version: '0.2.0' } });
    expect(update).not.toHaveProperty('card.previousVersion');
    expect(again.connection()).toBeUndefined();
    if (!update.ok || update.outcome !== 'review') throw new Error('unreachable');
    expect(await again.service.approve({ reviewId: update.reviewId, bots: [BOT] })).toMatchObject({ ok: true });
    expect(again.connection()).toBeDefined();
    expect(again.connection()).not.toBe(revoked);
    expect(again.service.toolsets.resolve(ref(revoked))).toBeUndefined();
  });

  it('keeps the connections closed for this run and says so when a revocation cannot be saved', async () => {
    const saves = { fail: false };
    const host = await boot({ saves });
    await install(host, await folder('renewals', renewalsManifest(server.url)));
    const revoked = host.connection();
    const model = await task(host.service.toolsets.resolve(ref(revoked)));
    const running = model.callTool('wait_for_release', {}).then(() => 'answered', () => 'failed');
    await server.waiting.started;
    const before = await saved();

    saves.fail = true;
    expect(await host.service.revoke(PLUGIN_ID)).toEqual({ ok: false, code: 'not_saved' });
    expect(await settle(running)).toBe('failed');
    expect(await saved()).toBe(before);
    expect(host.service.toolsets.resolve(ref(revoked))).toBeUndefined();
    expect(host.connection()).toBeUndefined();
    expect((await host.service.view()).plugins).toMatchObject([{ pluginId: PLUGIN_ID, status: 'off' }]);
    expect(host.logs.some(line => line.includes('could not be saved'))).toBe(true);

    // Later changes in this run leave it out: an update needs the card, and another plugin installs without it.
    saves.fail = false;
    await folder('renewals', renewalsManifest(server.url, { version: '0.2.0' }));
    expect(await host.service.upgrade(PLUGIN_ID)).toMatchObject({ ok: true, outcome: 'review' });
    await install(host, await folder('other', { ...renewalsManifest(server.url), id: OTHER_ID, name: 'Other renewals' } as ByokPluginManifest));
    expect(host.connection()).toBeUndefined();
    expect(host.connection(OTHER_TOOLSET)).toBeDefined();
    expect((await host.service.view()).plugins).toMatchObject([{ pluginId: OTHER_ID, status: 'on' }, { pluginId: PLUGIN_ID, status: 'off' }]);
  });

  it('reads back a write whose answer was lost, under its own connection and key, and never sends it again', async () => {
    const host = await boot({ lose: new Set(['create_note']) });
    await install(host, await folder('renewals', renewalsManifest(server.url)));
    const client = await host.service.toolsets.resolve(ref(host.connection()))!.connect(AbortSignal.timeout(5_000));
    cleanups.push(() => client.close());
    await expect(client.callTool('create_note', { key: 'renewal-42', text: 'Renew with the new price' })).rejects.toThrow('dropped');

    await vi.waitFor(async () => expect((await host.service.view()).writes).toEqual([{
      id: expect.any(String), plugin: 'Renewals', title: 'Create a renewal note', at: 1_000, state: 'answered', answer: 'stored renewal-42',
    }]), { timeout: 5_000 });
    expect(server.seen.calls.filter(call => call.name === 'create_note')).toHaveLength(1);
    expect(server.seen.calls.at(-1)).toEqual({ name: 'note_status', arguments: { key: 'renewal-42' } });
    // The record keeps the key to read it back, and nothing else the write carried.
    expect(await saved()).not.toContain('Renew with the new price');

    const [write] = (await host.service.view()).writes;
    expect(await host.service.dismissWrite(write!.id)).toMatchObject({ ok: true, view: { writes: [] } });
  });

  it('leaves a write it cannot read back for the person to check, also after a restart', async () => {
    const host = await boot({ lose: new Set(['create_note']) });
    // This write has no read-back: only the person can check it with the service.
    const manifest = renewalsManifest(server.url);
    const confirmOnly = {
      ...manifest,
      operations: (manifest.operations ?? []).map(operation => (operation.id === 'create-note'
        ? { ...operation, confirmable: { title: 'Create a renewal note', risk: 'medium', recovery: 'confirm' } }
        : operation)),
    } as ByokPluginManifest;
    await install(host, await folder('renewals', confirmOnly));
    const client = await host.service.toolsets.resolve(ref(host.connection()))!.connect(AbortSignal.timeout(5_000));
    cleanups.push(() => client.close());
    await expect(client.callTool('create_note', { key: 'renewal-7', text: 'Ask for a discount' })).rejects.toThrow('dropped');
    await vi.waitFor(async () => expect((await host.service.view()).writes).toMatchObject([{ state: 'unknown', title: 'Create a renewal note' }]));

    const [write] = (await host.service.view()).writes;
    expect(await host.service.checkAgain(write!.id)).toMatchObject({ ok: true, view: { writes: [{ id: write!.id, state: 'unknown' }] } });
    await host.stop();
    const again = await boot();
    expect((await again.service.view()).writes).toMatchObject([{ id: write!.id, state: 'unknown', plugin: 'Renewals' }]);
    expect(server.seen.calls.filter(call => call.name === 'create_note')).toHaveLength(1);
  });

  it('removes a plugin and keeps or deletes its keys and write records as the person chooses', async () => {
    const secrets = new InMemorySecretStore<string>();
    const scope = secrets.scope(PLUGIN_SECRET_SCOPE);
    const auth = { kind: 'bearer-secret', secretKey: 'NOTES_TOKEN' } as const;
    const host = await boot({ secrets, lose: new Set(['create_note']) });
    const directory = await folder('renewals', renewalsManifest(server.url, { auth }));
    const { card, view } = await install(host, directory);
    const entry = view.plugins[0]!.keys[0]!.entry;
    expect(card.consequences).toContainEqual({ kind: 'secret', title: 'Notes token' });
    await scope.set(entry, 'notes-secret');
    const client = await host.service.toolsets.resolve(ref(host.connection()))!.connect(AbortSignal.timeout(5_000));
    await expect(client.callTool('create_note', { key: 'renewal-1', text: 'Renew' })).rejects.toThrow();
    await client.close();
    await vi.waitFor(async () => expect((await host.service.view()).writes).toMatchObject([{ state: 'answered' }]));

    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: false })).toMatchObject({
      ok: true, view: { plugins: [], writes: [{ state: 'answered', answer: 'stored renewal-1' }] },
    });
    expect((await host.service.view()).writes[0]).not.toHaveProperty('plugin');
    expect(await scope.get(entry)).toBe('notes-secret');
    expect(host.connection()).toBeUndefined();

    // An update to another origin needs its own key; both go with the data, also once the plugin is off.
    await install(host, directory);
    await folder('renewals', renewalsManifest(server.url.replace('127.0.0.1', 'localhost'), { auth, version: '0.2.0' }));
    const update = await host.service.upgrade(PLUGIN_ID);
    if (!update.ok || update.outcome !== 'review') throw new Error('the update did not ask');
    const moved = await host.service.approve({ reviewId: update.reviewId, bots: [BOT] });
    if (!moved.ok) throw new Error(`approve refused: ${moved.code}`);
    const [second] = moved.view.plugins[0]!.keys;
    expect(second).toMatchObject({ host: `localhost:${new URL(server.url).port}`, stored: false });
    await scope.set(second!.entry, 'moved-secret');
    expect(await host.service.revoke(PLUGIN_ID)).toMatchObject({ ok: true, view: { plugins: [{ status: 'off', keys: [] }] } });
    // A key that stays keeps the plugin, so the person can try again.
    const locked = vi.spyOn(InMemorySecretStore.prototype, 'delete').mockRejectedValue(new Error('locked'));
    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: true })).toEqual({ ok: false, code: 'key_not_removed' });
    expect((await host.service.view()).plugins).toHaveLength(1);
    locked.mockRestore();
    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: true })).toMatchObject({ ok: true, view: { plugins: [], writes: [] } });
    expect([await scope.has(entry), await scope.has(second!.entry)]).toEqual([false, false]);
    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: true })).toEqual({ ok: false, code: 'not_installed' });

    // Its copy in the snapshot store goes at the next start.
    await host.stop();
    await boot();
    expect(await readdir(pluginSnapshotStoreRoot(root))).toEqual([]);
  });

  it('lists the key a plugin needs, checks its connection once a key is stored, and removes only its own keys', async () => {
    const secrets = new InMemorySecretStore<string>();
    const scope = secrets.scope(PLUGIN_SECRET_SCOPE);
    const auth = { kind: 'bearer-secret', secretKey: 'NOTES_TOKEN' } as const;
    const saves = { fail: false };
    const host = await boot({ secrets, saves });
    const { view } = await install(host, await folder('renewals', renewalsManifest(server.url, { auth })));
    const [key] = view.plugins[0]!.keys;
    expect(key).toEqual({ entry: expect.stringMatching(/^[0-9a-f]{64}$/u), title: 'Notes token', host: new URL(server.url).host, stored: false });
    const missing = await host.service.checkKeys(PLUGIN_ID);
    expect(missing).toMatchObject({ ok: true, view: { plugins: [{ attention: 'secret', keys: [{ stored: false }] }] } });

    await scope.set(key!.entry, 'wrong-secret');
    expect(await host.service.checkKeys(PLUGIN_ID)).toMatchObject({ ok: true, view: { plugins: [{ attention: 'secret_refused', keys: [{ stored: true }] }] } });

    await scope.set(key!.entry, 'notes-secret');
    const ready = await host.service.checkKeys(PLUGIN_ID);
    if (!ready.ok) throw new Error(`check refused: ${ready.code}`);
    expect(ready.view.plugins[0]!.keys).toEqual([{ ...key, stored: true }]);
    expect(ready.view.plugins[0]).not.toHaveProperty('attention');
    expect(server.seen.authorizations).toContain('Bearer notes-secret');

    const other = await install(host, await folder('other', { ...renewalsManifest(server.url, { auth }), id: OTHER_ID, name: 'Other renewals' } as ByokPluginManifest));
    const otherKey = other.view.plugins.find(plugin => plugin.pluginId === OTHER_ID)!.keys[0]!;
    await scope.set(otherKey.entry, 'other-secret');
    expect(await host.service.removeKey(PLUGIN_ID, otherKey.entry)).toEqual({ ok: false, code: 'key_unknown' });
    expect(await scope.has(otherKey.entry)).toBe(true);
    const removed = await host.service.removeKey(PLUGIN_ID, key!.entry);
    if (!removed.ok) throw new Error(`remove refused: ${removed.code}`);
    expect(await scope.has(key!.entry)).toBe(false);
    expect(removed.view.plugins.find(plugin => plugin.pluginId === PLUGIN_ID)).toMatchObject({ attention: 'secret', keys: [{ stored: false }] });

    // A key store that cannot answer leaves the rest of the list as it is.
    vi.spyOn(InMemorySecretStore.prototype, 'has').mockRejectedValue(new Error('locked'));
    try {
      expect((await host.service.view()).plugins.find(plugin => plugin.pluginId === OTHER_ID)!.keys).toEqual([
        { entry: otherKey.entry, title: 'Notes token', host: new URL(server.url).host },
      ]);
    } finally {
      vi.restoreAllMocks();
    }

    // A removal that fails after the keys went says so; a service that is down is not a refused key.
    await scope.set(key!.entry, 'notes-secret');
    saves.fail = true;
    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: true })).toEqual({ ok: false, code: 'keys_deleted' });
    expect(await scope.has(key!.entry)).toBe(false);
    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: false })).toEqual({ ok: false, code: 'not_saved' });
    await server.close();
    const down = await host.service.checkKeys(OTHER_ID);
    if (!down.ok) throw new Error(`check refused: ${down.code}`);
    expect(down.view.plugins.find(plugin => plugin.pluginId === OTHER_ID)).toMatchObject({ attention: 'unreachable', keys: [{ stored: true }] });
  });

  it('leaves out a plugin whose saved files changed, and loads the others', async () => {
    const host = await boot();
    await install(host, await folder('renewals', renewalsManifest(server.url)));
    await install(host, await folder('other', { ...renewalsManifest(server.url), id: OTHER_ID, name: 'Other renewals' } as ByokPluginManifest));
    await host.stop();
    const record = JSON.parse(await saved()) as { plugins: Record<string, { snapshot: { contentDigest: string } }> };
    const changed = path.join(pluginSnapshotStoreRoot(root), record.plugins[PLUGIN_ID]!.snapshot.contentDigest, 'byok.plugin.json');
    await writeFile(changed, (await readFile(changed, 'utf8')).replace('Renewals', 'Renewals!'));

    const again = await boot();
    expect((await again.service.view()).plugins).toMatchObject([
      { pluginId: OTHER_ID, status: 'on' },
      { pluginId: PLUGIN_ID, name: 'Renewals', status: 'unavailable' },
    ]);
    expect(again.connection()).toBeUndefined();
    expect(again.service.toolsets.resolve(ref(again.connection(OTHER_TOOLSET), OTHER_TOOLSET))?.signal.aborted).toBe(false);
    expect(again.logs.some(line => line.includes(PLUGIN_ID))).toBe(true);
  });

  it('runs no plugin and changes nothing while the saved record is damaged', async () => {
    const file = installedPluginsFile(root);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"schemaVersion":1,"plugins":');
    const host = await boot();
    expect(await host.service.view()).toMatchObject({ state: 'damaged', plugins: [], writes: [] });
    const directory = await folder('renewals', renewalsManifest(server.url));
    expect(await host.service.install({ kind: 'folder', path: directory })).toEqual({ ok: false, code: 'damaged' });
    expect(await host.service.revoke(PLUGIN_ID)).toEqual({ ok: false, code: 'damaged' });
    expect(await readFile(file, 'utf8')).toBe('{"schemaVersion":1,"plugins":');
    expect(host.logs).toEqual([expect.stringContaining('is damaged')]);
  });
});

describe('drafts from Creator (#3412)', () => {
  const DAY = 24 * 60 * 60_000;
  const LINEAGE = '0b3f8e4c-5a51-4c1e-9d0b-6f1f3c2e9a01';
  const OTHER_LINEAGE = '7d2a9c10-3e4b-4f6a-8c5d-1b2e3f4a5b6c';

  /** A draft as Creator captures it when its conversation asks to install it. */
  async function draft(name: string, manifest: ByokPluginManifest) {
    const directory = await folder(name, manifest);
    const captured = await snapshotPluginBundle(directory, { trustDomain: 'local-creator' });
    if (!captured.ok) throw new Error(`snapshot failed: ${JSON.stringify(captured.issues)}`);
    return captured.snapshot;
  }

  const offer = (host: Host, snapshot: Awaited<ReturnType<typeof draft>>, options: { lineageId?: string; session?: string; previewed?: boolean } = {}) =>
    host.service.creator.offer({
      session: options.session ?? 'session-a', lineageId: options.lineageId ?? LINEAGE, snapshot, previewed: options.previewed ?? true,
    });

  async function installDraft(host: Host, lineageId = LINEAGE, bots: readonly string[] = [BOT]) {
    const card = await host.service.install({ kind: 'creator', lineageId });
    if (!card.ok) throw new Error(`install refused: ${card.code}`);
    const approved = await host.service.approve({ reviewId: card.reviewId, bots });
    if (!approved.ok) throw new Error(`approve refused: ${approved.code} ${host.logs.join('\n')}`);
    return { card: card.card, view: approved.view };
  }

  it('lists an offered draft, installs it only from the card, and updates the same draft keeping its approval', async () => {
    const host = await boot();
    const first = await draft('renewals', renewalsManifest(server.url));
    expect(await offer(host, first)).toEqual({ ok: true, outcome: 'install' });
    expect(host.changed).toHaveBeenCalled();
    expect(await host.service.view()).toMatchObject({
      plugins: [], drafts: [{ lineageId: LINEAGE, pluginId: PLUGIN_ID, name: 'Renewals', version: '0.1.0', update: false }],
    });
    // Offering saved nothing and switched nothing on.
    await expect(saved()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(host.connection()).toBeUndefined();

    const { card, view } = await installDraft(host);
    expect(card).toMatchObject({ pluginId: PLUGIN_ID, official: false, chosenBots: [] });
    expect(view).toMatchObject({ plugins: [{ pluginId: PLUGIN_ID, status: 'on', bots: [BOT] }], drafts: [] });
    const record = JSON.parse(await saved()) as { plugins: Record<string, unknown>; creatorInstalls: unknown };
    expect(record.plugins[PLUGIN_ID]).toMatchObject({ source: { kind: 'creator', lineageId: LINEAGE }, trustDomain: 'local-creator' });
    expect(record.creatorInstalls).toEqual({ [LINEAGE]: { installedAt: 1_000, checked: false } });
    // The same files again are already in use; an install card from an answered offer is gone.
    expect(await offer(host, first)).toEqual({ ok: true, outcome: 'installed' });
    expect(await host.service.install({ kind: 'creator', lineageId: LINEAGE })).toEqual({ ok: false, code: 'review_expired' });

    // A new version that asks for nothing new keeps the approval and the Bot choice.
    const second = await draft('renewals', renewalsManifest(server.url, { version: '0.2.0', description: 'List contracts that renew soon.' }));
    expect(await offer(host, second)).toEqual({ ok: true, outcome: 'update' });
    expect((await host.service.view()).drafts).toEqual([{ lineageId: LINEAGE, pluginId: PLUGIN_ID, name: 'Renewals', version: '0.2.0', update: true }]);
    expect(await host.service.upgrade(PLUGIN_ID)).toMatchObject({
      ok: true, outcome: 'upgraded', view: { plugins: [{ version: '0.2.0', status: 'on', bots: [BOT] }], drafts: [] },
    });
    expect(await host.service.upgrade(PLUGIN_ID)).toMatchObject({ ok: true, outcome: 'current' });

    // One that reads somewhere new shows the card again, with only what is new.
    const third = await draft('renewals', renewalsManifest(server.url.replace('127.0.0.1', 'localhost'), { version: '0.3.0' }));
    expect(await offer(host, third)).toEqual({ ok: true, outcome: 'update' });
    const update = await host.service.upgrade(PLUGIN_ID);
    expect(update).toMatchObject({
      ok: true, outcome: 'review', card: { version: '0.3.0', previousVersion: '0.2.0', chosenBots: [BOT], consequences: [{ kind: 'reads', source: 'localhost' }] },
    });
    if (!update.ok || update.outcome !== 'review') throw new Error('unreachable');
    expect(await host.service.approve({ reviewId: update.reviewId, bots: [BOT] })).toMatchObject({
      ok: true, view: { plugins: [{ version: '0.3.0', status: 'on' }], drafts: [] },
    });
    expect(JSON.parse(await saved()).creatorInstalls).toEqual({ [LINEAGE]: { installedAt: 1_000, checked: false } });

    // An update is not another install.
    expect((await host.service.metrics()).days).toEqual([{
      day: '1970-01-01', counts: { conversations: 0, previewable: 0, previews: 0, installs: 1, installsAfterPreview: 1, stillEnabledAfter7Days: 0 },
    }]);

    // Restarted, the installed draft loads from its own saved files.
    await host.stop();
    const again = await boot();
    expect((await again.service.view())).toMatchObject({ plugins: [{ pluginId: PLUGIN_ID, version: '0.3.0', status: 'on' }], drafts: [] });
  });

  it('keeps a plugin ID with the draft, folder or shipped plugin it was first installed from', async () => {
    const host = await boot();
    const manifest = renewalsManifest(server.url);
    await install(host, await folder('from-folder', manifest));
    const snapshot = await draft('renewals', { ...manifest, version: '0.2.0' });
    expect(await offer(host, snapshot)).toEqual({ ok: false, reason: 'taken' });
    expect((await host.service.view()).drafts).toEqual([]);

    // A draft installed under an ID keeps it from a folder, and from another draft.
    const other = { ...renewalsManifest(server.url), id: OTHER_ID, name: 'Other renewals' } as ByokPluginManifest;
    await offer(host, await draft('other', other));
    await installDraft(host);
    expect(await host.service.install({ kind: 'folder', path: await folder('other-folder', { ...other, version: '0.2.0' }) }))
      .toEqual({ ok: false, code: 'taken' });
    expect(await offer(host, await draft('other-2', { ...other, version: '0.2.0' }), { lineageId: OTHER_LINEAGE, session: 'session-b' }))
      .toEqual({ ok: false, reason: 'taken' });
    expect(host.logs.some(line => line.includes('installed from another source'))).toBe(true);
  });

  it('refuses the second of two open cards that would take the same plugin ID', async () => {
    const host = await boot();
    const manifest = renewalsManifest(server.url);
    expect(await offer(host, await draft('renewals', manifest))).toEqual({ ok: true, outcome: 'install' });
    const fromDraft = await host.service.install({ kind: 'creator', lineageId: LINEAGE });
    const fromFolder = await host.service.install({ kind: 'folder', path: await folder('from-folder', manifest) });
    if (!fromDraft.ok || !fromFolder.ok) throw new Error('install refused');
    expect(await host.service.approve({ reviewId: fromFolder.reviewId, bots: [BOT] })).toMatchObject({ ok: true });
    expect(await host.service.approve({ reviewId: fromDraft.reviewId, bots: [BOT] })).toEqual({ ok: false, code: 'taken' });
    expect(JSON.parse(await saved()).plugins[PLUGIN_ID]).toMatchObject({ source: { kind: 'folder' } });
    expect((await host.service.metrics()).days).toEqual([]);
  });

  it('withdraws the drafts of a conversation that ended', async () => {
    const host = await boot();
    await offer(host, await draft('renewals', renewalsManifest(server.url)));
    await offer(host, await draft('other', { ...renewalsManifest(server.url), id: OTHER_ID, name: 'Other renewals' } as ByokPluginManifest), {
      lineageId: OTHER_LINEAGE, session: 'session-b',
    });
    expect((await host.service.view()).drafts.map(item => item.pluginId)).toEqual([OTHER_ID, PLUGIN_ID]);
    host.changed.mockClear();
    host.service.creator.withdraw('session-a');
    expect(host.changed).toHaveBeenCalledTimes(1);
    expect((await host.service.view()).drafts.map(item => item.pluginId)).toEqual([OTHER_ID]);
    expect(await host.service.install({ kind: 'creator', lineageId: LINEAGE })).toEqual({ ok: false, code: 'review_expired' });
    host.service.creator.withdraw('session-a');
    expect(host.changed).toHaveBeenCalledTimes(1);
  });

  it('counts each install once, and an install still enabled 7 days later once, also across a restart', async () => {
    const clock = { now: Date.UTC(2026, 11, 20, 9) };
    const now = () => clock.now;
    const host = await boot({ now });
    await offer(host, await draft('renewals', renewalsManifest(server.url)), { previewed: false });
    await installDraft(host);
    await offer(host, await draft('other', { ...renewalsManifest(server.url), id: OTHER_ID, name: 'Other renewals' } as ByokPluginManifest), {
      lineageId: OTHER_LINEAGE, session: 'session-b',
    });
    await installDraft(host, OTHER_LINEAGE);
    // The second is turned off before its 7 days are up; turning it back on is not another install.
    expect(await host.service.revoke(OTHER_ID)).toMatchObject({ ok: true });
    const card = await host.service.inspect(OTHER_ID);
    if (!card.ok) throw new Error('inspect refused');
    expect(await host.service.approve({ reviewId: card.reviewId, bots: [BOT] })).toMatchObject({ ok: true });
    expect(await host.service.revoke(OTHER_ID)).toMatchObject({ ok: true });

    const day = (metrics: Awaited<ReturnType<PluginService['metrics']>>) => metrics.days.find(entry => entry.day === '2026-12-20')?.counts;
    expect(day(await host.service.metrics())).toMatchObject({ installs: 2, installsAfterPreview: 1, stillEnabledAfter7Days: 0 });

    clock.now += 7 * DAY - 60_000;
    expect(day(await host.service.metrics())).toMatchObject({ stillEnabledAfter7Days: 0 });
    clock.now += 2 * 60_000;
    const metrics = await host.service.metrics();
    expect(day(metrics)).toMatchObject({ installs: 2, stillEnabledAfter7Days: 1 });
    // The whole install day is not 7 days past yet, so the share waits.
    expect(metrics.measures.installsStillEnabledAfter7Days).toEqual({ count: 0, of: 0 });
    expect(JSON.parse(await saved()).creatorInstalls).toMatchObject({
      [LINEAGE]: { checked: true }, [OTHER_LINEAGE]: { checked: true },
    });

    await host.stop();
    clock.now = Date.UTC(2026, 11, 28, 1);
    const again = await boot({ now });
    const later = await again.service.metrics();
    expect(day(later)).toMatchObject({ installs: 2, stillEnabledAfter7Days: 1 });
    expect(later.measures).toEqual({
      conversationsReachingPreview: { count: 0, of: 0 }, previewsInstalled: { count: 1, of: 0 }, installsStillEnabledAfter7Days: { count: 1, of: 2 },
    });
  });

  it('counts the same draft installed again after its removal as no new install, and keeps its first 7-day check', async () => {
    const installedAt = Date.UTC(2026, 11, 20, 9);
    const clock = { now: installedAt };
    const host = await boot({ now: () => clock.now });
    const snapshot = await draft('renewals', renewalsManifest(server.url));
    await offer(host, snapshot);
    await installDraft(host);
    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: false })).toMatchObject({ ok: true, view: { plugins: [] } });
    // The plugin is gone; its first install stays noted.
    expect(JSON.parse(await saved())).toMatchObject({ plugins: {}, creatorInstalls: { [LINEAGE]: { installedAt, checked: false } } });

    // The same conversation offers the same draft again a day later, and the person installs it again.
    clock.now += DAY;
    expect(await offer(host, snapshot)).toEqual({ ok: true, outcome: 'install' });
    await installDraft(host);
    expect(JSON.parse(await saved()).creatorInstalls).toEqual({ [LINEAGE]: { installedAt, checked: false } });
    const once = { conversations: 0, previewable: 0, previews: 0, installs: 1, installsAfterPreview: 1, stillEnabledAfter7Days: 0 };
    expect((await host.service.metrics()).days).toEqual([{ day: '2026-12-20', counts: once }]);

    // Its 7 days run from the first install, and the draft is on then: one count, on the first install's day.
    clock.now = installedAt + 7 * DAY + 60_000;
    expect((await host.service.metrics()).days).toEqual([{ day: '2026-12-20', counts: { ...once, stillEnabledAfter7Days: 1 } }]);
    expect(JSON.parse(await saved()).creatorInstalls).toEqual({ [LINEAGE]: { installedAt, checked: true } });
  });

  it('counts a draft removed before its 7 days as not still enabled', async () => {
    const clock = { now: Date.UTC(2026, 11, 20, 9) };
    const host = await boot({ now: () => clock.now });
    await offer(host, await draft('renewals', renewalsManifest(server.url)));
    await installDraft(host);
    expect(await host.service.uninstall({ pluginId: PLUGIN_ID, deleteData: false })).toMatchObject({ ok: true });
    clock.now += 8 * DAY;
    expect((await host.service.metrics()).days).toEqual([{
      day: '2026-12-20', counts: { conversations: 0, previewable: 0, previews: 0, installs: 1, installsAfterPreview: 1, stillEnabledAfter7Days: 0 },
    }]);
    expect(JSON.parse(await saved()).creatorInstalls).toMatchObject({ [LINEAGE]: { checked: true } });
  });

  it('checks the installs that turned 7 days old when the Host starts', async () => {
    const clock = { now: Date.UTC(2026, 11, 20, 9) };
    const host = await boot({ now: () => clock.now });
    await offer(host, await draft('renewals', renewalsManifest(server.url)));
    await installDraft(host);
    await host.stop();

    clock.now += 8 * DAY;
    await boot({ now: () => clock.now });
    // Nothing asked for the metrics: the start ran the check and saved its count.
    const file = JSON.parse(await readFile(pluginMetricsFile(root), 'utf8')) as unknown;
    expect(file).toEqual({ schemaVersion: 1, days: { '2026-12-20': { installs: 1, installsAfterPreview: 1, stillEnabledAfter7Days: 1 } } });
  });

  it('takes no offer while the saved record is damaged', async () => {
    const file = installedPluginsFile(root);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"schemaVersion":1,"plugins":');
    const host = await boot();
    expect(await offer(host, await draft('renewals', renewalsManifest(server.url)))).toEqual({ ok: false, reason: 'unavailable' });
    expect(await host.service.view()).toMatchObject({ state: 'damaged', drafts: [] });
    expect(await host.service.install({ kind: 'creator', lineageId: LINEAGE })).toEqual({ ok: false, code: 'damaged' });
  });
});
