/**
 * Plugin http toolsets with the real daemon (#3404, #3411). The contract renewals pilot installs through the plugin
 * service; its toolset joins the daemon's own registry, which grants only names that can become a runtime MCP server
 * name, and a task the daemon runs calls the plugin tool through its loopback gateway. Revoking the plugin cuts that
 * path at once.
 */
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  connectMcpHttp, createDaemonWithAdapters, type AgentEgressPolicy, type McpRemoteClient,
} from '@byok-sdk/client';
import clientPackage from '@byok-sdk/client/package.json' with { type: 'json' };
import {
  pluginDaemonSkillsParticipant, pluginOperationReviewKey, snapshotPluginBundle, type PluginGenUiValidator,
} from '@byok-sdk/client/plugin-profile';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { InMemorySecretStore } from '@byok-sdk/keys';
import type { ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import { createByokServer, listenLoopback } from '@byok-sdk/server';
import { afterEach, expect, it, vi } from 'vitest';
import nshPin from '../../../scripts/nsh-pin.json' with { type: 'json' };
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { checkLeafProps, DEV_CATALOG_ID, DEV_COMPONENTS } from '../genui/dev-assembly.ts';
import { McpToolsetsController } from '../settings/domain.ts';
import { mcpToolsetsFile, mcpToolsetsStore } from '../settings/mcp-store.ts';
import { pluginToolsetKey } from './http-toolsets.test-support.ts';
import { pluginMetricsFile, PluginMetrics } from './metrics.ts';
import { installPilot, snapshotPilot, startPilotMcpServer } from './pilot-server.test-support.ts';
import { desktopPluginPolicy } from './policy.ts';
import { PluginService } from './service.ts';
import { installedPluginsFile, installedPluginsStore } from './store.ts';

const PRODUCT = 'plugin-daemon-test';
const PLUGIN = 'local.creator.contract-renewals';
const BOT = 'bot-renewals';
const POLICY: AgentEgressPolicy = {
  policyRevision: 'plugin-daemon-v1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};
/** The Host's own dev-ui checks; the pilot declares no A2UI surfaces. */
const DEV_GEN_UI: PluginGenUiValidator = {
  catalogs: new Map([[DEV_CATALOG_ID, DEV_COMPONENTS]]),
  checkSurfaces: () => ({ ok: false, detail: 'no surfaces' }),
  checkLeafProps,
};

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it('calls the contract renewals pilot through the daemon, and revoking it ends the calls', { timeout: 60_000 }, async () => {
  // Short and real: the daemon's mutex socket path must fit the platform limit.
  const root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-plg-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const pilots = await startPilotMcpServer([await snapshotPilot('contract-renewals')]);
  cleanups.push(() => pilots.close());
  const directory = installPilot('contract-renewals', path.join(root, 'sources'), pilots);
  const captured = await snapshotPluginBundle(directory, { trustDomain: 'local-creator' });
  if (!captured.ok) throw new Error(`snapshot failed: ${JSON.stringify(captured.issues)}`);
  const manifest = JSON.parse(await readFile(path.join(directory, 'byok.plugin.json'), 'utf8')) as ByokPluginManifest;
  // The Host reviewed renewals_due as a read, so a chosen Bot calls it without asking.
  const reviewed = (manifest.operations ?? []).map(operation => pluginOperationReviewKey(captured.snapshot, operation));

  const server = createByokServer({ productId: PRODUCT, storage: { kind: 'sqlite', path: path.join(root, 'server.sqlite') }, longPollHoldMs: 100 });
  cleanups.push(() => server.close());
  let port: number | null = null;
  const listener = await listenLoopback({
    portStore: { read: async () => port, claim: async candidate => (port = candidate) },
    createHandler: () => request => server.hono.fetch(request),
  });
  cleanups.push(() => listener.close());

  const runtime = new DesktopResultRuntime();
  const daemon = createDaemonWithAdapters({
    productId: PRODUCT, productName: 'Plugin Daemon Test', deviceName: 'test-device', localAgentRelease: { version: '0.0.0-test' },
    serverUrl: listener.serverUrl, storeDir: path.join(root, 'sdk'), mcpToolsets: {}, skills: {},
    agentHome: { hostStorageRoot: path.join(root, 'homes') }, agentEgress: { policy: POLICY },
    // As the Host wires them: the daemon resolves plugin connections and authorizes plugin tool calls here.
    resolveMcpConnection: ref => service.toolsets.resolve(ref),
    resolveOfferOptions: () => ({ mcpToolRules: service.toolsets.mcpToolRules(), authorizeMcpToolCall: service.toolsets.authorizeMcpToolCall }),
  }, [runtime], { deviceCredentials: new InMemoryDeviceCredentialBackend() });
  const { deviceId } = await daemon.pair((await server.pairing.createPairingCode({ productId: PRODUCT })).code);
  await daemon.start();
  cleanups.push(() => daemon.stop());
  await daemon.whenOpen({ signal: AbortSignal.timeout(5_000) });
  const controller = new McpToolsetsController(daemon, mcpToolsetsStore(mcpToolsetsFile(root)), { schemaVersion: 2, toolsets: {} }, () => {}, []);
  controller.bindPolicy({ bots: () => [], active: () => [], pluginToolsets: () => [] });
  const shutdown = new AbortController();
  const service: PluginService = new PluginService({
    store: installedPluginsStore(installedPluginsFile(root)),
    policy: () => desktopPluginPolicy({
      productId: PRODUCT, profileId: 'profile-1', hostByokVersion: clientPackage.version, nshRuntimeVersion: nshPin.version,
      hostStorageRoot: root, reviewedReadBindings: reviewed, reviewedSnapshotBindings: [], reservedSkillIds: [],
      reservedToolsetIds: controller.reservedPluginToolsetNames(), reservedReportKinds: [], genUi: DEV_GEN_UI,
    }),
    secretStore: new InMemorySecretStore<string>(),
    oauth: { status: async () => 'none', connect: () => Promise.reject(new Error('no grant')), probe: async () => 'none' },
    connectHttp: connectMcpHttp, shutdown: shutdown.signal, log: () => {}, changed: () => {},
    metrics: await PluginMetrics.open(pluginMetricsFile(root), { log: () => {} }),
  });
  await service.start({ registry: controller, skills: pluginDaemonSkillsParticipant({ daemon, hostSkills: () => ({}) }) });
  cleanups.push(async () => {
    shutdown.abort();
    await service.close();
  });

  const card = await service.install({ kind: 'folder', path: directory });
  if (!card.ok) throw new Error(`install refused: ${card.code}`);
  expect(await service.approve({ reviewId: card.reviewId, bots: [BOT] }))
    .toMatchObject({ ok: true, view: { plugins: [{ pluginId: PLUGIN, status: 'on', bots: [BOT] }] } });
  const key = pluginToolsetKey(PLUGIN, 'renewals');
  expect(daemon.status().toolsets.toolsets.map(toolset => toolset.id)).toEqual([key]);
  expect(daemon.status().skills.configuredSkills).toEqual([`${PLUGIN}.renewal-summary`]);

  const taskId = 'plugin-renewals-task';
  await server.executions.submit({
    taskId, deviceId,
    payload: {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, session: { mode: 'fresh' },
      instruction: 'List the contracts due tomorrow.', agentRef: { agentId: BOT, profileRevision: '1' },
      egressPolicy: POLICY, requiredToolsets: [key], terminalProjection: { mode: 'none' },
    },
  });
  cleanups.push(() => server.tasks.cancel(taskId).catch(() => {}));
  const started = await vi.waitFor(() => {
    const input = runtime.starts.find(start => start.manifest.taskId === taskId);
    if (input === undefined) throw new Error('The task has not started');
    return input;
  }, { timeout: 15_000 });
  // The runtime sees the plugin toolset as one MCP server under the derived name, served by the daemon's gateway.
  const gateway = started.mcpServers?.[key];
  if (gateway === undefined || !('url' in gateway)) throw new Error(`no gateway for ${key}: ${JSON.stringify(started.mcpServers)}`);
  expect(gateway.url).toMatch(/^http:\/\/127\.0\.0\.1:/u);
  const model: McpRemoteClient = await connectMcpHttp({ url: gateway.url });
  cleanups.push(() => model.close());
  expect((await model.listTools()).map(tool => tool.name)).toEqual(['renewals_due']);
  expect((await model.callTool('renewals_due', { days: 1 })).structuredContent).toMatchObject({ contracts: [] });

  expect(await service.revoke(PLUGIN)).toMatchObject({ ok: true, view: { plugins: [{ pluginId: PLUGIN, status: 'off' }] } });
  // The task's gateway refuses the next call: the plugin's connection has ended.
  await expect(model.callTool('renewals_due', { days: 1 })).rejects.toThrow(/CREDENTIAL_ENDED/u);
  expect(daemon.status().toolsets.toolsets).toEqual([]);
  expect(daemon.status().skills.configuredSkills).toEqual([]);
});
