import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  CONFIGURED_TOOLSETS_MAX_ITEMS,
  EXTENDED_TOOLSET_SELECTION_CAPABILITY,
  RequiredToolsetsSchema,
  createEnvelope,
  requiredReceiverCapabilities,
  type Envelope,
  type TaskOfferPlainPayload,
} from '@byok-sdk/protocol';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { testHarnesses, acceptClaimSettlement, testIngressBudget } from '../../__tests__/fixtures/activity-ingress.js';
import { testScratchOwner } from '../../__tests__/fixtures/execution-scratch.js';
import { FRESH_OFFER, freshOfferEgressDeps } from '../../__tests__/fixtures/fresh-offer.js';
import { StubRuntimeAdapter } from '../../__tests__/fixtures/stub-adapter.js';
import { freshTestAgentRef, testAgentHomeDeps } from '../../__tests__/fixtures/test-agent.js';
import { advertiseEveryDeviceFlag } from '../../__tests__/support/advertised-capabilities.js';
import { McpStdioClient } from '../../mcp/client.js';
import { HUB_CALL_TOOL, HUB_SEARCH_TOOL, serveMcpHub, type McpHubCatalogBinding } from '../../mcp/hub/index.js';
import { startMcpLoopbackGateway, type McpLoopbackGateway } from '../../mcp/loopback-gateway.js';
import {
  freezeRuntimeAdapterDescriptor,
  type McpRemoteClient,
  type McpServerConfig,
  type McpToolsetConnection,
  type RuntimeAdapter,
  type RuntimeDetectResult,
} from '../../types.js';
import { ApprovalRegistry } from '../approvals.js';
import { createControlMethods } from '../create-daemon/control-methods.js';
import type { DaemonScope } from '../create-daemon/scope.js';
import { startControlServer } from '../control-server.js';
import { exportPrivateKeyPem, generateDeviceKeyPair } from '../device-keys.js';
import type { DaemonEffectiveRuntime } from '../config-schema/effective.js';
import { SEARCH_RUNTIME_EVIDENCE } from '../search-runtime-evidence.js';
import {
  matchSearchRuntimeEvidence,
  projectSearchMcpEnvironment,
  searchRuntimeCandidates,
  type SearchRuntimeEvidence,
} from '../search-runtime-qualification.js';
import { TaskRunner } from '../task-runner.js';
import type { TaskRunnerDeps } from '../task-runner/deps.js';
import { McpToolsetRegistry, McpToolsetValidationError } from '../toolset-registry.js';

const SEARCH_UNAVAILABLE_REASON = 'MCP search exposure is unavailable on this device for the requested runtime or version';
const HUB_BIN = fileURLToPath(new URL('../../../dist/bin/byok-mcp-hub.js', import.meta.url));

const FIXTURE_SERVER_SOURCE = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [logFile, serverName, rawToolCount] = process.argv.slice(2);
const toolCount = Math.max(1, Number(rawToolCount || '4'));

function record(event, extra = {}) {
  appendFileSync(logFile, JSON.stringify({ event, serverName, pid: process.pid, ts: Date.now(), ...extra }) + '\\n');
}

const tools = Array.from({ length: toolCount }, (_, index) => ({
  name: index === 0 ? 'echo' : \`tool_\${index}\`,
  description: \`Deterministic \${serverName} fixture tool \${index}\`,
  inputSchema: {
    type: 'object',
    properties: { value: { type: 'string' } },
    additionalProperties: false,
  },
}));

record('start');

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    record('initialize');
    reply(msg.id, {
      protocolVersion: msg.params?.protocolVersion ?? '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: serverName, version: '1.0.0' },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    record('tools/list');
    reply(msg.id, { tools });
    return;
  }
  if (msg.method === 'tools/call') {
    const tool = msg.params?.name ?? 'echo';
    record('tools/call', { tool });
    const payload = { serverName, tool, args: msg.params?.arguments ?? {}, pid: process.pid };
    reply(msg.id, {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    });
    return;
  }
  if (msg.method === 'ping') {
    reply(msg.id, {});
    return;
  }
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: \`Unsupported method: \${msg.method}\` },
  }) + '\\n');
});

process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
`;

interface Receipt {
  readonly event: 'start' | 'initialize' | 'tools/list' | 'tools/call';
  readonly serverName: string;
  readonly pid: number;
  readonly ts: number;
  readonly tool?: string;
}

let fixtureDir = '';
let fixtureScript = '';
const cleanupTasks: Array<() => Promise<void>> = [];

beforeAll(async () => {
  fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'r4a-mcp-fixture-'));
  fixtureScript = path.join(fixtureDir, 'mcp-stdio-fixture.mjs');
  await writeFile(fixtureScript, FIXTURE_SERVER_SOURCE, 'utf8');
});

afterEach(async () => {
  while (cleanupTasks.length > 0) {
    await cleanupTasks.pop()!().catch(() => undefined);
  }
});

afterAll(async () => {
  if (fixtureDir) {
    await rm(fixtureDir, { recursive: true, force: true });
  }
});

function roundMs(value: number): number {
  return Number(value.toFixed(2));
}

function summarizeMs(samples: readonly number[]): { readonly n: number; readonly p50: number; readonly p95: number; readonly min: number; readonly max: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (pct: number) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1))]!;
  return {
    n: sorted.length,
    p50: roundMs(pick(50)),
    p95: roundMs(pick(95)),
    min: roundMs(sorted[0]!),
    max: roundMs(sorted[sorted.length - 1]!),
  };
}

function logMetrics(label: string, data: Record<string, unknown>): void {
  process.stdout.write(`[r4a-metrics] ${label} ${JSON.stringify(data)}\n`);
}

function newLogFile(prefix: string): string {
  return path.join(fixtureDir, `${prefix}-${crypto.randomUUID()}.jsonl`);
}

async function readReceipts(logFile: string): Promise<Receipt[]> {
  const raw = await readFile(logFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Receipt);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForAllExited(logFile: string): Promise<number[]> {
  const receipts = await readReceipts(logFile);
  const pids = [...new Set(receipts.filter((r) => r.event === 'start').map((r) => r.pid))];
  await expect.poll(() => pids.filter(pidAlive), { timeout: 5_000, interval: 20 }).toEqual([]);
  return pids;
}

class ConfigurableAdapter extends StubRuntimeAdapter {
  declare readonly descriptor: StubRuntimeAdapter['descriptor'];

  constructor(
    id: string,
    detectResult: RuntimeDetectResult,
    options: {
      readonly requiresObservation: boolean;
      readonly loopbackGateway: boolean;
      readonly mcpToolApprovals?: boolean;
    },
  ) {
    super(
      id,
      detectResult,
      { steer: false, resume: true, approvalInteractive: false, mcpToolsets: true, toolAuthorizationAuto: true },
      options.requiresObservation,
    );
    this.descriptor = freezeRuntimeAdapterDescriptor({
      ...this.descriptor,
      mcpLoopbackGateway: options.loopbackGateway,
      ...(options.mcpToolApprovals ? { mcpToolApprovals: true } : {}),
    });
  }
}

function makeServerConfig(logFile: string, serverName: string, toolCount = 4, approveTools?: readonly string[]) {
  return {
    mcpServers: {
      [serverName]: {
        command: process.execPath,
        args: [fixtureScript, logFile, serverName, String(toolCount)],
        ...(approveTools ? { approveTools } : {}),
      },
    },
  };
}

function makeRunner(
  adapters: RuntimeAdapter[],
  registry: McpToolsetRegistry,
  extra: Partial<TaskRunnerDeps> = {},
) {
  const sent: Envelope[] = [];
  const storeDir = path.join(fixtureDir, `store-${crypto.randomUUID()}`);
  const runner = new TaskRunner({
    ...testAgentHomeDeps(),
    ...freshOfferEgressDeps(),
    adapters,
    storeDir,
    productId: 'r4a-mcp-measurement',
    deviceId: 'r4a-device',
    send: (envelope) => sent.push(envelope),
    blobClient: {
      async resolveInstruction() { throw new Error('unused'); },
      async uploadArtifact() { throw new Error('unused'); },
    },
    approvalRegistry: new ApprovalRegistry(),
    advertisedCapabilities: advertiseEveryDeviceFlag,
    advertisedHarnesses: () => testHarnesses(adapters),
    getIngressBudget: testIngressBudget,
    awaitClaimSettlement: acceptClaimSettlement,
    scratchRoot: testScratchOwner(),
    getMcpToolsetSnapshot: () => registry.snapshot(),
    ...extra,
  });
  cleanupTasks.push(() => runner.shutdownActiveTasks('r4a test cleanup'));
  return { runner, sent, storeDir };
}

function makeOffer(taskId: string, harnessId: string, requiredToolsets: readonly string[], seq = 1) {
  const payload: TaskOfferPlainPayload = {
    ...FRESH_OFFER,
    agentRef: freshTestAgentRef(),
    instruction: 'R4a MCP startup measurement',
    target: { lane: 'harness', harnessId, selection: { mode: 'device-default' } },
    requiredToolsets: [...requiredToolsets],
  };
  return createEnvelope('task.offer', payload, { taskId, seq });
}

interface NdjsonHubClient {
  callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function createInProcessHubClient(binding: McpHubCatalogBinding): NdjsonHubClient {
  const toHub = new PassThrough();
  const fromHub = new PassThrough();
  const hub = serveMcpHub({
    binding,
    input: toHub,
    output: fromHub,
    isActive: () => true,
  });

  let nextId = 1;
  let buffer = '';
  const pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(reason: unknown): void }>();

  fromHub.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let idx: number;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
      if (msg.id === undefined) continue;
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result ?? {});
    }
  });

  const request = (method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      toHub.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const ready = request('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'r4a-hub-client', version: '1.0.0' },
  }).then(() => {
    toHub.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  });

  return {
    async callTool(name, args) {
      await ready;
      return await request('tools/call', { name, arguments: args });
    },
    async close() {
      for (const waiter of pending.values()) waiter.reject(new Error('hub client closed'));
      pending.clear();
      toHub.end();
      await hub.close();
      fromHub.destroy();
    },
  };
}

describe('R4a MCP startup paths: spawn counts and first tools/call latency', () => {
  const SERVER_NAMES = ['alpha', 'beta', 'gamma'] as const;
  const ITERATIONS = 5;

  it.each([false, true] as const)(
    'measures direct stdio (mcpLoopbackGateway: false, requiresMcpToolsetToolObservation: %s)',
    async (requiresObservation) => {
      const logFile = newLogFile(`direct-obs-${requiresObservation}`);
      const registry = new McpToolsetRegistry(
        Object.fromEntries(SERVER_NAMES.map((name) => [name, makeServerConfig(logFile, name, 4)])),
      );
      const adapter = new ConfigurableAdapter('direct-runtime', { kind: 'available', version: '1.0.0' }, {
        requiresObservation,
        loopbackGateway: false,
      });
      const { runner, sent } = makeRunner([adapter], registry);

      const offerToFirstCallMs: number[] = [];
      const connectToFirstCallMs: number[] = [];

      for (let i = 0; i < ITERATIONS; i++) {
        const taskId = `direct-${requiresObservation}-${i}`;
        const offerStart = performance.now();
        await runner.handleEnvelope(makeOffer(taskId, 'direct-runtime', SERVER_NAMES, i * 2 + 1));
        const mcpServers = adapter.startCalls[i]!.ctx.mcpServers!;
        expect(Object.keys(mcpServers).sort()).toEqual([...SERVER_NAMES].sort());
        for (const spec of Object.values(mcpServers)) {
          expect('url' in spec).toBe(false);
        }

        const clients: McpStdioClient[] = [];
        try {
          for (const [serverName, spec] of Object.entries(mcpServers)) {
            const clientStart = performance.now();
            const client = new McpStdioClient(spec, { label: `direct-${serverName}`, env: {} });
            clients.push(client);
            await client.connect();
            const result = await client.callTool('echo', { value: `iter-${i}` });
            expect(result.isError).not.toBe(true);
            connectToFirstCallMs.push(performance.now() - clientStart);
            if (serverName === SERVER_NAMES[0]) {
              offerToFirstCallMs.push(performance.now() - offerStart);
            }
          }
        } finally {
          await Promise.all(clients.map((c) => c.close()));
          await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: i * 2 + 2 }));
        }
      }

      expect(sent.filter((e) => e.type === 'task.started')).toHaveLength(ITERATIONS);
      const receipts = await readReceipts(logFile);
      const starts = receipts.filter((r) => r.event === 'start').length;
      const initializes = receipts.filter((r) => r.event === 'initialize').length;
      const lists = receipts.filter((r) => r.event === 'tools/list').length;
      const calls = receipts.filter((r) => r.event === 'tools/call').length;
      const multiplier = requiresObservation ? 2 : 1;

      expect(starts).toBe(ITERATIONS * SERVER_NAMES.length * multiplier);
      expect(initializes).toBe(starts);
      expect(lists).toBe(requiresObservation ? ITERATIONS * SERVER_NAMES.length : 0);
      expect(calls).toBe(ITERATIONS * SERVER_NAMES.length);
      await waitForAllExited(logFile);

      logMetrics(`direct-stdio(obs=${requiresObservation})`, {
        servers: SERVER_NAMES.length,
        offers: ITERATIONS,
        spawns: starts,
        spawnsPerOffer: starts / ITERATIONS,
        toolsListCount: lists,
        calls,
        offerToFirstCallMs: summarizeMs(offerToFirstCallMs),
        connectToFirstCallMs: summarizeMs(connectToFirstCallMs),
      });
    },
    30_000,
  );

  it.each([false, true] as const)(
    'measures McpLoopbackGateway mediated/approved stdio (requiresMcpToolsetToolObservation: %s)',
    async (requiresObservation) => {
      const logFile = newLogFile(`gateway-approved-obs-${requiresObservation}`);
      const registry = new McpToolsetRegistry(
        Object.fromEntries(SERVER_NAMES.map((name) => [name, makeServerConfig(logFile, name, 4, ['echo'])])),
      );
      const adapter = new ConfigurableAdapter('gateway-runtime', { kind: 'available', version: '1.0.0' }, {
        requiresObservation,
        loopbackGateway: true,
      });
      const { runner, sent } = makeRunner([adapter], registry);

      const offerToFirstCallMs: number[] = [];
      const firstCallMs: number[] = [];
      const warmCallMs: number[] = [];
      let spawnsAfterAdmission = 0;

      for (let i = 0; i < ITERATIONS; i++) {
        const taskId = `gw-${requiresObservation}-${i}`;
        const offerStart = performance.now();
        await runner.handleEnvelope(makeOffer(taskId, 'gateway-runtime', SERVER_NAMES, i * 2 + 1));
        const mcpServers = adapter.startCalls[i]!.ctx.mcpServers!;
        for (const spec of Object.values(mcpServers)) {
          expect('url' in spec && spec.url.startsWith('http://127.0.0.1:')).toBe(true);
        }
        if (i === 0) {
          spawnsAfterAdmission = (await readReceipts(logFile)).filter((r) => r.event === 'start').length;
        }

        const clients: McpStdioClient[] = [];
        try {
          for (const [serverName, spec] of Object.entries(mcpServers)) {
            const clientStart = performance.now();
            const client = new McpStdioClient(spec, { label: `gw-${serverName}`, env: {} });
            clients.push(client);
            await client.connect();
            const first = await client.callTool('echo', { value: `iter-${i}-0` });
            expect(first.isError).not.toBe(true);
            firstCallMs.push(performance.now() - clientStart);
            if (serverName === SERVER_NAMES[0]) {
              offerToFirstCallMs.push(performance.now() - offerStart);
            }
            for (let c = 1; c <= 2; c++) {
              const warmStart = performance.now();
              const warm = await client.callTool('echo', { value: `iter-${i}-${c}` });
              expect(warm.isError).not.toBe(true);
              warmCallMs.push(performance.now() - warmStart);
            }
          }
        } finally {
          await Promise.all(clients.map((c) => c.close()));
          await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: i * 2 + 2 }));
        }
      }

      expect(sent.filter((e) => e.type === 'task.started')).toHaveLength(ITERATIONS);
      // Without admission observation the gateway spawns lazily on first HTTP connect (0 during admission);
      // with observation the real probe hits the gateway capability URL and populates the same cached route.
      expect(spawnsAfterAdmission).toBe(requiresObservation ? SERVER_NAMES.length : 0);

      const receipts = await readReceipts(logFile);
      const starts = receipts.filter((r) => r.event === 'start').length;
      const lists = receipts.filter((r) => r.event === 'tools/list').length;
      const calls = receipts.filter((r) => r.event === 'tools/call').length;

      expect(starts).toBe(ITERATIONS * SERVER_NAMES.length);
      expect(lists).toBe(ITERATIONS * SERVER_NAMES.length);
      expect(calls).toBe(ITERATIONS * SERVER_NAMES.length * 3);
      await waitForAllExited(logFile);

      logMetrics(`gateway-approved(obs=${requiresObservation})`, {
        servers: SERVER_NAMES.length,
        offers: ITERATIONS,
        spawnsAfterFirstAdmission: spawnsAfterAdmission,
        spawns: starts,
        spawnsPerOffer: starts / ITERATIONS,
        toolsListCount: lists,
        calls,
        offerToFirstCallMs: summarizeMs(offerToFirstCallMs),
        connectToFirstCallMs: summarizeMs(firstCallMs),
        warmCallMs: summarizeMs(warmCallMs),
      });
    },
    30_000,
  );

  it.each([false, true] as const)(
    'routes unmediated plain stdio through McpLoopbackGateway only when observation warms it (requiresMcpToolsetToolObservation: %s)',
    async (requiresObservation) => {
      const logFile = newLogFile(`gateway-plain-obs-${requiresObservation}`);
      const registry = new McpToolsetRegistry(
        Object.fromEntries(SERVER_NAMES.map((name) => [name, makeServerConfig(logFile, name, 4)])),
      );
      const adapter = new ConfigurableAdapter('gateway-plain-runtime', { kind: 'available', version: '1.0.0' }, {
        requiresObservation,
        loopbackGateway: true,
      });
      const { runner, sent } = makeRunner([adapter], registry);

      const offerToFirstCallMs: number[] = [];
      const connectToFirstCallMs: number[] = [];
      const warmCallMs: number[] = [];
      let spawnsAfterAdmission = 0;

      for (let i = 0; i < ITERATIONS; i++) {
        const taskId = `gw-plain-${requiresObservation}-${i}`;
        const offerStart = performance.now();
        await runner.handleEnvelope(makeOffer(taskId, 'gateway-plain-runtime', SERVER_NAMES, i * 2 + 1));
        const mcpServers = adapter.startCalls[i]!.ctx.mcpServers!;
        expect('mediatedMcpServers' in adapter.startCalls[i]!.ctx).toBe(false);
        expect(Object.keys(mcpServers).sort()).toEqual([...SERVER_NAMES].sort());
        for (const spec of Object.values(mcpServers)) {
          expect('url' in spec).toBe(requiresObservation);
          if ('url' in spec) expect(spec.url.startsWith('http://127.0.0.1:')).toBe(true);
        }
        if (i === 0) {
          spawnsAfterAdmission = (await readReceipts(logFile)).filter((r) => r.event === 'start').length;
        }

        const clients: McpStdioClient[] = [];
        try {
          for (const [serverName, spec] of Object.entries(mcpServers)) {
            const clientStart = performance.now();
            const client = new McpStdioClient(spec, { label: `plain-${serverName}`, env: {} });
            clients.push(client);
            await client.connect();
            const first = await client.callTool('echo', { value: `iter-${i}-0` });
            expect(first.isError).not.toBe(true);
            connectToFirstCallMs.push(performance.now() - clientStart);
            if (serverName === SERVER_NAMES[0]) {
              offerToFirstCallMs.push(performance.now() - offerStart);
            }
            const warmStart = performance.now();
            const warm = await client.callTool('echo', { value: `iter-${i}-1` });
            expect(warm.isError).not.toBe(true);
            warmCallMs.push(performance.now() - warmStart);
          }
        } finally {
          await Promise.all(clients.map((c) => c.close()));
          await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: i * 2 + 2 }));
        }
      }

      expect(sent.filter((e) => e.type === 'task.started')).toHaveLength(ITERATIONS);
      // Observation through the gateway warms the cached route during admission (S spawns) and the runtime reuses it;
      // an adapter that lists tools itself keeps plain stdio unwrapped and spawns only when the runtime connects.
      expect(spawnsAfterAdmission).toBe(requiresObservation ? SERVER_NAMES.length : 0);
      const receipts = await readReceipts(logFile);
      const starts = receipts.filter((r) => r.event === 'start').length;
      const lists = receipts.filter((r) => r.event === 'tools/list').length;
      expect(starts).toBe(ITERATIONS * SERVER_NAMES.length);
      expect(lists).toBe(requiresObservation ? ITERATIONS * SERVER_NAMES.length : 0);
      await waitForAllExited(logFile);
      logMetrics(`gateway-plain(obs=${requiresObservation})`, {
        servers: SERVER_NAMES.length,
        offers: ITERATIONS,
        spawnsAfterFirstAdmission: spawnsAfterAdmission,
        spawns: starts,
        spawnsPerOffer: starts / ITERATIONS,
        toolsListCount: lists,
        offerToFirstCallMs: summarizeMs(offerToFirstCallMs),
        connectToFirstCallMs: summarizeMs(connectToFirstCallMs),
        warmCallMs: summarizeMs(warmCallMs),
      });
    },
    30_000,
  );

  it('keeps unmediated plain stdio unwrapped when a custom mcpToolsetToolsProbe is injected', async () => {
    const logFile = newLogFile('gateway-plain-custom-probe');
    const registry = new McpToolsetRegistry(
      Object.fromEntries(SERVER_NAMES.map((name) => [name, makeServerConfig(logFile, name, 4)])),
    );
    const adapter = new ConfigurableAdapter('gateway-custom-probe-runtime', { kind: 'available', version: '1.0.0' }, {
      requiresObservation: true,
      loopbackGateway: true,
    });
    const probedSpecs: McpServerConfig[] = [];
    const { runner } = makeRunner([adapter], registry, {
      mcpToolsetToolsProbe: async (serverName, server) => {
        probedSpecs.push(server);
        return {
          serverName,
          serverInfo: { name: serverName, version: '1.0.0' },
          protocolVersion: '2024-11-05',
          tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: {} } }],
        };
      },
    });
    await runner.handleEnvelope(makeOffer('gw-custom-probe-0', 'gateway-custom-probe-runtime', SERVER_NAMES, 1));
    try {
      const ctx = adapter.startCalls[0]!.ctx;
      expect('mediatedMcpServers' in ctx).toBe(false);
      expect(probedSpecs).toHaveLength(SERVER_NAMES.length);
      for (const spec of [...probedSpecs, ...Object.values(ctx.mcpServers!)]) {
        expect('url' in spec).toBe(false);
      }
    } finally {
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'gw-custom-probe-0', seq: 2 }));
    }
  });

  it('reuses a Host connection-backed upstream across consecutive calls and offers with 1 spawn', async () => {
    const logFile = newLogFile('gateway-connection-reuse');
    const spec: McpServerConfig = {
      command: process.execPath,
      args: [fixtureScript, logFile, 'shared', '4'],
    };
    const sharedClient = new McpStdioClient(spec, { label: 'host-shared-upstream', env: {} });
    let connected = false;
    let leaseCloseCount = 0;
    const controller = new AbortController();

    const pooledConnection: McpToolsetConnection = {
      signal: controller.signal,
      async connect(): Promise<McpRemoteClient> {
        if (!connected) {
          await sharedClient.connect();
          connected = true;
        }
        return {
          serverInfo: () => sharedClient.serverInfo(),
          listTools: (signal) => sharedClient.listTools(signal),
          callTool: (name, args, options) => sharedClient.callTool(name, args, options),
          async close() {
            // Gateway revokes the per-offer lease; the Host retains ownership of the underlying child.
            leaseCloseCount += 1;
          },
        };
      },
    };

    const registry = new McpToolsetRegistry(
      { shared: { mcpServers: { shared: { connectionId: 'pooled-shared' } } } },
      undefined,
      ({ toolsetId, serverName, connectionId }) =>
        toolsetId === 'shared' && serverName === 'shared' && connectionId === 'pooled-shared'
          ? pooledConnection
          : undefined,
    );
    const adapter = new ConfigurableAdapter('conn-runtime', { kind: 'available', version: '1.0.0' }, {
      requiresObservation: true,
      loopbackGateway: true,
    });
    const { runner } = makeRunner([adapter], registry, {
      resolveOfferOptions: () => ({ mcpToolRules: [{ server: 'shared', tool: 'echo', decision: 'allow' }] }),
    });

    const coldOfferMs: number[] = [];
    const warmOfferMs: number[] = [];
    const warmCallMs: number[] = [];

    try {
      for (let i = 0; i < ITERATIONS; i++) {
        const taskId = `conn-${i}`;
        const offerStart = performance.now();
        await runner.handleEnvelope(makeOffer(taskId, 'conn-runtime', ['shared'], i * 2 + 1));
        const server = adapter.startCalls[i]!.ctx.mcpServers!.shared!;
        expect('url' in server && server.url.startsWith('http://127.0.0.1:')).toBe(true);
        const client = new McpStdioClient(server, { label: `conn-client-${i}`, env: {} });
        try {
          await client.connect();
          const first = await client.callTool('echo', { value: `offer-${i}-0` });
          expect(first.isError).not.toBe(true);
          const elapsed = performance.now() - offerStart;
          if (i === 0) coldOfferMs.push(elapsed);
          else warmOfferMs.push(elapsed);

          for (let c = 1; c <= 2; c++) {
            const callStart = performance.now();
            const res = await client.callTool('echo', { value: `offer-${i}-${c}` });
            expect(res.isError).not.toBe(true);
            warmCallMs.push(performance.now() - callStart);
          }
        } finally {
          await client.close();
          await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: i * 2 + 2 }));
        }
      }

      // Gateway calls close() on the returned lease once per offer teardown.
      await expect.poll(() => leaseCloseCount, { timeout: 5_000, interval: 10 }).toBe(ITERATIONS);
      const receipts = await readReceipts(logFile);
      expect(receipts.filter((r) => r.event === 'start')).toHaveLength(1);
      expect(receipts.filter((r) => r.event === 'initialize')).toHaveLength(1);
      expect(receipts.filter((r) => r.event === 'tools/call')).toHaveLength(ITERATIONS * 3);

      // Direct McpLoopbackGateway check: revoking one gateway leaves the pooled upstream alive for the next gateway.
      const gwA: McpLoopbackGateway = await startMcpLoopbackGateway({
        servers: {
          shared: {
            kind: 'connection',
            connection: pooledConnection,
            authorize: async () => ({ decision: 'allow' }),
          },
        },
      });
      cleanupTasks.push(() => gwA.close());
      await gwA.close();
      expect((await readReceipts(logFile)).filter((r) => r.event === 'start')).toHaveLength(1);

      logMetrics('gateway-connection-reusable', {
        offers: ITERATIONS,
        calls: ITERATIONS * 3,
        spawns: 1,
        leaseCloses: leaseCloseCount,
        coldOfferToFirstCallMs: summarizeMs(coldOfferMs),
        warmOfferToFirstCallMs: summarizeMs(warmOfferMs),
        warmCallMs: summarizeMs(warmCallMs),
      });
    } finally {
      controller.abort();
      await sharedClient.close();
    }
    await waitForAllExited(logFile);
  }, 30_000);

  it('measures MCP Hub lazy discovery (tool_search) and pooled call_tool across multiple toolsets', async () => {
    const HUB_SERVERS = ['alpha', 'beta', 'gamma', 'delta'] as const;
    const logFile = newLogFile('mcp-hub-inprocess');

    const searchMs: number[] = [];
    const firstCallMs: number[] = [];
    const warmCallMs: number[] = [];
    const searchToCallMs: number[] = [];

    for (let i = 0; i < ITERATIONS; i++) {
      const attemptDir = path.join(fixtureDir, `hub-attempt-${i}-${crypto.randomUUID()}`);
      await mkdir(attemptDir, { recursive: true });
      const binding: McpHubCatalogBinding = {
        catalogPath: path.join(attemptDir, 'catalog.json'),
        attemptId: `r4a-hub-${i}`,
        launchCwd: attemptDir,
        mcpEnv: { R4A_FILTERED: 'yes' },
        mcpServers: Object.fromEntries(HUB_SERVERS.map((name) => [name, {
          command: process.execPath,
          args: [fixtureScript, logFile, name, '4'],
        }])),
      };
      const hubClient = createInProcessHubClient(binding);
      try {
        // Before tool_search, zero inner children are spawned.
        expect((await readReceipts(logFile)).filter((r) => r.event === 'start')).toHaveLength(i * (HUB_SERVERS.length + 1));

        const searchStart = performance.now();
        const searchRes = await hubClient.callTool(HUB_SEARCH_TOOL, { query: 'alpha echo' });
        searchMs.push(performance.now() - searchStart);
        expect(searchRes.isError).not.toBe(true);
        const hits = JSON.parse((searchRes.content as Array<{ text: string }>)[0]!.text) as Array<{ server: string; tool: string }>;
        expect(hits.some((h) => h.server === 'alpha' && h.tool === 'echo')).toBe(true);

        // Repeat search hits the cached catalog with zero extra spawns.
        const spawnsAfterFirstSearch = (await readReceipts(logFile)).filter((r) => r.event === 'start').length;
        expect(spawnsAfterFirstSearch).toBe(i * (HUB_SERVERS.length + 1) + HUB_SERVERS.length);
        const repeatSearch = await hubClient.callTool(HUB_SEARCH_TOOL, { query: 'beta' });
        expect(repeatSearch.isError).not.toBe(true);
        expect((await readReceipts(logFile)).filter((r) => r.event === 'start')).toHaveLength(spawnsAfterFirstSearch);

        // Lazy first call_tool spawns only alpha (leaving beta/gamma/delta unspawned at call time).
        const callStart = performance.now();
        const callRes = await hubClient.callTool(HUB_CALL_TOOL, {
          server: 'alpha',
          tool: 'echo',
          arguments: { value: `hub-${i}-0` },
        });
        firstCallMs.push(performance.now() - callStart);
        searchToCallMs.push(performance.now() - searchStart);
        expect(callRes.isError).not.toBe(true);
        expect((await readReceipts(logFile)).filter((r) => r.event === 'start')).toHaveLength(spawnsAfterFirstSearch + 1);

        // Second call_tool to alpha reuses the pooled child in McpServerPool.
        const warmStart = performance.now();
        const warmRes = await hubClient.callTool(HUB_CALL_TOOL, {
          server: 'alpha',
          tool: 'tool_1',
          arguments: { value: `hub-${i}-1` },
        });
        warmCallMs.push(performance.now() - warmStart);
        expect(warmRes.isError).not.toBe(true);
        expect((await readReceipts(logFile)).filter((r) => r.event === 'start')).toHaveLength(spawnsAfterFirstSearch + 1);
      } finally {
        await hubClient.close();
      }
    }

    const receipts = await readReceipts(logFile);
    const starts = receipts.filter((r) => r.event === 'start');
    const calls = receipts.filter((r) => r.event === 'tools/call');
    // Per attempt: S discovery children + K=1 lazy call child for alpha.
    expect(starts).toHaveLength(ITERATIONS * (HUB_SERVERS.length + 1));
    expect(starts.filter((r) => r.serverName === 'alpha')).toHaveLength(ITERATIONS * 2);
    for (const untouched of ['beta', 'gamma', 'delta']) {
      expect(starts.filter((r) => r.serverName === untouched)).toHaveLength(ITERATIONS);
      expect(calls.filter((r) => r.serverName === untouched)).toHaveLength(0);
    }
    expect(calls).toHaveLength(ITERATIONS * 2);
    await waitForAllExited(logFile);

    logMetrics('mcp-hub-inprocess', {
      servers: HUB_SERVERS.length,
      calledServers: 1,
      offers: ITERATIONS,
      innerSpawns: starts.length,
      innerSpawnsPerOffer: starts.length / ITERATIONS,
      totalCalls: calls.length,
      toolSearchColdMs: summarizeMs(searchMs),
      firstCallToolMs: summarizeMs(firstCallMs),
      searchPlusFirstCallMs: summarizeMs(searchToCallMs),
      warmCallToolMs: summarizeMs(warmCallMs),
    });
  }, 30_000);

  it('measures end-to-end byok-mcp-hub.js OS process spawn count (1 hub + S discovery + K lazy call)', async () => {
    const HUB_SERVERS = ['alpha', 'beta', 'gamma', 'delta'] as const;
    const logFile = newLogFile('mcp-hub-e2e');
    const registry = new McpToolsetRegistry(
      Object.fromEntries(HUB_SERVERS.map((name) => [name, { exposure: 'search', ...makeServerConfig(logFile, name, 4, ['echo']) }])),
    );
    const qualifiedRow: SearchRuntimeEvidence = {
      runtimeId: 'pi',
      variant: 'r4a-fixture',
      lane: 'ordinary',
      platform: process.platform,
      arch: process.arch,
      helper: 'dist-script',
      version: '1.9.1',
      executableSource: 'sdk-entry',
      receipt: 'r4a-test-fixture',
      innerAttempts: true,
    };
    const adapter = new ConfigurableAdapter('pi', { kind: 'available', version: '1.9.1' }, {
      requiresObservation: true,
      loopbackGateway: true,
      mcpToolApprovals: true,
    });
    const probe = vi.fn(async () => { throw new Error('search toolsets must not be probed during admission'); });
    const { runner, sent, storeDir } = makeRunner([adapter], registry, {
      mcpToolsetToolsProbe: probe,
      mcpSearch: { bin: { command: process.execPath, args: [HUB_BIN] }, candidates: () => [qualifiedRow] },
    });

    const { publicKeyBase64Url, privateKey } = await generateDeviceKeyPair();
    const devicePrivateKeyPem = await exportPrivateKeyPem(privateKey);
    const controlMethods = createControlMethods({
      daemonState: {
        runner,
        shuttingDown: false,
        auth: {
          isRevoked: () => false,
          readCurrent: async () => ({
            deviceId: 'r4a-device',
            tenantId: 'r4a-tenant',
            devicePublicKey: publicKeyBase64Url,
            devicePrivateKeyPem,
          }),
        },
      },
      adapters: [adapter],
      config: { serverUrl: 'https://fixture.example', productId: 'r4a-mcp-measurement' },
      observer: { noteDeviceAssertion() {} },
      taskContextCapabilityAvailable: () => false,
      deviceAssertionAudiences: new Set(),
      deviceAssertionTtlMs: 60_000,
    } as unknown as DaemonScope);
    const control = await startControlServer({ storeDir, productId: 'r4a-mcp-measurement', methods: controlMethods });
    cleanupTasks.push(() => control.close());

    const offerStart = performance.now();
    await runner.handleEnvelope(makeOffer('hub-e2e-0', 'pi', HUB_SERVERS, 1));
    expect(probe).not.toHaveBeenCalled();
    expect(adapter.startCalls.length, JSON.stringify(sent)).toBe(1);

    const hubSpec = adapter.startCalls[0]!.ctx.mcpServers!.byoktools!;
    expect('url' in hubSpec).toBe(false);
    if ('url' in hubSpec) throw new Error('expected stdio hub spec');
    expect(hubSpec.args).toEqual([HUB_BIN, expect.stringContaining('byoktools-context.json')]);

    const transport = new StdioClientTransport({ command: hubSpec.command, args: [...hubSpec.args!], stderr: 'pipe' });
    const client = new Client({ name: 'r4a-hub-e2e', version: '1.0.0' });
    cleanupTasks.push(() => client.close());
    await client.connect(transport, { timeout: 8_000 });
    const hubConnectMs = performance.now() - offerStart;

    try {
      const searchStart = performance.now();
      const searchRes = await client.callTool({ name: HUB_SEARCH_TOOL, arguments: { query: 'alpha echo' } }, { timeout: 8_000 });
      const searchMs = performance.now() - searchStart;
      expect(searchRes.isError).not.toBe(true);

      const callStart = performance.now();
      const callRes = await client.callTool({
        name: HUB_CALL_TOOL,
        arguments: { server: 'alpha', tool: 'echo', arguments: { value: 'e2e' } },
      }, { timeout: 8_000 });
      const firstCallMs = performance.now() - callStart;
      const totalOfferToFirstCallMs = performance.now() - offerStart;
      expect(callRes.isError).not.toBe(true);

      const receipts = await readReceipts(logFile);
      const innerStarts = receipts.filter((r) => r.event === 'start').length;
      // 1 outer byok-mcp-hub process + 4 discovery children + 1 lazy call child = 6 OS processes total.
      expect(innerStarts).toBe(HUB_SERVERS.length + 1);
      logMetrics('mcp-hub-e2e-binary', {
        servers: HUB_SERVERS.length,
        calledServers: 1,
        outerHubSpawns: 1,
        innerSpawns: innerStarts,
        totalOsSpawns: 1 + innerStarts,
        admissionProbes: 0,
        hubConnectMs: roundMs(hubConnectMs),
        toolSearchColdMs: roundMs(searchMs),
        firstCallToolMs: roundMs(firstCallMs),
        offerToFirstCallMs: roundMs(totalOfferToFirstCallMs),
      });
    } finally {
      await client.close();
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'hub-e2e-0', seq: 2 }));
    }
    await waitForAllExited(logFile);
  }, 20_000);
});

describe('R4a toolset 16-slot budget accounting', () => {
  it('counts slots per toolset (not per individual tool) and fails closed above the limit', async () => {
    const logFile = newLogFile('slot-accounting');
    const ids16 = Array.from({ length: 16 }, (_, i) => `ts-${String(i).padStart(2, '0')}`);
    const ids17 = [...ids16, 'ts-16'];
    const ids18 = [...ids17, 'ts-17'];

    // One toolset exposes 20 tools; the other 15 expose 1 tool each (35 individual tools total > 16).
    const definitions17 = Object.fromEntries(
      ids17.map((id, index) => [id, makeServerConfig(logFile, id, index === 0 ? 20 : 1)]),
    );
    const registry = new McpToolsetRegistry(definitions17);
    expect(registry.snapshot().configuredToolsets).toHaveLength(17);
    expect(CONFIGURED_TOOLSETS_MAX_ITEMS).toBe(64);

    // Wire schema and capability gates count toolset IDs, never tools inside a toolset.
    expect(RequiredToolsetsSchema.safeParse(ids16).success).toBe(true);
    expect(requiredReceiverCapabilities('task.offer', { requiredToolsets: ids16 })).not.toContain(
      EXTENDED_TOOLSET_SELECTION_CAPABILITY,
    );
    expect(requiredReceiverCapabilities('task.offer', { requiredToolsets: ids17 })).toContain(
      EXTENDED_TOOLSET_SELECTION_CAPABILITY,
    );
    expect(RequiredToolsetsSchema.safeParse(ids17).success).toBe(true);
    expect(RequiredToolsetsSchema.safeParse(ids18).success).toBe(false);

    // Per-toolset server cap in McpToolsetRegistry is 16 and fails closed at 17.
    const sixteenServers = Object.fromEntries(
      Array.from({ length: 16 }, (_, i) => [`srv-${i}`, { command: process.execPath, args: [fixtureScript, logFile, `srv-${i}`, '1'] }]),
    );
    expect(() => new McpToolsetRegistry({ bundle: { mcpServers: sixteenServers } })).not.toThrow();
    const seventeenServers = {
      ...sixteenServers,
      'srv-16': { command: process.execPath, args: [fixtureScript, logFile, 'srv-16', '1'] },
    };
    expect(() => new McpToolsetRegistry({ bundle: { mcpServers: seventeenServers } })).toThrow(
      expect.toSatisfy(
        (error: unknown) => error instanceof McpToolsetValidationError && error.code === 'mcp_toolset_limit_exceeded',
      ),
    );

    // A daemon without extended-toolset-selection admits 16 toolsets (35 total tools) and refuses 17 fail-closed.
    const legacyFlags = () => advertiseEveryDeviceFlag().filter((flag) => flag !== EXTENDED_TOOLSET_SELECTION_CAPABILITY);
    const adapter = new ConfigurableAdapter('slot-runtime', { kind: 'available', version: '1.0.0' }, {
      requiresObservation: true,
      loopbackGateway: false,
    });
    const { runner, sent } = makeRunner([adapter], registry, { advertisedCapabilities: legacyFlags });

    await runner.handleEnvelope(makeOffer('slots-16', 'slot-runtime', ids16, 1));
    expect(sent.filter((e) => e.task_id === 'slots-16').map((e) => e.type)).toEqual(['task.claim', 'task.started']);
    const observed = adapter.startCalls[0]!.ctx.mcpToolsetTools!;
    expect(Object.keys(observed)).toHaveLength(16);
    const totalTools = Object.values(observed).reduce((sum, entry) => sum + entry.tools.length, 0);
    expect(observed['ts-00']!.tools).toHaveLength(20);
    expect(totalTools).toBe(35);
    await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'slots-16', seq: 2 }));
    await waitForAllExited(logFile);

    const spawnsBefore17 = (await readReceipts(logFile)).filter((r) => r.event === 'start').length;
    await runner.handleEnvelope(makeOffer('slots-17', 'slot-runtime', ids17, 3));
    const events17 = sent.filter((e) => e.task_id === 'slots-17');
    expect(events17.map((e) => e.type)).toEqual(['task.decline']);
    expect(events17[0]!.payload).toMatchObject({ retryable: false, code: 'offer_capability_missing' });
    expect((await readReceipts(logFile)).filter((r) => r.event === 'start')).toHaveLength(spawnsBefore17);
    expect(adapter.startCalls).toHaveLength(1);
  }, 20_000);
});

describe('R4b per-runtime search qualification (SEARCH_RUNTIME_EVIDENCE)', () => {
  it('admits only evidenced (runtimeId, variant, version, platform, arch) tuples and projects clean MCP env', () => {
    const dshRow = SEARCH_RUNTIME_EVIDENCE.find((row) => row.runtimeId === 'dsh')!;
    const piRow = SEARCH_RUNTIME_EVIDENCE.find((row) => row.runtimeId === 'pi')!;
    expect(dshRow).toMatchObject({
      runtimeId: 'dsh',
      variant: 'sandbox=danger-full-access',
      version: '0.2.2-rc.1',
      platform: 'darwin',
      arch: 'arm64',
      helper: 'dist-script',
      executableSource: 'env',
    });
    expect(piRow).toMatchObject({
      runtimeId: 'pi',
      variant: 'agentUserContext=inherit,launcher=sdk',
      version: '1.9.1',
      platform: 'darwin',
      arch: 'arm64',
      helper: 'dist-script',
      executableSource: 'sdk-entry',
      innerAttempts: true,
    });

    // Direct matchSearchRuntimeEvidence checks version + executableSource fail-closed.
    expect(matchSearchRuntimeEvidence([dshRow], { kind: 'available', version: '0.2.2-rc.1', executableSource: 'env' })).toBe(dshRow);
    expect(matchSearchRuntimeEvidence([dshRow], { kind: 'available', version: '0.2.2-rc.1', executableSource: 'path' })).toBeUndefined();
    expect(matchSearchRuntimeEvidence([dshRow], { kind: 'available', version: '0.2.1', executableSource: 'env' })).toBeUndefined();

    expect(matchSearchRuntimeEvidence([piRow], { kind: 'available', version: '1.9.1' })).toBe(piRow);
    expect(matchSearchRuntimeEvidence([piRow], { kind: 'available', version: '1.9.1', executableSource: 'path' })).toBeUndefined();
    expect(matchSearchRuntimeEvidence([piRow], { kind: 'available', version: '1.9.1', executableSource: 'env' })).toBeUndefined();
    expect(matchSearchRuntimeEvidence([piRow], { kind: 'available', version: '1.8.0' })).toBeUndefined();

    // searchRuntimeCandidates checks variant, platform, arch, and helper mode.
    const runtimes: DaemonEffectiveRuntime[] = [
      { id: 'dsh', source: 'sdk-built', toolAuthorizationAuto: false, isolation: { sandbox: 'danger-full-access' } } as DaemonEffectiveRuntime,
      { id: 'pi', source: 'sdk-built', toolAuthorizationAuto: true, isolation: { agentUserContext: 'inherit' } } as DaemonEffectiveRuntime,
    ];
    const candidates = searchRuntimeCandidates({}, runtimes);
    const onDarwinArm64 = process.platform === 'darwin' && process.arch === 'arm64';
    const dshDescriptor = freezeRuntimeAdapterDescriptor({
      id: 'dsh',
      selectionModes: ['device-default'],
      capabilities: { steer: false, resume: true, approvalInteractive: false, mcpToolsets: true },
    });
    const piDescriptor = freezeRuntimeAdapterDescriptor({
      id: 'pi',
      selectionModes: ['device-default'],
      capabilities: { steer: false, resume: true, approvalInteractive: false, mcpToolsets: true },
    });
    const codexDescriptor = freezeRuntimeAdapterDescriptor({
      id: 'codex',
      selectionModes: ['device-default'],
      capabilities: { steer: false, resume: true, approvalInteractive: false, mcpToolsets: true },
    });

    expect(candidates(codexDescriptor)).toEqual([]);
    expect(candidates(dshDescriptor)).toHaveLength(onDarwinArm64 ? 1 : 0);
    expect(candidates(piDescriptor)).toHaveLength(onDarwinArm64 ? 1 : 0);

    // Mismatched variant and non-dist helper must fail closed even on darwin/arm64.
    const wrongVariant = searchRuntimeCandidates(
      {},
      [{ id: 'dsh', source: 'sdk-built', toolAuthorizationAuto: false, isolation: { sandbox: 'workspace-write' } } as DaemonEffectiveRuntime],
    );
    expect(wrongVariant(dshDescriptor)).toEqual([]);
    const seaHelper = searchRuntimeCandidates({ sdkHelperHost: { mode: 'self-executable' } }, runtimes);
    expect(seaHelper(piDescriptor)).toEqual([]);

    // projectSearchMcpEnvironment strips BYOK_*, CLAUDECODE, and provider credentials and freezes the result.
    const projected = projectSearchMcpEnvironment({
      PATH: '/usr/bin',
      CUSTOM_SAFE_FLAG: 'ok',
      BYOK_CONTROL_TOKEN: 'secret-1',
      byok_lowercase: 'secret-2',
      CLAUDECODE: '1',
      OPENAI_API_KEY: 'sk-synthetic',
      ANTHROPIC_API_KEY: 'ant-synthetic',
      CODEX_API_KEY: 'cx-synthetic',
      CURSOR_API_KEY: 'cur-synthetic',
      PI_PROVIDER_API_KEY: 'pi-synthetic',
      AWS_SECRET_ACCESS_KEY: 'aws-synthetic',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-synthetic',
    });
    expect(Object.isFrozen(projected)).toBe(true);
    expect(projected).toEqual({ PATH: '/usr/bin', CUSTOM_SAFE_FLAG: 'ok' });
  });

  it('declines unqualified runtimes/versions fail-closed with SEARCH_UNAVAILABLE_REASON', async () => {
    const logFile = newLogFile('search-gating');
    const registry = new McpToolsetRegistry({ host: { exposure: 'search', ...makeServerConfig(logFile, 'host', 2) } });
    const runtimes: DaemonEffectiveRuntime[] = [
      { id: 'dsh', source: 'sdk-built', toolAuthorizationAuto: false, isolation: { sandbox: 'danger-full-access' } } as DaemonEffectiveRuntime,
      { id: 'pi', source: 'sdk-built', toolAuthorizationAuto: true, isolation: { agentUserContext: 'inherit' } } as DaemonEffectiveRuntime,
    ];
    const candidates = searchRuntimeCandidates({}, runtimes);
    const mcpSearch = { bin: { command: process.execPath, args: [HUB_BIN] }, candidates };

    const unqualifiedRuntime = new ConfigurableAdapter('claude', { kind: 'available', version: '2.1.326' }, {
      requiresObservation: false,
      loopbackGateway: true,
    });
    const detectClaude = vi.spyOn(unqualifiedRuntime, 'detect');
    const oldPi = new ConfigurableAdapter('pi', { kind: 'available', version: '1.8.0' }, {
      requiresObservation: true,
      loopbackGateway: true,
    });
    const wrongSourcePi = new ConfigurableAdapter('pi', { kind: 'available', version: '1.9.1', executableSource: 'env' }, {
      requiresObservation: true,
      loopbackGateway: true,
    });

    for (const [taskId, adapter, targetId] of [
      ['deny-claude', unqualifiedRuntime, 'claude'],
      ['deny-pi-version', oldPi, 'pi'],
      ['deny-pi-source', wrongSourcePi, 'pi'],
    ] as const) {
      const { runner, sent } = makeRunner([adapter], registry, { mcpSearch });
      await runner.handleEnvelope(makeOffer(taskId, targetId, ['host'], 1));
      expect(sent.map((e) => e.type)).toEqual(['task.decline']);
      expect(sent[0]!.payload).toMatchObject({ reason: SEARCH_UNAVAILABLE_REASON, retryable: true });
      expect(adapter.startCalls).toHaveLength(0);
    }
    expect(detectClaude).not.toHaveBeenCalled();
    expect((await readReceipts(logFile)).filter((r) => r.event === 'start')).toHaveLength(0);

    // Qualified pi 1.9.1 admits on darwin/arm64 and fails closed on other platforms/architectures.
    const qualifiedPi = new ConfigurableAdapter('pi', { kind: 'available', version: '1.9.1' }, {
      requiresObservation: true,
      loopbackGateway: true,
    });
    const { runner, sent } = makeRunner([qualifiedPi], registry, { mcpSearch });
    await runner.handleEnvelope(makeOffer('check-qualified-pi', 'pi', ['host'], 1));
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      expect(sent.map((e) => e.type), JSON.stringify(sent)).toEqual(['task.claim', 'task.started']);
      expect(Object.keys(qualifiedPi.startCalls[0]!.ctx.mcpServers!)).toEqual(['byoktools']);
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: 'check-qualified-pi', seq: 2 }));
    } else {
      expect(sent.map((e) => e.type)).toEqual(['task.decline']);
      expect(sent[0]!.payload).toMatchObject({ reason: SEARCH_UNAVAILABLE_REASON, retryable: true });
    }
  });
});
