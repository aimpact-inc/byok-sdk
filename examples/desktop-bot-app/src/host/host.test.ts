import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { EventEmitter, once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import { BotCollaboration, botLedgerOptions } from '@byok-sdk/bot-collaboration';
import { stateOf } from '@byok-sdk/bot-collaboration/host-kit';
import { lateServerConsumers, personalHostLedgerTenant } from '@byok-sdk/bot-collaboration/personal-host';
import { ResultStubAdapter } from '@byok-sdk/bot-collaboration/testing/host';
import * as runtimeAdapters from '@byok-sdk/client/adapters';
import { requestDeviceAssertion, requestTaskAssertion } from '@byok-sdk/client/assertion-client';
import * as client from '@byok-sdk/client';
import { SkillRegistry, type DeviceCredentialBackend } from '@byok-sdk/client';
import { fakeRuntimeAdapter, InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { contentHash, skillPackContentHashInput } from '@byok-sdk/core';
import { readSqliteFileUnchanged } from '@byok-sdk/core/sqlite-node';
import { inspectProviderProfileStore, parseModelProviderProfile, SqliteProviderProfileStore } from '@byok-sdk/keys';
import { createByokServer } from '@byok-sdk/server';
import { HostLedger } from '@byok-sdk/server/execution-core';
import { BridgeClient, type HostChild } from '../bridge/client.ts';
import { BRIDGE_VERSION, encodeMessage, type HostMethods, type HostState } from '../bridge/protocol.ts';
import { serveBridge } from '../bridge/server.ts';
import { DesktopResultRuntime } from '../test/result-runtime.test-support.ts';
import { widgetTestLaunch, widgetTestServer } from '../test/widget-server.test-support.ts';
import * as composition from './compose.ts';
import { composeHost, lateOfferOptions, stoppedDaemonConfig, type HostCompositionOptions } from './compose.ts';
import type { ConfirmableExtension } from './k8/conversation.ts';
import { reportMarkdown } from '../widgets/report-markdown.ts';
import { hostStoreOutlet } from './reports/defaults.ts';
import type { ReportExtensions } from './reports/extensions.ts';
import { precheckHostStores } from './precheck.ts';
import { RESTORE_COMMAND, SNAPSHOT_COMMAND, SNAPSHOT_STATUS_COMMAND, START_FRESH_COMMAND } from '../recovery/protocol.ts';
import { snapshotStores } from '../recovery/stores.ts';
import { runRestoreCommand, runSnapshotCommand, runSnapshotStatusCommand, runStartFreshCommand, startFresh } from './recovery.ts';
import { runDesktopHost, superviseHost, type DesktopHostExtensions, type HostArgvRoleContext } from './launch.ts';
import brand from '../../brand.config.ts';
import hostExtension from '../../extensions/host.ts';
import { defaultReportExtensions } from './reports/defaults.ts';
import { PermissionsDamagedError, readPermissions } from './permissions/domain.ts';
import { pluginToolsetKey } from './plugins/http-toolsets.test-support.ts';
import { McpToolsetsController } from './settings/domain.ts';
import type { ToolviewItem } from './conversation/view.ts';
import { withDevAssembly } from './genui/dev-assembly.ts';
import { installPilot, PILOTS_ROOT, snapshotPilot, startPilotMcpServer } from './plugins/pilot-server.test-support.ts';
import { mcpToolsetsFile } from './settings/mcp-store.ts';
import { SkillsDamagedError, skillsFile, skillsStore } from './settings/skills-store.ts';
import { HostStore, inspectHostStore } from './store/store.ts';
import { EFFECTS_TOOLSET_AUDIENCE } from '../effects/protocol.ts';
import { effectsMcpToolRules } from './effects/mcp-endpoint.ts';
import { OUTLOOK_TOOLSET_AUDIENCE } from './outlook/protocol.ts';
import { PAGE_TOOLSET_AUDIENCE } from './pages/protocol.ts';
import { CREATOR_DRAFTS_ROLE, CREATOR_INSPECT_ROLE, CREATOR_PREVIEW_ROLE } from './creator/protocol.ts';
import { REPORT_ROUTE, WIDGET_ROUTE, WIDGET_TOOLSET_AUDIENCE, WIDGET_TOOLSET_ID } from './widgets/protocol.ts';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { cfInstallLayout, CLOUDFLARE_CLI_SKILL_ID, type CloudflareCliInstallation } from '../watch/cf-cli.ts';

import { inboundMcpPost } from './connect/endpoint.ts';
import { runInboundMcpStdio } from './connect/stdio.ts';
import { INBOUND_MCP_KEY_ENV, type InboundMcpProvider, type ProductAccountAdapter } from './connect/types.ts';
import { createPhoneRemoteBridge, type RemoteBridgeEvent, type RemoteBridgeHost } from './connect/remote-bridge.ts';
import type { ProductMeterView } from './usage/types.ts';
import { offlineFetch } from './effects/fake-tools.ts';

const INSTALL_WAIT = { timeout: 5_000 };

let root: string;
const options = (): HostCompositionOptions => ({
  productId: 'byok-desktop-test', productName: 'BYOK Desktop Test', releaseVersion: '0.0.1',
  storeDir: path.join(root, 'store'), hostStorageRoot: path.join(root, 'home'), deviceCredentials: new InMemoryDeviceCredentialBackend(),
  effectsRunner: { command: process.execPath, args: ['-e', '0'] }, effectsToolsFetch: offlineFetch, onChanged: () => {},
});
const keysDb = () => path.join(root, 'home', 'host', 'keys.db');
/**
 * Composes the Host with fake runtime adapters: these cases need a composed runtime, not its real
 * detection. `onTestFinished` restores only this spy when the case ends, also when it fails.
 */
function useFakeRuntimeAdapters(): void {
  const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters')
    .mockReturnValue([fakeRuntimeAdapter('pi'), fakeRuntimeAdapter('claude'), fakeRuntimeAdapter('codex')]);
  onTestFinished(() => adapters.mockRestore());
}

afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const makeRoot = async () => {
  // Short and real: the daemon's mutex socket path must fit the platform limit.
  root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-desk-')));
};

const widgetServer = { command: process.execPath, args: ['-e', '0'] };
/** A toolset server that exits at once, so the Host's ADR-058 D6 identification finds no name without waiting. */
const exitingServer = { command: process.execPath, args: ['-e', '0'] };
const SEEDED_AT = 1795910400000;
/**
 * A Host store with two Bots and one retained exchange in the writer's `main`, and no K8 ledger beside it: what a
 * restart reads when K8 already retained the exchange. `writer` may carry a toolset selection.
 */
function seedStore(file: string, writerToolsets?: readonly string[]): void {
  const store = HostStore.open(file, () => SEEDED_AT);
  try {
    store.saveBot({ id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi', ...(writerToolsets ? { toolsets: writerToolsets } : {}) }, () => {});
    store.saveBot({ id: 'reader', name: 'Reader', role: 'Reviews drafts', persona: 'Clear feedback.', model: 'pi' }, () => {});
    const threadId = mainThreadId('writer');
    store.recordInput('seeded-input', 'writer', threadId, 'A question from the seeded transcript.');
    store.bindInput('seeded-input', 'seeded-turn');
    store.recordTurn({ id: 'seeded-turn', root: 'seeded-turn', botId: 'writer', threadId, ordinal: 1, owner: 'writer', source: 'user',
      request: 'A question from the seeded transcript.', status: 'succeeded', conclusion: 'succeeded' }, { taskId: 'seeded-task', text: 'An answer from the seeded transcript.' });
    store.markRetained('seeded-turn');
  } finally { store.close(); }
}
const toolsetsFile = (toolsets: Record<string, string>) => JSON.stringify({ schemaVersion: 2, toolsets: Object.fromEntries(
  Object.entries(toolsets).map(([id, server]) => [id, { config: { mcpServers: { [server]: exitingServer } } }])) });
const toolsetIds = (count: number) => Array.from({ length: count }, (_, index) => `t${String(index + 1).padStart(2, '0')}`);

async function reviewSkillFolder(): Promise<string> {
  const folder = path.join(root, 'review');
  await mkdir(folder);
  await writeFile(path.join(folder, 'SKILL.md'), '---\nname: review\ndescription: Review changes\n---\nReview changes.\n');
  return folder;
}

function skillTestRuntime(id: string, skills: boolean): ResultStubAdapter {
  return new DesktopResultRuntime(id, skills);
}

const PI_PROVIDER_CONFIG = {
  configuration: {
    coordinator: 'pi',
    overlays: { pi: { classification: { tier: 'fast' as const, capabilities: ['coding' as const] } } },
  },
};

const pairedAccount = (attachRemoteBridge: ProductAccountAdapter['attachRemoteBridge']): ProductAccountAdapter => ({
  label: 'Test account', status: () => ({ state: 'connected', pairedAt: '2026-12-08T00:00:00.000Z', relayState: 'connected' }),
  subscribe: () => () => {}, startAuth: async () => {}, cancelAuth: async () => {}, refresh: async () => {},
  unpair: vi.fn(async () => {}), attachRemoteBridge,
});

/** The real bridge client and Host RPC handlers connected in process. */
async function openHostBridge(config: HostCompositionOptions) {
  const host = await composeHost(config);
  const input = new PassThrough(), output = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin: input, stdout: output, kill: () => input.destroy(),
  }) as unknown as HostChild;
  const serving = serveBridge<HostMethods>({
    greeted: () => {},
    methods: { ...host.domains.handlers, status: () => ({ state: 'running', pid: process.pid, activeWork: host.daemon.status().activeTaskCount }) },
    shutdown: host.close,
  }, { input, output });
  const finish = (code: number) => { output.end(); child.emit('exit', code); };
  void serving.then(() => finish(0), () => finish(1));
  try {
    const client = await BridgeClient.connect(child);
    return {
      daemon: host.daemon, client,
      close: async () => {
        try { await client.call('shutdown', undefined); }
        finally { input.end(); await serving; }
      },
    };
  } catch (error) {
    input.end();
    await Promise.allSettled([serving, host.close()]);
    throw error;
  }
}

/** Every file in `host/` with its size, mtime and hash. */
const hostFiles = async (dir: string) => Promise.all((await readdir(dir)).sort().map(async name => {
  const file = path.join(dir, name);
  const { size, mtimeMs } = await stat(file);
  return { name, size, mtimeMs, sha256: createHash('sha256').update(await readFile(file)).digest('hex') };
}));

/** Starts a supervised Host and returns the first `stopped` state, after its shutdown. */
async function stoppedState(config: Parameters<typeof superviseHost>[0]): Promise<HostState> {
  const input = new PassThrough(), output = new PassThrough();
  const stopped = new Promise<HostState>(resolve => createInterface({ input: output }).on('line', line => {
    const message = JSON.parse(line) as { event?: string; state: HostState };
    if (message.event === 'state' && message.state.state === 'stopped') resolve(message.state);
  }));
  const host = superviseHost(config, { input, output });
  input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
  const state = await Promise.race([stopped, host.then(() => { throw new Error('The Host ended before it stopped'); })]);
  input.write(encodeMessage({ id: 2, method: 'shutdown' }));
  await host;
  return state;
}

/** A keys store as 0.41.0 wrote it: the current table rebuilt with the CHECK set before `opencode-go`. */
async function createKeysStore041(file: string): Promise<void> {
  const store = new SqliteProviderProfileStore({ path: file });
  const now = new Date().toISOString();
  await store.save(parseModelProviderProfile({
    adapter: 'openai_compatible', auth_mode: 'none', base_url: 'http://127.0.0.1:9/v1', capabilities: [], created_at: now, updated_at: now,
    display_name: 'Local', enabled: true, kind: 'model', model: 'local-model', profile_ref: 'local', provider_kind: 'custom',
  }));
  await store.close();
  const raw = new DatabaseSync(file);
  const { sql } = raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'provider_profile'").get() as { sql: string };
  const earlier = sql.replace("'opencode-go', ", '');
  expect(earlier).not.toBe(sql);
  raw.exec(`
    ALTER TABLE provider_profile RENAME TO earlier;
    ${earlier};
    INSERT INTO provider_profile SELECT * FROM earlier;
    DROP TABLE earlier;
    CREATE UNIQUE INDEX provider_profile_one_enabled ON provider_profile(kind) WHERE enabled = 1;
  `);
  raw.close();
}

describe('desktop Host composition', () => {
  it.each(['fresh', 'seeded'])('runs remote owner sends, approvals and cancellation without a product extension (%s store)', { timeout: 60_000 }, async state => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('codex');
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    const input = vi.spyOn(BotCollaboration.prototype, 'input');
    onTestFinished(() => { adapters.mockRestore(); input.mockRestore(); });
    const config = options();
    const bot = { id: 'writer', name: 'Writer', role: 'Writes', persona: 'Short.', model: 'codex', autonomy: 'auto' as const };
    const board = { botId: bot.id, threadId: null };
    if (state === 'seeded') {
      const enabled: HostCompositionOptions = { ...config, productToolsets: [{
        id: 'market-data', label: 'Market data', attachment: 'selectable', defaultSelected: true,
        config: { mcpServers: { 'market-data': exitingServer } },
      }] };
      const previous = await composeHost(enabled);
      try {
        const { handlers } = previous.domains;
        const reader = { ...bot, id: 'reader', name: 'Reader' };
        expect(await handlers['bot.save'](bot)).toBeNull();
        expect(await handlers['bot.save'](reader)).toBeNull();
        expect((await handlers['board.view'](board)).bots.map(row => row.toolsets)).toEqual([['market-data'], ['market-data']]);
        const { revision } = await handlers['settings.toolsets'](undefined);
        expect(await handlers['bot.save']({ ...reader, toolsets: [], toolsetsRevision: revision })).toBeNull();
      } finally { await previous.close(); }
      const restarted = await composeHost(enabled);
      try {
        const { bots } = await restarted.domains.handlers['board.view'](board);
        expect(Object.fromEntries(bots.map(row => [row.id, row.toolsets ?? []]))).toEqual({ writer: ['market-data'], reader: [] });
      } finally { await restarted.close(); }
    }
    let remote!: RemoteBridgeHost;
    const host = await composeHost({ ...config, connect: { productAccount: pairedAccount(bridge => { remote = bridge; }) } });
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      const { handlers } = host.domains;
      await handlers['settings.setProviders']({ configuration: { coordinator: 'codex',
        overlays: { codex: { classification: { tier: 'fast', capabilities: ['coding'] } } } } });
      expect((await handlers['permissions.view'](undefined)).productToolsets).toEqual([]);
      expect((await handlers['settings.toolsets'](undefined)).productToolsets).toBeUndefined();
      expect(await remote.call('bot.save', bot)).toEqual({ ok: true, result: null });
      expect((await handlers['board.view'](board)).bots.flatMap(row => row.toolsets ?? [])).toEqual([]);
      const threadId = mainThreadId(bot.id);
      const params = { actionId: 'remote-send', botId: bot.id, threadId, text: 'Hello', source: 'local', origin: 'cloud' };
      const sent = await remote.call('thread.send', params);
      if (!sent.ok) throw new Error(sent.message);
      expect(await handlers['thread.send'](params)).toEqual(sent.result);
      const { turnId } = sent.result;
      const k8 = input.mock.contexts[0];
      if (!(k8 instanceof BotCollaboration)) throw new Error('The remote send did not reach K8');
      expect(k8.snapshot().turns[turnId]).toMatchObject({ authority: 'owner', threadId, request: 'Hello' });
      const taskId = await vi.waitFor(() => {
        const taskId = runtime.starts[0]?.manifest.taskId;
        if (!taskId || !host.daemon.tasks().some(task => task.taskId === taskId && task.state === 'Running' && task.claimedRuntime === 'codex')) {
          throw new Error('The Codex task has not started');
        }
        return taskId;
      }, { timeout: 10_000 });

      const approval = host.daemon.requestToolAuthorization(taskId, 'Write in this workspace?', AbortSignal.timeout(5000));
      void approval.catch(() => {});
      const approvalId = await vi.waitFor(async () => {
        const card = await remote.call('activity.card', { taskId });
        const pending = card.ok && card.result.approvals?.items.find(item => item.status === 'pending')?.approvalId;
        if (!pending) throw new Error('Approval has not reached the view');
        return pending;
      }, { timeout: 5000 });
      await expect(remote.call('activity.approve', { taskId, approvalId })).resolves.toMatchObject({ ok: true });
      await expect(approval).resolves.toEqual({ approved: true });

      const cardId = 'pending-card';
      const unknownCardId = 'pending-unknown-card';
      k8.ledger.transaction(snapshot => {
        stateOf(snapshot.application).cards[cardId] = { id: cardId, turnId, state: 'pending', expiresAt: Date.now() + 60_000,
          action: { action: 'create_bot', summary: 'Confirm this action', draft: { name: 'Helper', role: 'Helps', model: 'codex', persona: 'Help.', tools: [], skills: [], autonomy: 'auto' } } };
        stateOf(snapshot.application).cards[unknownCardId] = { id: unknownCardId, turnId, state: 'pending', expiresAt: Date.now() + 60_000,
          action: { action: 'send_message', summary: 'Unknown action', draft: { text: 'Draft' } } };
      });
      const decision = { cardId, decision: 'rejected' as const };
      expect(await remote.call('thread.decideCard', decision)).toEqual({ ok: true, result: null });
      expect(k8.snapshot().cards[cardId]?.state).toBe('rejected');
      expect(await remote.call('thread.decideCard', { cardId: unknownCardId, decision: 'rejected' })).toMatchObject({
        ok: false, code: 'remote_method_forbidden', setupHint: 'desktop',
      });
      expect(k8.snapshot().cards[unknownCardId]?.state).toBe('pending');
      expect(k8.core.intent(turnId)!.execution.payload.requiredToolsets ?? []).not.toContain('market-data');
      await handlers['thread.cancel']({ turnId });
      await vi.waitFor(() => expect(k8.snapshot().turns[turnId]?.conclusion).toBeDefined());
    } finally {
      await host.close();
    }
    const reopened = await composeHost(config);
    try {
      const { handlers } = reopened.domains;
      expect((await handlers['board.view'](board)).bots.flatMap(row => row.toolsets ?? [])).toEqual([]);
      expect(await handlers['bot.save']({ ...bot, persona: 'More detail.' })).toBeNull();
    } finally { await reopened.close(); }
  });

  it('retires an opt-in product selection without changing frozen work or selecting it on reinstall', { timeout: 60_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime();
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    const recovery = vi.spyOn(BotCollaboration.prototype, 'recover');
    onTestFinished(() => { adapters.mockRestore(); recovery.mockRestore(); });
    const config = options();
    const id = 'optional-research';
    const enabled: HostCompositionOptions = { ...config, productToolsets: [{
      id, label: 'Research', attachment: 'selectable', defaultSelected: false, config: { mcpServers: { research: exitingServer } },
    }] };
    const bot = { id: 'writer', name: 'Writer', role: 'Writes', persona: 'Short.', model: 'pi', autonomy: 'auto' as const };
    const board = { botId: bot.id, threadId: null };
    const send = { botId: bot.id, threadId: mainThreadId(bot.id), text: 'Hello' };
    const current = () => {
      const k8 = recovery.mock.contexts.at(-1);
      if (!(k8 instanceof BotCollaboration)) throw new Error('K8 has not recovered');
      return k8;
    };
    const first = await composeHost(enabled);
    let prior: string;
    try {
      const { handlers } = first.domains;
      await first.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      expect(await handlers['bot.save'](bot)).toBeNull();
      expect((await handlers['board.view'](board)).bots[0]!.toolsets ?? []).toEqual([]);
      const { revision } = await handlers['settings.toolsets'](undefined);
      expect(await handlers['bot.save']({ ...bot, toolsets: [id], toolsetsRevision: revision })).toBeNull();
      prior = (await handlers['thread.send']({ ...send, actionId: 'with-product' })).turnId;
      await vi.waitFor(() => expect(current().core.intent(prior)?.execution.payload.requiredToolsets).toEqual([id]), { timeout: 10_000 });
    } finally { await first.close(); }

    const omitted = await composeHost(config);
    try {
      const { handlers } = omitted.domains;
      await omitted.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      expect((await handlers['board.view'](board)).bots[0]!.toolsets ?? []).toEqual([]);
      expect(await handlers['bot.save']({ ...bot, persona: 'Detailed.' })).toBeNull();
      const k8 = current();
      const priorIntent = k8.core.intent(prior);
      if (priorIntent) {
        expect(priorIntent.execution.payload.requiredToolsets).toEqual([id]);
      } else {
        expect(k8.snapshot().turns[prior]?.conclusion).toBeDefined();
      }
      if (!k8.snapshot().turns[prior]?.conclusion) await handlers['thread.cancel']({ turnId: prior });
      const { turnId } = await handlers['thread.send']({ ...send, actionId: 'without-product' });
      await vi.waitFor(() => {
        const intent = k8.core.intent(turnId);
        expect(intent?.execution.payload.requiredToolsets ?? []).toEqual([]);
        expect(runtime.starts.some(start => start.manifest.taskId === intent?.taskId)).toBe(true);
      }, { timeout: 10_000 });
      await handlers['thread.cancel']({ turnId });
    } finally { await omitted.close(); }

    const reinstalled = await composeHost(enabled);
    try {
      const { handlers } = reinstalled.domains;
      expect((await handlers['board.view'](board)).bots[0]!.toolsets ?? []).toEqual([]);
      const { revision } = await handlers['settings.toolsets'](undefined);
      expect(await handlers['bot.save']({ ...bot, toolsets: [id], toolsetsRevision: revision })).toBeNull();
    } finally { await reinstalled.close(); }
  });

  it('seeds a promoted default once and leaves a later custom tool with a retired product id alone', async () => {
    await makeRoot();
    const file = path.join(root, 'store.sqlite');
    const bot = { id: 'writer', name: 'Writer', role: 'Writes', persona: '', model: 'pi' };
    const store = HostStore.open(file);
    try {
      store.syncDefaultToolsets([], ['promoted', 'retired']);
      store.saveBot({ ...bot, toolsets: ['retired', 'unknown'] }, () => {});
      store.syncDefaultToolsets(['promoted'], ['promoted']);
      expect(store.bots()[0]?.toolsets).toEqual(['promoted', 'unknown']);
      // The owner opts out of the default and chooses a custom tool that now owns the old id.
      store.saveBot({ ...bot, toolsets: ['retired'] }, () => {});
    } finally { store.close(); }
    const reopened = HostStore.open(file);
    try {
      const before = reopened.roster();
      reopened.syncDefaultToolsets(['promoted'], ['promoted']);
      expect(reopened.roster()).toEqual(before);
      expect(reopened.bots()[0]?.toolsets).toEqual(['retired']);
    } finally { reopened.close(); }
  });

  it('attaches after the domains open and aborts and awaits the attachment before closing them', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const events: RemoteBridgeEvent[] = [];
    const detached: RemoteBridgeEvent[] = [];
    const storeClose = vi.spyOn(HostStore.prototype, 'close');
    onTestFinished(() => storeClose.mockRestore());
    let remote!: RemoteBridgeHost;
    let release!: () => void;
    const cleaning = new Promise<void>(resolve => { release = resolve; });
    const attached = vi.fn(async (bridge: RemoteBridgeHost, signal: AbortSignal) => {
      remote = bridge;
      remote.subscribe(event => events.push(event));
      remote.subscribe(event => detached.push(event))();
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      await cleaning;
    });
    const config = { ...options(), connect: { productAccount: pairedAccount(attached) } };
    const host = await composeHost(config);
    const closesAfterOpen = storeClose.mock.calls.length;
    let closing: Promise<void> | undefined;
    try {
      expect(attached).toHaveBeenCalledOnce();
      expect(events[0]).toMatchObject({ kind: 'state', state: { state: 'running' } });
      await expect(remote.call('board.view', { botId: null, threadId: null })).resolves.toMatchObject({ ok: true });
      await host.domains.handlers['bot.save']({ id: 'writer', name: 'Writer', role: 'Writes', persona: 'Short.', model: 'pi', autonomy: 'auto' });
      expect(events).toContainEqual({ kind: 'changed', seq: expect.any(Number) });
      expect(detached).toHaveLength(1);
      closing = host.close();
      expect(attached.mock.calls[0]![1].aborted).toBe(true);
      await expect(remote.call('status', undefined)).resolves.toMatchObject({ ok: false, code: 'method_failed' });
      expect(storeClose).toHaveBeenCalledTimes(closesAfterOpen);
    } finally {
      release();
      await (closing ?? host.close());
    }
    expect(storeClose.mock.calls.length).toBeGreaterThan(closesAfterOpen);
  });

  it('exposes RemoteBridgeHost independently of ProductAccountAdapter and keeps sibling consumers healthy when the adapter fails', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    let rejectAdapter!: (error: Error) => void;
    let adapterHost!: RemoteBridgeHost;
    let adapterSignal!: AbortSignal;
    const adapterEvents: RemoteBridgeEvent[] = [];
    const adapter = pairedAccount(async (bridge, signal) => {
      adapterHost = bridge;
      adapterSignal = signal;
      bridge.subscribe(event => adapterEvents.push(event));
      await new Promise<void>((_resolve, reject) => { rejectAdapter = reject; });
    });

    const host = await composeHost({ ...options(), connect: { productAccount: adapter } });
    const siblingEvents: RemoteBridgeEvent[] = [];
    try {
      host.remoteBridge.subscribe(event => siblingEvents.push(event));
      expect(siblingEvents[0]).toMatchObject({ kind: 'state', state: { state: 'running' } });

      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        rejectAdapter(new Error('adapter crashed'));
        await vi.waitFor(() => expect(adapterSignal.aborted).toBe(true));
      } finally {
        consoleError.mockRestore();
      }

      await expect(adapterHost.call('status', undefined)).resolves.toMatchObject({ ok: false, code: 'method_failed' });
      await expect(host.remoteBridge.call('board.view', { botId: null, threadId: null })).resolves.toMatchObject({ ok: true });
      await host.domains.handlers['bot.save']({ id: 'writer', name: 'Writer', role: 'Writes', persona: 'Short.', model: 'pi', autonomy: 'auto' });
      expect(adapterEvents).toHaveLength(1);
      expect(siblingEvents).toContainEqual({ kind: 'changed', seq: expect.any(Number) });
    } finally {
      await host.close();
    }
    await expect(host.remoteBridge.call('status', undefined)).resolves.toMatchObject({ ok: false, code: 'method_failed' });
    expect(siblingEvents.length).toBeGreaterThanOrEqual(2);
  });

  it('exposes RemoteBridgeHost on ComposedHost even without ProductAccountAdapter', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const host = await composeHost(options());
    const events: RemoteBridgeEvent[] = [];
    try {
      const unsubscribe = host.remoteBridge.subscribe(event => events.push(event));
      expect(events[0]).toMatchObject({ kind: 'state', state: { state: 'running' } });
      await expect(host.remoteBridge.call('board.view', { botId: null, threadId: null })).resolves.toMatchObject({ ok: true });
      unsubscribe();
    } finally {
      await host.close();
    }
    await expect(host.remoteBridge.call('status', undefined)).resolves.toMatchObject({ ok: false, code: 'method_failed' });
  });

  it('forwards report extensions and MCP tool rules unchanged from launch to composition', async () => {
    await makeRoot();
    const exit = vi.fn<(code: number) => void>();
    const existingExtensions = { connect: {}, usage: {}, productToolsets: [] };
    expectTypeOf(runDesktopHost).toBeCallableWith(exit, existingExtensions);
    expectTypeOf(runDesktopHost).toBeCallableWith(exit, {});
    expectTypeOf(runDesktopHost).toBeCallableWith(exit);

    const reportExtensions = vi.fn(defaultReportExtensions);
    const confirmableExtensions: readonly ConfirmableExtension[] = [{
      extensionId: 'example-crm',
      branches: [{
        action: 'example-crm/publish_renewal',
        runDeadlineMs: 15_000,
        draft: { type: 'object', additionalProperties: false, required: ['reportId'], properties: { reportId: { type: 'string', minLength: 1 } } },
      }],
      preview: ({ card }) => ({
        title: 'Publish CRM renewal report',
        target: String((card.action.draft as { reportId: string }).reportId),
        fields: [{ label: 'Report', value: String((card.action.draft as { reportId: string }).reportId) }],
        risk: 'medium',
      }),
      connector: () => () => false,
    }];
    const mcpToolRules = [{ server: 'product-data', tool: 'read_report', access: 'read', decision: 'allow' }] as const;
    const input = new PassThrough(), output = new PassThrough();
    const argv = process.argv;
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    const stdout = Object.getOwnPropertyDescriptor(process, 'stdout')!;
    const compose = vi.spyOn(composition, 'composeHost').mockRejectedValue(new composition.HostStoppedError('Test Host stopped'));
    try {
      process.argv = [process.execPath, path.join(root, 'host.cjs')];
      Object.defineProperty(process, 'stdin', { ...stdin, get: () => input });
      Object.defineProperty(process, 'stdout', { ...stdout, get: () => output });
      input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
      input.write(encodeMessage({ id: 2, method: 'shutdown' }));

      await runDesktopHost(exit, { ...existingExtensions, reportExtensions, confirmableExtensions, mcpToolRules });

      expect(compose).toHaveBeenCalledOnce();
      expect(compose.mock.calls[0]![0].reportExtensions).toBe(reportExtensions);
      expect(compose.mock.calls[0]![0].confirmableExtensions).toBe(confirmableExtensions);
      expect(compose.mock.calls[0]![0].mcpToolRules).toBe(mcpToolRules);
      expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    } finally {
      process.argv = argv;
      Object.defineProperty(process, 'stdin', stdin);
      Object.defineProperty(process, 'stdout', stdout);
      input.destroy();
      output.destroy();
      compose.mockRestore();
    }
  });

  it('dispatches custom argv roles after built-in roles and resolves lazy Host extensions without leaking hooks', async () => {
    await makeRoot();
    expectTypeOf(hostExtension).toMatchTypeOf<DesktopHostExtensions>();
    const argv = process.argv;
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    const stdout = Object.getOwnPropertyDescriptor(process, 'stdout')!;
    const compose = vi.spyOn(composition, 'composeHost').mockRejectedValue(new composition.HostStoppedError('Test Host stopped'));
    const entry = path.join(root, 'host.cjs');
    try {
      const exitRole = vi.fn<(code: number) => void>();
      const runArgvRole = vi.fn(async ({ args }: HostArgvRoleContext) => (args[0] === 'custom-role' ? 42 : undefined));
      const createExtensions = vi.fn(async () => ({
        reportExtensions: defaultReportExtensions,
        mcpToolRules: [{ server: 'fork-data', tool: 'query', access: 'read' as const, decision: 'allow' as const }],
      }));
      process.argv = [process.execPath, entry, 'custom-role', '--probe'];
      await runDesktopHost(exitRole, { runArgvRole, createExtensions });
      expect(runArgvRole).toHaveBeenCalledOnce();
      expect(runArgvRole.mock.calls[0]![0]).toMatchObject({
        args: ['custom-role', '--probe'],
        assetRoot: root,
        helperHost: { executable: process.execPath, entry },
      });
      expect(exitRole).toHaveBeenCalledExactlyOnceWith(42);
      expect(createExtensions).not.toHaveBeenCalled();
      expect(compose).not.toHaveBeenCalled();

      // Neither omission nor a declined helper role should start the supervisor.
      process.argv = [process.execPath, entry, 'withdrawn-role'];
      for (const extensions of [{}, { runArgvRole, createExtensions }]) {
        const unknown = vi.fn<(code: number) => void>();
        await runDesktopHost(unknown, extensions);
        expect(unknown).toHaveBeenCalledExactlyOnceWith(1);
      }
      expect(createExtensions).not.toHaveBeenCalled();
      expect(compose).not.toHaveBeenCalled();

      // Built-in roles take precedence over custom argv roles.
      runArgvRole.mockClear();
      const exitBuiltin = vi.fn<(code: number) => void>();
      const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: unknown, cb?: unknown) => {
        if (typeof cb === 'function') (cb as () => void)();
        return true;
      }) as typeof process.stdout.write);
      try {
        process.argv = [process.execPath, entry, SNAPSHOT_STATUS_COMMAND, '1.0.0'];
        await runDesktopHost(exitBuiltin, { runArgvRole, createExtensions });
      } finally {
        stdoutSpy.mockRestore();
      }
      expect(runArgvRole).not.toHaveBeenCalled();
      expect(exitBuiltin).toHaveBeenCalledExactlyOnceWith(0);

      // Normal Host startup skips runArgvRole when argv is empty, runs createExtensions once, and passes only HostCompositionExtensions.
      const input = new PassThrough(), output = new PassThrough();
      try {
        process.argv = [process.execPath, entry];
        Object.defineProperty(process, 'stdin', { ...stdin, get: () => input });
        Object.defineProperty(process, 'stdout', { ...stdout, get: () => output });
        input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
        input.write(encodeMessage({ id: 2, method: 'shutdown' }));
        const exitHost = vi.fn<(code: number) => void>();
        await runDesktopHost(exitHost, { runArgvRole, createExtensions });
        expect(runArgvRole).not.toHaveBeenCalled();
        expect(createExtensions).toHaveBeenCalledOnce();
        expect(compose).toHaveBeenCalledOnce();
        const composed = compose.mock.calls[0]![0];
        expect(composed.reportExtensions).toBe(defaultReportExtensions);
        expect(composed.productToolsets).toBeUndefined();
        expect(composed.snapshotSources).toBeUndefined();
        expect(composed.mcpToolRules).toEqual([{ server: 'fork-data', tool: 'query', access: 'read', decision: 'allow' }]);
        expect('runArgvRole' in composed).toBe(false);
        expect('createExtensions' in composed).toBe(false);
        expect(exitHost).toHaveBeenCalledExactlyOnceWith(0);
      } finally {
        Object.defineProperty(process, 'stdin', stdin);
        Object.defineProperty(process, 'stdout', stdout);
        input.destroy();
        output.destroy();
      }

      process.argv = [process.execPath, entry];
      await expect(runDesktopHost(vi.fn(), { connect: {}, createExtensions })).rejects.toThrow(/cannot set both createExtensions and static composition fields/);
    } finally {
      process.argv = argv;
      Object.defineProperty(process, 'stdin', stdin);
      Object.defineProperty(process, 'stdout', stdout);
      compose.mockRestore();
    }
  });

  it('answers hello and runs the Host while cf is still installing', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = options();
    const daemon = vi.spyOn(client, 'createDaemonWithAdapters');
    onTestFinished(() => daemon.mockRestore());
    let finishInstall!: (installation: CloudflareCliInstallation) => void;
    const pending = new Promise<CloudflareCliInstallation>(done => { finishInstall = done; });
    const installCloudflareCli = vi.fn(() => pending);
    const input = new PassThrough(), output = new PassThrough();
    const lines = createInterface({ input: output });
    const hello = once(lines, 'line');
    const host = superviseHost({ ...config, installCloudflareCli }, { input, output });
    void host.catch(() => {}); // The finally block awaits the Host even if it stops before the install starts.
    const installed = { ...cfInstallLayout(config.hostStorageRoot), skillId: CLOUDFLARE_CLI_SKILL_ID };
    try {
      input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
      expect(JSON.parse((await hello)[0])).toEqual({ id: 1, result: { bridgeVersion: BRIDGE_VERSION } });
      await vi.waitFor(() => expect(installCloudflareCli).toHaveBeenCalledOnce(), INSTALL_WAIT);
      const resolveOfferOptions = daemon.mock.calls[0]![0].resolveOfferOptions!;
      const offer = { taskId: 'test-offer', agentRef: { agentId: 'test-agent', profileRevision: '1' } };
      expect(resolveOfferOptions(offer)).not.toHaveProperty('cloudflareCli');
      finishInstall(installed);
      await vi.waitFor(() => expect(resolveOfferOptions(offer)).toHaveProperty('cloudflareCli', {
        binDir: installed.binDir, skillId: installed.skillId, skillDir: installed.skillDir,
      }), INSTALL_WAIT);
    } finally {
      finishInstall(installed);
      input.end();
      await host;
      lines.close();
    }
  });

  it('pairs in process on the first start only', { timeout: 120_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = options();
    const first = await composeHost(config);
    const deviceId = first.daemon.status().deviceId;
    expect(deviceId).toBeDefined();
    const daemonConfig = await stoppedDaemonConfig(config);
    expect(WIDGET_TOOLSET_AUDIENCE).toBe('byok-desktop-widgets');
    expect(PAGE_TOOLSET_AUDIENCE).toBe('byok-desktop-pages');
    expect(OUTLOOK_TOOLSET_AUDIENCE).toBe('byok-desktop-outlook');
    expect(CREATOR_INSPECT_ROLE.audience).toBe('byok-creator-inspect');
    expect(CREATOR_DRAFTS_ROLE.audience).toBe('byok-creator-drafts');
    expect(CREATOR_PREVIEW_ROLE.audience).toBe('byok-creator-preview');
    expect(daemonConfig.deviceAssertion).toEqual({
      audiences: [WIDGET_TOOLSET_AUDIENCE, PAGE_TOOLSET_AUDIENCE, OUTLOOK_TOOLSET_AUDIENCE, EFFECTS_TOOLSET_AUDIENCE, CREATOR_INSPECT_ROLE.audience,
        CREATOR_DRAFTS_ROLE.audience, CREATOR_PREVIEW_ROLE.audience],
    });
    expect(daemonConfig.toolAuthorization?.rules?.allowWithoutAsking).toContainEqual({
      id: 'pi-todo',
      match: { toolName: 'todo' },
    });
    const capabilitiesRes = await fetch(`${daemonConfig.serverUrl}/byok/capabilities`);
    expect(capabilitiesRes.status).toBe(200);
    expect((await capabilitiesRes.json() as { capabilities: string[] }).capabilities).toContain('host-mcp-task-context');
    const allowed = await requestDeviceAssertion({ productId: config.productId, storeDir: config.storeDir, audience: WIDGET_TOOLSET_AUDIENCE });
    expect(allowed).toMatchObject({ ok: true, assertion: { protected: { audience: WIDGET_TOOLSET_AUDIENCE } } });
    const denied = await requestDeviceAssertion({ productId: config.productId, storeDir: config.storeDir, audience: 'other-audience' });
    expect(denied).toMatchObject({ ok: false, code: 'audience_denied' });
    await first.close();

    const second = await composeHost(config);
    expect(second.daemon.status().deviceId).toBe(deviceId);
    // A custody receipt rebuilds K8's catalog: the new profile's Pi entry takes a Bot.
    const keys = new SqliteProviderProfileStore({ path: keysDb() });
    const now = new Date().toISOString();
    await keys.save(parseModelProviderProfile({
      adapter: 'openai_compatible', auth_mode: 'none', base_url: 'http://127.0.0.1:9/v1', capabilities: [], created_at: now, updated_at: now,
      display_name: 'Local', enabled: true, kind: 'model', model: 'local-model', profile_ref: 'local', provider_kind: 'custom',
      pi_model: { contextWindow: 8192, maxTokens: 1024, reasoning: false, thinkingLevel: 'off',
        compat: { supportsStore: false, supportsDeveloperRole: false, supportsUsageInStreaming: true, maxTokensField: 'max_tokens' } },
    }));
    await keys.close();
    const bot = { id: 'writer', name: 'Writer', role: 'Writes', persona: 'Short.', model: 'pi:local', autonomy: 'auto' as const };
    await expect(second.domains.handlers['bot.save'](bot)).rejects.toThrow('Unavailable model: pi:local');
    await second.domains.handlers['keys.profilesChanged'](undefined);
    await second.domains.handlers['bot.save'](bot);
    // Every composed runtime is a choice whatever this machine's detection says, then the profile's Pi entry.
    const brandModelOrder = Object.keys(brand.models);
    const rank = (id: string) => {
      const index = brandModelOrder.indexOf(id);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    const expectedRuntimes = ['pi', 'claude', 'codex']
      .sort((a, b) => rank(a) - rank(b))
      .map(id => [id, Object.hasOwn(brand.models, id) ? (brand.models[id]?.label ?? id) : id, id]);
    expect((await second.domains.handlers['board.view']({ botId: null, threadId: null })).models.map(model => [model.id, model.label, model.runtime]))
      .toEqual([...expectedRuntimes, ['pi:local', 'Local', 'pi']]);
    await second.close();

    // A server that no longer lists this device refuses the pairing; nothing re-pairs, and the window offers Start fresh.
    await rm(path.join(root, 'home', 'host', 'server.sqlite'));
    expect(await stoppedState(config)).toEqual({ state: 'stopped', pid: process.pid, storeRefused: true, reason: 'Pairing with the embedded server refused: device_unknown' });
  });

  it('installs a plugin, loads it again at the next start, and keeps it revoked after another (#3411)', { timeout: 120_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    // A plugin with one Skill and one http toolset. Nothing calls the toolset here, so its address need not answer: the
    // daemon's registry takes it under its compiled name, which is also its runtime MCP server name.
    const folder = path.join(root, 'notes');
    await mkdir(path.join(folder, 'skills', 'summary'), { recursive: true });
    await writeFile(path.join(folder, 'byok.plugin.json'), JSON.stringify({
      schemaVersion: '1.0', id: 'local.creator.notes', name: 'Notes', version: '0.1.0', engines: { byok: '>=0.57.0 <1.0.0' },
      requires: ['skillSelection', 'mcpHub'], skills: [{ id: 'summary', path: './skills/summary/SKILL.md' }],
      toolsets: [{ id: 'notes', transport: 'http', url: 'http://127.0.0.1:9/mcp', auth: { kind: 'none' } }],
      operations: [{
        id: 'list-notes', toolset: 'notes', tool: 'list_notes', description: 'List the notes.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} }, effect: 'read',
      }],
    }));
    await writeFile(path.join(folder, 'skills', 'summary', 'SKILL.md'), '---\nname: summary\ndescription: Summarize notes.\n---\n\nSummarize the notes.\n');
    const config = options();
    const skill = 'local.creator.notes.summary';
    const toolset = pluginToolsetKey('local.creator.notes', 'notes');
    const plugged = (host: Awaited<ReturnType<typeof composeHost>>) => ({
      skill: host.daemon.status().skills.configuredSkills.includes(skill),
      toolset: host.daemon.status().toolsets.toolsets.some(entry => entry.id === toolset),
    });

    const first = await composeHost(config);
    try {
      const { handlers } = first.domains;
      expect(await handlers['plugins.list'](undefined)).toMatchObject({ state: 'ready', plugins: [], writes: [] });
      const card = await handlers['plugins.install']({ kind: 'folder', path: folder });
      if (!card.ok) throw new Error(`install refused: ${card.code}`);
      expect(card.card).toMatchObject({
        pluginId: 'local.creator.notes', choosesBots: true, details: { hosts: ['127.0.0.1'], skills: ['summary'] },
      });
      expect(plugged(first)).toEqual({ skill: false, toolset: false });
      await expect(handlers['plugins.approve']({ reviewId: card.reviewId, bots: [] }))
        .resolves.toMatchObject({ ok: true, view: { plugins: [{ pluginId: 'local.creator.notes', status: 'on' }] } });
      expect(plugged(first)).toEqual({ skill: true, toolset: true });
      await expect(handlers['plugins.install']({ kind: 'folder', path: 'notes' })).rejects.toMatchObject({ code: 'invalid_params' });
    } finally {
      await first.close();
    }
    const second = await composeHost(config);
    try {
      expect(plugged(second)).toEqual({ skill: true, toolset: true });
      await expect(second.domains.handlers['plugins.revoke']({ pluginId: 'local.creator.notes' }))
        .resolves.toMatchObject({ ok: true, view: { plugins: [{ pluginId: 'local.creator.notes', status: 'off' }] } });
      expect(plugged(second)).toEqual({ skill: false, toolset: false });
    } finally {
      await second.close();
    }
    const third = await composeHost(config);
    try {
      expect(plugged(third)).toEqual({ skill: false, toolset: false });
      expect(await third.domains.handlers['plugins.list'](undefined)).toMatchObject({ plugins: [{ pluginId: 'local.creator.notes', status: 'off' }] });
    } finally {
      await third.close();
    }
  });

  it('draws a plugin tool result as the plugin\'s card, and as text once the plugin is removed (#3406)', { timeout: 120_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('pi');
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    // The real registry takes the plugin toolsets; the spy only reads the server name the published generation gave it.
    const registry = vi.spyOn(McpToolsetsController.prototype, 'replacePluginToolsets');
    onTestFinished(() => { adapters.mockRestore(); registry.mockRestore(); });
    const pilots = await startPilotMcpServer([await snapshotPilot('contract-renewals')]);
    onTestFinished(() => pilots.close());
    const folder = installPilot('contract-renewals', root, pilots);
    const onChanged = vi.fn();
    const host = await composeHost({ ...options(), onChanged, reportExtensions: withDevAssembly(defaultReportExtensions) });
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      const { handlers } = host.domains;
      const pluginId = 'local.creator.contract-renewals';
      // The composed plugin policy offers GenUI, so the pilot's card slot loads.
      const card = await handlers['plugins.install']({ kind: 'folder', path: folder });
      if (!card.ok) throw new Error(`install refused: ${card.code}`);
      expect(card.card).toMatchObject({ pluginId, partial: false, details: { slots: ['renewals-card'] } });
      expect(card.card.blocked).toBeUndefined();
      await expect(handlers['plugins.approve']({ reviewId: card.reviewId, bots: [] }))
        .resolves.toMatchObject({ ok: true, view: { plugins: [{ pluginId, status: 'on' }] } });
      // The server the pilot's tool answers from, as the published generation connects it.
      const servers = Object.values(registry.mock.lastCall?.[0] ?? {}).flatMap(config => Object.keys(config.mcpServers));
      expect(servers).toHaveLength(1);
      const [server] = servers as [string];

      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      const bot = { id: 'clerk', name: 'Clerk', role: 'Tracks renewals', persona: 'Brief.', model: 'pi', autonomy: 'auto' as const };
      expect(await handlers['bot.save'](bot)).toBeNull();
      const threadId = mainThreadId(bot.id);
      await handlers['thread.send']({ actionId: 'renewals-1', botId: bot.id, threadId, text: 'Which contracts renew soon?' });
      const taskId = await vi.waitFor(() => {
        const started = runtime.starts[0]?.manifest.taskId;
        if (started === undefined) throw new Error('The task has not started');
        return started;
      }, { timeout: 10_000 });
      const session = runtime.sessions.get(taskId);
      if (session === undefined) throw new Error('The task has no session');
      const fixture = JSON.parse(await readFile(path.join(PILOTS_ROOT, 'contract-renewals', 'fixtures', 'tools', 'renewals', 'renewals_due.json'), 'utf8')) as {
        cases: { result: unknown }[];
      };
      const output = fixture.cases[0]?.result;
      onChanged.mockClear();
      session.emit({ type: 'tool_result', tool: `mcp__${server}__renewals_due`, mcp: { server, tool: 'renewals_due' }, output, toolCallId: 'call-1' });

      const toolview = async () => (await handlers['board.view']({ botId: bot.id, threadId })).thread?.items
        .find((item): item is ToolviewItem => item.kind === 'toolview');
      const drawn = await vi.waitFor(async () => {
        const item = await toolview();
        if (item?.card === undefined) throw new Error('The plugin card is not on the board');
        return item;
      }, { timeout: 10_000 });
      expect(drawn).toMatchObject({ source: 'Contract renewals', card: { component: 'StructuredDetails' } });
      expect(onChanged).toHaveBeenCalled();

      await expect(handlers['plugins.uninstall']({ pluginId, deleteData: false }))
        .resolves.toMatchObject({ ok: true, view: { plugins: [] } });
      const { card: _card, ...text } = drawn;
      expect(await toolview()).toEqual(text);
    } finally {
      await host.close();
    }
  });

  it('gives a plugin\'s toolset to the Turns of the Bots chosen on its card, and to none once it is removed (#3400)', { timeout: 120_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('pi');
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => adapters.mockRestore());
    const pilots = await startPilotMcpServer([await snapshotPilot('contract-renewals')]);
    onTestFinished(() => pilots.close());
    const folder = installPilot('contract-renewals', root, pilots);
    // The pilot's card slot needs the dev catalog, as in the #3406 case above.
    const host = await composeHost({ ...options(), reportExtensions: withDevAssembly(defaultReportExtensions) });
    const clients: client.McpRemoteClient[] = [];
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      const { handlers } = host.domains;
      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      const chosen = { id: 'clerk-b', name: 'Clerk B', role: 'Tracks renewals', persona: 'Brief.', model: 'pi', autonomy: 'auto' as const };
      const other = { ...chosen, id: 'clerk-a', name: 'Clerk A' };
      expect(await handlers['bot.save'](other)).toBeNull();
      expect(await handlers['bot.save'](chosen)).toBeNull();
      const pluginId = 'local.creator.contract-renewals';
      const card = await handlers['plugins.install']({ kind: 'folder', path: folder });
      if (!card.ok) throw new Error(`install refused: ${card.code}`);
      expect(card.card.choosesBots).toBe(true);
      await expect(handlers['plugins.approve']({ reviewId: card.reviewId, bots: [chosen.id] }))
        .resolves.toMatchObject({ ok: true, view: { plugins: [{ pluginId, status: 'on', bots: [chosen.id] }] } });

      // The rail names what each Bot has; the ID is the one the published generation registered with the daemon.
      const rail = async () => new Map((await handlers['board.view']({ botId: chosen.id, threadId: null })).bots.map(bot => [bot.id, bot]));
      const before = await rail();
      const granted = before.get(chosen.id)?.pluginToolsets;
      expect(granted).toEqual([{ id: expect.any(String), plugin: 'Contract renewals' }]);
      const key = granted![0]!.id;
      expect(host.daemon.status().toolsets.toolsets.map(({ id }) => id)).toContain(key);
      expect(before.get(chosen.id)?.toolsets ?? []).not.toContain(key);
      expect(before.get(other.id)).not.toHaveProperty('pluginToolsets');

      /** Send to a Bot's `main` and return the runtime start of the Turn that runs it. */
      const turn = async (botId: string, actionId: string) => {
        const seen = runtime.starts.length;
        await handlers['thread.send']({ actionId, botId, threadId: mainThreadId(botId), text: 'Which contracts renew soon?' });
        const start = await vi.waitFor(() => {
          const found = runtime.starts.slice(seen).find(input => input.manifest.agentRef?.agentId === botId);
          if (found === undefined) throw new Error(`No Turn of ${botId} has started`);
          return found;
        }, { timeout: 15_000 });
        const session = runtime.sessions.get(start.manifest.taskId);
        if (session === undefined) throw new Error('The Turn has no session');
        return { start, session, taskId: start.manifest.taskId };
      };
      const ended = (botId: string) => vi.waitFor(async () => {
        expect((await handlers['board.view']({ botId, threadId: null })).busy).toBe(false);
      }, { timeout: 15_000 });

      // A Turn of the chosen Bot gets the toolset beside its own, and calls the pilot through the daemon's gateway.
      const first = await turn(chosen.id, 'renewals-b-1');
      const gateway = first.start.mcpServers?.[key];
      if (gateway === undefined || !('url' in gateway)) throw new Error(`no gateway for ${key}: ${JSON.stringify(first.start.mcpServers)}`);
      expect(first.start.manifest.requiredToolsetIds).not.toContain(key);
      const model = await client.connectMcpHttp({ url: gateway.url });
      clients.push(model);
      expect((await model.listTools()).map(tool => tool.name)).toEqual(['renewals_due']);
      // The Host has not reviewed this local plugin's read, so the person allows the call first.
      const call = model.callTool('renewals_due', { days: 1 });
      const approvalId = await vi.waitFor(async () => {
        const pending = (await handlers['activity.card']({ taskId: first.taskId })).approvals?.items.find(item => item.status === 'pending');
        if (pending === undefined) throw new Error('The call has not asked yet');
        return pending.approvalId;
      }, { timeout: 10_000 });
      await handlers['activity.approve']({ taskId: first.taskId, approvalId });
      expect((await call).structuredContent).toMatchObject({ contracts: [] });
      await first.session.finish({}, true, 'None this week.');
      await ended(chosen.id);

      // A Bot the person did not choose gets nothing from the plugin.
      const unchosen = await turn(other.id, 'renewals-a-1');
      expect(Object.keys(unchosen.start.mcpServers ?? {})).not.toContain(key);
      await unchosen.session.finish({}, true, 'Not mine.');
      await ended(other.id);

      // Once the plugin is removed, the chosen Bot's next Turn no longer gets it, and the rail stops listing it.
      await expect(handlers['plugins.uninstall']({ pluginId, deleteData: false })).resolves.toMatchObject({ ok: true, view: { plugins: [] } });
      expect((await rail()).get(chosen.id)).not.toHaveProperty('pluginToolsets');
      const next = await turn(chosen.id, 'renewals-b-2');
      expect(Object.keys(next.start.mcpServers ?? {})).not.toContain(key);
      await next.session.finish({}, true, 'Gone.');
    } finally {
      for (const model of clients) await model.close();
      await host.close();
    }
  });

  it('persists MCP changes after SDK validation, rolls back failed writes, and reloads the Host file', { timeout: 120_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const onChanged = vi.fn();
    const config = { ...options(), onChanged };
    const file = mcpToolsetsFile(config.hostStorageRoot);
    const command = path.join(root, 'mcp-server');
    const toolset = { exposure: 'search' as const, mcpServers: { local: { command, args: ['a b'], approveTools: ['read'] } } };
    const host = await composeHost(config);
    try {
      const { handlers } = host.domains;
      // Offline, the background installs of the browser and computer programs fail at once; count only MCP changes below.
      const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
      onTestFinished(() => quiet.mockRestore());
      await vi.waitFor(async () => expect(await handlers['effects.settings'](undefined)).toMatchObject({ tools: { browser: 'failed', desktop: 'failed' } }));
      onChanged.mockClear();
      const empty = await handlers['settings.toolsets'](undefined);
      expect(empty.toolsets).toEqual([]);
      const saved = await host.toolsets.saveToolset({ id: 'first', config: toolset, expectedRevision: empty.revision });
      if (!saved.ok) throw new Error(saved.message);
      const { revision, toolsets: [row] } = saved.registry;
      const sdkRevision = host.daemon.status().toolsets.revision;
      expect(revision).not.toBe(empty.revision);
      expect(row).toMatchObject({
        id: 'first', exposure: 'search', lifecycle: 'unobserved',
        definitionRevision: expect.any(String), observedTools: null, usedByBots: [],
        servers: [{ name: 'local', command, args: ['a b'], approveTools: ['read'] }],
      });
      const bytes = await readFile(file, 'utf8');
      expect(JSON.parse(bytes)).toEqual({ schemaVersion: 2, toolsets: { first: { config: toolset } } });
      if (process.platform !== 'win32') {
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
      }
      await expect(host.toolsets.saveToolset({ id: 'bad', config: { mcpServers: { local: { command: 'server' } } }, expectedRevision: revision }))
        .resolves.toMatchObject({ ok: false, code: 'mcp_toolset_command_not_absolute' });
      expect(await readFile(file, 'utf8')).toBe(bytes);
      expect(host.daemon.status().toolsets.revision).toBe(sdkRevision);

      // Block rename at the target and leave a stale temp beside it. Only the current write's temp may be removed.
      const abandonedTemp = `${file}.tmp`;
      const savedFile = `${file}.saved`;
      await writeFile(abandonedTemp, 'abandoned write', { flag: 'wx' });
      await rename(file, savedFile);
      await mkdir(file);
      try {
        await expect(handlers['settings.removeToolset']({ id: 'first', expectedRevision: revision }))
          .rejects.toMatchObject({ code: 'method_failed' });
        expect(await readFile(abandonedTemp, 'utf8')).toBe('abandoned write');
        expect((await readdir(path.dirname(file))).filter(name => name.startsWith(path.basename(file)) && name.endsWith('.tmp')))
          .toEqual([path.basename(abandonedTemp)]);
      } finally {
        await rmdir(file);
        await rename(savedFile, file);
      }
      expect(await readFile(file, 'utf8')).toBe(bytes);
      expect(await handlers['settings.toolsets'](undefined)).toEqual(saved.registry);
      expect(host.daemon.status().toolsets.revision).toBe(sdkRevision);
      expect(onChanged).toHaveBeenCalledTimes(1);

      const [edited, stale] = await Promise.all([
        host.toolsets.saveToolset({ id: 'first', config: { ...toolset, exposure: 'direct' }, expectedRevision: revision }),
        handlers['settings.removeToolset']({ id: 'first', expectedRevision: revision }),
      ]);
      if (!edited.ok) throw new Error(edited.message);
      expect(stale).toMatchObject({ ok: false, code: 'mcp_toolset_revision_conflict' });
      const editedBytes = await readFile(file, 'utf8');
      expect(await readFile(abandonedTemp, 'utf8')).toBe('abandoned write');

      // A completed SDK admin reload changes the daemon independently of the Host file.
      const editedSdkRevision = host.daemon.status().toolsets.revision;
      host.daemon.reloadMcpToolsets({}, editedSdkRevision);
      expect(await handlers['settings.toolsets'](undefined)).toEqual(edited.registry);
      await expect(handlers['settings.removeToolset']({ id: 'first', expectedRevision: edited.registry.revision }))
        .resolves.toMatchObject({ ok: false, code: 'mcp_toolset_revision_conflict' });
      expect(await handlers['settings.reloadToolsets'](undefined)).toEqual(edited.registry);
      expect(host.daemon.status().toolsets.revision).toBe(editedSdkRevision);
      expect(await readFile(file, 'utf8')).toBe(editedBytes);

      await writeFile(file, '{');
      await expect(handlers['settings.reloadToolsets'](undefined)).rejects.toMatchObject({ code: 'method_failed' });
      expect(await handlers['settings.toolsets'](undefined)).toEqual(edited.registry);
      await writeFile(file, editedBytes);
    } finally {
      await host.close();
    }
    const reopened = await composeHost(config);
    try {
      const { revision, toolsets } = await reopened.domains.handlers['settings.toolsets'](undefined);
      expect(toolsets).toMatchObject([{ id: 'first', exposure: 'direct' }]);
      await expect(reopened.domains.handlers['settings.removeToolset']({ id: 'first', expectedRevision: revision }))
        .resolves.toMatchObject({ ok: true, registry: { toolsets: [] } });
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ schemaVersion: 2, toolsets: {} });
    } finally {
      await reopened.close();
    }
  });

  it('refuses a stale config edit that would restore a removed toolset', { timeout: 120_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const optionsForHost = options();
    const host = await composeHost(optionsForHost);
    try {
      const { handlers } = host.domains;
      const config = { mcpServers: { docs: { command: path.join(root, 'docs-server') } } };
      const empty = await handlers['settings.toolsets'](undefined);
      const saved = await host.toolsets.saveToolset({ id: 'docs', config, expectedRevision: empty.revision });
      if (!saved.ok) throw new Error(saved.message);
      const expectedRevision = saved.registry.revision;
      const [removed, stale] = await Promise.all([
        handlers['settings.removeToolset']({ id: 'docs', expectedRevision }),
        host.toolsets.saveToolset({
          id: 'docs', config: { mcpServers: { docs: { command: path.join(root, 'other-server') } } },
          expectedRevision,
        }),
      ]);
      expect(stale).toMatchObject({ ok: false, code: 'mcp_toolset_revision_conflict' });
      if (!removed.ok) throw new Error(removed.message);
      expect(removed.registry.revision).not.toBe(expectedRevision);
      expect(host.daemon.status().toolsets.revision).toBe(empty.revision);
      expect(JSON.parse(await readFile(mcpToolsetsFile(optionsForHost.hostStorageRoot), 'utf8'))).toEqual({
        schemaVersion: 2,
        toolsets: {},
      });
    } finally {
      await host.close();
    }
  });

  it.each([
    ['malformed JSON', '{'],
    ['earlier schema version', JSON.stringify({ schemaVersion: 1, toolsets: { old: { config: { mcpServers: { old: exitingServer } }, botAdmitted: true } } })],
    ['invalid SDK config', JSON.stringify({ schemaVersion: 2, toolsets: { bad: { config: {} } } })],
  ])('stops instead of starting with %s in the MCP registry', async (_case, text) => {
    await makeRoot();
    const config = options();
    const file = mcpToolsetsFile(config.hostStorageRoot);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    await expect(composeHost(config)).rejects.toMatchObject({ name: 'HostStoppedError', cause: { name: 'McpToolsetsDamagedError' } });
    expect(await readFile(file, 'utf8')).toBe(text);
    await expect(stat(config.storeDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the reserved toolset out of the registry through a refused edit and a rollback, and saves a Bot with 16 toolsets', { timeout: 120_000 }, async () => {
    await makeRoot();
    const config = { ...options(), widgetServer };
    const file = mcpToolsetsFile(config.hostStorageRoot);
    const ids = toolsetIds(16);
    await mkdir(path.dirname(file), { recursive: true });
    // `t16` and `spare` share a server name, which is allowed while no Bot selects both.
    const bytes = toolsetsFile({ ...Object.fromEntries(ids.map(id => [id, id])), spare: 't16' });
    await writeFile(file, bytes);
    const runtime = new ResultStubAdapter();
    Object.defineProperty(runtime, 'descriptor', { value: { ...runtime.descriptor, requiresMcpToolsetToolObservation: false } });
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    const host = await composeHost(config);
    try {
      const { handlers } = host.domains;
      const users = ['spare', ...ids];
      const live = () => host.daemon.status().toolsets.toolsets.map(({ id }) => id).sort();
      const before = await handlers['settings.toolsets'](undefined);
      expect(before.toolsets.map(({ id }) => id).sort()).toEqual(users);
      expect(live()).toEqual(users);

      const server = (name: string) => ({ mcpServers: { [name]: exitingServer } });
      const refused = { ok: false, code: 'mcp_toolset_reserved_server' };
      for (const [id, name] of [[WIDGET_TOOLSET_ID, 'free'], ['free', WIDGET_TOOLSET_ID]] as const) {
        await expect(host.toolsets.saveToolset({ id, config: server(name), expectedRevision: before.revision })).resolves.toMatchObject(refused);
        await writeFile(file, toolsetsFile({ [id]: name }));
        await expect(handlers['settings.reloadToolsets'](undefined)).rejects.toMatchObject({
          code: 'method_failed', message: `MCP toolset ${JSON.stringify(id)} uses an id or a server name that this app reserves`,
        });
        await writeFile(file, bytes);
      }

      // The write fails after the daemon took the edit, so it rolls back.
      await rename(file, `${file}.saved`);
      await mkdir(file);
      await expect(handlers['settings.removeToolset']({ id: 'spare', expectedRevision: before.revision })).rejects.toMatchObject({ code: 'method_failed' });
      await rmdir(file);
      await rename(`${file}.saved`, file);
      expect(live()).toEqual(users);
      expect(await handlers['settings.toolsets'](undefined)).toEqual(before);

      const writer = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi' };
      await expect(handlers['bot.save']({ ...writer, toolsets: ids, toolsetsRevision: before.revision, autonomy: 'auto' })).resolves.toBeNull();
      expect((await handlers['board.view']({ botId: writer.id, threadId: null })).bots).toMatchObject([{ id: writer.id, toolsets: ids }]);
    } finally {
      await host.close();
      adapters.mockRestore();
    }
  });

  it.each([
    ['id', { [WIDGET_TOOLSET_ID]: 'free' }],
    ['server name', { free: WIDGET_TOOLSET_ID }],
  ])('stops before any write when the MCP registry uses the reserved %s', async (_case, toolsets) => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = { ...options(), widgetServer };
    const file = mcpToolsetsFile(config.hostStorageRoot);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, toolsetsFile(toolsets));
    const before = await hostFiles(path.dirname(file));
    expect(await stoppedState(config)).toMatchObject({ state: 'stopped', storeRefused: false, reason: expect.stringContaining('reserves') });
    expect(await hostFiles(path.dirname(file))).toEqual(before);
  });

  it('stops before any write when the saved MCP registry holds an external-effect server (ADR-058 D6)', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = options();
    const file = mcpToolsetsFile(config.hostStorageRoot);
    const fake = fileURLToPath(new URL('./settings/fixtures/fake-mcp-server.mjs', import.meta.url));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ schemaVersion: 2, toolsets: {
      docs: { config: { mcpServers: { docs: { command: process.execPath, args: [fake, 'docs'] } } } },
      web: { config: { mcpServers: { web: { command: process.execPath, args: [fake, 'agent-browser'] } } } },
    } }));
    const before = await hostFiles(path.dirname(file));
    expect(await stoppedState(config)).toMatchObject({
      state: 'stopped', storeRefused: false,
      reason: `MCP toolset "web" server "web" is agent-browser. Bots use browser and desktop control through the Host's isolated external-operations runner: `
        + `turn them on or off in Settings › Browser and computer. Remove the toolset from ${file} to start the Host.`,
    });
    expect(await hostFiles(path.dirname(file))).toEqual(before);
    await expect(stat(config.storeDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('starts with 64 saved toolsets beside the reserved one, refuses one more, and distinguishes an oversized file from a damaged one', { timeout: 60_000 }, async () => {
    await makeRoot();
    const config = { ...options(), widgetServer };
    const file = mcpToolsetsFile(config.hostStorageRoot);
    await mkdir(path.dirname(file), { recursive: true });
    const registry = (count: number) => toolsetsFile(Object.fromEntries(toolsetIds(count).map(id => [id, id])));
    const server = (id: string) => ({ mcpServers: { [id]: exitingServer } });
    const bytes = registry(64);
    await writeFile(file, bytes);
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([new ResultStubAdapter()]);
    try {
      const host = await composeHost(config);
      try {
        const { handlers } = host.domains;
        const { toolsets, revision } = await handlers['settings.toolsets'](undefined);
        expect(toolsets).toHaveLength(64);
        const startRevision = host.daemon.status().toolsets.revision;
        const refused = await host.toolsets.saveToolset({ id: 't65', config: server('t65'), expectedRevision: revision });
        if (refused.ok) throw new Error('The 65th toolset was saved');
        expect(refused.code).toBe('mcp_toolset_limit_exceeded');
        expect(host.daemon.status().toolsets.revision).toBe(startRevision);
        expect(await readFile(file, 'utf8')).toBe(bytes);

        await writeFile(file, registry(65));
        await expect(handlers['settings.reloadToolsets'](undefined)).rejects.toMatchObject({ code: 'method_failed', message: refused.message });
        const damaged = `MCP toolsets file ${file} is damaged: `;
        for (const text of ['{', JSON.stringify({ schemaVersion: 2, toolsets: { bad: { config: {} } } })]) {
          await writeFile(file, text);
          await expect(handlers['settings.reloadToolsets'](undefined)).rejects
            .toMatchObject({ code: 'method_failed', message: expect.stringContaining(damaged) });
        }
        expect(host.daemon.status().toolsets.revision).toBe(startRevision);
      } finally {
        await host.close();
      }
    } finally {
      adapters.mockRestore();
    }
  });

  it('refuses new widget calls from the start of a supervised shutdown, while a bridge call is still open', { timeout: 60_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime();
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    const daemon = vi.spyOn(client, 'createDaemonWithAdapters');
    const write = vi.spyOn(HostStore.prototype, 'writeWidget');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    const toolsets = vi.spyOn(McpToolsetsController.prototype, 'toolsets').mockImplementationOnce(async () => {
      reached();
      await held;
      return { revision: 'held', toolsets: [] };
    });
    const input = new PassThrough(), output = new PassThrough();
    type Reply = { id: number; result?: unknown; error?: { code: string } };
    const replies = new Map<number, (reply: Reply) => void>();
    let reachRunning!: () => void;
    const running = new Promise<void>(resolve => { reachRunning = resolve; });
    createInterface({ input: output }).on('line', line => {
      const message = JSON.parse(line) as Reply & { event?: string; state?: HostState };
      if (message.event === 'state') {
        if (message.state?.state === 'running') reachRunning();
      } else replies.get(message.id)?.(message);
    });
    let id = 0;
    const call = (method: string, params?: unknown) => new Promise<Reply>(resolve => {
      replies.set(++id, resolve);
      input.write(encodeMessage({ id, method, params }));
    });
    const host = superviseHost({ ...options(), widgetServer: widgetTestServer() }, { input, output });
    try {
      await call('hello', { bridgeVersion: BRIDGE_VERSION });
      await Promise.race([running, host.then(() => { throw new Error('Host stopped before reaching running state'); })]);
      await daemon.mock.results[0]!.value.whenOpen({ signal: AbortSignal.timeout(5000) });
      expect(await call('settings.setProviders', PI_PROVIDER_CONFIG)).toMatchObject({ result: PI_PROVIDER_CONFIG });
      expect(await call('bot.save', { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi', autonomy: 'auto' })).toMatchObject({ result: null });
      const opened = await call('thread.open', { requestId: 'widgets', botId: 'writer', title: 'Widgets', provider: 'pi' });
      expect(opened).toMatchObject({ result: { threadId: expect.any(String) } });
      const { threadId } = opened.result as { threadId: string };
      expect(await call('thread.send', { actionId: 'a1', botId: 'writer', threadId, text: 'Hello' })).toMatchObject({ result: { turnId: expect.any(String) } });
      const start = await vi.waitFor(() => {
        const start = runtime.starts[0];
        if (!start) throw new Error('The task has not started');
        return start;
      }, { timeout: 15_000 });
      const { args } = await widgetTestLaunch(start);
      const [serverUrl, contextFile] = args.slice(-2) as [string, string];
      const mint = async () => {
        const issued = await requestTaskAssertion({ contextFile, audience: WIDGET_TOOLSET_AUDIENCE });
        if (!issued.ok) throw new Error(`No assertion: ${issued.code}`);
        return issued.assertion;
      };
      const render = (assertion: unknown) => fetch(new URL(WIDGET_ROUTE, serverUrl), {
        method: 'POST', body: JSON.stringify({ assertion, arguments: { component: 'progress', props: { label: 'Backfill', value: 1 } } }),
      });
      expect(await (await render(await mint())).json()).toEqual({ ok: true, value: { id: 'w1', rev: 1 } });
      const late = await mint();

      const open = call('settings.toolsets');
      await reading;
      const shutdown = call('shutdown');
      // The Host removes its methods and aborts the signal in one step, so this answer shows that the shutdown has started.
      expect((await call('board.view', { botId: null, threadId: null })).error?.code).toBe('unknown_method');
      expect((await render(late)).status).toBe(503);
      expect(write).toHaveBeenCalledOnce();

      release();
      expect((await open).result).toEqual({ revision: 'held', toolsets: [] });
      expect(await shutdown).toMatchObject({ result: null });
      await host;
      const rows = readSqliteFileUnchanged(path.join(root, 'home', 'host', 'store.sqlite'), db => db.prepare('SELECT id FROM widgets').all());
      expect(rows).toEqual([{ id: 1 }]);
    } finally {
      release();
      input.end();
      await host.catch(() => {});
      for (const spy of [adapters, daemon, write, toolsets]) spy.mockRestore();
    }
  });

  it('dispatches a gateway thread on the catalog default and shows a plain launch refusal', async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('claude');
    Object.defineProperty(runtime, 'descriptor', { value: {
      ...runtime.descriptor, selectionModes: ['device-default', 'subscription'], readerResourceFolders: true, supportsEffort: true,
    } });
    vi.spyOn(runtime, 'detect').mockResolvedValue({ kind: 'available', version: '0.0.0', authPresent: true, subscriptionAuth: false });
    const reason = 'The configured gateway is unavailable';
    const prepare = vi.spyOn(runtime, 'prepare').mockResolvedValue({ kind: 'prepared', operation: {
      resolveRuntimeLaunch: async () => { throw new Error(reason); },
      start: async () => { throw new Error('Declined work must not start'); },
    } });
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => adapters.mockRestore());
    const { client, daemon, close } = await openHostBridge(options());
    try {
      await daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      await client.call('bot.save', { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'claude', autonomy: 'auto' });
      const { threadId } = await client.call('thread.open', { requestId: 'gateway', botId: 'writer', title: 'Gateway' });
      await client.call('thread.send', { actionId: 'gateway-1', botId: 'writer', threadId, text: 'Draft a note' });
      await vi.waitFor(async () => {
        const view = await client.call('board.view', { botId: 'writer', threadId });
        expect(view.thread?.thread).toMatchObject({ provider: 'claude', status: 'needs_you',
          reason: { kind: 'blocked', code: `runtime launch admission failed: ${reason}` } });
      }, { timeout: 10_000 });
      expect(prepare.mock.calls.at(-1)?.[0].offer.target).toEqual({
        lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' },
      });
    } finally { await close(); }
  });

  it('delivers Bot resource folders through resolveOfferOptions merged with effects MCP tool rules (ADR-043 revised, ADR-058 D1)', { timeout: 60_000 }, async () => {
    await makeRoot();
    const config = options();
    const notes = path.join(root, 'notes');
    await mkdir(notes);
    await mkdir(path.join(config.hostStorageRoot, 'host'), { recursive: true });
    const file = path.join(config.hostStorageRoot, 'host', 'store.sqlite');
    seedStore(file);
    const seeded = HostStore.open(file);
    try {
      seeded.addResource('writer', { id: 'r1', kind: 'folder', name: 'notes', path: notes, access: 'write' });
    } finally { seeded.close(); }
    const runtime = new DesktopResultRuntime();
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    const daemons = vi.spyOn(client, 'createDaemonWithAdapters');
    const input = vi.spyOn(BotCollaboration.prototype, 'input');
    try {
      const host = await composeHost(config);
      try {
        await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
        const { handlers } = host.domains;
        await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
        const { threadId } = await handlers['thread.open']({ requestId: 'res-open', botId: 'writer', title: 'Notes', provider: 'pi' });
        const { turnId } = await handlers['thread.send']({ actionId: 'res-1', botId: 'writer', threadId, text: 'Read notes' });
        const k8 = input.mock.contexts.at(-1);
        if (!(k8 instanceof BotCollaboration)) throw new Error('The user send did not reach K8');
        const intent = await vi.waitFor(() => {
          const found = k8.core.intent(turnId);
          if (!found) throw new Error('Reader Turn has not frozen yet');
          return found;
        }, { timeout: 10_000 });
        const resolveOfferOptions = daemons.mock.calls[0]?.[0].resolveOfferOptions;
        expect(resolveOfferOptions).toBeDefined();
        expect(resolveOfferOptions!({ taskId: intent.taskId, agentRef: intent.execution.payload.agentRef })).toEqual({
          resourceFolders: [{ path: notes, access: 'write' }],
          mcpToolRules: effectsMcpToolRules(),
          authorizeMcpToolCall: expect.any(Function),
        });
        // The owner's per-tool decision reaches the next offer without a restart, and survives a reopen of the file.
        const before = await handlers['permissions.view'](undefined);
        expect(before.tools.find(row => row.tool === 'agent_browser_open')).toMatchObject({
          server: 'byok-desktop-browser', family: 'browser', access: 'write', defaultDecision: 'allow', decision: 'allow',
        });
        const set = await handlers['permissions.setToolDecision']({
          expectedRevision: before.revision, server: 'byok-desktop-browser', tool: 'agent_browser_open', decision: 'deny',
        });
        expect(set).toMatchObject({ ok: true });
        expect(resolveOfferOptions!({ taskId: intent.taskId, agentRef: intent.execution.payload.agentRef })?.mcpToolRules)
          .toEqual(effectsMcpToolRules({ 'byok-desktop-browser/agent_browser_open': 'deny' }));
        await expect(handlers['permissions.setToolDecision']({
          expectedRevision: before.revision, server: 'byok-desktop-browser', tool: 'agent_browser_open', decision: null,
        })).resolves.toMatchObject({ ok: false, code: 'permission_revision_conflict' });
        const after = await handlers['permissions.view'](undefined);
        await expect(handlers['permissions.setToolDecision']({
          expectedRevision: after.revision, server: 'byok-desktop-browser', tool: 'no_such_tool', decision: 'ask',
        })).resolves.toMatchObject({ ok: false, code: 'permission_tool_unknown' });
        expect(JSON.parse(await readFile(path.join(config.hostStorageRoot, 'host', 'permissions.json'), 'utf8')).tools)
          .toEqual({ 'byok-desktop-browser/agent_browser_open': 'deny' });
        await handlers['permissions.setToolDecision']({ expectedRevision: after.revision, server: 'byok-desktop-browser', tool: 'agent_browser_open', decision: null });
        expect(resolveOfferOptions!({ taskId: intent.taskId, agentRef: intent.execution.payload.agentRef })?.mcpToolRules)
          .toEqual(effectsMcpToolRules());
      } finally {
        await host.close();
      }
    } finally {
      daemons.mockRestore();
      adapters.mockRestore();
      input.mockRestore();
    }
  });

  it('gives remote and phone clients the thread providers open_thread accepts, labelled, and K8 accepts a pin from it (#3270)', { timeout: 60_000 }, async () => {
    await makeRoot();
    const config = options();
    await mkdir(path.join(config.hostStorageRoot, 'host'), { recursive: true });
    seedStore(path.join(config.hostStorageRoot, 'host', 'store.sqlite'));
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([new DesktopResultRuntime()]);
    const threadProviders = vi.spyOn(BotCollaboration.prototype, 'threadProviders');
    try {
      const host = await composeHost(config);
      try {
        await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
        const remote = host.remoteBridge;
        const read = async () => {
          const reply = await remote.call('board.view', { botId: 'writer', threadId: null });
          if (!reply.ok) throw new Error(`board.view failed: ${reply.message}`);
          return reply.result;
        };
        // The Bot's `pi` model is unclassified, so no executor thread can open on it yet.
        expect((await read()).bot?.threadProviders).toEqual([]);
        await host.domains.handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
        const board = await read();
        const k8 = threadProviders.mock.contexts.at(-1);
        if (!(k8 instanceof BotCollaboration)) throw new Error('board.view did not read K8');
        expect(board.bot?.threadProviders.map(entry => entry.key)).toEqual(k8.threadProviders('writer'));
        expect(board.bot?.threadProviders).toEqual([{ key: 'pi', label: board.models.find(model => model.id === 'pi')!.label }]);
        // Every model key the Host lists has a label, and every offered key is one of them.
        const providers = await host.domains.handlers['settings.providers'](undefined);
        expect(board.providerLabels).toEqual(providers.models.map(model => ({ key: model.id, label: model.label })));
        expect(board.providerLabels).toEqual(expect.arrayContaining([...board.bot!.threadProviders]));
        expect(board.bot?.botId).toBe('writer');
        const rail = await remote.call('board.view', { botId: null, threadId: null });
        expect(rail.ok && rail.result.bot).toBe(undefined);

        const pinned = await remote.call('thread.open', { requestId: 'remote-pin', botId: 'writer', title: 'Pinned', provider: board.bot!.threadProviders[0]!.key });
        expect(pinned).toMatchObject({ ok: true, result: { threadId: expect.any(String) } });
        const opened = pinned.ok ? pinned.result.threadId : '';
        const afterOpen = await remote.call('board.view', { botId: 'writer', threadId: opened });
        expect(afterOpen.ok && afterOpen.result.thread?.thread).toMatchObject({ id: opened, provider: 'pi' });
        const refused = await remote.call('thread.open', { requestId: 'remote-off-list', botId: 'writer', title: 'Off list', provider: 'not-a-provider' });
        expect(refused).toMatchObject({ ok: false, code: 'invalid_params', message: expect.stringContaining('provider_unavailable') });

        const phone = createPhoneRemoteBridge(remote);
        const phoneBoard = await phone.call('board.view', { botId: 'writer', threadId: null });
        expect(phoneBoard.ok && phoneBoard.result.bot?.threadProviders).toEqual(board.bot!.threadProviders);
        expect(phoneBoard.ok && phoneBoard.result.providerLabels).toEqual(board.providerLabels);
        await expect(phone.call('thread.open', { requestId: 'phone-pin', botId: 'writer', title: 'Phone', provider: 'pi' }))
          .resolves.toMatchObject({ ok: true, result: { threadId: expect.any(String) } });
        await expect(phone.call('settings.providers', undefined)).resolves.toMatchObject({ ok: false, code: 'remote_method_forbidden', setupHint: 'settings.accounts' });
      } finally {
        await host.close();
      }
    } finally {
      threadProviders.mockRestore();
      adapters.mockRestore();
    }
  });

  it('projects each provider model from its own runtime entry and current template admission', { timeout: 60_000 }, async () => {
    await makeRoot();
    const claude = new DesktopResultRuntime('claude');
    Object.defineProperty(claude, 'descriptor', { value: {
      ...claude.descriptor, selectionModes: ['device-default', 'subscription'], supportsEffort: true,
    } });
    let release!: (catalog: runtimeAdapters.RuntimeModelCatalog) => void;
    const listModels = vi.fn(() => new Promise<runtimeAdapters.RuntimeModelCatalog>(resolve => { release = resolve; }));
    Object.defineProperty(claude, 'listModels', { value: listModels });
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([claude]);
    try {
      const host = await composeHost(options());
      try {
        const view = () => host.domains.handlers['settings.providers'](undefined);
        // Admission waits for the daemon's first runtime detection.
        await vi.waitFor(async () => expect((await view()).models.find(model => model.id === 'claude:opus')).toMatchObject({ admitted: true }));
        const initial = await view();
        for (const model of initial.models) {
          expect(model.effortLevels).toBeUndefined();
          expect(model.modelName).toBeUndefined();
          expect(model.modelUnavailable).toBeUndefined();
        }
        await view();
        expect(listModels).toHaveBeenCalledOnce();
        release({ kind: 'ok', models: [
          { id: 'default', resolvedId: 'opus', displayName: 'Default', effortLevels: ['low', 'medium', 'high'] },
          { id: 'opus', displayName: 'Opus', effortLevels: ['low', 'medium', 'high', 'max'] },
          { id: 'sonnet-native', resolvedId: 'sonnet', displayName: 'Sonnet', effortLevels: ['low', 'medium', 'high'] },
          { id: 'haiku', displayName: 'Haiku' },
          { id: 'fable', displayName: 'Fable', disabled: { reason: 'plan_required' } },
        ] });
        await vi.waitFor(async () => expect((await view()).models.find(model => model.id === 'claude:opus'))
          .toMatchObject({ modelName: 'Opus', effortLevels: ['low', 'medium', 'high', 'max'] }));
        const rows = (await view()).models;
        expect(rows.find(model => model.id === 'claude')).toMatchObject({ effortLevels: ['low', 'medium', 'high'] });
        expect(rows.find(model => model.id === 'claude:sonnet'))
          .toMatchObject({ modelName: 'Sonnet', effortLevels: ['low', 'medium', 'high'] });
        expect(rows.find(model => model.id === 'claude:haiku')).toMatchObject({ modelName: 'Haiku' });
        expect(rows.find(model => model.id === 'claude:haiku')?.effortLevels).toBeUndefined();
        expect(rows.find(model => model.id === 'claude:opus')?.modelUnavailable).toBeUndefined();
        expect(rows.find(model => model.id === 'claude:fable')).toMatchObject({ modelUnavailable: 'plan_required' });
        expect(listModels).toHaveBeenCalledOnce();
        // A list read once is read again after 5 minutes: a model enabled later (a CLI upgrade) comes back.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 301_000);
        try {
          await view();
          expect(listModels).toHaveBeenCalledTimes(2);
          release({ kind: 'ok', models: [
            { id: 'default', resolvedId: 'opus', displayName: 'Default', effortLevels: ['low', 'medium', 'high'] },
            { id: 'fable', displayName: 'Fable', effortLevels: ['low', 'high'] },
          ] });
          await vi.waitFor(async () => expect((await view()).models.find(model => model.id === 'claude:fable'))
            .toMatchObject({ modelName: 'Fable', effortLevels: ['low', 'high'] }));
          expect((await view()).models.find(model => model.id === 'claude:fable')?.modelUnavailable).toBeUndefined();
          expect(listModels).toHaveBeenCalledTimes(2);
        } finally {
          clock.mockRestore();
        }
        const status = host.daemon.status();
        const unavailable = vi.spyOn(host.daemon, 'status').mockReturnValue({ ...status, runtimes: [] });
        try {
          expect((await view()).models.every(model => model.admitted === false)).toBe(true);
        } finally {
          unavailable.mockRestore();
        }
      } finally {
        await host.close();
      }
    } finally {
      adapters.mockRestore();
    }
  });

  it('persists provider configuration through the settings bridge, refuses an unqualified coordinator, and clears exhaustion (ADR-064 D3/D5/D6)', { timeout: 60_000 }, async () => {
    await makeRoot();
    const pi = new ResultStubAdapter();
    Object.defineProperty(pi, 'descriptor', { value: {
      ...pi.descriptor, id: 'pi', coordinator: 'prompt-only', readerResourceFolders: true, requiresMcpToolsetToolObservation: false,
      capabilities: { ...pi.descriptor.capabilities, resume: true }, supportsEffort: true,
    } });
    // The first read finds the runtime signed out; a later one lists its default the way Claude does, as the `default` alias.
    let listCalls = 0;
    Object.defineProperty(pi, 'listModels', { value: async () => (++listCalls === 1 ? { kind: 'unauthenticated' } : {
      kind: 'ok', models: [{ id: 'other', effortLevels: ['max'] }, { id: 'default', effortLevels: ['low', 'medium', 'high'] }],
    }) });
    const plain = new ResultStubAdapter();
    Object.defineProperty(plain, 'descriptor', { value: {
      ...plain.descriptor, id: 'codex', coordinator: undefined, requiresMcpToolsetToolObservation: false,
      selectionModes: ['device-default', 'subscription'],
      capabilities: { ...plain.descriptor.capabilities, resume: true },
    } });
    const plainListModels = vi.fn(async () => ({ kind: 'ok', models: [
      { id: 'plain-model', default: true, displayName: 'Plain model', effortLevels: ['high'] },
    ] } as const));
    Object.defineProperty(plain, 'listModels', { value: plainListModels });
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([pi, plain]);
    try {
      const config = options();
      const first = await composeHost(config);
      try {
        const { handlers } = first.domains;
        const initial = await handlers['settings.providers'](undefined);
        expect(initial.models.find(model => model.id === 'pi')).toMatchObject({ coordinator: 'prompt-only', executor: true });
        expect(initial.models.find(model => model.id === 'codex')?.coordinator).toBeUndefined();
        // The composer's 思考深度: the default model's efforts, read from the runtime's list in the background. A failed
        // read leaves none and is tried again a minute later, on the next view.
        await vi.waitFor(() => expect(listCalls).toBe(1));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect((await handlers['settings.providers'](undefined)).models.find(model => model.id === 'pi')?.effortLevels).toBeUndefined();
        expect(listCalls).toBe(1);
        const realNow = Date.now;
        const now = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 61_000);
        try {
          await vi.waitFor(async () => expect((await handlers['settings.providers'](undefined)).models.find(model => model.id === 'pi'))
            .toMatchObject({ effort: true, effortLevels: ['low', 'medium', 'high'] }));
        } finally {
          now.mockRestore();
        }
        expect(listCalls).toBe(2);
        const listed = (await handlers['settings.providers'](undefined)).models;
        expect(listed.find(model => model.id === 'codex')).toMatchObject({ modelName: 'Plain model', effort: false });
        expect(listed.find(model => model.id === 'codex')?.effortLevels).toBeUndefined();
        expect(listed.find(model => model.id === 'codex:sol')).toMatchObject({ modelUnavailable: 'not_listed' });
        expect(plainListModels).toHaveBeenCalledOnce();
        await expect(handlers['settings.setProviders']({ configuration: { coordinator: 'codex' } }))
          .rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/^invalid_coordinator_model:/) });
        const saved = await handlers['settings.setProviders']({
          configuration: {
            coordinator: 'pi',
            overlays: { pi: { priority: 1, note: 'Primary', classification: { tier: 'fast', capabilities: ['coding'] } } },
          },
        });
        expect(saved.configuration).toEqual({
          coordinator: 'pi',
          overlays: { pi: { priority: 1, note: 'Primary', classification: { tier: 'fast', capabilities: ['coding'] } } },
        });
        // ADR-064 D6: the composer pick stays inside the coordinator's harness.
        await expect(handlers['settings.setProviders']({ configuration: { coordinator: 'pi', bots: { b: { threadModel: { model: 'codex' } } } } }))
          .rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/^invalid_thread_model:/) });
        await expect(handlers['settings.setProviders']({ configuration: { coordinator: 'pi', threadModel: { model: 'pi' } } }))
          .rejects.toMatchObject({ code: 'invalid_params' });
        const picked = await handlers['settings.setProviders']({ configuration: { ...saved.configuration, bots: { b: { threadModel: { model: 'pi' } } } } });
        expect(picked.configuration.bots).toEqual({ b: { threadModel: { model: 'pi' } } });
        await expect(handlers['settings.clearProviderExhaustion']({ deviceId: saved.deviceId, provider: 'pi' }))
          .resolves.toMatchObject({ exhausted: [] });
      } finally {
        await first.close();
      }
      const reopened = await composeHost(config);
      try {
        expect((await reopened.domains.handlers['settings.providers'](undefined)).configuration).toEqual({
          coordinator: 'pi',
          overlays: { pi: { priority: 1, note: 'Primary', classification: { tier: 'fast', capabilities: ['coding'] } } },
          bots: { b: { threadModel: { model: 'pi' } } },
        });
      } finally {
        await reopened.close();
      }
    } finally {
      adapters.mockRestore();
    }
  });

  it('preserves local Bot toolsets and freezes cloud attachments using current permissions', { timeout: 60_000 }, async () => {
    await makeRoot();
    const config = { ...options(), widgetServer };
    const file = mcpToolsetsFile(config.hostStorageRoot);
    const store = path.join(path.dirname(file), 'store.sqlite');
    await mkdir(path.dirname(file), { recursive: true });
    const ids = toolsetIds(16);
    await writeFile(file, toolsetsFile(Object.fromEntries(ids.map(id => [id, id]))));
    seedStore(store, ids);
    const runtime = new DesktopResultRuntime();
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    const input = vi.spyOn(BotCollaboration.prototype, 'input');
    try {
      const host = await composeHost(config);
      try {
        await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
        const { handlers } = host.domains;
        await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
        expect((await handlers['board.view']({ botId: 'writer', threadId: null })).bots.find(({ id }) => id === 'writer')?.toolsets).toEqual(ids);
        const { turnId } = await handlers['thread.send']({ actionId: 'a1', botId: 'writer', threadId: mainThreadId('writer'), text: 'Hello' });
        expect('thread.react' in handlers).toBe(false);
        const k8 = input.mock.contexts.at(-1);
        if (!(k8 instanceof BotCollaboration)) throw new Error('The user send did not reach K8');
        const servers = await vi.waitFor(() => {
          const started = runtime.starts.find(({ manifest }) => manifest.taskId === k8.core.intent(turnId)?.taskId)?.mcpServers;
          if (!started) throw new Error('The task has not started');
          return Object.keys(started);
        }, { timeout: 15_000 });
        expect(servers).toEqual(expect.arrayContaining([WIDGET_TOOLSET_ID, ...ids]));
        expect(k8.core.intent(turnId)?.execution.payload.requiredToolsets).toEqual([WIDGET_TOOLSET_ID, ...ids]);
        expect(k8.snapshot().schemas[turnId]?.properties?.react?.items?.properties?.messageRef?.enum).toEqual([turnId]);
      } finally {
        await host.close();
      }
    } finally {
      adapters.mockRestore();
      input.mockRestore();
    }
    expect(readSqliteFileUnchanged(store, db => db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).get()?.value)).toBe(20);
  });

  it('reopens a retained transcript and carries only the selected Bot toolsets into frozen executions', { timeout: 60_000 }, async () => {
    await makeRoot();
    const config = options();
    const file = path.join(config.hostStorageRoot, 'host', 'store.sqlite');
    await mkdir(path.dirname(file), { recursive: true });
    seedStore(file);
    const runtime = new DesktopResultRuntime(), withoutMcp = new ResultStubAdapter();
    Object.defineProperty(withoutMcp, 'descriptor', { value: {
      ...withoutMcp.descriptor, id: 'codex', requiresMcpToolsetToolObservation: false,
      capabilities: { ...withoutMcp.descriptor.capabilities, mcpToolsets: false },
    } });
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime, withoutMcp]);
    const setModels = vi.spyOn(BotCollaboration.prototype, 'setModels');
    const input = vi.spyOn(BotCollaboration.prototype, 'input');
    let host: Awaited<ReturnType<typeof composeHost>> | undefined;
    try {
      host = await composeHost(config);
      const first = host.domains.handlers;
      const writer = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi' };
      const migrated = await first['board.view']({ botId: writer.id, threadId: null });
      const transcript = migrated.thread!.items;
      expect(migrated.bots).toMatchObject([{ id: 'reader', model: 'pi' }, writer]);
      expect(transcript).toMatchObject([{ kind: 'input', text: 'A question from the seeded transcript.' }, { kind: 'reply', text: 'An answer from the seeded transcript.' }]);
      expect(readSqliteFileUnchanged(file, db => ({
        schema: db.prepare(`SELECT value FROM meta WHERE key = 'schema'`).get()?.value,
        bots: db.prepare(`SELECT toolsets, skills FROM bots ORDER BY id`).all(),
      }))).toEqual({ schema: 20, bots: [{ toolsets: '[]', skills: '[]' }, { toolsets: '[]', skills: '[]' }] });

      const toolset = { mcpServers: { docs: exitingServer } };
      const empty = await first['settings.toolsets'](undefined);
      const saved = await host.toolsets.saveToolset({ id: 'docs', config: toolset, expectedRevision: empty.revision });
      if (!saved.ok) throw new Error(saved.message);
      const duplicate = await host.toolsets.saveToolset({ id: 'copy', config: toolset, expectedRevision: saved.registry.revision });
      if (!duplicate.ok) throw new Error(duplicate.message);
      await expect(first['bot.save']({ ...writer, toolsets: ['docs'], toolsetsRevision: saved.registry.revision }))
        .resolves.toMatchObject({ ok: false, code: 'mcp_toolset_revision_conflict' });
      await expect(first['bot.save']({ ...writer, toolsets: ['copy', 'docs'], toolsetsRevision: duplicate.registry.revision }))
        .resolves.toMatchObject({ ok: false, code: 'mcp_toolset_server_name_collision' });
      const copy = { mcpServers: { backup: exitingServer } };
      const separated = await host.toolsets.saveToolset({ id: 'copy', config: copy, expectedRevision: duplicate.registry.revision });
      if (!separated.ok) throw new Error(separated.message);
      const toolsetsRevision = separated.registry.revision;
      await expect(first['bot.save']({ ...writer, toolsets: ['absent'], toolsetsRevision })).rejects.toThrow('is not available for Bots');
      const selection = ['copy', 'docs'];
      const unsupported = { ok: false, code: 'mcp_toolset_model_unsupported' };
      await expect(first['bot.save']({ ...writer, model: 'codex', toolsets: selection, toolsetsRevision })).resolves.toMatchObject(unsupported);
      await expect(first['bot.save']({ ...writer, toolsets: selection, toolsetsRevision })).resolves.toBeNull();
      await expect(first['bot.save']({ ...writer, model: 'codex' })).resolves.toMatchObject(unsupported);
      const use = { id: 'writer', name: 'Writer' };
      const fileBefore = await readFile(mcpToolsetsFile(config.hostStorageRoot));
      const sdkBefore = host.daemon.status().toolsets;
      await expect(host.toolsets.saveToolset({ id: 'copy', config: toolset, expectedRevision: toolsetsRevision }))
        .resolves.toMatchObject({ ok: false, code: 'mcp_toolset_server_name_collision', bots: [use] });
      expect(await readFile(mcpToolsetsFile(config.hostStorageRoot))).toEqual(fileBefore);
      expect(host.daemon.status().toolsets).toEqual(sdkBefore);
      const toolsetInUse = { ok: false, code: 'mcp_toolset_in_use', bots: [use] };
      expect((await first['settings.toolsets'](undefined)).toolsets.find(({ id }) => id === 'docs')?.usedByBots).toEqual([use]);
      await expect(first['settings.removeToolset']({ id: 'docs', expectedRevision: toolsetsRevision })).resolves.toMatchObject(toolsetInUse);
      await host.close();
      host = undefined;

      host = await composeHost(config);
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      const handlers = host.domains.handlers;
      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      const reopened = await handlers['board.view']({ botId: writer.id, threadId: null });
      expect(reopened.bots.find(({ id }) => id === writer.id)?.toolsets).toEqual(selection);
      expect(reopened.thread?.items).toEqual(transcript);
      const send = async (actionId: string, botId = writer.id) => (await handlers['thread.send']({ actionId, botId, threadId: mainThreadId(botId), text: actionId })).turnId;
      const firstTurn = await send('with-tools');
      const k8 = input.mock.contexts.at(-1);
      if (!(k8 instanceof BotCollaboration)) throw new Error('The user send did not reach K8');
      const intent = (turnId: string) => vi.waitFor(() => {
        const found = k8.core.intent(turnId);
        if (!found) throw new Error(`Turn ${turnId} has not frozen an execution`);
        return found;
      }, { timeout: 10_000 });
      const cancel = async (turnId: string) => {
        await handlers['thread.cancel']({ turnId });
        await vi.waitFor(() => expect(k8.snapshot().turns[turnId]?.conclusion).toBeDefined());
      };
      const frozen = (await intent(firstTurn)).execution;
      expect(frozen.payload.requiredToolsets).toEqual(selection);
      await handlers['keys.profilesChanged'](undefined);
      expect(setModels).toHaveBeenCalledOnce();
      const edited = { ...writer, persona: 'Detailed answers.' };
      await expect(handlers['bot.save'](edited)).resolves.toBeNull();
      expect((await intent(firstTurn)).execution).toEqual(frozen);
      await cancel(firstTurn);

      const nextTurn = await send('writer-next');
      const next = await intent(nextTurn);
      expect(next.execution.payload.requiredToolsets).toEqual(selection);
      await vi.waitFor(() => expect(runtime.sessions.get(next.taskId)?.closed).toBe(false), { timeout: 10_000 });
      expect((await intent(await send('reader-next', 'reader'))).execution.payload.requiredToolsets).toBeUndefined();
      await handlers['bot.save']({ ...edited, toolsets: [], toolsetsRevision });
      expect((await handlers['settings.toolsets'](undefined)).toolsets.find(({ id }) => id === 'docs')?.usedByBots).toEqual([]);
      await expect(handlers['settings.removeToolset']({ id: 'docs', expectedRevision: toolsetsRevision }))
        .resolves.toMatchObject(toolsetInUse);
      await cancel(nextTurn);
      expect((await intent(await send('without-tools'))).execution.payload.requiredToolsets).toBeUndefined();
      const removed = await handlers['settings.removeToolset']({ id: 'docs', expectedRevision: toolsetsRevision });
      if (!removed.ok) throw new Error(removed.message);
      expect(removed.registry.toolsets.map(({ id }) => id)).toEqual(['copy']);
      expect((await handlers['board.view']({ botId: writer.id, threadId: null })).thread?.items.slice(0, transcript.length)).toEqual(transcript);

      // When Pi disappears, K8 still admits the last composed Bot execution even after clearing the saved selection.
      const afterRemoval = removed.registry.revision;
      await expect(handlers['bot.save']({ ...edited, toolsets: ['copy'], toolsetsRevision: afterRemoval })).resolves.toBeNull();
      const codex = setModels.mock.calls[0]![0].codex!;
      await k8.setModels({ codex });
      await expect(handlers['bot.save']({ ...edited, toolsets: [], toolsetsRevision: afterRemoval })).resolves.toBeNull();
      expect((await handlers['settings.toolsets'](undefined)).toolsets[0]?.usedByBots).toEqual([]);
      await expect(handlers['settings.removeToolset']({ id: 'copy', expectedRevision: afterRemoval })).resolves.toMatchObject(toolsetInUse);
    } finally {
      adapters.mockRestore();
      setModels.mockRestore();
      input.mockRestore();
      await host?.close();
    }
  });

  it('reopens a seeded Host through the bridge and persists and clears a skills-only Bot edit', { timeout: 60_000 }, async () => {
    await makeRoot();
    const config = options();
    const file = path.join(config.hostStorageRoot, 'host', 'store.sqlite');
    await mkdir(path.dirname(file), { recursive: true });
    seedStore(file);
    const folder = await reviewSkillFolder();
    const deepResearchFolder = fileURLToPath(new URL('../skills/deep-research', import.meta.url));
    const runtime = skillTestRuntime('pi', true);
    const claudeRuntime = skillTestRuntime('claude', true);
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime, claudeRuntime, skillTestRuntime('codex', false)]);
    const input = vi.spyOn(BotCollaboration.prototype, 'input');
    onTestFinished(() => { adapters.mockRestore(); input.mockRestore(); });
    const writer = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi' };
    const first = await openHostBridge(config);
    let transcript;
    try {
      const view = await first.client.call('board.view', { botId: writer.id, threadId: null });
      expect(view.bots).toHaveLength(2);
      expect(view.bots.find(bot => bot.id === 'reader')).toBeDefined();
      expect(view.bots.find(bot => bot.id === writer.id)).toMatchObject(writer);
      transcript = view.thread!.items;
      expect(transcript).toMatchObject([{ kind: 'input', text: 'A question from the seeded transcript.' }, { kind: 'reply', text: 'An answer from the seeded transcript.' }]);
      expect(readSqliteFileUnchanged(file, db => db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value)).toBe(20);
      const { revision } = await first.client.call('settings.skills', undefined);
      const added = await first.client.call('settings.addSkillFolder', { id: 'review', path: folder, expectedRevision: revision });
      if (!added.ok) throw new Error(added.message);
      const addedResearch = await first.client.call('settings.addSkillFolder', {
        id: 'deep-research',
        path: deepResearchFolder,
        expectedRevision: added.library.revision,
      });
      if (!addedResearch.ok) throw new Error(addedResearch.message);
      const edit = { ...writer, skills: ['review', 'deep-research'], skillsRevision: addedResearch.library.revision };
      await expect(first.client.call('bot.save', { ...edit, skillsRevision: revision }))
        .resolves.toMatchObject({ ok: false, code: 'skill_library_revision_conflict' });
      await expect(first.client.call('bot.save', { ...edit, skills: ['missing'] }))
        .resolves.toMatchObject({ ok: false, code: 'skill_not_verified', ids: ['missing'] });
      await expect(first.client.call('bot.save', { ...edit, model: 'codex' }))
        .resolves.toMatchObject({ ok: false, code: 'skill_model_unsupported' });
      expect((await first.client.call('board.view', { botId: writer.id, threadId: null })).bots.find(bot => bot.id === writer.id)?.skills).toBeUndefined();
      await expect(first.client.call('bot.save', { ...edit, model: 'claude' })).resolves.toBeNull();
      await expect(first.client.call('bot.save', edit)).resolves.toBeNull();
      const writerHome = path.join(config.hostStorageRoot, 'agents', writer.id);
      await vi.waitFor(async () => {
        expect(await readFile(path.join(writerHome, 'AGENTS.md'), 'utf8')).toContain(writer.persona);
        expect(await readFile(path.join(writerHome, 'CLAUDE.md'), 'utf8')).toContain(writer.persona);
      });
    } finally { await first.close(); }

    const reopened = await openHostBridge(config);
    try {
      const { client, daemon } = reopened;
      await daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      expect(daemon.status().skills.configuredSkills).toEqual(['deep-research', 'review']);
      const { bots, thread: conversation } = await client.call('board.view', { botId: writer.id, threadId: null });
      expect(bots.find(bot => bot.id === writer.id)?.skills).toEqual(['deep-research', 'review']);
      expect(conversation?.items).toEqual(transcript);
      const { revision, skills } = await client.call('settings.skills', undefined);
      const usedByBots = [{ id: writer.id, name: writer.name }];
      expect(skills).toMatchObject([
        { id: 'deep-research', status: 'verified', usedByBots },
        { id: 'review', status: 'verified', usedByBots },
      ]);
      await expect(client.call('bot.save', { ...writer, model: 'codex' }))
        .resolves.toMatchObject({ ok: false, code: 'skill_model_unsupported' });
      await client.call('settings.setProviders', PI_PROVIDER_CONFIG);

      const { turnId } = await client.call('thread.send', { actionId: 'with-skills', botId: writer.id, threadId: mainThreadId(writer.id), text: 'With skills' });
      const k8 = input.mock.contexts.at(-1);
      if (!(k8 instanceof BotCollaboration)) throw new Error('The user send did not reach K8');
      const intent = (id: string) => vi.waitFor(() => {
        const found = k8.core.intent(id);
        if (!found) throw new Error(`Turn ${id} has not frozen an execution`);
        return found;
      }, { timeout: 10_000 });
      const frozen = (await intent(turnId)).execution;
      expect(frozen.payload.requiredSkills).toEqual(['deep-research', 'review']);
      await expect(client.call('bot.save', { ...writer, skills: [], skillsRevision: revision })).resolves.toBeNull();
      expect((await client.call('settings.skills', undefined)).skills.find(skill => skill.id === 'review')?.usedByBots).toEqual([]);
      await expect(client.call('settings.removeSkill', { id: 'review', expectedRevision: revision }))
        .resolves.toMatchObject({ ok: false, code: 'skill_in_use', bots: usedByBots });
      await client.call('thread.cancel', { turnId });
      await vi.waitFor(() => expect(k8.snapshot().turns[turnId]?.conclusion).toBe('cancelled'));
      await vi.waitFor(() => expect(k8.core.intent(turnId)).toBeUndefined());
      const next = await client.call('thread.send', { actionId: 'without-skills', botId: writer.id, threadId: mainThreadId(writer.id), text: 'Without skills' });
      expect((await intent(next.turnId)).execution.payload).not.toHaveProperty('requiredSkills');
      expect((await client.call('board.view', { botId: writer.id, threadId: null })).thread?.items.slice(0, transcript.length)).toEqual(transcript);
    } finally { await reopened.close(); }
  });

  it('replays the v7 roster at a fresh revision when rolling back without dropping saved skills', { timeout: 60_000 }, async () => {
    await makeRoot();
    const config = options(), folder = await reviewSkillFolder();
    const file = path.join(config.hostStorageRoot, 'host', 'store.sqlite');
    await mkdir(path.dirname(file), { recursive: true });
    seedStore(file);
    const libraryFile = skillsFile(config.hostStorageRoot);
    await skillsStore(libraryFile).write({ schemaVersion: 1, skills: { review: { path: folder } } });
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([skillTestRuntime('pi', true)]);
    onTestFinished(() => { adapters.mockRestore(); });
    const writer = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi' };
    const first = await openHostBridge(config);
    let transcript;
    try {
      const { revision } = await first.client.call('settings.skills', undefined);
      await expect(first.client.call('bot.save', { ...writer, skills: ['review'], skillsRevision: revision })).resolves.toBeNull();
      transcript = (await first.client.call('board.view', { botId: writer.id, threadId: null })).thread!.items;
      expect(transcript.length).toBeGreaterThan(0);
    } finally { await first.close(); }
    const libraryBytes = await readFile(libraryFile);

    // Exercise the exact v7 roster projection against the same K8 ledger.
    const applyTeam = BotCollaboration.prototype.applyTeam;
    const v7 = vi.spyOn(BotCollaboration.prototype, 'applyTeam').mockImplementation(function (this: BotCollaboration, snapshot) {
      return applyTeam.call(this, { ...snapshot, bots: snapshot.bots.map(({ skills: _skills, ...bot }) => bot) });
    });
    onTestFinished(() => { v7.mockRestore(); });
    await expect(openHostBridge(config)).rejects.toMatchObject({ code: 'identity_conflict' });

    // The offline rollback procedure advances only the roster revision.
    const advanceRosterRevision = () => {
      const db = new DatabaseSync(file);
      try {
        db.exec('BEGIN IMMEDIATE');
        expect(db.prepare("UPDATE meta SET value = value + 1 WHERE key = 'team_revision' AND value BETWEEN 1 AND 9007199254740990").run().changes).toBe(1);
        db.exec('COMMIT');
      } finally { db.close(); }
    };
    advanceRosterRevision();
    const rolledBack = await openHostBridge(config);
    try {
      const k8 = v7.mock.contexts.at(-1);
      if (!(k8 instanceof BotCollaboration)) throw new Error('The v7 roster did not reach K8');
      expect(k8.snapshot().team.bots[writer.id]?.execution.payload).not.toHaveProperty('requiredSkills');
      const view = await rolledBack.client.call('board.view', { botId: writer.id, threadId: null });
      expect(view.bots.find(bot => bot.id === writer.id)?.skills).toEqual(['review']);
      expect(view.thread?.items).toEqual(transcript);
      expect(await readFile(libraryFile)).toEqual(libraryBytes);
    } finally { await rolledBack.close(); }

    v7.mockRestore();
    advanceRosterRevision();
    const v8 = vi.spyOn(BotCollaboration.prototype, 'applyTeam');
    onTestFinished(() => { v8.mockRestore(); });
    const restored = await openHostBridge(config);
    try {
      const k8 = v8.mock.contexts.at(-1);
      if (!(k8 instanceof BotCollaboration)) throw new Error('The v8 roster did not reach K8');
      expect(k8.snapshot().team.bots[writer.id]?.execution.payload.requiredSkills).toEqual(['review']);
    } finally { await restored.close(); }
  });

  it('admits a folder, displays the installed pack as missing, and declines a Turn after the folder breaks', { timeout: 60_000 }, async () => {
    await makeRoot();
    const config = options(), folder = await reviewSkillFolder();
    const entry = path.join(folder, 'SKILL.md');
    const bytes = await readFile(entry);
    const hash = (data: Buffer | string) => contentHash(`sha256:${createHash('sha256').update(data).digest('hex')}`);
    const name = 'review', version = '1.0.0', description = 'Review changes';
    const packEntry = { path: 'SKILL.md', contentHash: hash(bytes), byteSize: bytes.length };
    const packHash = hash(skillPackContentHashInput({ name, version, description, files: [packEntry] }));
    const packRoot = path.join(config.storeDir, 'skill-packs', name);
    const revisionDir = path.join(packRoot, packHash.slice('sha256:'.length));
    await mkdir(revisionDir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(revisionDir, packEntry.path), bytes, { mode: 0o600 });
    await writeFile(path.join(packRoot, 'lock.json'), JSON.stringify({
      schema: 'byok-skill-pack-lock-v1', name, version, description, content_hash: packHash,
      files: [{ path: packEntry.path, sha256: packEntry.contentHash, bytes: packEntry.byteSize }],
    }), { mode: 0o600 });
    const pack = { pack: name };
    expect(new SkillRegistry({ pack }, { dataDir: config.storeDir }).status().configuredSkills).toEqual(['pack']);
    await skillsStore(skillsFile(config.hostStorageRoot)).write({ schemaVersion: 1, skills: { review: { path: folder }, pack } });
    const runtime = skillTestRuntime('pi', true);
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    const input = vi.spyOn(BotCollaboration.prototype, 'input');
    onTestFinished(() => { adapters.mockRestore(); input.mockRestore(); });
    const { client, daemon, close } = await openHostBridge(config);
    try {
      await daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      const before = await client.call('settings.skills', undefined);
      expect(before.skills).toHaveLength(2);
      const missingPack = before.skills.find(skill => skill.id === 'pack');
      expect(missingPack).toMatchObject({
        status: 'missing', code: 'pack_not_installed', message: 'Skill packs are unavailable in the desktop Skills library.',
      });
      expect(before.skills.find(skill => skill.id === 'review')).toMatchObject({ status: 'verified' });
      expect(daemon.status().skills.configuredSkills).toEqual(['review']);
      await expect(client.call('settings.addSkillFolder', { id: 'file', path: entry, expectedRevision: before.revision }))
        .resolves.toMatchObject({ ok: false, code: 'unsupported_file_type' });
      const writer = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Short answers.', model: 'pi' };
      await expect(client.call('bot.save', { ...writer, skills: ['review'], skillsRevision: before.revision, autonomy: 'auto' })).resolves.toBeNull();
      await rm(entry);
      const reload = await client.call('settings.reloadSkills', undefined);
      if (!reload.ok) throw new Error(reload.message);
      expect(reload.library.skills).toHaveLength(2);
      expect(reload.library.skills.find(skill => skill.id === 'pack')).toMatchObject({ status: 'missing', code: 'pack_not_installed' });
      expect(reload.library.skills.find(skill => skill.id === 'review')).toMatchObject({ status: 'invalid', code: 'entry_missing' });
      expect(daemon.status().skills.configuredSkills).toEqual([]);
      await client.call('settings.setProviders', PI_PROVIDER_CONFIG);
      const { turnId } = await client.call('thread.send', { actionId: 'broken-skill', botId: writer.id, threadId: mainThreadId(writer.id), text: 'Try to review' });
      const k8 = input.mock.contexts.at(-1);
      if (!(k8 instanceof BotCollaboration)) throw new Error('The user send did not reach K8');
      await vi.waitFor(async () => {
        await k8.drain();
        expect(k8.snapshot().turns[turnId]?.conclusion).toBe('declined');
        expect(k8.core.intent(turnId)).toBeUndefined();
      }, { timeout: 10_000 });
      const declinedView = await client.call('board.view', { botId: writer.id, threadId: null });
      expect(declinedView.thread?.thread).toMatchObject({
        status: 'needs_you',
        reason: { kind: 'blocked', code: expect.any(String) },
      });
      expect(runtime.starts).toEqual([]);
    } finally { await close(); }
  });

  it('stops on a damaged skills file and preserves its bytes', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = options(), file = skillsFile(config.hostStorageRoot);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{');
    await expect(composeHost(config)).rejects.toMatchObject({
      name: 'HostStoppedError', message: 'The saved Skills library is damaged.', cause: expect.any(SkillsDamagedError),
    });
    expect(await stoppedState(config)).toMatchObject({ state: 'stopped', reason: 'The saved Skills library is damaged.', storeRefused: false });
    expect(await readFile(file, 'utf8')).toBe('{');
    await expect(stat(config.storeDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('stops with the missing paths when the SDK asset root lacks its files', async () => {
    await makeRoot();
    const config = { ...options(), sdkHosting: { assetRoot: root, helperHost: { mode: 'self-executable' as const } } };
    await expect(composeHost(config)).rejects.toMatchObject({ name: 'HostStoppedError', message: expect.stringMatching(/^SDK hosting assets missing under /) });
  });

  it('holds a wake that is due before the consumers bind, and delivers it once they do', async () => {
    const late = lateServerConsumers();
    const server = createByokServer({ productId: 'byok-desktop-test', storage: { kind: 'memory' }, wake: late.wake, agentMessage: late.agentMessage });
    await server.wakes.schedule({ dedupKey: 'due', availableAt: Date.now() });
    await vi.waitFor(async () => expect((await server.wakes.pending())[0]?.state).toBe('delivering'));
    const consume = vi.fn(async () => {});
    late.bind({ consume, consumeMessage: async () => { throw new Error('no message expected'); } });
    await vi.waitFor(async () => expect(await server.wakes.pending()).toEqual([]));
    expect(consume).toHaveBeenCalledWith(expect.objectContaining({ dedupKey: 'due', delivery: 1 }), expect.any(AbortSignal));
    await server.close();
  });

  it('merges K8 offer options with effectsMcpToolRules in lateOfferOptions and refuses calls before binding', () => {
    const rules = Object.freeze([...effectsMcpToolRules()]);
    const offerOptions = lateOfferOptions(() => rules);
    expect(() => offerOptions.resolve({ taskId: 't1', agentRef: { agentId: 'writer', profileRevision: '1' } }))
      .toThrow('Offer options resolver is not bound yet');
    offerOptions.bind(({ agentRef }) => agentRef.agentId === 'writer'
      ? { resourceFolders: [{ path: '/tmp/notes', access: 'read' as const }] }
      : undefined);
    expect(offerOptions.resolve({ taskId: 't1', agentRef: { agentId: 'writer', profileRevision: '1' } })).toEqual({
      resourceFolders: [{ path: '/tmp/notes', access: 'read' }],
      mcpToolRules: rules,
    });
    expect(offerOptions.resolve({ taskId: 't2', agentRef: { agentId: 'other', profileRevision: '1' } })).toEqual({
      mcpToolRules: rules,
    });
  });

  it('refuses an old keys store before any store opens', async () => {
    await makeRoot();
    await mkdir(path.dirname(keysDb()), { recursive: true });
    await createKeysStore041(keysDb());
    const before = await readFile(keysDb());
    await expect(precheckHostStores({
      storeDir: path.join(root, 'store'),
      serverDb: path.join(root, 'home', 'host', 'server.sqlite'),
      keysDb: keysDb(),
      hostStoreDb: path.join(root, 'home', 'host', 'store.sqlite'),
      k8LedgerDb: path.join(root, 'home', 'host', 'k8.sqlite'),
      k8LedgerTenant: personalHostLedgerTenant('byok-desktop-test'),
    })).rejects.toMatchObject({ store: { verdict: 'new-path-repair', code: 'PROVIDER_STORE_SCHEMA_STALE' } });
    expect(await readFile(keysDb())).toEqual(before);
  });

  it('prechecks the Host store across absent, accepted, older, newer WAL, invalid and corrupt files without changing them (#2761)', async () => {
    await makeRoot();
    const dir = path.join(root, 'inspect');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'store.sqlite');

    expect(inspectHostStore(file)).toMatchObject({ store: 'host-store', verdict: 'absent' });

    await writeFile(file, '');
    expect(inspectHostStore(file)).toMatchObject({ store: 'host-store', verdict: 'accepted' });

    HostStore.open(file).close();
    expect(inspectHostStore(file)).toMatchObject({ store: 'host-store', verdict: 'accepted' });

    const downgrade = new DatabaseSync(file);
    downgrade.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 6 WHERE key = 'schema';`);
    downgrade.close();
    const olderBefore = await hostFiles(dir);
    expect(inspectHostStore(file)).toMatchObject({
      store: 'host-store', verdict: 'new-path-repair', code: 'host_store_schema_unsupported',
      reason: expect.stringMatching(/schema 6; this Host reads schema 20\. Start fresh/),
    });
    expect(await hostFiles(dir)).toEqual(olderBefore);

    const v13 = new DatabaseSync(file);
    v13.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 13 WHERE key = 'schema';`);
    v13.close();
    expect(inspectHostStore(file)).toMatchObject({
      store: 'host-store', verdict: 'new-path-repair', code: 'host_store_schema_unsupported',
      reason: expect.stringMatching(/schema 13; this Host reads schema 20\. Start fresh/),
    });

    const v15 = new DatabaseSync(file);
    v15.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 15 WHERE key = 'schema';`);
    v15.close();
    expect(inspectHostStore(file)).toMatchObject({
      store: 'host-store', verdict: 'new-path-repair', code: 'host_store_schema_unsupported',
      reason: expect.stringMatching(/schema 15; this Host reads schema 20\. Start fresh/),
    });

    // Pre-release schema 16 stores (main base a5f1d593: google_account + drive_saves, no artifact_saves/pages)
    // must be refused at open time with new-path-repair instead of failing on the first query.
    const v16File = path.join(dir, 'v16-prerelease.sqlite');
    const v16 = new DatabaseSync(v16File);
    v16.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
      INSERT INTO meta (key, value) VALUES ('schema', 16), ('team_revision', 0);
      CREATE TABLE google_account (id INTEGER PRIMARY KEY CHECK (id = 1), subject TEXT NOT NULL, email TEXT NOT NULL, scopes TEXT NOT NULL, locale TEXT NOT NULL, expired INTEGER NOT NULL DEFAULT 0) STRICT;
      CREATE TABLE drive_saves (bot_id TEXT NOT NULL, artifact_key TEXT NOT NULL, kind TEXT NOT NULL, drive_id TEXT NOT NULL, url TEXT NOT NULL, saved_at INTEGER NOT NULL, PRIMARY KEY (bot_id, artifact_key, kind)) STRICT;
    `);
    v16.close();
    const v16Before = await readFile(v16File);
    expect(inspectHostStore(v16File)).toMatchObject({
      store: 'host-store', verdict: 'new-path-repair', code: 'host_store_schema_unsupported',
      reason: expect.stringMatching(/schema 16; this Host reads schema 20\. Start fresh/),
    });
    expect(() => HostStore.open(v16File)).toThrow(/schema 16; this Host reads schema 20\. Start fresh/);
    expect(await readFile(v16File)).toEqual(v16Before);

    const v18 = new DatabaseSync(file);
    v18.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 18 WHERE key = 'schema';`);
    v18.close();
    const v18Before = await readFile(file);
    expect(inspectHostStore(file)).toMatchObject({
      store: 'host-store', verdict: 'new-path-repair', code: 'host_store_schema_unsupported',
      reason: expect.stringMatching(/schema 18; this Host reads schema 20\. Start fresh/),
    });
    expect(() => HostStore.open(file)).toThrow(/schema 18; this Host reads schema 20\. Start fresh/);
    expect(await readFile(file)).toEqual(v18Before);

    const v19 = new DatabaseSync(file);
    v19.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 19 WHERE key = 'schema';`);
    v19.close();
    const v19Before = await readFile(file);
    expect(inspectHostStore(file)).toMatchObject({
      store: 'host-store', verdict: 'new-path-repair', code: 'host_store_schema_unsupported',
      reason: expect.stringMatching(/schema 19; this Host reads schema 20\. Start fresh/),
    });
    expect(() => HostStore.open(file)).toThrow(/schema 19; this Host reads schema 20\. Start fresh/);
    expect(await readFile(file)).toEqual(v19Before);

    const walDir = path.join(root, 'inspect-wal');
    await mkdir(walDir, { recursive: true });
    const walFile = path.join(walDir, 'store.sqlite');
    HostStore.open(walFile).close();
    execFileSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA wal_autocheckpoint = 0; BEGIN IMMEDIATE; UPDATE meta SET value = 21 WHERE key = 'schema'; COMMIT;");
      process.exit(0);
    `, walFile]);
    expect(readSqliteFileUnchanged(walFile, db => db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value)).toBe(20);
    const walBefore = await hostFiles(walDir);
    expect(inspectHostStore(walFile)).toMatchObject({
      store: 'host-store', verdict: 'rejected', code: 'host_store_schema_unsupported',
      reason: expect.stringMatching(/schema 21; this Host reads schema 20/),
    });
    expect(await hostFiles(walDir)).toEqual(walBefore);

    // Heterogeneous schema 20 (e.g. #3172 with deliveries table) is refused unchanged as host_store_schema_invalid.
    const hetero = path.join(dir, 'hetero-20.sqlite');
    HostStore.open(hetero).close();
    const hDb = new DatabaseSync(hetero);
    hDb.exec(`PRAGMA journal_mode = DELETE; DROP TABLE routine_grants; CREATE TABLE deliveries (id TEXT PRIMARY KEY) STRICT;`);
    hDb.close();
    const heteroBefore = await readFile(hetero);
    expect(inspectHostStore(hetero)).toMatchObject({ store: 'host-store', verdict: 'rejected', code: 'host_store_schema_invalid' });
    expect(() => HostStore.open(hetero)).toThrow(/incompatible structure/);
    expect(await readFile(hetero)).toEqual(heteroBefore);

    const noMeta = path.join(dir, 'no-meta.sqlite');
    const rawNoMeta = new DatabaseSync(noMeta);
    rawNoMeta.exec('CREATE TABLE other (v TEXT)');
    rawNoMeta.close();
    expect(inspectHostStore(noMeta)).toMatchObject({ store: 'host-store', verdict: 'rejected', code: 'host_store_schema_invalid' });

    const corrupt = path.join(dir, 'corrupt.sqlite');
    await writeFile(corrupt, 'not a database');
    expect(inspectHostStore(corrupt)).toMatchObject({ store: 'host-store', verdict: 'rejected' });
    expect(await readFile(corrupt, 'utf8')).toBe('not a database');

    const asDir = path.join(dir, 'dir.sqlite');
    await mkdir(asDir);
    expect(inspectHostStore(asDir)).toMatchObject({ store: 'host-store', verdict: 'rejected' });
  });

  it('stops with storeRefused on an old Host store before any store opens, leaving files unchanged, while unexpected errors still reject (#2761)', async () => {
    await makeRoot();
    const hostDir = path.join(root, 'home', 'host');
    const hostStoreDb = path.join(hostDir, 'store.sqlite');
    await mkdir(hostDir, { recursive: true });
    HostStore.open(hostStoreDb).close();
    const old = new DatabaseSync(hostStoreDb);
    old.exec(`PRAGMA journal_mode = DELETE; UPDATE meta SET value = 6 WHERE key = 'schema';`);
    old.close();
    const before = await hostFiles(hostDir);

    const stopped = await stoppedState(options());
    expect(stopped).toMatchObject({
      state: 'stopped', pid: process.pid, storeRefused: true,
      reason: expect.stringMatching(/^Store host-store at .* is new-path-repair \(host_store_schema_unsupported\): Host store .* has schema 6; this Host reads schema 20\. Start fresh/),
    });
    expect(await hostFiles(hostDir)).toEqual(before);
    await expect(stat(path.join(root, 'store'))).rejects.toMatchObject({ code: 'ENOENT' });

    // An unexpected non-refusal error (e.g. a non-directory parent blocking stat) still rejects so the supervisor restarts it.
    const blockedRoot = path.join(root, 'blocked');
    await mkdir(blockedRoot, { recursive: true });
    await writeFile(path.join(blockedRoot, 'host'), 'not a directory');
    const input = new PassThrough(), output = new PassThrough();
    const crashed = superviseHost({ ...options(), hostStorageRoot: blockedRoot }, { input, output });
    input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
    await expect(crashed).rejects.toThrow();
  });

  it('stops with storeRefused on an old K8 ledger even when the Host store is current, leaving files unchanged (#2761)', async () => {
    await makeRoot();
    const config = options();
    const hostDir = path.join(root, 'home', 'host');
    const hostStoreDb = path.join(hostDir, 'store.sqlite');
    const k8LedgerDb = path.join(hostDir, 'k8.sqlite');
    await mkdir(hostDir, { recursive: true });
    HostStore.open(hostStoreDb).close();
    new HostLedger(k8LedgerDb, personalHostLedgerTenant(config.productId), { ...botLedgerOptions, expectedFormats: { k8: 6 } }).close();
    const before = await hostFiles(hostDir);

    const installCloudflareCli = vi.fn();
    const stopped = await stoppedState({ ...config, installCloudflareCli });
    expect(installCloudflareCli).not.toHaveBeenCalled();
    expect(stopped).toMatchObject({
      state: 'stopped', pid: process.pid, storeRefused: true,
      reason: expect.stringMatching(/^Store bot-collaboration-ledger at .* is rejected \(host_store_format_unsupported\): This Host ledger holds k8 format 6; this build reads \d+/),
    });
    expect(await hostFiles(hostDir)).toEqual(before);
    await expect(stat(config.storeDir)).rejects.toMatchObject({ code: 'ENOENT' });

    // Tenant-scoped K8 ledger refusals use the same tenant the Host opens the ledger under.
    await rm(k8LedgerDb);
    const imported = new HostLedger(k8LedgerDb, personalHostLedgerTenant(config.productId), botLedgerOptions);
    try {
      imported.transaction(s => { s.application.collaboration = { switchImport: { digest: 'pending', devices: ['device'] } }; });
    } finally {
      imported.close();
    }
    const beforeImport = await hostFiles(hostDir);
    expect(await stoppedState(config)).toMatchObject({
      state: 'stopped', pid: process.pid, storeRefused: true,
      reason: expect.stringMatching(/^Store bot-collaboration-ledger at .* is rejected \(switch_imported\): /),
    });
    expect(await hostFiles(hostDir)).toEqual(beforeImport);
    await expect(stat(config.storeDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('stops with the refused store and its reason, migrating and opening nothing', async () => {
    await makeRoot();
    const serverDb = path.join(root, 'home', 'host', 'server.sqlite');
    await mkdir(path.dirname(serverDb), { recursive: true });
    await writeFile(serverDb, 'not a database');
    // A Host that ran before: it kept its loopback port beside the stores.
    await writeFile(path.join(root, 'home', 'host', 'loopback-port'), '45678');
    await createKeysStore041(keysDb());
    const input = new PassThrough();
    const output = new PassThrough();
    const states: HostState[] = [];
    const stopped = new Promise<void>(resolve => createInterface({ input: output }).on('line', line => {
      const message = JSON.parse(line) as { event?: string; state: HostState };
      if (message.event !== 'state') return;
      states.push(message.state);
      if (message.state.state === 'stopped') resolve();
    }));
    const downloads = path.join(root, 'Downloads');
    await mkdir(downloads);
    const host = superviseHost({ ...options(), reportsDir: downloads }, { input, output });

    input.write(encodeMessage({ id: 1, method: 'hello', params: { bridgeVersion: BRIDGE_VERSION } }));
    await stopped;
    expect(states.at(-1)).toMatchObject({ state: 'stopped', storeRefused: true, reason: expect.stringMatching(/^Store server-sqlite at .* is rejected/) });
    expect((await inspectProviderProfileStore(keysDb())).verdict).toBe('new-path-repair');
    await expect(stat(path.join(root, 'store'))).rejects.toMatchObject({ code: 'ENOENT' });

    // The stopped Host still writes the SDK support bundle.
    const lines = createInterface({ input: output });
    const exported = once(lines, 'line');
    input.write(encodeMessage({ id: 2, method: 'settings.exportDiagnostics' }));
    const bundle = JSON.parse((await exported)[0] as string) as { id: number; result: { path: string; inReports: boolean } };
    expect(bundle.id).toBe(2);
    // The problem report lands in the reports folder (the user's Downloads), with the stop reason in it.
    expect(bundle.result.inReports).toBe(true);
    expect(path.dirname(bundle.result.path)).toBe(downloads);
    const report = JSON.parse(await readFile(bundle.result.path, 'utf8')) as { host: { state: string; reason: string; storeRefused: boolean }; supportBundle: unknown };
    expect(report.host).toMatchObject({ state: 'stopped', storeRefused: true, reason: expect.stringMatching(/^Store server-sqlite at /) });
    expect(report.supportBundle).toBeTypeOf('object');
    // Written in a hardened private folder and linked into place: only the report is left in Downloads.
    expect(await readdir(downloads)).toEqual([path.basename(bundle.result.path)]);

    const reply = once(lines, 'line');
    input.write(encodeMessage({ id: 3, method: 'shutdown' }));
    expect(JSON.parse((await reply)[0] as string)).toEqual({ id: 3, result: null });
    await host;
  });

  it('upgrades 0.52 with one explicit Start fresh and retains the old snapshot, ledger and permissions (#3163)', { timeout: 120_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = options();
    const layout = { storeDir: config.storeDir, scratchRoot: { path: path.join(config.storeDir, 'tmp') }, hostStorageRoot: config.hostStorageRoot };
    const host = path.join(layout.hostStorageRoot, 'host');
    const file = path.join(host, 'store.sqlite');
    await mkdir(host, { recursive: true });
    await mkdir(layout.storeDir);
    const old = new DatabaseSync(file);
    try {
      old.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
        INSERT INTO meta VALUES ('schema', 15);
        CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, announcement TEXT NOT NULL DEFAULT '',
          archived INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL) STRICT;
        INSERT INTO rooms (id, name, created) VALUES ('r1', 'research', 1)`);
    } finally { old.close(); }
    const permissions = JSON.stringify({ schemaVersion: 2, revision: 4, tools: { 'agent-browser/click': 'deny' } });
    await writeFile(path.join(host, 'permissions.json'), permissions);
    new HostLedger(path.join(host, 'k8.sqlite'), personalHostLedgerTenant(config.productId), { ...botLedgerOptions, expectedFormats: { k8: 10 } }).close();
    const original = await hostFiles(host);
    expect(await stoppedState(config)).toMatchObject({
      state: 'stopped', storeRefused: true, reason: expect.stringMatching(/schema 15;.*Start fresh.*snapshot/),
    });
    expect(await hostFiles(host)).toEqual(original);

    await snapshotStores(layout, '0.52.0');
    await startFresh({ layout, stamp: 'upgrade', productId: config.productId, deviceCredentials: config.deviceCredentials! });
    const restarted = await composeHost(config);
    try {
      expect(restarted.daemon.status().lifecycle.phase).toBe('running');
    } finally { await restarted.close(); }
    expect(readSqliteFileUnchanged(file, db => db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value)).toBe(20);
    const aside = `${host}.aside-upgrade`;
    const retained = path.join(aside, 'snapshots', '0.52.0', 'host');
    for (const dir of [aside, retained]) {
      for (const { name, sha256 } of original) {
        expect(createHash('sha256').update(await readFile(path.join(dir, name))).digest('hex')).toBe(sha256);
      }
    }
    expect(readSqliteFileUnchanged(path.join(retained, 'store.sqlite'), db => db.prepare('SELECT name FROM rooms').get()?.name)).toBe('research');
  });

  it('starts fresh: moves the stores aside, clears the enrollment last, and moves everything back when the clear is refused', { timeout: 120_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = options();
    const backend = config.deviceCredentials as InMemoryDeviceCredentialBackend;
    const first = await composeHost(config);
    const firstDevice = first.daemon.status().deviceId;
    await first.close();
    const layout = { storeDir: config.storeDir, scratchRoot: { path: path.join(config.storeDir, 'tmp') }, hostStorageRoot: config.hostStorageRoot };
    const fresh = (stamp: string, deviceCredentials: DeviceCredentialBackend) => startFresh({ layout, productId: config.productId, stamp, deviceCredentials });

    const lockedKeychain = new Proxy(backend, {
      get: (target, key) => (key === 'clear' ? async () => { throw new Error('keychain locked'); }
        : (Reflect.get(target, key) as (...args: unknown[]) => unknown).bind(target)),
    });
    await expect(fresh('a', lockedKeychain)).rejects.toMatchObject({ code: 'clear_failed' });
    expect((await readdir(root)).sort()).toEqual(['home', 'store']);
    expect((await readdir(config.hostStorageRoot)).filter(name => name.includes('.aside-'))).toEqual([]);
    expect(await backend.read()).toBeDefined();

    const moved = await fresh('b', backend);
    expect(moved.map(move => path.relative(root, move.to)).sort()).toContain('store.aside-b');
    expect(moved.map(move => path.relative(root, move.to))).toContain(path.join('home', 'host.aside-b'));
    expect(await backend.read()).toBeUndefined();
    await expect(stat(config.storeDir)).rejects.toMatchObject({ code: 'ENOENT' });

    const second = await composeHost(config);
    expect(second.daemon.status().deviceId).not.toBe(firstDevice);
    await second.close();
  });

  it('starts fresh without an SDK store: the Host stores move aside and nothing is cleared', async () => {
    await makeRoot();
    await mkdir(path.join(root, 'home', 'host'), { recursive: true });
    await writeFile(path.join(root, 'home', 'host', 'settings.json'), '{}');
    const layout = { storeDir: path.join(root, 'store'), scratchRoot: { path: path.join(root, 'store', 'tmp') }, hostStorageRoot: path.join(root, 'home') };
    const attach = vi.fn();
    const productAccount = pairedAccount(attach);
    const moved = await startFresh({ layout, productId: 'byok-desktop-test', stamp: 'c',
      deviceCredentials: new InMemoryDeviceCredentialBackend(), productAccount });
    expect(moved.map(move => path.relative(root, move.to))).toEqual([path.join('home', 'host.aside-c')]);
    expect(productAccount.unpair).toHaveBeenCalledOnce();
    expect(attach).not.toHaveBeenCalled();
  });

  it('runs the Host again after Start fresh resolves a store_not_bound refusal (#2917)', { timeout: 120_000 }, async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = options();
    const backend = config.deviceCredentials as InMemoryDeviceCredentialBackend;
    const first = await composeHost(config);
    const firstDevice = first.daemon.status().deviceId;
    await first.close();
    const aside = `${config.storeDir}.aside-old`;
    const projection = await readFile(path.join(config.storeDir, 'device.json'));
    await rename(config.storeDir, aside);
    await mkdir(config.storeDir);

    expect(await stoppedState(config)).toEqual({
      state: 'stopped', pid: process.pid, reason: 'Pairing with the embedded server refused: store_not_bound',
      storeRefused: true, storeNotBound: true,
    });
    expect((await backend.read())?.deviceId).toBe(firstDevice);

    const layout = { storeDir: config.storeDir, scratchRoot: { path: path.join(config.storeDir, 'tmp') }, hostStorageRoot: config.hostStorageRoot };
    const lines: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, callback?: unknown) => {
      lines.push(String(chunk));
      if (typeof callback === 'function') callback();
      return true;
    }) as typeof process.stdout.write);
    try {
      expect(await runStartFreshCommand([START_FRESH_COMMAND, '2026-12-08T00-00-00.000Z', '--replace-other-store'], {
        layout, productId: config.productId, deviceCredentials: backend,
      })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: true });
    } finally {
      stdout.mockRestore();
    }
    expect(await backend.read()).toBeUndefined();

    const second = await composeHost(config);
    try {
      expect(second.daemon.status().lifecycle.phase).toBe('running');
      expect(second.daemon.status().deviceId).not.toBe(firstDevice);
      expect(await readFile(path.join(aside, 'device.json'))).toEqual(projection);
    } finally {
      await second.close();
    }
  });

  it('runs S1 snapshot, snapshot-status, and restore commands via receipts and rejects path traversal', async () => {
    await makeRoot();
    await mkdir(path.join(root, 'store'), { recursive: true });
    await mkdir(path.join(root, 'home', 'host'), { recursive: true });
    await writeFile(path.join(root, 'store', 'device.json'), 'v1-store');
    await writeFile(path.join(root, 'home', 'host', 'settings.json'), 'v1-host');
    const layout = { storeDir: path.join(root, 'store'), scratchRoot: { path: path.join(root, 'store', 'tmp') }, hostStorageRoot: path.join(root, 'home') };

    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, cb?: unknown) => {
      lines.push(String(chunk).trim());
      if (typeof cb === 'function') (cb as () => void)();
      return true;
    }) as typeof process.stdout.write);

    try {
      expect(await runSnapshotStatusCommand([SNAPSHOT_STATUS_COMMAND, '1.0.0'], { layout })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toEqual({ ok: true, snapshot: null, aside: [] });

      expect(await runSnapshotCommand([SNAPSHOT_COMMAND, '1.0.0'], { layout })).toBe(0);
      const snapReceipt = JSON.parse(lines.at(-1)!) as { ok: true; target: string };
      expect(snapReceipt.ok).toBe(true);

      expect(await runSnapshotStatusCommand([SNAPSHOT_STATUS_COMMAND, '1.0.0'], { layout })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toEqual({ ok: true, snapshot: { version: '1.0.0', target: snapReceipt.target, at: expect.any(String) }, aside: [] });

      await writeFile(path.join(root, 'store', 'device.json'), 'v2-store');
      expect(await runRestoreCommand([RESTORE_COMMAND, '1.0.0', '2026-01-01T00-00-01.000Z'], { layout })).toBe(0);
      const restoreReceipt = JSON.parse(lines.at(-1)!) as { ok: true; asidePath: string };
      expect(restoreReceipt.ok).toBe(true);
      expect(await readFile(path.join(root, 'store', 'device.json'), 'utf8')).toBe('v1-store');
      // The stores the restore moved aside are listed under its stamp's time (#2704).
      expect(await runSnapshotStatusCommand([SNAPSHOT_STATUS_COMMAND, '1.0.0'], { layout })).toBe(0);
      expect(JSON.parse(lines.at(-1)!).aside).toEqual([{
        at: '2026-01-01T00:00:01.000Z', paths: [path.join(root, 'home', 'host.aside-2026-01-01T00-00-01.000Z'), path.join(root, 'store.aside-2026-01-01T00-00-01.000Z')],
      }]);

      expect(await runRestoreCommand([RESTORE_COMMAND, 'missing-ver', '2026-01-01T00-00-02.000Z'], { layout })).toBe(1);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, code: 'restore_failed', movedBack: true });

      await expect(runSnapshotCommand([SNAPSHOT_COMMAND, '../escape'], { layout })).rejects.toThrow('single-segment version');
      await expect(runRestoreCommand([RESTORE_COMMAND, '1.0.0', '../bad'], { layout })).rejects.toThrow('single-segment aside stamp');
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses S1 write commands with PROVIDER_CONFIGURATION_BUSY while a custody configuration lock is held (P1-6)', async () => {
    await makeRoot();
    await mkdir(path.join(root, 'store'), { recursive: true });
    await mkdir(path.join(root, 'home', 'host'), { recursive: true });
    await writeFile(path.join(root, 'store', 'device.json'), 'v1-store');
    await writeFile(path.join(root, 'home', 'host', 'settings.json'), 'v1-host');
    const layout = { storeDir: path.join(root, 'store'), scratchRoot: { path: path.join(root, 'store', 'tmp') }, hostStorageRoot: path.join(root, 'home') };
    const profileStore = new SqliteProviderProfileStore({ path: keysDb() });
    await profileStore.close();

    // First write an uncontended snapshot so restore also exercises its guard without missing-snapshot failure.
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, cb?: unknown) => {
      lines.push(String(chunk).trim());
      if (typeof cb === 'function') (cb as () => void)();
      return true;
    }) as typeof process.stdout.write);

    const lockStore = new SqliteProviderProfileStore({ path: keysDb(), configurationLockWaitMs: 0 });
    let lock: Awaited<ReturnType<SqliteProviderProfileStore['acquireConfigurationLock']>> | undefined;
    try {
      expect(await runSnapshotCommand([SNAPSHOT_COMMAND, '1.0.0'], { layout })).toBe(0);
      lock = await lockStore.acquireConfigurationLock();

      expect(await runSnapshotCommand([SNAPSHOT_COMMAND, '2.0.0'], { layout })).toBe(1);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, code: 'PROVIDER_CONFIGURATION_BUSY' });

      expect(await runRestoreCommand([RESTORE_COMMAND, '1.0.0', '2026-01-01T00-00-03.000Z'], { layout })).toBe(1);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, code: 'PROVIDER_CONFIGURATION_BUSY', movedBack: true });

      expect(await runStartFreshCommand([START_FRESH_COMMAND, '2026-01-01T00-00-04.000Z'], { layout, productId: 'byok-desktop-test' })).toBe(1);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: false, code: 'PROVIDER_CONFIGURATION_BUSY', movedBack: true });

      expect(await readFile(path.join(root, 'store', 'device.json'), 'utf8')).toBe('v1-store');

      await lock.release();
      lock = undefined;
      expect(await runSnapshotCommand([SNAPSHOT_COMMAND, '2.0.0'], { layout })).toBe(0);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject({ ok: true });
    } finally {
      if (lock) await lock.release();
      await lockStore.close();
      spy.mockRestore();
    }
  });

  it('resolves explicit nativeAssetRoot on win32 independent of helperHost.entry and fails closed when invalid', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'byok-host-koffi-'));
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown, cb?: unknown) => {
      if (typeof cb === 'function') (cb as () => void)();
      return true;
    }) as typeof process.stdout.write);
    try {
      vi.stubGlobal('process', { ...process, platform: 'win32', arch: 'x64' });
      const { platformSecretStore } = await import('./keys/secret-store.ts');
      const { isKeysCommand, runKeysCommand } = await import('./keys/commands.ts');
      const { CUSTODY_COMMAND } = await import('../custody/protocol.ts');
      const { PI_LAUNCHER_COMMAND } = await import('./keys/launcher.ts');

      expect(isKeysCommand(CUSTODY_COMMAND)).toBe(true);
      expect(isKeysCommand(PI_LAUNCHER_COMMAND)).toBe(true);
      expect(isKeysCommand('host')).toBe(false);
      expect(isKeysCommand(undefined)).toBe(false);

      const missingRoot = path.join(tmpRoot, 'missing-native-assets');
      expect(() => platformSecretStore({ secretServicePrefix: undefined, nativeAssetRoot: missingRoot })).toThrow();
      expect(await runKeysCommand([CUSTODY_COMMAND], tmpRoot, { secretServicePrefix: undefined, nativeAssetRoot: missingRoot })).toBe(1);

      const assetRoot = path.join(tmpRoot, 'host-assets-without-pi');
      await mkdir(path.join(assetRoot, 'native'), { recursive: true });
      const { keysNativeAssetRoot } = await import('./launch.ts');
      expect(keysNativeAssetRoot(assetRoot, 'darwin')).toBeUndefined();
      expect(keysNativeAssetRoot(assetRoot, 'linux')).toBeUndefined();
      const explicitRoot = keysNativeAssetRoot(assetRoot, 'win32')!;
      expect(explicitRoot).toBe(path.join(assetRoot, 'native'));
      const fakeKoffi = { load: vi.fn(), pointer: vi.fn() };
      const loadSdkKoffiAsset = vi.fn(() => fakeKoffi);
      const capturedKoffi: unknown[] = [];
      const runCustodyCommand = vi.fn(async (_keysDb: string, createStore: () => unknown) => {
        createStore();
        return 0;
      });
      vi.resetModules();
      vi.doMock('@byok-sdk/client/packaging', async () => {
        const actual = await vi.importActual<typeof import('@byok-sdk/client/packaging')>('@byok-sdk/client/packaging');
        return { ...actual, loadSdkKoffiAsset };
      });
      vi.doMock('@byok-sdk/keys', async () => {
        const actual = await vi.importActual<typeof import('@byok-sdk/keys')>('@byok-sdk/keys');
        return {
          ...actual,
          WindowsCredentialManagerSecretStore: class extends actual.WindowsCredentialManagerSecretStore {
            constructor(opts?: ConstructorParameters<typeof actual.WindowsCredentialManagerSecretStore>[0]) {
              super(opts);
              capturedKoffi.push(opts?.koffi);
            }
          },
        };
      });
      vi.doMock('../custody/child.ts', () => ({ runCustodyCommand }));

      const { platformSecretStore: mockedPlatformSecretStore } = await import('./keys/secret-store.ts');
      const { runKeysCommand: mockedRunKeysCommand } = await import('./keys/commands.ts');

      mockedPlatformSecretStore({ secretServicePrefix: undefined, nativeAssetRoot: explicitRoot });
      expect(loadSdkKoffiAsset).toHaveBeenCalledWith(explicitRoot);
      expect(await mockedRunKeysCommand([CUSTODY_COMMAND], tmpRoot, { secretServicePrefix: undefined, nativeAssetRoot: explicitRoot })).toBe(0);
      expect(loadSdkKoffiAsset).toHaveBeenCalledTimes(2);
      expect(loadSdkKoffiAsset).toHaveBeenLastCalledWith(explicitRoot);
      expect(capturedKoffi).toEqual([fakeKoffi, fakeKoffi]);
      expect(runCustodyCommand).toHaveBeenCalledTimes(1);
    } finally {
      stdoutSpy.mockRestore();
      vi.doUnmock('@byok-sdk/client/packaging');
      vi.doUnmock('@byok-sdk/keys');
      vi.doUnmock('../custody/child.ts');
      vi.resetModules();
      vi.unstubAllGlobals();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('wires the CI-only macOS keychain option across secret-store, launcher, compose, and recovery without colliding with injected backends', async () => {
    await makeRoot();
    const ciKeychain = '/private/tmp/byok-ci.keychain-db';
    try {
      const { CI_MACOS_KEYCHAIN_PATH_ENV, ciMacosKeychainPath } = await import('./keys/secret-store.ts');

      expect(ciMacosKeychainPath({}, 'darwin')).toBeUndefined();
      expect(ciMacosKeychainPath({ CI: 'true', [CI_MACOS_KEYCHAIN_PATH_ENV]: '' }, 'darwin')).toBeUndefined();
      expect(ciMacosKeychainPath({ CI: 'true', [CI_MACOS_KEYCHAIN_PATH_ENV]: ciKeychain }, 'linux')).toBeUndefined();
      expect(ciMacosKeychainPath({ CI: 'true', [CI_MACOS_KEYCHAIN_PATH_ENV]: ciKeychain }, 'win32')).toBeUndefined();
      expect(ciMacosKeychainPath({ CI: 'true', [CI_MACOS_KEYCHAIN_PATH_ENV]: ciKeychain }, 'darwin')).toBe(ciKeychain);
      expect(() => ciMacosKeychainPath({ [CI_MACOS_KEYCHAIN_PATH_ENV]: ciKeychain }, 'darwin')).toThrow(/CI=true/);
      expect(() => ciMacosKeychainPath({ CI: 'true', [CI_MACOS_KEYCHAIN_PATH_ENV]: 'relative.keychain-db' }, 'darwin')).toThrow(/absolute single-line/);
      expect(() => ciMacosKeychainPath({ CI: 'true', [CI_MACOS_KEYCHAIN_PATH_ENV]: '/tmp/a\nkeychain' }, 'darwin')).toThrow(/absolute single-line/);

      vi.stubGlobal('process', {
        ...process,
        platform: 'darwin',
        env: { ...process.env, CI: 'true', [CI_MACOS_KEYCHAIN_PATH_ENV]: ciKeychain },
      });

      const capturedKeychains: Array<string | undefined> = [];
      const clearCalls: Array<{ options: unknown; overrides: unknown }> = [];
      vi.resetModules();
      vi.doMock('@byok-sdk/keys', async () => {
        const actual = await vi.importActual<typeof import('@byok-sdk/keys')>('@byok-sdk/keys');
        return {
          ...actual,
          MacOsKeychainSecretStore: class extends actual.MacOsKeychainSecretStore {
            constructor(opts?: ConstructorParameters<typeof actual.MacOsKeychainSecretStore>[0]) {
              super(opts);
              capturedKeychains.push(opts?.keychainPath);
            }
          },
        };
      });
      vi.doMock('@byok-sdk/client', async () => {
        const actual = await vi.importActual<typeof import('@byok-sdk/client')>('@byok-sdk/client');
        return {
          ...actual,
          clearDeviceEnrollment: vi.fn(async (opts: unknown, overrides?: unknown) => {
            clearCalls.push({ options: opts, overrides });
          }),
        };
      });

      const { platformSecretStore: mockedSecretStore } = await import('./keys/secret-store.ts');
      const { piByokLauncher: mockedLauncher } = await import('./keys/launcher.ts');
      const { stoppedDaemonConfig: mockedStoppedConfig } = await import('./compose.ts');
      const { startFresh: mockedStartFresh } = await import('./recovery.ts');

      mockedSecretStore({ secretServicePrefix: undefined });
      mockedSecretStore({ secretServicePrefix: undefined, macosKeychainPath: '/private/tmp/explicit.keychain-db' });
      expect(capturedKeychains).toEqual([ciKeychain, '/private/tmp/explicit.keychain-db']);

      const helperHost = { mode: 'self-executable', executable: process.execPath, entry: '/tmp/host.cjs' } as const;
      expect(mockedLauncher(helperHost, root, { secretServicePrefix: undefined }).macosKeychainPath).toBe(ciKeychain);
      expect(mockedLauncher(helperHost, root, { secretServicePrefix: undefined }).secretServicePrefix).toBeUndefined();
      expect(mockedLauncher(helperHost, root, { secretServicePrefix: 'com.byok.keys.profile.staging' }).secretServicePrefix)
        .toBe('com.byok.keys.profile.staging');
      expect(mockedLauncher(helperHost, root, { secretServicePrefix: undefined, macosKeychainPath: '/private/tmp/explicit.keychain-db' }).macosKeychainPath)
        .toBe('/private/tmp/explicit.keychain-db');

      const hostStorageRoot = path.join(root, 'home');
      const storeDir = path.join(root, 'store');
      await mkdir(path.join(hostStorageRoot, 'host'), { recursive: true });
      await writeFile(path.join(hostStorageRoot, 'host', 'loopback-port'), '45678\n');
      const baseStopped = {
        productId: 'byok-desktop-test',
        productName: 'BYOK Desktop Test',
        releaseVersion: '0.0.1',
        storeDir,
        hostStorageRoot,
        effectsRunner: { command: process.execPath, args: ['-e', '0'] },
        effectsToolsFetch: offlineFetch,
      };
      expect((await mockedStoppedConfig(baseStopped)).deviceCredentials).toEqual({ macosKeychainPath: ciKeychain });
      expect((await mockedStoppedConfig({ ...baseStopped, deviceCredentials: new InMemoryDeviceCredentialBackend() })).deviceCredentials)
        .toBeUndefined();

      await mkdir(storeDir, { recursive: true });
      const layout = { storeDir, scratchRoot: { path: path.join(storeDir, 'tmp') }, hostStorageRoot };
      await mockedStartFresh({ layout, productId: 'byok-desktop-test', stamp: 'ci-a' });
      expect(clearCalls).toHaveLength(1);
      expect(clearCalls[0]?.options).toMatchObject({ deviceCredentials: { macosKeychainPath: ciKeychain } });

      await mkdir(storeDir, { recursive: true });
      const injected = new InMemoryDeviceCredentialBackend();
      await mockedStartFresh({ layout, productId: 'byok-desktop-test', stamp: 'ci-b', deviceCredentials: injected });
      expect(clearCalls).toHaveLength(2);
      expect((clearCalls[1]?.options as { deviceCredentials?: unknown }).deviceCredentials).toBeUndefined();
      expect(clearCalls[1]?.overrides).toMatchObject({ deviceCredentials: injected });
    } finally {
      vi.doUnmock('@byok-sdk/keys');
      vi.doUnmock('@byok-sdk/client');
      vi.resetModules();
      vi.unstubAllGlobals();
    }
  });
});


const inboundProvider: InboundMcpProvider = {
  serverInfo: { name: 'Read Tools', version: '1' },
  scopes: [{ id: 'read', label: 'Read', description: 'Read a fixture' }, { id: 'other', label: 'Other', description: 'Other fixture' }],
  tools: [
    { scope: 'read', definition: { name: 'read_fixture', inputSchema: { type: 'object' } },
      call: async () => ({ content: [{ type: 'text', text: 'fixture-response' }] }) },
    { scope: 'other', definition: { name: 'other_fixture', inputSchema: { type: 'object' } },
      call: async () => ({ content: [] }) },
  ],
};

describe('ADR-065 Host bridge', () => {
  it('reports no inbound MCP listener in the public Host', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const host = await composeHost(options());
    try {
      expect(await host.domains.handlers['connect.view'](undefined)).toEqual({ account: null, inboundMcp: null });
      expect(await readdir(path.join(root, 'home', 'host'))).not.toContain('inbound-mcp-port');
    } finally { await host.close(); }
  });

  it('returns a named key once and persists only its salted digest', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const config = { ...options(), connect: { inboundMcp: inboundProvider } };
    const host = await composeHost(config);
    let keyId: string, secretOnce: string;
    try {
      ({ key: { keyId }, secretOnce } = await host.domains.handlers['connect.mcpCreateKey']({ name: 'Reader', scopes: ['read'] }));
      const view = await host.domains.handlers['connect.view'](undefined);
      expect(view.inboundMcp?.keys).toMatchObject([{ keyId, name: 'Reader', scopes: ['read'] }]);
      expect(JSON.stringify(view).includes(secretOnce)).toBe(false);
      expect(Object.keys(view.inboundMcp!.keys[0]!)).toEqual(['keyId', 'name', 'createdAt', 'lastUsedAt', 'revokedAt', 'scopes']);
    } finally { await host.close(); }
    const db = new DatabaseSync(path.join(root, 'home', 'host', 'store.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('SELECT * FROM inbound_mcp_keys WHERE key_id = ?').get(keyId);
      expect(row).toBeDefined();
      const digest = createHash('sha256').update(JSON.stringify(['byok-inbound-mcp-key-v1', config.productId,
        keyId, row!.salt, secretOnce.split('.')[1]])).digest('hex');
      expect(row!.digest === digest).toBe(true);
      expect(JSON.stringify(row).includes(secretOnce.split('.')[1]!)).toBe(false);
    } finally { db.close(); }
  });

  it('authenticates HTTP and stdio through one listener, scopes tools, logs metadata and aborts a revoked call', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    let started!: () => void, aborted!: () => void;
    const active = new Promise<void>(resolve => { started = resolve; });
    const cancelled = new Promise<void>(resolve => { aborted = resolve; });
    const hold: InboundMcpProvider['tools'][number] = {
      scope: 'read', definition: { name: 'hold_fixture', inputSchema: { type: 'object' } },
      call: async (_ctx, _args, signal) => {
        started();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => { aborted(); resolve(); }, { once: true }));
        return { content: [] };
      },
    };
    const config = { ...options(), connect: { inboundMcp: { ...inboundProvider, tools: [...inboundProvider.tools, hold] } } };
    const host = await composeHost(config);
    const handlers = host.domains.handlers;
    const input = new PassThrough(), output = new PassThrough();
    const reader = createInterface({ input: output })[Symbol.asyncIterator]();
    let stdio: Promise<number> | undefined;
    try {
      const { key, secretOnce } = await handlers['connect.mcpCreateKey']({ name: 'Reader', scopes: ['read'] });
      const view = await handlers['connect.mcpSetEnabled']({ enabled: true });
      if ('ok' in view || !view.endpointUrl) throw new Error('Inbound MCP fixture did not bind');
      const endpoint = view.endpointUrl;
      expect(await handlers['connect.mcpTest'](undefined)).toMatchObject({ ok: true, endpointUrl: endpoint, toolCount: 3 });
      expect(await handlers['connect.mcpCallLog'](undefined)).toEqual([]);
      const send = (method: string, id: number, params?: object, session?: string, bearer = secretOnce) =>
        fetch(endpoint, inboundMcpPost(bearer, JSON.stringify({ jsonrpc: '2.0', id, method, params }), AbortSignal.timeout(4000), session));
      const init = await send('initialize', 1, { protocolVersion: '2025-11-25' });
      expect(init.status).toBe(200);
      await init.json();
      const session = init.headers.get('mcp-session-id') ?? undefined;
      const list = await send('tools/list', 2, undefined, session);
      expect(await list.json()).toMatchObject({ result: { tools: [
        { name: 'read_fixture' }, { name: 'hold_fixture' },
      ] } });
      const denied = await send('tools/call', 3, { name: 'other_fixture' }, session);
      expect(await denied.json()).toMatchObject({ result: { isError: true } });
      const call = await send('tools/call', 4, { name: 'read_fixture', arguments: { private: 'fixture-request' } }, session);
      expect(await call.json()).toMatchObject({ result: { content: [{ text: 'fixture-response' }] } });

      vi.stubEnv(INBOUND_MCP_KEY_ENV, secretOnce);
      try { stdio = runInboundMcpStdio(config.hostStorageRoot, [], { input, output }); }
      finally { vi.unstubAllEnvs(); }
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
      expect(JSON.parse(String((await reader.next()).value)).result.serverInfo.name).toBe('Read Tools');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }) + '\n');
      expect(JSON.parse(String((await reader.next()).value)).result.tools).toHaveLength(2);

      const awaiting = send('tools/call', 5, { name: 'hold_fixture' }, session);
      await Promise.race([active, awaiting.then(() => { throw new Error('Expected an active inbound tool call'); })]);
      await handlers['connect.mcpRevokeKey']({ keyId: key.keyId });
      await cancelled;
      expect((await awaiting).status).toBe(503);
      const rejected = await send('tools/list', 6, undefined, session);
      expect(rejected.status).toBe(401);
      expect(rejected.headers.get('www-authenticate')).toBe('Bearer realm="byok-inbound-mcp"');
      input.write(JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/list' }) + '\n');
      expect(JSON.parse(String((await reader.next()).value)).error.code).toBe(-32000);

      const log = await handlers['connect.mcpCallLog']({ limit: 100 });
      expect(log).toEqual(expect.arrayContaining([
        expect.objectContaining({ keyId: key.keyId, method: 'tools/call', toolName: 'read_fixture', outcome: 'ok' }),
        expect.objectContaining({ keyId: key.keyId, method: 'tools/call', toolName: 'other_fixture', outcome: 'forbidden' }),
        expect.objectContaining({ keyId: key.keyId, method: 'tools/list', transport: 'stdio', outcome: 'ok' }),
        expect.objectContaining({ keyId: null, keyName: null, method: 'other', outcome: 'unauthorized' }),
      ]));
      expect(Object.keys(log[0]!).sort()).toEqual(['at', 'durationMs', 'httpStatus', 'id', 'keyId', 'keyName', 'method',
        'outcome', 'scope', 'toolName', 'transport']);
      const audit = JSON.stringify(log);
      expect(['fixture-request', 'fixture-response', secretOnce, 'Authorization'].some(value => audit.includes(value))).toBe(false);
    } finally {
      input.end();
      await stdio;
      await reader.return?.();
      await host.close();
    }
    const db = new DatabaseSync(path.join(root, 'home', 'host', 'store.sqlite'), { readOnly: true });
    try {
      expect(db.prepare("SELECT name FROM pragma_table_info('inbound_mcp_calls') ORDER BY name").all().map(row => row.name))
        .toEqual(['at', 'duration_ms', 'http_status', 'id', 'key_id', 'key_name', 'method', 'outcome', 'scope', 'tool_name', 'transport']);
    } finally { db.close(); }
  });

  it('keeps product MCP toolsets out of the user registry and refuses writes to locked rows', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const daemons = vi.spyOn(client, 'createDaemonWithAdapters');
    const id = 'product-read';
    const host = await composeHost({
      ...options(),
      productToolsets: [
        { id, label: 'Product data', attachment: 'selectable', allowWithoutAsking: true, config: { mcpServers: {
          'product-data': { ...exitingServer, env: { PRODUCT_FIXTURE: 'configuration-fixture' }, approveTools: ['read_fixture'] },
        } } },
        { id: 'local-read', label: 'Local data', attachment: 'selectable', config: { mcpServers: {
          'local-data': { ...exitingServer, approveTools: ['read_local'] },
        } } },
      ],
    });
    try {
      const handlers = host.domains.handlers;
      const registry = await handlers['settings.toolsets'](undefined);
      expect(registry.toolsets).toEqual([]);
      const rules = await handlers['permissions.view'](undefined);
      expect(rules.productToolsets[0]).toEqual({
        id, label: 'Product data', source: 'product', attachment: 'selectable', locked: true, readOnly: true,
        servers: [{ name: 'product-data', transport: 'stdio', approveTools: ['read_fixture'] }],
      });
      expect(rules.tools.filter(row => row.family === 'product')).toEqual([{
        server: 'product-data', tool: 'read_fixture', family: 'product', toolsetId: id, access: 'read', defaultDecision: 'allow', decision: 'allow',
      }, {
        server: 'local-data', tool: 'read_local', family: 'product', toolsetId: 'local-read', access: 'read', defaultDecision: 'ask', decision: 'ask',
      }]);
      const resolve = daemons.mock.lastCall![0].resolveOfferOptions!;
      const offer = { taskId: 'tool-rules', agentRef: { agentId: 'reader', profileRevision: '1' } };
      const productRead = { server: 'product-data', tool: 'read_fixture', access: 'read', decision: 'allow' };
      expect(resolve(offer)?.mcpToolRules).toEqual([
        ...effectsMcpToolRules(), productRead, { server: 'local-data', tool: 'read_local', access: 'read', decision: 'ask' },
      ]);
      await expect(host.toolsets.saveToolset({
        id, config: { mcpServers: { 'user-tool': exitingServer } }, expectedRevision: registry.revision,
      })).resolves.toMatchObject({ ok: false, code: 'mcp_toolset_reserved_server' });
      await expect(handlers['settings.removeToolset']({ id, expectedRevision: registry.revision }))
        .resolves.toMatchObject({ ok: false, code: 'mcp_toolset_reserved_server' });
      await expect(handlers['bot.save']({ id: 'reader', name: 'Reader', role: 'Reads', persona: 'Read data', model: 'pi',
        toolsets: [id], toolsetsRevision: (await handlers['settings.toolsets'](undefined)).revision, autonomy: 'auto' })).resolves.toBeNull();
    } finally {
      daemons.mockRestore();
      await host.close();
    }
  });

  it.each([
    [1, JSON.stringify({ schemaVersion: 1, revision: 0, cloud: { userToolsets: [], workspaceAccess: 'read_only' } })],
    [2, JSON.stringify({ schemaVersion: 2, revision: 4, tools: { 'cua-driver/kill_app': 'deny', 'agent-browser/agent_browser_open': 'ask' } })],
  ])('refuses a version %i permissions file without writing to it', async (_version, previous) => {
    await makeRoot();
    const config = options();
    const file = path.join(config.hostStorageRoot, 'host', 'permissions.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, previous);
    await expect(readPermissions(file)).rejects.toBeInstanceOf(PermissionsDamagedError);
    await expect(composeHost(config)).rejects.toMatchObject({
      name: 'HostStoppedError', message: expect.stringContaining('unsupported format'),
    });
    expect(await readFile(file, 'utf8')).toBe(previous);
  });

  it('passes product meter rows through and deduplicates concurrent reads', async () => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const meter: ProductMeterView = { status: 'available', title: 'Product usage', fetchedAt: '2026-12-01T12:00:00.000Z',
      rows: [{ label: 'Work', used: 1.5, pending: 0.25, limit: 10, unit: 'units', reset: null }] };
    const read = vi.fn(async () => meter);
    const host = await composeHost({ ...options(), usage: { productMeter: { read } } });
    try {
      const view = host.domains.handlers['usage.view'];
      const views = await Promise.all([view(null), view({ refresh: true })]);
      expect(views.map(result => result.productMeter)).toEqual([meter, meter]);
      await view(null);
      expect(read).toHaveBeenCalledTimes(1);
      await host.domains.handlers['usage.refresh']({ target: 'productMeter' });
      expect(read).toHaveBeenCalledTimes(2);
    } finally { await host.close(); }
  });

  it('re-reads only the named AI on a runtime refresh; the other AIs and the product meter keep their reads (#3030)', async () => {
    await makeRoot();
    const quota = { kind: 'unsupported', reason: 'quota_unavailable' } as const;
    const claude = vi.fn(async () => quota);
    const codex = vi.fn(async () => quota);
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([
      { ...fakeRuntimeAdapter('claude'), accountUsage: claude },
      { ...fakeRuntimeAdapter('codex'), accountUsage: codex },
    ]);
    onTestFinished(() => adapters.mockRestore());
    const read = vi.fn(async (): Promise<ProductMeterView> => ({ status: 'disconnected' }));
    const host = await composeHost({ ...options(), usage: { productMeter: { read } } });
    try {
      const refresh = host.domains.handlers['usage.refresh'];
      await host.domains.handlers['usage.view'](null);
      // Other Host parts may read quotas too, so count only this domain's reads.
      const reads = () => [claude.mock.calls.length, codex.mock.calls.length, read.mock.calls.length];
      const [c0, x0, m0] = reads();
      await refresh({ target: 'runtime', runtimeId: 'claude' });
      expect(reads()).toEqual([c0! + 1, x0, m0]);
      await refresh(undefined);
      expect(reads()).toEqual([c0! + 2, x0! + 1, m0! + 1]);
      expect(() => refresh({ target: 'runtime' } as never)).toThrow(/runtimeId/);
    } finally { await host.close(); }
  });

  it.each(['http://localhost/billing', 'https://unlisted.example/billing'])('refuses billing link %s', async managePlanUrl => {
    await makeRoot();
    useFakeRuntimeAdapters();
    const host = await composeHost({ ...options(), usage: { productMeter: { managePlanUrl, read: async () => ({ status: 'disconnected' }) } } });
    try {
      expect(await host.domains.handlers['usage.view'](null)).toMatchObject({ billingUrl: null });
    } finally { await host.close(); }
  });

  it('notifies onChanged after a main ask_user Turn settles so board.view clears cancellable without polling (#2949)', { timeout: 30_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('codex');
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => adapters.mockRestore());
    let latest: HostMethods['board.view']['result'] | undefined;
    let reading = false, dirty = false, readView: (() => Promise<void>) | undefined;
    const triggerRead = () => {
      if (!readView) return;
      dirty = true;
      if (reading) return;
      reading = true;
      void (async () => {
        try {
          while (dirty) {
            dirty = false;
            await readView!();
          }
        } finally { reading = false; }
      })();
    };
    const host = await composeHost({ ...options(), onChanged: triggerRead });
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      const { handlers } = host.domains;
      await handlers['settings.setProviders']({ configuration: { coordinator: 'codex',
        overlays: { codex: { classification: { tier: 'fast', capabilities: ['coding'] } } } } });
      const bot = { id: 'writer', name: 'Writer', role: 'Writes', persona: 'Short.', model: 'codex', autonomy: 'auto' as const };
      await handlers['bot.save'](bot);
      const threadId = mainThreadId(bot.id);
      readView = async () => { latest = await handlers['board.view']({ botId: bot.id, threadId: null }); };
      await handlers['thread.send']({ actionId: 'ask-settle', botId: bot.id, threadId, text: 'Run' });
      const session = await vi.waitFor(() => {
        const taskId = runtime.starts[0]?.manifest.taskId;
        const active = taskId ? runtime.sessions.get(taskId) : undefined;
        if (!active) throw new Error('The Codex session has not started');
        return active;
      }, { timeout: 10_000 });
      await session.finish({
        ask_user: {
          question: 'How to finish?',
          answerKind: 'single_choice',
          options: [{ id: 'drop', label: 'Drop' }, { id: 'retry', label: 'Retry' }],
          recommended: 'drop',
          undoable: false,
          expires: { minutes: 10, default: 'drop' },
        },
        status_note: 'Awaiting decision',
      }, true, 'Decision is above');
      await vi.waitFor(() => {
        expect(latest?.busy).toBe(false);
        expect(latest?.thread?.cancellable).toEqual([]);
        // The reason carries the question's id and its choice, so the overview's inbox answers it in place.
        expect(latest?.thread?.thread).toMatchObject({ status: 'needs_you', reason: {
          kind: 'question', questionId: expect.any(String), question: 'How to finish?',
          choice: {
            options: [{ id: 'drop', label: 'Drop' }, { id: 'retry', label: 'Retry' }],
            recommended: 'drop',
            undoable: false,
            expiresAt: expect.any(Number),
            default: 'drop',
          },
        } });
        expect(latest?.thread?.items.some(item => item.kind === 'working')).toBe(false);
        expect(latest?.thread?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'reply', text: 'Decision is above' }),
          expect.objectContaining({ kind: 'question', expiresAt: expect.any(Number), question: expect.objectContaining({ question: 'How to finish?', undoable: false }) }),
        ]));
      }, { timeout: 5000 });
    } finally {
      readView = undefined;
      await host.close();
    }
  });

  it('composes a non-finance extension end-to-end with injected adapters, clock, custom report catalog, and confirmable_action card', { timeout: 60_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('codex');
    const baseClock = Date.now();
    let clock = baseClock;
    const CRM_CATALOG_ID = 'example.com/crm-host/v1';
    const CRM_ACTION = 'example-crm/publish_renewal';
    const CRM_SNAPSHOT = {
      asOf: '2026-12-14',
      title: 'Expiring Contracts',
      columns: [
        { key: 'contractId', label: 'Contract' },
        { key: 'arrUsd', label: 'ARR (USD)' },
      ],
      rows: [{ contractId: 'CTR-1001', arrUsd: 88000 }],
    };
    const published: { title: string; markdown: string; confirmedAt: number; target: string }[] = [];

    // Colliding confirmable action fails closed before creating stores.
    await expect(composeHost({
      ...options(),
      adapters: [runtime],
      confirmableExtensions: [{
        extensionId: 'example-crm',
        branches: [{
          action: 'remote_setup',
          runDeadlineMs: 15_000,
          draft: { type: 'object', additionalProperties: false, required: ['x'], properties: { x: { type: 'string' } } },
        }],
        preview: () => ({ title: 'Colliding', target: 'x', fields: [{ label: 'X', value: 'x' }], risk: 'low' }),
        connector: () => () => false,
      }],
    })).rejects.toThrow(/collides with a built-in Host action/);

    const reportExtensions = (store: HostStore): ReportExtensions => ({
      outlet: hostStoreOutlet(store),
      registry: {
        kindClass: kind => (kind === 'crm_renewals' ? 'host_bound' : undefined),
        sourceOf: source => (typeof (source.binding as { batch?: unknown })?.batch === 'string' ? (source.binding as { batch: string }).batch : undefined),
        resolve: source => {
          const batch = (source.binding as { batch?: unknown })?.batch;
          if (typeof batch !== 'string') return { ok: false, rule: 'source_ref_binding' };
          return {
            ok: true,
            value: {
              source: batch,
              catalogId: CRM_CATALOG_ID,
              component: 'RenewalTable',
              props: { title: 'Expiring Contracts' },
              snapshot: CRM_SNAPSHOT,
              request: { batch },
            },
          };
        },
        rerun: async () => ({ kind: 'unavailable' }),
      },
      genui: {
        catalogs: [{
          catalog: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            $id: 'https://example.com/crm-host/v1/catalog.json',
            protocolVersion: '1.0',
            title: 'CRM Host',
            description: 'Non-finance CRM blocks.',
            catalogId: CRM_CATALOG_ID,
            components: {
              RenewalTable: {
                type: 'object',
                description: 'Renewal table.',
                metadata: {
                  extensions: {
                    com_aimpact_genui: {
                      hostBound: true,
                      dataProp: 'snapshot',
                      evidence: ['/rows/*/arrUsd'],
                      citable: true,
                      asOf: '/asOf',
                    },
                  },
                },
                properties: {
                  component: { const: 'RenewalTable' },
                  snapshot: { $ref: 'common_types.json#/$defs/DataBinding' },
                  title: { type: 'string', minLength: 1 },
                  layout: { type: 'string', enum: ['compact', 'full'] },
                },
                required: ['component', 'snapshot'],
                additionalProperties: false,
              },
            },
            functions: {},
            $defs: {},
          },
          rendererSupported: true,
          adapters: {
            RenewalTable: {
              validateSnapshot: () => ({ ok: true }),
              deriveStatus: () => 'ready',
              extractEvidence: snapshot => ((snapshot as typeof CRM_SNAPSHOT).rows ?? []).map(row => ({ value: row.arrUsd, unit: 'plain' as const })),
              boundIdentifiers: snapshot => ((snapshot as typeof CRM_SNAPSHOT).rows ?? []).map(row => row.contractId),
              subjectCodes: snapshot => ((snapshot as typeof CRM_SNAPSHOT).rows ?? []).map(row => row.contractId),
            },
          },
        }],
      },
      renderBlockMarkdown: ctx => `### ${ctx.title ?? ctx.sourceId}\n\n| Contract | ARR |\n| --- | --- |\n| CTR-1001 | 88000 |`,
    });

    const confirmableExtensions: readonly ConfirmableExtension[] = [{
      extensionId: 'example-crm',
      branches: [{
        action: CRM_ACTION,
        runDeadlineMs: 15_000,
        draft: {
          type: 'object',
          additionalProperties: false,
          required: ['reportId', 'target'],
          properties: {
            reportId: { type: 'string', minLength: 1, maxLength: 40 },
            target: { type: 'string', enum: ['_'] },
          },
        },
      }],
      guidance: 'Use example-crm/publish_renewal when the owner should confirm saving a CRM renewal report.',
      draftChoices: () => ({ [CRM_ACTION]: { target: ['feishu'] } }),
      preview: ({ card }) => {
        const draft = card.action.draft as { reportId: string; target: string };
        return {
          title: 'Publish CRM renewal report',
          target: draft.target,
          report: { reportId: draft.reportId, rev: 1 },
          fields: [
            { label: 'Report', value: draft.reportId },
            { label: 'Target', value: draft.target },
          ],
          risk: 'medium',
          ...(card.conclusion === 'succeeded' ? { resultSummary: `Published ${draft.reportId} to ${draft.target}` } : {}),
        };
      },
      connector: ctx => card => {
        if (card.action !== CRM_ACTION) return false;
        const owner = ctx.port.owner(card.id);
        const draft = card.draft as { reportId: string; target: string };
        const report = owner === undefined ? undefined : ctx.store.report(owner.botId, draft.reportId);
        if (report === undefined) {
          void ctx.port.settle(card.id, { error: 'report_not_found' });
          return true;
        }
        const md = reportMarkdown(report, { renderBlock: reportExtensions(ctx.store).renderBlockMarkdown });
        published.push({ title: md.title, markdown: md.markdown, confirmedAt: ctx.now(), target: draft.target });
        void ctx.port.settle(card.id, { result: { ok: true, target: draft.target, title: md.title } });
        ctx.changed();
        return true;
      },
    }];

    // Zero vi.spyOn(runtimeAdapters, 'createRuntimeAdapters'): inject adapters & now directly.
    const host = await composeHost({
      ...options(),
      widgetServer: widgetTestServer(),
      adapters: [runtime],
      now: () => clock,
      reportExtensions,
      confirmableExtensions,
    });
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
      const { handlers } = host.domains;
      await handlers['settings.setProviders']({
        configuration: {
          coordinator: 'codex',
          overlays: { codex: { classification: { tier: 'fast', capabilities: ['coding'] } } },
        },
      });
      const bot = { id: 'crm-bot', name: 'CRM', role: 'Renewals', persona: 'Track renewals.', model: 'codex', autonomy: 'auto' as const };
      await handlers['bot.save'](bot);
      const { threadId } = await handlers['thread.open']({ botId: bot.id, requestId: 'crm-thread-1', title: 'Weekly renewals', provider: 'codex' });
      await handlers['thread.send']({ actionId: 'crm-turn-1', botId: bot.id, threadId, text: 'Draft renewal report' });

      const started = await vi.waitFor(() => {
        const entry = runtime.starts[0];
        const session = entry ? runtime.sessions.get(entry.manifest.taskId) : undefined;
        if (!entry || !session) throw new Error('The CRM executor session has not started');
        return { entry, session };
      }, { timeout: 10_000 });

      // Guidance reached the frozen executor Turn (and K8 validates the confirmed card's draft against the scoped draftChoices below).
      expect(started.entry.kind).toBe('instruction');
      if (started.entry.kind === 'instruction') expect(started.entry.instruction).toContain('example-crm/publish_renewal');

      // Compose a non-finance report through the live widget loopback route during the active Turn.
      const { args } = await widgetTestLaunch(started.entry);
      const [serverUrl, contextFile] = args.slice(-2) as [string, string];
      const issued = await requestTaskAssertion({ contextFile, audience: WIDGET_TOOLSET_AUDIENCE });
      if (!issued.ok) throw new Error(`No assertion: ${issued.code}`);
      const composeResp = await fetch(new URL(REPORT_ROUTE, serverUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          assertion: issued.assertion,
          arguments: {
            schemaVersion: 'dynamic_report.v2',
            root: 'root',
            elements: [
              { id: 'root', type: 'report_root', props: { title: 'CRM Renewals W50', layout: 'report' }, children: ['sec'] },
              { id: 'sec', type: 'section', props: { heading: 'Action Items' }, children: ['tbl', 'note'] },
              { id: 'tbl', type: 'data_block', props: { sourceId: 's_crm', emphasis: 'primary' } },
              { id: 'note', type: 'narrative', props: { markdown: 'Contract CTR-1001 ($88,000) needs renewal.', citations: ['s_crm'] } },
            ],
            sources: [{ sourceId: 's_crm', kind: 'crm_renewals', binding: { batch: 'wk-50' } }],
          },
        }),
      });
      expect(await composeResp.json()).toEqual({ ok: true, value: { id: 'r1', rev: 1 } });

      // Emit the custom confirmable_action card from the Turn.
      await started.session.finish({
        confirmable_action: [{
          action: CRM_ACTION,
          summary: 'Save CRM Renewals W50 to Feishu',
          draft: { reportId: 'r1', target: 'feishu' },
        }],
      }, true, 'Ready to save renewal report.');

      const cardId = await vi.waitFor(async () => {
        const view = await handlers['board.view']({ botId: bot.id, threadId });
        const card = view.thread?.items.find(item => item.kind === 'card');
        if (!card || card.kind !== 'card') throw new Error('Card not projected yet');
        expect(card.subject).toEqual({
          kind: 'extension',
          extensionId: 'example-crm',
          action: CRM_ACTION,
          title: 'Publish CRM renewal report',
          target: 'feishu',
          report: { reportId: 'r1', rev: 1 },
          fields: [
            { label: 'Report', value: 'r1' },
            { label: 'Target', value: 'feishu' },
          ],
          risk: 'medium',
        });
        expect(card.phase).toBe('pending');
        return card.id;
      }, { timeout: 10_000 });

      // Remote Web relay and paired phone cannot decide an extension confirmation card; only desktop owner succeeds.
      await expect(host.remoteBridge.call('thread.decideCard', { cardId, decision: 'confirmed' })).resolves.toEqual({
        ok: false,
        code: 'remote_method_forbidden',
        message: 'Use the desktop app for this action.',
        setupHint: 'desktop',
      });
      await expect(handlers['thread.decideCard']({ cardId, decision: 'confirmed', always: true }))
        .rejects.toMatchObject({ code: 'invalid_params' });

      // Advance the injected clock and confirm the card via the desktop bridge RPC.
      clock += 5_000;
      await handlers['thread.decideCard']({ cardId, decision: 'confirmed' });

      await vi.waitFor(async () => {
        const view = await handlers['board.view']({ botId: bot.id, threadId });
        const card = view.thread?.items.find(item => item.kind === 'card' && item.id === cardId);
        if (!card || card.kind !== 'card' || card.phase !== 'succeeded') throw new Error('Card not settled yet');
      }, { timeout: 10_000 });

      expect(published).toEqual([{
        title: 'CRM Renewals W50',
        markdown: expect.stringContaining('| CTR-1001 | 88000 |'),
        confirmedAt: baseClock + 5_000,
        target: 'feishu',
      }]);
      expect(published[0]!.markdown).toContain('Contract CTR-1001 ($88,000) needs renewal.');

      // Report view & thread.report restore cleanly with the custom catalog.
      const read = await handlers['thread.report']({ botId: bot.id, itemKey: 'r1' });
      expect(read.summary).toMatchObject({ blockCount: 1, readyBlockCount: 1, degradedBlockCount: 0 });
    } finally {
      await host.close();
    }
  });

  it('lateOfferOptions preserves and fail-closed composes authorizeMcpToolCall, and composeHost validates SDK extension declarations', async () => {
    await makeRoot();
    const offer = { taskId: 't-live', agentRef: { agentId: 'bot-1', profileRevision: '1' } };
    const call = {
      taskId: offer.taskId,
      agentRef: offer.agentRef,
      server: 'crm',
      tool: 'renewals_due',
      arguments: Object.freeze({}),
      signal: new AbortController().signal,
    };
    const order: string[] = [];
    const optionsHook = lateOfferOptions(
      () => [{ server: 'crm', tool: 'renewals_due', access: 'read', decision: 'allow' }],
      () => async () => {
        order.push('host');
        return { decision: 'deny', code: 'tool_authorization_denied', reason: 'routine revoked' };
      },
    );
    optionsHook.bind(() => ({
      authorizeMcpToolCall: () => {
        order.push('k8');
        return { decision: 'allow' };
      },
    }));
    const resolved = optionsHook.resolve(offer);
    expect(resolved?.authorizeMcpToolCall).toBeTypeOf('function');
    await expect(resolved?.authorizeMcpToolCall?.(call)).resolves.toEqual({
      decision: 'deny',
      code: 'tool_authorization_denied',
      reason: 'routine revoked',
    });
    expect(order).toEqual(['host']);

    // composeHost rejects invalid SDK pure-data declarations before opening any stores.
    await expect(composeHost({
      ...options(),
      confirmableActions: [{
        extensionId: 'byok',
        id: 'spoof',
        action: 'byok/spoof',
        title: 'Reserved prefix',
        risk: 'high',
        effect: 'write',
        recovery: 'confirm',
      }],
    })).rejects.toThrow(/HostConfirmableActionDeclaration/);
  });
});
