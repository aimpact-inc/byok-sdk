import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createEnvelope } from '@byok-sdk/wire';
import { expect, it, vi } from 'vitest';
import { AgentHomeLayout } from '../agent-home';
import { createDaemonWithAdapters } from '../daemon/create-daemon';
import {
  copyAgentMemoryHelperAssets,
  resolveAgentMemoryFilesystemHelper,
} from '@byok-sdk/platform';
import * as helperClient from '../daemon/agent-memory-fs-helper-internal';
import { hasAgentMemoryHelperBuild } from './fixtures/agent-memory-helper-build';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

const sha = (value: string) => `sha256:${createHash('sha256').update(value).digest('hex')}`;

// Only the macOS helper has the strict barrier proof. Windows x64 admits task MCP recall and save without it.
const strictBarrier = process.platform === 'darwin';

it.skipIf(!helperClient.isAgentMemoryFilesystemHelperSupported() || !hasAgentMemoryHelperBuild())('uses the copied root for daemon volume probe and task MCP with real helper I/O', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-assets-daemon-'));
  const assetRoot = path.join(root, 'assets');
  const server = await TestServer.start();
  const client = new Client({ name: 'relocated-memory-test', version: '1' }, { capabilities: {} });
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });
  const realOpen = helperClient.openAgentMemoryFilesystemHelperWithBudget;
  const open = vi.spyOn(helperClient, 'openAgentMemoryFilesystemHelperWithBudget').mockImplementation(async (input, options) => {
    if (options?.timeout !== undefined) await probeGate;
    return realOpen(input, options); // real verification and helper I/O after the readiness gate
  });
  let daemon: ReturnType<typeof createDaemonWithAdapters> | undefined;
  let restoreRootInput: (() => void) | undefined;
  try {
    await copyAgentMemoryHelperAssets({ outDir: assetRoot, platform: process.platform === 'win32' ? 'win32' : 'darwin' });
    const helperBin = resolveAgentMemoryFilesystemHelper(assetRoot);
    const entry = path.join(root, 'host.mjs');
    const sdk = new URL('../../dist/index.js', import.meta.url).href;
    await fs.writeFile(entry, `import { runSdkReservedHelperCommand } from ${JSON.stringify(sdk)};\nif (!await runSdkReservedHelperCommand(process.argv.slice(2))) throw new Error('not an SDK helper');\n`);
    const adapter = new StubRuntimeAdapter('pi', undefined, { steer: true, resume: true, approvalInteractive: true, mcpToolsets: true });
    const agentRef = { agentId: 'relocated', profileRevision: '1' };
    daemon = createDaemonWithAdapters({
      productId: 'relocated-memory', productName: 'Relocated memory', serverUrl: server.url,
      storeDir: path.join(root, 'store'), localAgentRelease: { version: '0.0.0-test' }, storage: { scratchRoot: testScratchRoot() },
      sdkHelperHost: { mode: 'self-executable', executable: process.execPath, entry },
      agentHome: { hostStorageRoot: path.join(root, 'homes') }, agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, agentMemoryHelperAssetRoot: assetRoot,
    }, [adapter], { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } });
    server.setPairingTenantId('pairing-code', 'tenant');
    await daemon.pair('pairing-code');
    await daemon.start();
    const hello = await server.waitFor(event => event.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).not.toContain('agent-memory-commit-on-success');
    if (strictBarrier) {
      releaseProbe();
      await server.waitFor(event => event.type === 'conn.hello' && event.payload.capabilities?.includes('agent-memory-commit-on-success') === true);
      expect(open.mock.calls.some(([input]) => input.canonicalHome === path.join(root, 'homes'))).toBe(true);
    } else {
      // No strict barrier: no volume probe and no capability.
      expect(open).not.toHaveBeenCalled();
    }
    server.pushLongPollEvent(createEnvelope('task.offer', { ...FRESH_OFFER, instruction: 'Use local memory', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef },
      { taskId: 'relocated-memory-task', seq: server.nextSeq() }));
    const started = await server.waitFor(event => event.task_id === 'relocated-memory-task' && (event.type === 'task.started' || event.type === 'task.decline'));
    expect(started.type, JSON.stringify(started.payload)).toBe('task.started');
    // Maintenance discovery can differ from the acquired task binding. MCP
    // opens must use that binding's canonical resolution as their authority.
    const rootInput = vi.spyOn(AgentHomeLayout.prototype, 'hostRootInput').mockReturnValue(await fs.realpath(root));
    restoreRootInput = () => rootInput.mockRestore();
    const mcp = adapter.startCalls[0]!.ctx.mcpServers!.byokagentmemory!;
    if ('url' in mcp) throw new Error('expected stdio memory helper');
    await client.connect(new StdioClientTransport({ command: mcp.command, args: [...(mcp.args ?? [])], env: { ...mcp.env, PATH: process.env.PATH! } }));
    const recall = await client.callTool({ name: 'memory_recall', arguments: { path: 'MEMORY.md' } });
    expect(JSON.stringify(recall)).toContain(sha(''));
    expect(recall.isError).not.toBe(true);
    const save = await client.callTool({ name: 'memory_save', arguments: { op: 'replace', path: 'MEMORY.md', expectedRevision: sha(''), content: 'saved through MCP' } });
    expect(save.isError).not.toBe(true);
    expect(JSON.stringify(await client.callTool({ name: 'memory_recall', arguments: { path: 'MEMORY.md' } }))).toContain('saved through MCP');
    expect(open.mock.calls.length).toBeGreaterThanOrEqual(strictBarrier ? 2 : 1);
    const ancestorRoot = await fs.realpath(path.join(root, 'homes'));
    for (const [input] of open.mock.calls) expect(input).toMatchObject({ assetRoot, helperBin, ancestorRoot });
  } finally {
    restoreRootInput?.();
    await client.close();
    await daemon?.stop();
    releaseProbe();
    await server.close();
    open.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);
