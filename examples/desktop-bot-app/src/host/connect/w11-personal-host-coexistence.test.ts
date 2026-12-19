import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { freezeRuntimeAdapterDescriptor, type RuntimeOperationStartInput } from '@byok-sdk/client';
import * as runtimeAdapters from '@byok-sdk/client/adapters';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { inspectOperation, type HostEvidence } from '@byok-sdk/protocol/extension-preview';
import starterExtension, { renewals as starterRenewalsTrait } from '../../../extensions/starter.ts';
import { connectTestMcp } from '../../test/mcp-gateway.test-support.ts';
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { widgetTestLaunch, widgetTestServer } from '../../test/widget-server.test-support.ts';
import pins from '../cli-connectors/pins.json' with { type: 'json' };
import { composeHost, type ComposedHost, type HostCompositionOptions } from '../compose.ts';
import { ConversationService } from '../conversation/service.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import { TASK_OBSERVATION_SOURCE } from '../genui/config.ts';
import { FINANCE_CATALOG_ID, financeReportExtensions } from '../genui/finance-assembly.ts';
import type { ReportExtensions } from '../reports/extensions.ts';
import { HostStore } from '../store/store.ts';
import type { ProductMeterView, TurnUsageReport } from '../usage/types.ts';
import { inboundMcpPost } from './endpoint.ts';
import type { RemoteBridgeEvent, RemoteBridgeHost } from './remote-bridge.ts';
import type { InboundMcpProvider, ProductAccountAdapter, ProductAccountState } from './types.ts';

const PI_PROVIDER_CONFIG = {
  configuration: {
    coordinator: 'pi',
    overlays: { pi: { classification: { tier: 'fast' as const, capabilities: ['coding' as const] } } },
  },
};

function progressReports(store: HostStore): ReportExtensions {
  const holdersOf = (botId: string, widgetId: string | undefined) => {
    const source = widgetId === undefined ? undefined : store.widgetSource(botId, widgetId);
    const bar = source?.component === 'progress'
      ? source.record.components.find(({ component }) => component === 'Progress')
      : undefined;
    if (bar === undefined) return undefined;
    const value = Math.round((bar.fraction as number) * 100);
    return {
      asOf: '2026-12-12',
      subject: { code: 'RNWL', name: 'Renewals' },
      totalHolders: 1,
      holders: value >= 50 ? [{ name: 'Renewals', heldPercent: value, heldShares: value }] : [],
    };
  };
  const widgetIdOf = (binding: unknown) => {
    const widgetId = typeof binding === 'object' && binding !== null
      ? (binding as { widgetId?: unknown }).widgetId
      : undefined;
    return typeof widgetId === 'string' ? widgetId : undefined;
  };
  return {
    ...financeReportExtensions(store),
    registry: {
      kindClass: kind => (kind === 'progress' ? 'host_bound' : undefined),
      sourceOf: source => widgetIdOf(source.binding),
      resolve: (source, scope) => {
        const widgetId = widgetIdOf(source.binding);
        const snapshot = holdersOf(scope.botId, widgetId);
        if (snapshot === undefined) return { ok: false, rule: 'source_ref_not_found' };
        return {
          ok: true,
          value: { source: widgetId!, catalogId: FINANCE_CATALOG_ID, component: 'Shareholding', props: {}, snapshot, request: { widgetId: widgetId! } },
        };
      },
      rerun: async (_block, _attemptId, scope) => {
        const snapshot = holdersOf(scope.botId, widgetIdOf(scope.request));
        return snapshot === undefined
          ? { kind: 'unavailable' }
          : { kind: 'snapshot', snapshotRoot: snapshot, sourceId: TASK_OBSERVATION_SOURCE };
      },
    },
  };
}

function createSimulatedAiphaBeeAccount(initialState?: ProductAccountState) {
  let state: ProductAccountState = initialState ?? {
    state: 'connected',
    accountLabel: 'owner@aiphabee.test',
    deviceLabel: 'Personal Mac',
    pairedAt: '2026-12-10T00:00:00.000Z',
    relayState: 'connected',
  };
  const listeners = new Set<() => void>();
  let adapterHost: RemoteBridgeHost | undefined;
  let adapterSignal: AbortSignal | undefined;
  let unpairCount = 0;

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  const adapter: ProductAccountAdapter = {
    label: 'AiphaBee Cloud',
    status: () => state,
    subscribe: changed => {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
    startAuth: async () => {
      state = {
        state: 'authorizing',
        sessionId: 'auth-session-1',
        userCode: 'ABCD-1234',
        verificationUrl: 'https://github.com/login/device',
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      };
      notify();
    },
    cancelAuth: async () => {
      state = { state: 'disconnected' };
      notify();
    },
    refresh: async () => {
      notify();
    },
    unpair: async () => {
      unpairCount += 1;
      state = { state: 'disconnected' };
      notify();
    },
    attachRemoteBridge: (host, signal) => {
      adapterHost = host;
      adapterSignal = signal;
    },
  };

  return {
    adapter,
    get host(): RemoteBridgeHost {
      if (!adapterHost) throw new Error('attachRemoteBridge has not attached yet');
      return adapterHost;
    },
    get signal(): AbortSignal {
      if (!adapterSignal) throw new Error('attachRemoteBridge has not attached yet');
      return adapterSignal;
    },
    get unpairCount(): number {
      return unpairCount;
    },
    setState(next: ProductAccountState) {
      state = next;
      notify();
    },
  };
}

async function callMountedMcpTool(
  start: RuntimeOperationStartInput,
  serverName: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const endpoint = start.mcpServers?.[serverName];
  if (!endpoint) throw new Error(`Expected mounted MCP server ${serverName}`);
  if ('url' in endpoint) {
    const call = await connectTestMcp(start, serverName);
    const reply = await call<{
      result?: { structuredContent?: Record<string, unknown>; content?: Array<{ text?: string }> };
    }>('tools/call', { name: toolName, arguments: args });
    if (reply.result?.structuredContent !== undefined) return reply.result.structuredContent;
    const text = reply.result?.content?.[0]?.text;
    return text !== undefined ? (JSON.parse(text) as Record<string, unknown>) : {};
  }

  const child = spawn(endpoint.command, [...(endpoint.args ?? [])], {
    env: { ...process.env, ...(endpoint.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout });
  let nextId = 0;
  const pending = new Map<number, { resolve(value: unknown): void; reject(err: Error): void }>();
  const closed = once(child, 'close').catch(() => {});
  child.on('error', err => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  });
  child.on('exit', () => {
    for (const p of pending.values()) p.reject(new Error(`MCP server ${serverName} exited early`));
    pending.clear();
  });
  child.stderr.resume();
  lines.on('line', line => {
    const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message: string } };
    if (msg.id === undefined) return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result);
  });
  const req = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  try {
    await req('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'w11-coexistence-test', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const reply = (await req('tools/call', { name: toolName, arguments: args })) as {
      structuredContent?: Record<string, unknown>;
      content?: Array<{ text?: string }>;
    };
    if (reply.structuredContent !== undefined) return reply.structuredContent;
    const text = reply.content?.[0]?.text;
    return text !== undefined ? (JSON.parse(text) as Record<string, unknown>) : {};
  } finally {
    lines.close();
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
    await closed;
  }
}

async function createReportInTurn(start: RuntimeOperationStartInput, title = 'Renewals Report', label = 'Renewals') {
  const launch = await widgetTestLaunch(start);
  const wRes = await launch.request<{ result?: { structuredContent?: { id: string } } }>('tools/call', {
    name: 'render_widget',
    arguments: { component: 'progress', props: { label, value: 80 } },
  });
  const widgetId = wRes.result!.structuredContent!.id;
  const rRes = await launch.request<{ result?: { structuredContent?: { id: string; rev: number } } }>('tools/call', {
    name: 'compose_report',
    arguments: {
      schemaVersion: 'dynamic_report.v2',
      root: 'root',
      elements: [
        { id: 'root', type: 'report_root', props: { title, layout: 'report' }, children: ['done', 'reading'] },
        { id: 'done', type: 'data_block', props: { sourceId: 's_done', emphasis: 'primary' } },
        { id: 'reading', type: 'narrative', props: { markdown: 'The first backfill is at 80%.', citations: ['s_done'] } },
      ],
      sources: [{ sourceId: 's_done', kind: 'progress', binding: { widgetId } }],
    },
  });
  return { widgetId, reportId: rRes.result!.structuredContent!.id, rev: rRes.result!.structuredContent!.rev };
}

const FAKE_LARK_CLI = String.raw`const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const cfgDir = process.env.LARKSUITE_CLI_CONFIG_DIR;
const stateFile = path.join(cfgDir, 'fake-remote-state.json');
const readState = () => {
  if (!fs.existsSync(stateFile)) return { activeAccount: 'ou_acct_a', nextDoc: 1, docs: {}, calls: [] };
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
};
const writeState = st => {
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2));
};
const option = name => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const [area, verb] = args;
const state = readState();
state.calls.push({ account: state.activeAccount, args });
if (area === 'auth' && verb === 'status') {
  writeState(state);
  console.log(JSON.stringify({
    appId: 'app1',
    identities: { user: { available: true, status: 'ready', openId: state.activeAccount } },
  }));
} else if (area === 'docs') {
  const body = fs.readFileSync(0, 'utf8');
  if (verb === '+create') {
    const docId = 'doc-' + state.nextDoc++;
    const title = option('--title') || 'Untitled';
    const url = 'https://feishu.example/doc/' + docId;
    state.docs[docId] = { docId, owner: state.activeAccount, title, content: body, url, updates: 0 };
    writeState(state);
    console.log(JSON.stringify({ ok: true, data: { document: { document_id: docId, url } } }));
  } else if (verb === '+update') {
    const docId = option('--doc');
    const existing = state.docs[docId];
    if (!existing || existing.owner !== state.activeAccount) {
      writeState(state);
      console.error('Document not found for current account');
      process.exit(1);
    }
    existing.content = body;
    existing.updates += 1;
    writeState(state);
    console.log(JSON.stringify({ ok: true, data: { document: { document_id: docId, url: existing.url } } }));
  } else {
    process.exit(1);
  }
} else {
  process.exit(1);
}
`;

let root = '';
const makeRoot = async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'byok-w11-')));
  // Disable background dreaming so scheduled dream turns never contend with explicit test turns.
  const settingsDir = path.join(root, 'home', 'host');
  await mkdir(settingsDir, { recursive: true });
  await writeFile(path.join(settingsDir, 'settings.json'), JSON.stringify({ dreaming: { enabled: false, models: [] } }));
};

afterEach(async () => {
  vi.restoreAllMocks();
  if (root) {
    const dir = root;
    root = '';
    await rm(dir, { recursive: true, force: true });
  }
});

function baseOptions(
  deviceCredentials: InMemoryDeviceCredentialBackend,
  extra?: Partial<HostCompositionOptions>,
): HostCompositionOptions {
  return {
    productId: 'byok-w11-personal-host-test',
    productName: 'BYOK Personal Host W11',
    releaseVersion: '0.53.0',
    storeDir: path.join(root, 'store'),
    hostStorageRoot: path.join(root, 'home'),
    deviceCredentials,
    effectsRunner: { command: process.execPath, args: ['-e', '0'] },
    effectsToolsFetch: offlineFetch,
    onChanged: () => {},
    ...extra,
  };
}

async function waitForTask(host: ComposedHost, runtime: DesktopResultRuntime, taskIndex: number) {
  return await vi.waitFor(() => {
    const start = runtime.starts[taskIndex];
    const taskId = start?.manifest.taskId;
    const tasks = host.daemon.tasks();
    if (!start || !taskId || !tasks.some(t => t.taskId === taskId && t.state === 'Running')) {
      throw new Error(
        `Task #${taskIndex} has not reached Running (starts=${runtime.starts.length}, daemon=${JSON.stringify(tasks.map(t => ({ id: t.taskId, state: t.state })))})`,
      );
    }
    const session = runtime.sessions.get(taskId);
    if (!session) throw new Error(`Session for ${taskId} not found`);
    return { start, taskId, session };
  }, { timeout: 20_000 });
}

describe('W11 Personal Host + AiphaBee SaaS coexistence hardening & acceptance', () => {
  it('Case 1: verifies shared starter.ts renewals declaration, mounts selectable stdio MCP toolset, allows connected Web relay RPCs, and forbids privileged desktop methods', { timeout: 60_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('pi');
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => adapters.mockRestore());

    // 1. Evaluate the shared starter.ts renewals declaration via inspectOperation for person / bot / routine grants.
    const baseEvidence: HostEvidence = {
      extensionId: starterRenewalsTrait.extensionId,
      id: starterRenewalsTrait.id,
      location: starterRenewalsTrait.location,
      protocol: starterRenewalsTrait.protocol,
      custody: starterRenewalsTrait.custody,
      effect: starterRenewalsTrait.effect,
      source: 'product',
      available: true,
      enabled: true,
      environment: ['runtime'],
      grants: { person: true, bot: false, routine: false },
    };
    expect(inspectOperation(starterRenewalsTrait, baseEvidence)).toEqual({
      dryRun: true,
      operation: starterRenewalsTrait,
      source: 'product',
      blockers: [],
      entries: {
        person: { visible: true, ready: true },
        bot: { visible: false, ready: false },
        routine: { visible: false, ready: false },
      },
    });
    expect(inspectOperation(starterRenewalsTrait, { ...baseEvidence, grants: { bot: true } }).entries).toEqual({
      person: { visible: false, ready: false },
      bot: { visible: true, ready: true },
      routine: { visible: false, ready: false },
    });
    expect(inspectOperation(starterRenewalsTrait, { ...baseEvidence, grants: { routine: true } }).entries).toEqual({
      person: { visible: false, ready: false },
      bot: { visible: false, ready: false },
      routine: { visible: true, ready: true },
    });
    expect(inspectOperation(starterRenewalsTrait, { ...baseEvidence, environment: [], grants: { person: true, bot: true, routine: true } })).toMatchObject({
      blockers: [{ reason: 'missing-runtime', resolver: 'owner' }],
      entries: {
        person: { visible: true, ready: false },
        bot: { visible: true, ready: false },
        routine: { visible: true, ready: false },
      },
    });
    expect(inspectOperation(starterRenewalsTrait, { ...baseEvidence, custody: 'device', grants: { bot: true } })).toMatchObject({
      blockers: [{ reason: 'binding-mismatch', resolver: 'operator' }],
      entries: { bot: { visible: false, ready: false } },
    });

    // 2. Mount selectable stdio MCP toolset from extensions/starter.ts on Personal Host.
    const starterEntry = path.join(root, 'starter-entry.mjs');
    const starterUrl = new URL('../../../extensions/starter.ts', import.meta.url).href;
    await writeFile(starterEntry, [
      `import ext from ${JSON.stringify(starterUrl)};`,
      'const code = await ext.runArgvRole({ args: process.argv.slice(2) });',
      "if (typeof code === 'number') process.exit(code);",
    ].join('\n'));
    const { productToolsets } = starterExtension.createExtensions({
      helperHost: { executable: process.execPath, entry: starterEntry },
    });

    const aiphaBee = createSimulatedAiphaBeeAccount();
    const meter: ProductMeterView = {
      status: 'available',
      title: 'AiphaBee Cloud Credits',
      fetchedAt: '2026-12-12T00:00:00.000Z',
      rows: [{ label: 'Relay calls', used: 2, pending: 0, limit: 100, unit: 'calls', reset: null }],
    };
    const host = await composeHost(baseOptions(new InMemoryDeviceCredentialBackend(), {
      productToolsets,
      connect: { productAccount: aiphaBee.adapter },
      usage: { productMeter: { read: async () => meter } },
    }));
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5_000) });
      const { handlers } = host.domains;
      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);

      // Desktop inspects permissions and allows the selectable starter tool without prompting.
      const permsBefore = await handlers['permissions.view'](undefined);
      expect(permsBefore.productToolsets).toMatchObject([{
        id: 'example-renewals',
        source: 'product',
        attachment: 'selectable',
        locked: true,
        readOnly: true,
      }]);
      const allowedPerm = await handlers['permissions.setToolDecision']({
        expectedRevision: permsBefore.revision,
        server: 'example-renewals',
        tool: 'renewals_due',
        decision: 'allow',
      });
      expect(allowedPerm.ok).toBe(true);

      const { revision } = await handlers['settings.toolsets'](undefined);
      await expect(handlers['bot.save']({
        id: 'writer',
        name: 'Writer',
        role: 'CRM Analyst',
        persona: 'Concise renewals.',
        model: 'pi',
        toolsets: ['example-renewals'],
        toolsetsRevision: revision,
        autonomy: 'auto',
      })).resolves.toBeNull();

      // Web relay calls succeed when state === 'connected'.
      await expect(aiphaBee.host.call('status', undefined)).resolves.toMatchObject({
        ok: true,
        result: { state: 'running', activeWork: 0 },
      });
      await expect(aiphaBee.host.call('board.view', { botId: 'writer', threadId: null })).resolves.toMatchObject({
        ok: true,
        result: { bots: [expect.objectContaining({ id: 'writer', toolsets: ['example-renewals'] })] },
      });
      await expect(aiphaBee.host.call('usage.view', null)).resolves.toMatchObject({
        ok: true,
        result: { productMeter: meter },
      });

      const threadId = mainThreadId('writer');
      const sent = await aiphaBee.host.call('thread.send', {
        actionId: 'case1-web-send',
        botId: 'writer',
        threadId,
        text: 'List renewals due in 30 days',
      });
      expect(sent.ok).toBe(true);
      if (!sent.ok) throw new Error(sent.message);

      const task = await waitForTask(host, runtime, 0);
      expect(task.start.mcpServers?.['example-renewals']).toBeDefined();
      const mcpOutcome = await callMountedMcpTool(task.start, 'example-renewals', 'renewals_due', { days: 30 });
      expect(mcpOutcome).toEqual({
        contracts: [{ reference: 'DEMO-01', daysLeft: 5 }],
      });
      await task.session.finish({ status_note: 'CRM renewals checked' }, true, 'DEMO-01 renews in 5 days.');

      await vi.waitFor(async () => {
        const view = await aiphaBee.host.call('board.view', { botId: 'writer', threadId });
        expect(view.ok).toBe(true);
        if (!view.ok) return;
        expect(view.result.thread?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'reply', text: 'DEMO-01 renews in 5 days.' }),
        ]));
      }, { timeout: 10_000 });

      // Privileged desktop-only methods must fail closed with remote_method_forbidden + setupHint.
      const forbiddenChecks: Array<[string, unknown, string]> = [
        ['connect.accountUnpair', undefined, 'settings.connectors'],
        ['bot.setConnector', { botId: 'writer', connector: 'feishu', enabled: true }, 'settings.connectors'],
        ['feishu.save', { artifactId: 'writer/r1', format: 'markdown', title: 'T', content: 'C', rev: 1 }, 'settings.connectors'],
        ['settings.toolsets', undefined, 'settings.tools'],
        ['permissions.setToolDecision', { expectedRevision: 0, server: 'example-renewals', tool: 'renewals_due', decision: 'deny' }, 'settings.permissions'],
        ['extension.dryRun', { extensionId: 'example-renewals', operationId: 'renewals_due' }, 'settings.permissions'],
        ['routine.dryRun', { botId: 'writer', routineId: 'r1', extensionId: 'example-renewals', operationId: 'renewals_due' }, 'settings.permissions'],
        ['routine.grants', { botId: 'writer' }, 'settings.permissions'],
        ['routine.setGrant', { botId: 'writer', routineId: 'r1', extensionId: 'example-renewals', operationId: 'renewals_due', status: 'granted', expectedDefinitionVersion: 1, expectedBindingDigest: 'sha256:test', expectedGrantRevision: 0 }, 'settings.permissions'],
      ];
      for (const [method, params, setupHint] of forbiddenChecks) {
        await expect(aiphaBee.host.call(method, params)).resolves.toMatchObject({
          ok: false,
          code: 'remote_method_forbidden',
          setupHint,
        });
      }
      expect(aiphaBee.unpairCount).toBe(0);
    } finally {
      await host.close();
    }
  });

  it('Case 2: keeps local Personal Host running through relay offline loss, then reads back authoritative state & idempotent replay on reconnect', { timeout: 60_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('pi');
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => adapters.mockRestore());

    const aiphaBee = createSimulatedAiphaBeeAccount();
    let releaseMeterRead: ((view: ProductMeterView) => void) | undefined;
    let meterCalls = 0;
    const meterReady: ProductMeterView = {
      status: 'available',
      title: 'AiphaBee Meter',
      fetchedAt: '2026-12-12T10:00:00.000Z',
      rows: [{ label: 'Usage', used: 5, pending: 0, limit: 50, unit: 'units', reset: null }],
    };
    const recordedTurnUsage: TurnUsageReport[] = [];

    const host = await composeHost(baseOptions(new InMemoryDeviceCredentialBackend(), {
      widgetServer: widgetTestServer(),
      reportExtensions: progressReports,
      connect: { productAccount: aiphaBee.adapter },
      usage: {
        productMeter: {
          read: () => {
            meterCalls += 1;
            if (meterCalls === 1) {
              return new Promise<ProductMeterView>(resolve => { releaseMeterRead = resolve; });
            }
            return Promise.resolve(meterReady);
          },
        },
        turnUsageSink: {
          recordTurnUsage: report => { recordedTurnUsage.push(report); },
        },
      },
    }));
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5_000) });
      const { handlers } = host.domains;
      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      await handlers['bot.save']({
        id: 'writer',
        name: 'Writer',
        role: 'Analyst',
        persona: 'Concise.',
        model: 'pi',
        autonomy: 'auto',
      });
      const threadId = mainThreadId('writer');

      // 1. Simulate network loss: abort an in-flight Web call while relayState goes offline.
      const webCallerAbort = new AbortController();
      const inflightWebUsage = aiphaBee.host.call('usage.view', { refresh: true }, { signal: webCallerAbort.signal });
      await vi.waitFor(() => expect(releaseMeterRead).toBeDefined());
      aiphaBee.setState({
        state: 'connected',
        accountLabel: 'owner@aiphabee.test',
        pairedAt: '2026-12-10T00:00:00.000Z',
        relayState: 'offline',
      });
      webCallerAbort.abort(new Error('Web relay disconnected'));
      await expect(inflightWebUsage).resolves.toMatchObject({
        ok: false,
        code: 'method_failed',
        message: 'Web relay disconnected',
      });
      releaseMeterRead?.(meterReady);

      // 2. Independent local Personal Host work executes & concludes cleanly without the SaaS relay.
      const localSend = await handlers['thread.send']({
        actionId: 'case2-local-work',
        botId: 'writer',
        threadId,
        text: 'Create local report offline',
      });
      const task = await waitForTask(host, runtime, 0);
      const { reportId } = await createReportInTurn(task.start, 'Offline Renewals');
      await task.session.finish({}, true, 'Offline report complete.');

      await vi.waitFor(async () => {
        const localView = await handlers['board.view']({ botId: 'writer', threadId });
        expect(localView.busy).toBe(false);
        expect(localView.thread?.artifacts).toContain(reportId);
        expect(recordedTurnUsage).toHaveLength(1);
      }, { timeout: 10_000 });
      const startsAfterLocal = runtime.starts.length;
      expect(startsAfterLocal).toBe(1);

      // 3. Reconnect relay: Web reads back authoritative state & replays idempotently without re-dispatch.
      aiphaBee.setState({
        state: 'connected',
        accountLabel: 'owner@aiphabee.test',
        pairedAt: '2026-12-10T00:00:00.000Z',
        relayState: 'connected',
      });

      const webBoard = await aiphaBee.host.call('board.view', { botId: 'writer', threadId });
      expect(webBoard.ok).toBe(true);
      if (!webBoard.ok) throw new Error(webBoard.message);
      expect(webBoard.result.thread?.artifacts).toContain(reportId);
      expect(webBoard.result.thread?.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'reply', text: 'Offline report complete.' }),
        expect.objectContaining({ kind: 'report', key: reportId, title: 'Offline Renewals' }),
      ]));

      const webReport = await aiphaBee.host.call('thread.report', { botId: 'writer', itemKey: reportId });
      expect(webReport).toMatchObject({ ok: true, result: { rev: 1, summary: { blockCount: 1, readyBlockCount: 1 } } });

      const webUsage = await aiphaBee.host.call('usage.view', { refresh: true });
      expect(webUsage).toMatchObject({ ok: true, result: { productMeter: meterReady } });

      // Idempotent replay with same actionId returns the existing turnId without creating a duplicate Turn.
      const replaySame = await aiphaBee.host.call('thread.send', {
        actionId: 'case2-local-work',
        botId: 'writer',
        threadId,
        text: 'Create local report offline',
      });
      expect(replaySame).toEqual({ ok: true, result: { turnId: localSend.turnId } });
      expect(runtime.starts).toHaveLength(startsAfterLocal);

      // Conflicting args for same actionId fail closed.
      const replayConflict = await aiphaBee.host.call('thread.send', {
        actionId: 'case2-local-work',
        botId: 'writer',
        threadId,
        text: 'Mutated conflicting text',
      });
      expect(replayConflict).toMatchObject({
        ok: false,
        code: 'method_failed',
        message: expect.stringContaining('other arguments'),
      });
      expect(runtime.starts).toHaveLength(startsAfterLocal);
    } finally {
      await host.close();
    }
  });

  it('Case 3: fails closed on adapterHost after unpair and reauth_required, revokes inbound MCP keys, and keeps personal Host tasks healthy', { timeout: 60_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('pi');
    Object.defineProperty(runtime, 'descriptor', {
      value: freezeRuntimeAdapterDescriptor({
        ...runtime.descriptor,
        capabilities: { ...runtime.descriptor.capabilities, messageDraft: true },
      }),
    });
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => adapters.mockRestore());

    const aiphaBee = createSimulatedAiphaBeeAccount();
    const inboundProvider: InboundMcpProvider = {
      serverInfo: { name: 'Personal CRM Inbound', version: '1.0.0' },
      scopes: [{ id: 'crm.read', label: 'CRM Read', description: 'Read personal CRM summary' }],
      tools: [{
        scope: 'crm.read',
        definition: { name: 'read_personal_crm', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        call: async () => ({ content: [{ type: 'text', text: 'crm-ok' }] }),
      }],
    };

    const host = await composeHost(baseOptions(new InMemoryDeviceCredentialBackend(), {
      widgetServer: widgetTestServer(),
      reportExtensions: progressReports,
      connect: { productAccount: aiphaBee.adapter, inboundMcp: inboundProvider },
    }));
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5_000) });
      const { handlers } = host.domains;
      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      await handlers['bot.save']({
        id: 'writer',
        name: 'Writer',
        role: 'Analyst',
        persona: 'Concise.',
        model: 'pi',
        autonomy: 'auto',
      });
      const threadId = mainThreadId('writer');

      // Seed history + report on Personal Host before unpair and subscribe to both adapterHost and unscoped remoteBridge.
      const remoteEvents: RemoteBridgeEvent[] = [];
      const localBridgeEvents: RemoteBridgeEvent[] = [];
      const unsubscribeRemote = aiphaBee.host.subscribe(event => remoteEvents.push(event));
      const unsubscribeLocalBridge = host.remoteBridge.subscribe(event => localBridgeEvents.push(event));
      expect(remoteEvents[0]).toMatchObject({ kind: 'state', state: { state: 'running' } });

      await handlers['thread.send']({ actionId: 'case3-seed', botId: 'writer', threadId, text: 'Seed report' });
      const seedTask = await waitForTask(host, runtime, 0);
      const { reportId } = await createReportInTurn(seedTask.start, 'Personal Report');
      await seedTask.session.finish({}, true, 'Seeded personal report.');
      await vi.waitFor(async () => expect((await handlers['board.view']({ botId: 'writer', threadId })).busy).toBe(false), { timeout: 10_000 });
      expect(remoteEvents.some(event => event.kind === 'changed')).toBe(true);

      const viewSpy = vi.spyOn(ConversationService.prototype, 'view');
      const sendSpy = vi.spyOn(ConversationService.prototype, 'send');
      const recordInputSpy = vi.spyOn(HostStore.prototype, 'recordInput');

      // 1. Unpair via connect.accountUnpair (ADR-0065 D2a): adapterHost fails closed without touching handlers or pushing events.
      const unpaired = await handlers['connect.accountUnpair'](undefined);
      expect(unpaired).toMatchObject({ label: 'AiphaBee Cloud', status: { state: 'disconnected' } });
      expect(handlers['connect.view'](undefined)).toMatchObject({
        account: { label: 'AiphaBee Cloud', status: { state: 'disconnected' } },
      });
      const eventsAfterUnpair = remoteEvents.length;
      const localEventsAfterUnpair = localBridgeEvents.length;

      viewSpy.mockClear();
      sendSpy.mockClear();
      recordInputSpy.mockClear();

      for (const [method, params] of [
        ['status', undefined],
        ['board.view', { botId: 'writer', threadId }],
        ['thread.send', { actionId: 'stale-after-unpair', botId: 'writer', threadId, text: 'Should be blocked' }],
        ['usage.view', null],
      ] as const) {
        await expect(aiphaBee.host.call(method, params)).resolves.toEqual({
          ok: false,
          code: 'method_failed',
          message: 'Product account connection is disconnected or requires re-authentication.',
        });
      }
      expect(viewSpy).not.toHaveBeenCalled();
      expect(sendSpy).not.toHaveBeenCalled();
      expect(recordInputSpy).not.toHaveBeenCalled();

      // Personal Bots, history, and reports survive intact; new local work keeps running without leaking events to adapterHost.
      const desktopBoardAfterUnpair = await handlers['board.view']({ botId: 'writer', threadId });
      expect(desktopBoardAfterUnpair.bots.map(b => b.id)).toEqual(['writer']);
      expect(desktopBoardAfterUnpair.thread?.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'reply', text: 'Seeded personal report.' }),
        expect.objectContaining({ kind: 'report', key: reportId }),
      ]));
      expect(handlers['thread.report']({ botId: 'writer', itemKey: reportId })).toMatchObject({ rev: 1 });

      await handlers['thread.send']({ actionId: 'case3-local-after-unpair', botId: 'writer', threadId, text: 'Local after unpair' });
      const afterUnpairTask = await waitForTask(host, runtime, 1);
      // Follow the running Turn on desktop so DraftFollowers actually emits live `draft` + `changed` events on the Host bridge.
      await handlers['board.view']({ botId: 'writer', threadId });
      afterUnpairTask.session.emit({ type: 'progress', text: 'Private local draft while unpaired. ' });
      await vi.waitFor(() => {
        expect(localBridgeEvents.slice(localEventsAfterUnpair)).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'state' }),
          expect.objectContaining({ kind: 'changed' }),
          expect.objectContaining({
            kind: 'draft',
            draft: expect.objectContaining({ text: expect.stringContaining('Private local draft while unpaired.') }),
          }),
        ]));
      }, { timeout: 10_000 });
      await afterUnpairTask.session.finish({}, true, 'Local work succeeded unpaired.');
      await vi.waitFor(async () => {
        const view = await handlers['board.view']({ botId: 'writer', threadId });
        expect(view.busy).toBe(false);
        expect(view.thread?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'reply', text: 'Private local draft while unpaired. Local work succeeded unpaired.' }),
        ]));
      }, { timeout: 10_000 });
      expect(remoteEvents).toHaveLength(eventsAfterUnpair);

      // 2. reauth_required similarly fails closed on adapterHost (calls & pushed events) while Desktop continues, and restores once connected.
      aiphaBee.setState({
        state: 'connected',
        accountLabel: 'owner@aiphabee.test',
        pairedAt: '2026-12-10T00:00:00.000Z',
        relayState: 'connected',
      });
      await expect(aiphaBee.host.call('status', undefined)).resolves.toMatchObject({ ok: true });

      aiphaBee.setState({
        state: 'reauth_required',
        accountLabel: 'owner@aiphabee.test',
        reasonCode: 'token_revoked',
        message: 'Session expired',
      });
      expect(handlers['connect.view'](undefined)).toMatchObject({
        account: { status: { state: 'reauth_required', reasonCode: 'token_revoked' } },
      });
      const eventsAfterReauth = remoteEvents.length;
      const localEventsAfterReauth = localBridgeEvents.length;

      viewSpy.mockClear();
      sendSpy.mockClear();
      recordInputSpy.mockClear();

      await expect(aiphaBee.host.call('status', undefined)).resolves.toMatchObject({ ok: false, code: 'method_failed' });
      await expect(aiphaBee.host.call('board.view', { botId: 'writer', threadId })).resolves.toMatchObject({ ok: false, code: 'method_failed' });
      await expect(aiphaBee.host.call('thread.send', {
        actionId: 'stale-reauth', botId: 'writer', threadId, text: 'Blocked',
      })).resolves.toMatchObject({ ok: false, code: 'method_failed' });
      expect(viewSpy).not.toHaveBeenCalled();
      expect(sendSpy).not.toHaveBeenCalled();
      expect(recordInputSpy).not.toHaveBeenCalled();

      // Desktop local task runs while Web is in reauth_required without pushing state/changed/draft events to adapterHost.
      await handlers['thread.send']({ actionId: 'case3-local-during-reauth', botId: 'writer', threadId, text: 'Local during reauth' });
      const reauthTask = await waitForTask(host, runtime, 2);
      await handlers['board.view']({ botId: 'writer', threadId });
      reauthTask.session.emit({ type: 'progress', text: 'Private local draft during reauth. ' });
      await vi.waitFor(() => {
        expect(localBridgeEvents.slice(localEventsAfterReauth)).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'state' }),
          expect.objectContaining({ kind: 'changed' }),
          expect.objectContaining({
            kind: 'draft',
            draft: expect.objectContaining({ text: expect.stringContaining('Private local draft during reauth.') }),
          }),
        ]));
      }, { timeout: 10_000 });
      await reauthTask.session.finish({}, true, 'Local work finished during reauth.');
      await vi.waitFor(async () => {
        const view = await handlers['board.view']({ botId: 'writer', threadId });
        expect(view.busy).toBe(false);
        expect(view.thread?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'reply', text: 'Private local draft during reauth. Local work finished during reauth.' }),
        ]));
      }, { timeout: 10_000 });
      expect(remoteEvents).toHaveLength(eventsAfterReauth);

      // Restoring connected state re-enables Web readback and live push events on the existing subscription.
      aiphaBee.setState({
        state: 'connected',
        accountLabel: 'owner@aiphabee.test',
        pairedAt: '2026-12-10T00:00:00.000Z',
        relayState: 'connected',
      });
      const restoredBoard = await aiphaBee.host.call('board.view', { botId: 'writer', threadId });
      expect(restoredBoard.ok).toBe(true);
      if (!restoredBoard.ok) throw new Error(restoredBoard.message);
      expect(restoredBoard.result.thread?.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'reply', text: 'Private local draft during reauth. Local work finished during reauth.' }),
      ]));
      const eventsBeforeResumedPush = remoteEvents.length;
      await handlers['thread.markViewed']({ threadId });
      expect(remoteEvents.slice(eventsBeforeResumedPush)).toContainEqual(expect.objectContaining({ kind: 'changed' }));
      unsubscribeRemote();
      unsubscribeLocalBridge();

      // 3. Inbound MCP key creation, revocation, unauthorized audit log, and continued local Personal Host execution.
      const { key, secretOnce } = await handlers['connect.mcpCreateKey']({ name: 'AiphaBee Inbound', scopes: ['crm.read'] });
      const mcpView = await handlers['connect.mcpSetEnabled']({ enabled: true });
      if ('ok' in mcpView || !mcpView.endpointUrl) throw new Error('Inbound MCP did not bind');
      const sendMcp = (method: string, id: number, params?: object, sessionId?: string) =>
        fetch(mcpView.endpointUrl!, inboundMcpPost(
          secretOnce,
          JSON.stringify({ jsonrpc: '2.0', id, method, params }),
          AbortSignal.timeout(15_000),
          sessionId,
        ));

      const init = await sendMcp('initialize', 1, { protocolVersion: '2025-11-25' });
      expect(init.status).toBe(200);
      await init.json();
      const sessionId = init.headers.get('mcp-session-id') ?? undefined;
      const callOk = await sendMcp('tools/call', 2, { name: 'read_personal_crm' }, sessionId);
      expect(callOk.status).toBe(200);
      expect(await callOk.json()).toMatchObject({ result: { content: [{ text: 'crm-ok' }] } });

      await handlers['connect.mcpRevokeKey']({ keyId: key.keyId });
      const deniedAfterRevoke = await sendMcp('tools/list', 3, undefined, sessionId);
      expect(deniedAfterRevoke.status).toBe(401);
      expect(deniedAfterRevoke.headers.get('www-authenticate')).toBe('Bearer realm="byok-inbound-mcp"');

      const log = await handlers['connect.mcpCallLog']({ limit: 50 });
      expect(log).toEqual(expect.arrayContaining([
        expect.objectContaining({ keyId: key.keyId, method: 'tools/call', toolName: 'read_personal_crm', outcome: 'ok' }),
        expect.objectContaining({ outcome: 'unauthorized', httpStatus: 401 }),
      ]));

      // Local Personal Host tasks still run cleanly after inbound MCP key revocation.
      await handlers['thread.send']({ actionId: 'case3-local-after-mcp-revoke', botId: 'writer', threadId, text: 'After MCP revoke' });
      const finalTask = await waitForTask(host, runtime, 3);
      await finalTask.session.finish({}, true, 'Healthy after MCP revoke.');
      await vi.waitFor(async () => expect((await handlers['board.view']({ botId: 'writer', threadId })).busy).toBe(false), { timeout: 10_000 });
    } finally {
      await host.close();
    }
  });

  it('Case 4: enforces single-execution approval consistency across Web and Desktop (sequential & concurrent race) plus Web cancellation', { timeout: 60_000 }, async () => {
    await makeRoot();
    const runtime = new DesktopResultRuntime('pi');
    const adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime]);
    onTestFinished(() => adapters.mockRestore());

    const aiphaBee = createSimulatedAiphaBeeAccount();
    const host = await composeHost(baseOptions(new InMemoryDeviceCredentialBackend(), {
      connect: { productAccount: aiphaBee.adapter },
    }));
    try {
      await host.daemon.whenOpen({ signal: AbortSignal.timeout(5_000) });
      const { handlers } = host.domains;
      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      await handlers['bot.save']({
        id: 'writer',
        name: 'Writer',
        role: 'Analyst',
        persona: 'Concise.',
        model: 'pi',
        autonomy: 'auto',
      });
      const mainId = mainThreadId('writer');

      const waitForThreadTask = async (botId: string, threadId: string, turnId?: string) => {
        return await vi.waitFor(async () => {
          const view = await handlers['board.view']({ botId, threadId });
          const working = view.thread?.items.find(i => i.kind === 'working' && (turnId === undefined || i.turnId === turnId));
          if (!working || working.kind !== 'working' || !working.taskId) {
            throw new Error(`Thread ${threadId} has no working taskId yet`);
          }
          const start = runtime.starts.find(s => s.manifest.taskId === working.taskId);
          const tasks = host.daemon.tasks();
          if (!start || !tasks.some(t => t.taskId === working.taskId && t.state === 'Running')) {
            throw new Error(
              `Task ${working.taskId} has not reached Running (starts=${runtime.starts.length}, daemon=${JSON.stringify(tasks.map(t => ({ id: t.taskId, state: t.state })))})`,
            );
          }
          const session = runtime.sessions.get(working.taskId);
          if (!session) throw new Error(`Session for ${working.taskId} not found`);
          return { start, taskId: working.taskId, turnId: working.turnId, session };
        }, { timeout: 20_000 });
      };

      const waitPendingApproval = async (taskId: string) => {
        return await vi.waitFor(async () => {
          const [webCard, desktopCard] = await Promise.all([
            aiphaBee.host.call('activity.card', { taskId }),
            handlers['activity.card']({ taskId }),
          ]);
          const webPending = webCard.ok ? webCard.result.approvals?.items.find(i => i.status === 'pending')?.approvalId : undefined;
          const deskPending = desktopCard.approvals?.items.find(i => i.status === 'pending')?.approvalId;
          if (!webPending || webPending !== deskPending) throw new Error('Approval not visible to both Web and Desktop');
          return webPending;
        }, { timeout: 5_000 });
      };

      // A1. Sequential duplicate activity.approve: executes once, both Web and Desktop observe settled state.
      const s1 = await handlers['thread.send']({ actionId: 'case4-seq', botId: 'writer', threadId: mainId, text: 'Seq approval' });
      const t1 = await waitForThreadTask('writer', mainId, s1.turnId);
      let seqExecutions = 0;
      const seqAuth = host.daemon.requestToolAuthorization(t1.taskId, 'Run seq CRM action?', AbortSignal.timeout(10_000))
        .then(verdict => {
          if (verdict.approved) seqExecutions += 1;
          return verdict;
        });
      const approval1 = await waitPendingApproval(t1.taskId);

      await expect(aiphaBee.host.call('activity.approve', { taskId: t1.taskId, approvalId: approval1 })).resolves.toEqual({
        ok: true,
        result: null,
      });
      await expect(seqAuth).resolves.toEqual({ approved: true });
      await expect(handlers['activity.approve']({ taskId: t1.taskId, approvalId: approval1 })).resolves.toBeNull();
      expect(seqExecutions).toBe(1);

      const [webCards1, desktopCards1] = await Promise.all([
        aiphaBee.host.call('activity.cards', undefined),
        handlers['activity.cards'](undefined),
      ]);
      expect(webCards1.ok).toBe(true);
      if (!webCards1.ok) throw new Error(webCards1.message);
      expect(webCards1.result.find(c => c.taskId === t1.taskId)?.approvals?.items[0]?.status).toBe('approved');
      expect(desktopCards1.find(c => c.taskId === t1.taskId)?.approvals?.items[0]?.status).toBe('approved');
      await t1.session.finish({}, true, 'Seq done.');
      await vi.waitFor(async () => expect((await handlers['board.view']({ botId: 'writer', threadId: mainId })).busy).toBe(false), { timeout: 10_000 });

      // A2. Concurrent same-decision race on activity.approve: executes once.
      const s2 = await handlers['thread.send']({ actionId: 'case4-race-same', botId: 'writer', threadId: mainId, text: 'Concurrent approve' });
      const t2 = await waitForThreadTask('writer', mainId, s2.turnId);
      let raceSameExecutions = 0;
      const raceSameAuth = host.daemon.requestToolAuthorization(t2.taskId, 'Run concurrent approve?', AbortSignal.timeout(10_000))
        .then(verdict => {
          if (verdict.approved) raceSameExecutions += 1;
          return verdict;
        });
      const approval2 = await waitPendingApproval(t2.taskId);

      const [webSame, deskSame] = await Promise.allSettled([
        aiphaBee.host.call('activity.approve', { taskId: t2.taskId, approvalId: approval2 }),
        handlers['activity.approve']({ taskId: t2.taskId, approvalId: approval2 }),
      ]);
      expect(webSame).toMatchObject({ status: 'fulfilled', value: { ok: true, result: null } });
      expect(deskSame).toMatchObject({ status: 'fulfilled', value: null });
      await expect(raceSameAuth).resolves.toEqual({ approved: true });
      expect(raceSameExecutions).toBe(1);
      await t2.session.finish({}, true, 'Concurrent same done.');
      await vi.waitFor(async () => expect((await handlers['board.view']({ botId: 'writer', threadId: mainId })).busy).toBe(false), { timeout: 10_000 });

      // A3. Concurrent conflicting race (Web approve vs Desktop reject): winner succeeds, loser fails closed, views match.
      const s3 = await handlers['thread.send']({ actionId: 'case4-race-conflict', botId: 'writer', threadId: mainId, text: 'Conflict race' });
      const t3 = await waitForThreadTask('writer', mainId, s3.turnId);
      let conflictExecutions = 0;
      const conflictAuth = host.daemon.requestToolAuthorization(t3.taskId, 'Run conflicting approval?', AbortSignal.timeout(10_000))
        .then(verdict => {
          if (verdict.approved) conflictExecutions += 1;
          return verdict;
        });
      const approval3 = await waitPendingApproval(t3.taskId);

      const [webApproveRace, deskRejectRace] = await Promise.allSettled([
        aiphaBee.host.call('activity.approve', { taskId: t3.taskId, approvalId: approval3 }),
        handlers['activity.reject']({ taskId: t3.taskId, approvalId: approval3, reason: 'desktop-declined' }),
      ]);
      const verdict3 = await conflictAuth;
      const webWon = webApproveRace.status === 'fulfilled' && webApproveRace.value.ok === true;
      if (webWon) {
        expect(deskRejectRace.status).toBe('rejected');
        expect(verdict3).toEqual({ approved: true });
        expect(conflictExecutions).toBe(1);
      } else {
        expect(webApproveRace).toMatchObject({ status: 'fulfilled', value: { ok: false, code: 'method_failed' } });
        expect(deskRejectRace).toMatchObject({ status: 'fulfilled', value: null });
        expect(verdict3).toMatchObject({ approved: false });
        expect(conflictExecutions).toBe(0);
      }
      const [webCard3, deskCard3] = await Promise.all([
        aiphaBee.host.call('activity.card', { taskId: t3.taskId }),
        handlers['activity.card']({ taskId: t3.taskId }),
      ]);
      expect(webCard3.ok).toBe(true);
      if (!webCard3.ok) throw new Error(webCard3.message);
      const expectedStatus = webWon ? 'approved' : 'rejected';
      expect(webCard3.result.approvals?.items[0]?.status).toBe(expectedStatus);
      expect(deskCard3.approvals?.items[0]?.status).toBe(expectedStatus);
      await t3.session.finish({}, true, 'Conflict done.');
      await vi.waitFor(async () => expect((await handlers['board.view']({ botId: 'writer', threadId: mainId })).busy).toBe(false), { timeout: 10_000 });

      // B. Single-execution thread.decideCard (sequential duplicate + concurrent conflict) on real create_bot cards
      // using a dedicated builder Bot so executor-to-main thread_report debouncing stays isolated from writer.
      await handlers['bot.save']({
        id: 'builder',
        name: 'Builder',
        role: 'Bot Builder',
        persona: 'Concise.',
        model: 'pi',
        autonomy: 'auto',
      });
      const { threadId: execThread } = await handlers['thread.open']({
        requestId: 'case4-exec-thread',
        botId: 'builder',
        title: 'Bot Builder',
        provider: 'pi',
      });
      const sc1 = await handlers['thread.send']({ actionId: 'case4-card-seq', botId: 'builder', threadId: execThread, text: 'Create BotSeq' });
      const tCard1 = await waitForThreadTask('builder', execThread, sc1.turnId);
      await tCard1.session.finish({
        confirmable_action: [{
          action: 'create_bot',
          summary: 'Create BotSeq',
          draft: { name: 'BotSeq', role: 'Helper', persona: 'Concise.', model: 'pi', tools: [], skills: [], autonomy: 'observe' },
        }],
      }, true, 'Ready to create BotSeq.');

      const cardId1 = await vi.waitFor(async () => {
        const [webBoard, deskBoard] = await Promise.all([
          aiphaBee.host.call('board.view', { botId: 'builder', threadId: execThread }),
          handlers['board.view']({ botId: 'builder', threadId: execThread }),
        ]);
        const webCard = webBoard.ok ? webBoard.result.thread?.items.find(i => i.kind === 'card' && i.phase === 'pending') : undefined;
        const deskCard = deskBoard.thread?.items.find(i => i.kind === 'card' && i.phase === 'pending');
        if (!webCard || webCard.kind !== 'card' || !deskCard || deskCard.kind !== 'card' || webCard.id !== deskCard.id) {
          throw new Error('Pending card not visible on both Web and Desktop');
        }
        return webCard.id;
      }, { timeout: 10_000 });

      const saveBotSpy = vi.spyOn(HostStore.prototype, 'saveBot');
      saveBotSpy.mockClear();

      await expect(aiphaBee.host.call('thread.decideCard', { cardId: cardId1, decision: 'confirmed' })).resolves.toEqual({
        ok: true,
        result: null,
      });
      await expect(handlers['thread.decideCard']({ cardId: cardId1, decision: 'confirmed' })).resolves.toBeNull();
      await expect(aiphaBee.host.call('thread.decideCard', { cardId: cardId1, decision: 'rejected' })).resolves.toMatchObject({
        ok: false,
        code: 'invalid_params',
        message: expect.stringContaining('card_decided'),
      });

      await vi.waitFor(async () => {
        const [webBoard, deskBoard] = await Promise.all([
          aiphaBee.host.call('board.view', { botId: 'builder', threadId: execThread }),
          handlers['board.view']({ botId: 'builder', threadId: execThread }),
        ]);
        expect(webBoard.ok).toBe(true);
        if (!webBoard.ok) return;
        expect(webBoard.result.bots.filter(b => b.name === 'BotSeq')).toHaveLength(1);
        expect(deskBoard.bots.filter(b => b.name === 'BotSeq')).toHaveLength(1);
        expect(webBoard.result.thread?.items.find(i => i.kind === 'card' && i.id === cardId1)).toMatchObject({ phase: 'succeeded' });
        expect(deskBoard.thread?.items.find(i => i.kind === 'card' && i.id === cardId1)).toMatchObject({ phase: 'succeeded' });
      }, { timeout: 10_000 });
      expect(saveBotSpy).toHaveBeenCalledTimes(1);

      // Drain the action_result turn spawned by create_bot settlement before issuing the next turn on execThread.
      const actionResult1 = await waitForThreadTask('builder', execThread);
      await actionResult1.session.finish({}, true, 'BotSeq created.');
      await vi.waitFor(async () => {
        expect((await handlers['board.view']({ botId: 'builder', threadId: execThread })).thread?.cancellable).toEqual([]);
      }, { timeout: 10_000 });

      // Concurrent conflicting race on thread.decideCard (Web confirmed vs Desktop rejected).
      const sc2 = await handlers['thread.send']({ actionId: 'case4-card-race', botId: 'builder', threadId: execThread, text: 'Create BotRace' });
      const tCard2 = await waitForThreadTask('builder', execThread, sc2.turnId);
      await tCard2.session.finish({
        confirmable_action: [{
          action: 'create_bot',
          summary: 'Create BotRace',
          draft: { name: 'BotRace', role: 'Helper', persona: 'Concise.', model: 'pi', tools: [], skills: [], autonomy: 'observe' },
        }],
      }, true, 'Ready to create BotRace.');

      const cardId2 = await vi.waitFor(async () => {
        const deskBoard = await handlers['board.view']({ botId: 'builder', threadId: execThread });
        const pending = deskBoard.thread?.items.find(i => i.kind === 'card' && i.phase === 'pending');
        if (!pending || pending.kind !== 'card') throw new Error('Second pending card not ready');
        return pending.id;
      }, { timeout: 10_000 });

      saveBotSpy.mockClear();
      const [webCardRace, deskCardRace] = await Promise.allSettled([
        aiphaBee.host.call('thread.decideCard', { cardId: cardId2, decision: 'confirmed' }),
        handlers['thread.decideCard']({ cardId: cardId2, decision: 'rejected' }),
      ]);
      const cardConfirmedWon = webCardRace.status === 'fulfilled' && webCardRace.value.ok === true;
      if (cardConfirmedWon) {
        expect(deskCardRace.status).toBe('rejected');
      } else {
        expect(webCardRace).toMatchObject({ status: 'fulfilled', value: { ok: false, code: 'invalid_params' } });
        expect(deskCardRace).toMatchObject({ status: 'fulfilled', value: null });
      }
      await vi.waitFor(async () => {
        const [webBoard, deskBoard] = await Promise.all([
          aiphaBee.host.call('board.view', { botId: 'builder', threadId: execThread }),
          handlers['board.view']({ botId: 'builder', threadId: execThread }),
        ]);
        expect(webBoard.ok).toBe(true);
        if (!webBoard.ok) return;
        const webCard = webBoard.result.thread?.items.find(i => i.kind === 'card' && i.id === cardId2);
        const deskCard = deskBoard.thread?.items.find(i => i.kind === 'card' && i.id === cardId2);
        const expectedPhase = cardConfirmedWon ? 'succeeded' : 'rejected';
        expect(webCard).toMatchObject({ phase: expectedPhase });
        expect(deskCard).toMatchObject({ phase: expectedPhase });
        const expectedCount = cardConfirmedWon ? 1 : 0;
        expect(webBoard.result.bots.filter(b => b.name === 'BotRace')).toHaveLength(expectedCount);
        expect(deskBoard.bots.filter(b => b.name === 'BotRace')).toHaveLength(expectedCount);
      }, { timeout: 10_000 });
      expect(saveBotSpy).toHaveBeenCalledTimes(cardConfirmedWon ? 1 : 0);

      const actionResult2 = await waitForThreadTask('builder', execThread);
      await actionResult2.session.finish({}, true, cardConfirmedWon ? 'BotRace created.' : 'BotRace rejected.');
      await vi.waitFor(async () => {
        expect((await handlers['board.view']({ botId: 'builder', threadId: execThread })).thread?.cancellable).toEqual([]);
      }, { timeout: 10_000 });

      // C. Web cancellation: adapterHost.call('thread.cancel', ...) stops an active Turn cleanly on both views without re-dispatch.
      const { turnId: cancelTurnId } = await handlers['thread.send']({
        actionId: 'case4-web-cancel',
        botId: 'writer',
        threadId: mainId,
        text: 'Long task to cancel',
      });
      await waitForThreadTask('writer', mainId, cancelTurnId);
      const startsBeforeCancel = runtime.starts.length;
      const writerStartsBeforeCancel = runtime.starts
        .filter(s => s.manifest.agentRef?.agentId === 'writer')
        .map(s => s.manifest.taskId);
      expect(writerStartsBeforeCancel).toHaveLength(4);

      const cancelResult = await aiphaBee.host.call('thread.cancel', { turnId: cancelTurnId });
      expect(cancelResult).toMatchObject({ ok: true, result: { turnId: cancelTurnId } });

      await vi.waitFor(async () => {
        const [webBoard, deskBoard] = await Promise.all([
          aiphaBee.host.call('board.view', { botId: 'writer', threadId: mainId }),
          handlers['board.view']({ botId: 'writer', threadId: mainId }),
        ]);
        expect(webBoard.ok).toBe(true);
        if (!webBoard.ok) return;
        expect(webBoard.result.thread?.cancellable).toEqual([]);
        expect(deskBoard.thread?.cancellable).toEqual([]);
        expect(webBoard.result.thread?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'ended', end: expect.objectContaining({ turnId: cancelTurnId, conclusion: 'cancelled' }) }),
        ]));
        expect(deskBoard.thread?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'ended', end: expect.objectContaining({ turnId: cancelTurnId, conclusion: 'cancelled' }) }),
        ]));
      }, { timeout: 10_000 });
      // Writer must have zero re-dispatches after cancellation; any additional runtime start
      // during Section C can only be builder's debounced executor-to-main thread_report from Section B.
      const writerStartsAfterCancel = runtime.starts
        .filter(s => s.manifest.agentRef?.agentId === 'writer')
        .map(s => s.manifest.taskId);
      expect(writerStartsAfterCancel).toEqual(writerStartsBeforeCancel);
      for (const extra of runtime.starts.slice(startsBeforeCancel)) {
        expect(extra.manifest.agentRef?.agentId).toBe('builder');
        expect(extra.manifest.homeAccess).toBeUndefined();
        expect(extra.kind).toBe('instruction');
        if (extra.kind === 'instruction') {
          const requestSection = extra.instruction.split('\n\nContextPack:\n')[0] ?? '';
          expect(requestSection).toContain('Request:\n--- thread report 1 (');
          expect(requestSection).toContain(`"threadId":"${execThread}"`);
        }
      }
    } finally {
      await host.close();
    }
  });

  it.skipIf(process.platform === 'win32')('Case 5: persists CLI save receipts across restarts, handles lost receipt before SQLite commit, and isolates Account B with same-title docs', { timeout: 90_000 }, async () => {
    await makeRoot();
    const deviceCredentials = new InMemoryDeviceCredentialBackend();
    const runtime1 = new DesktopResultRuntime('pi');
    let adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime1]);
    onTestFinished(() => adapters.mockRestore());

    // Install fake lark-cli binary in hostStorageRoot for real CliConnectorService inside composeHost.
    const pin = pins.feishu;
    const cliPrefix = path.join(root, 'home', 'host', 'tools', pin.binary);
    const cliPkg = path.join(cliPrefix, 'lib', 'node_modules', pin.package);
    await mkdir(path.join(cliPkg, pin.nativeDirectory), { recursive: true });
    await writeFile(path.join(cliPkg, 'package.json'), JSON.stringify({ version: pin.version }));
    const cliBin = path.join(cliPkg, pin.nativeDirectory, pin.binary);
    await writeFile(cliBin, `#!${process.execPath}\n${FAKE_LARK_CLI}`, { mode: 0o700 });
    await chmod(cliBin, 0o700);
    const cliConfigDir = path.join(cliPrefix, 'config');
    const remoteStateFile = path.join(cliConfigDir, 'fake-remote-state.json');
    const readRemoteState = async () => JSON.parse(await readFile(remoteStateFile, 'utf8')) as {
      activeAccount: string;
      nextDoc: number;
      docs: Record<string, { docId: string; owner: string; title: string; content: string; url: string; updates: number }>;
      calls: Array<{ account: string; args: string[] }>;
    };
    const updateRemoteState = async (
      mutate: (state: Awaited<ReturnType<typeof readRemoteState>>) => void,
    ) => {
      const st = await readRemoteState();
      mutate(st);
      await writeFile(remoteStateFile, JSON.stringify(st, null, 2));
    };

    const aiphaBee = createSimulatedAiphaBeeAccount();
    const hostOptions = (): HostCompositionOptions => baseOptions(deviceCredentials, {
      widgetServer: widgetTestServer(),
      reportExtensions: progressReports,
      connect: { productAccount: aiphaBee.adapter },
    });

    // 1. Host 1: create Bot, run 2 Turns producing reports r1 and r2, commit CLI receipt for r1 under Account A.
    const host1 = await composeHost(hostOptions());
    let turn1Id: string;
    let turn2Id: string;
    let r1Key: string;
    let r2Key: string;
    const threadId = mainThreadId('writer');
    try {
      await host1.daemon.whenOpen({ signal: AbortSignal.timeout(5_000) });
      const { handlers } = host1.domains;
      await handlers['settings.setProviders'](PI_PROVIDER_CONFIG);
      await handlers['bot.save']({
        id: 'writer',
        name: 'Writer',
        role: 'Analyst',
        persona: 'Concise.',
        model: 'pi',
        autonomy: 'auto',
      });

      turn1Id = (await handlers['thread.send']({ actionId: 'case5-t1', botId: 'writer', threadId, text: 'Build r1' })).turnId;
      const t1 = await waitForTask(host1, runtime1, 0);
      r1Key = (await createReportInTurn(t1.start, 'Quarterly Backfill')).reportId;
      await t1.session.finish({}, true, 'Report r1 ready.');
      await vi.waitFor(async () => expect((await handlers['board.view']({ botId: 'writer', threadId })).busy).toBe(false), { timeout: 10_000 });

      turn2Id = (await handlers['thread.send']({ actionId: 'case5-t2', botId: 'writer', threadId, text: 'Build r2' })).turnId;
      const t2 = await waitForTask(host1, runtime1, 1);
      r2Key = (await createReportInTurn(t2.start, 'Shared Title Report')).reportId;
      await t2.session.finish({}, true, 'Report r2 ready.');
      await vi.waitFor(async () => expect((await handlers['board.view']({ botId: 'writer', threadId })).busy).toBe(false), { timeout: 10_000 });

      const savedR1 = await handlers['feishu.save']({
        artifactId: `writer/${r1Key}`,
        format: 'markdown',
        title: 'Quarterly Backfill',
        content: '# Backfill Rev 1',
        rev: 1,
      });
      expect(savedR1).toEqual({ url: 'https://feishu.example/doc/doc-1', rev: 1 });
    } finally {
      await host1.close();
    }

    // 2. Host 2 restart: verify committed receipt survived & updates doc-1 in place, then simulate lost receipt on r2.
    adapters.mockRestore();
    const runtime2 = new DesktopResultRuntime('pi');
    adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime2]);

    const host2 = await composeHost(hostOptions());
    try {
      await host2.daemon.whenOpen({ signal: AbortSignal.timeout(5_000) });
      const { handlers } = host2.domains;

      expect(await handlers['feishu.saved']({ artifactId: `writer/${r1Key}`, format: 'markdown' })).toEqual({
        url: 'https://feishu.example/doc/doc-1',
        rev: 1,
      });
      const updatedR1 = await handlers['feishu.save']({
        artifactId: `writer/${r1Key}`,
        format: 'markdown',
        title: 'Quarterly Backfill',
        content: '# Backfill Rev 2',
        rev: 2,
      });
      expect(updatedR1).toEqual({ url: 'https://feishu.example/doc/doc-1', rev: 2 });

      const remoteAfterUpdate = await readRemoteState();
      expect(remoteAfterUpdate.docs['doc-1']).toMatchObject({
        docId: 'doc-1',
        owner: 'ou_acct_a',
        content: '# Backfill Rev 2',
        updates: 1,
      });
      expect(remoteAfterUpdate.calls.some(c => c.args.includes('+update') && c.args.includes('doc-1'))).toBe(true);

      // (b) Remote create succeeds (doc-2 created), then artifacts.put throws before SQLite commit.
      vi.spyOn(HostStore.prototype, 'putCliArtifactSave').mockImplementationOnce(() => {
        throw new Error('Simulated crash before SQLite receipt commit');
      });
      await expect(handlers['feishu.save']({
        artifactId: `writer/${r2Key}`,
        format: 'markdown',
        title: 'Shared Title Report',
        content: '# Lost Receipt Body',
        rev: 1,
      })).rejects.toMatchObject({ code: 'method_failed' });

      expect(await handlers['feishu.saved']({ artifactId: `writer/${r2Key}`, format: 'markdown' })).toBeNull();
      const remoteAfterLost = await readRemoteState();
      expect(remoteAfterLost.docs['doc-2']).toMatchObject({
        docId: 'doc-2',
        owner: 'ou_acct_a',
        title: 'Shared Title Report',
      });
    } finally {
      await host2.close();
    }

    // 3. Host 3 restart recovery: single-Host ownership, zero duplicate Turns/re-dispatch, Account B isolation.
    adapters.mockRestore();
    const runtime3 = new DesktopResultRuntime('pi');
    adapters = vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([runtime3]);

    const host3 = await composeHost(hostOptions());
    try {
      await host3.daemon.whenOpen({ signal: AbortSignal.timeout(5_000) });
      const { handlers } = host3.domains;

      // Zero duplicate Turns or cross-Host re-dispatch on restart.
      expect(runtime3.starts).toHaveLength(0);
      await expect(handlers['thread.send']({
        actionId: 'case5-t1', botId: 'writer', threadId, text: 'Build r1',
      })).resolves.toEqual({ turnId: turn1Id });
      await expect(handlers['thread.send']({
        actionId: 'case5-t2', botId: 'writer', threadId, text: 'Build r2',
      })).resolves.toEqual({ turnId: turn2Id });
      expect(runtime3.starts).toHaveLength(0);

      // Recovers all Bots, conversation history, and reports across both Desktop & Web.
      const [webBoard, deskBoard] = await Promise.all([
        aiphaBee.host.call('board.view', { botId: 'writer', threadId }),
        handlers['board.view']({ botId: 'writer', threadId }),
      ]);
      expect(webBoard.ok).toBe(true);
      if (!webBoard.ok) throw new Error(webBoard.message);
      for (const board of [webBoard.result, deskBoard]) {
        expect(board.bots.map(b => b.id)).toEqual(['writer']);
        expect(board.thread?.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ kind: 'reply', text: 'Report r1 ready.' }),
          expect.objectContaining({ kind: 'reply', text: 'Report r2 ready.' }),
          expect.objectContaining({ kind: 'report', key: r1Key }),
          expect.objectContaining({ kind: 'report', key: r2Key }),
        ]));
      }
      await expect(aiphaBee.host.call('thread.report', { botId: 'writer', itemKey: r1Key })).resolves.toMatchObject({ ok: true, result: { rev: 1 } });
      await expect(aiphaBee.host.call('thread.report', { botId: 'writer', itemKey: r2Key })).resolves.toMatchObject({ ok: true, result: { rev: 1 } });

      // Switch to Account B with a pre-existing same-title doc: Account B never claims Account A's lost or committed receipt.
      await updateRemoteState(st => {
        st.activeAccount = 'ou_acct_b';
        st.docs['doc-b-same-title'] = {
          docId: 'doc-b-same-title',
          owner: 'ou_acct_b',
          title: 'Shared Title Report',
          content: '# Pre-existing Account B doc',
          url: 'https://feishu.example/doc/doc-b-same-title',
          updates: 0,
        };
      });

      expect(await handlers['feishu.saved']({ artifactId: `writer/${r1Key}`, format: 'markdown' })).toBeNull();
      expect(await handlers['feishu.saved']({ artifactId: `writer/${r2Key}`, format: 'markdown' })).toBeNull();

      const savedByB = await handlers['feishu.save']({
        artifactId: `writer/${r2Key}`,
        format: 'markdown',
        title: 'Shared Title Report',
        content: '# Account B independent copy',
        rev: 1,
      });
      expect(savedByB).toEqual({ url: 'https://feishu.example/doc/doc-3', rev: 1 });

      const finalRemote = await readRemoteState();
      expect(finalRemote.docs['doc-2']).toMatchObject({ owner: 'ou_acct_a', content: '# Lost Receipt Body', updates: 0 });
      expect(finalRemote.docs['doc-b-same-title']).toMatchObject({ owner: 'ou_acct_b', updates: 0 });
      expect(finalRemote.docs['doc-3']).toMatchObject({ owner: 'ou_acct_b', content: '# Account B independent copy' });
      expect(finalRemote.calls.filter(c => c.account === 'ou_acct_b' && c.args.includes('+update'))).toEqual([]);

      // Switch back to Account A: r1 still updates doc-1, and r2 still has no receipt (Account B never touched it).
      await updateRemoteState(st => { st.activeAccount = 'ou_acct_a'; });
      expect(await handlers['feishu.saved']({ artifactId: `writer/${r1Key}`, format: 'markdown' })).toEqual({
        url: 'https://feishu.example/doc/doc-1',
        rev: 2,
      });
      expect(await handlers['feishu.saved']({ artifactId: `writer/${r2Key}`, format: 'markdown' })).toBeNull();
    } finally {
      await host3.close();
    }

    const db = new DatabaseSync(path.join(root, 'home', 'host', 'store.sqlite'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT connector, account, artifact_id, format, remote_id, rev FROM cli_artifact_saves ORDER BY account, artifact_id').all() as Array<{
        connector: string; account: string; artifact_id: string; format: string; remote_id: string; rev: number;
      }>;
      expect(rows).toEqual([
        { connector: 'feishu', account: JSON.stringify(['app1', 'ou_acct_a']), artifact_id: `writer/${r1Key}`, format: 'markdown', remote_id: 'doc-1', rev: 2 },
        { connector: 'feishu', account: JSON.stringify(['app1', 'ou_acct_b']), artifact_id: `writer/${r2Key}`, format: 'markdown', remote_id: 'doc-3', rev: 1 },
      ]);
    } finally {
      db.close();
    }
  });
});
