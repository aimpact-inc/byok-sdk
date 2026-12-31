import { reservedMcpContext, testScratchRoot, testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AgentMemorySelection, type Envelope, createEnvelope } from '@byok-sdk/wire';
import { AGENT_HOME_MEMORY_DIGEST_MAX_BYTES } from '@byok-sdk/wire/internal';
import {
  AGENT_HOME_DIRECTORY,
  AgentHomeBusyError,
  AgentHomeManager,
  AgentHomeLayout,
  createAgentHomeProjectionConsumer,
} from '../agent-home';
import {
  AGENT_HOME_READER_RUN_MAX_AGE_MS,
  compareAgentHomeMemory,
  digestAgentHomeMemory,
  isReaderRunName,
} from '../agent-home-readers';
import { McpStdioClient } from '@byok-sdk/runtime/internal';
import { AgyAdapter } from '@byok-sdk/worker/agy';
import { freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import { resolveFileScopeTarget } from '../../../worker/src/file-scope-guard.js';
import { readResidentMemory } from '../resident-memory';
import { selectReaderRuns } from '../agent-home-reader-retention';
import { type Daemon, type DaemonConfig, type DaemonOfferOptions } from '../daemon/create-daemon';
import { AgentSessionHandoffStore } from '../daemon/agent-session-handoff-store';
import { ApprovalRegistry } from '../daemon/approvals';
import { TaskRunner } from '../daemon/task-runner';
import * as taskRunnerAgentMemory from '../daemon/task-runner/agent-memory';
import { isAgentMemorySecureFilesystemAvailable } from '../daemon/agent-memory';
import { builtAgentMemoryFilesystemHelperBin } from './fixtures/agent-memory-helper-build';
import { TestServer } from './fixtures/test-server';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { FRESH_OFFER, freshOfferEgressDeps } from './fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

/**
 * #317 acceptance: one canonical Agent home runs up to N `memory-reader`
 * Attempts beside at most one writer. Each reader has its own run directory,
 * `<home>/.byok/runs/<taskId>/`, and its terminal reports memory changes.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

async function temp(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

const itWithMemoryFilesystem = isAgentMemorySecureFilesystemAvailable(builtAgentMemoryFilesystemHelperBin() !== undefined) ? it : it.skip;

function payloadOf(envelope: Envelope): Record<string, unknown> {
  return envelope.payload as Record<string, unknown>;
}

async function age(dir: string, ms: number): Promise<void> {
  const when = new Date(Date.now() - ms);
  await fs.utimes(dir, when, when);
}

// A known difference to byok-rust: there a run ID has at most 480 bytes of any characters but NUL, and the
// attempt, which wire v9 calls taskId, is `<run>.<number>`. The cloud takes them all, a reader directory does not.
it('takes only the plain and short part of the task IDs that byok-rust allows', () => {
  expect(isReaderRunName(`${'r'.repeat(126)}.1`)).toBe(true);
  expect(isReaderRunName(`${'r'.repeat(127)}.1`)).toBe(false);
  expect(isReaderRunName(`${'r'.repeat(480)}.1`)).toBe(false);
  expect(isReaderRunName('\u00e9.1')).toBe(false);
  // Windows strips trailing dots, matching byok-rust's InvalidRun check.
  expect(isReaderRunName('task-1.')).toBe(false);
  expect(isReaderRunName('a.')).toBe(false);
  expect(isReaderRunName(`${'r'.repeat(127)}.`)).toBe(false);
});

it('derives reader run directories solely from validated task/run IDs', async () => {
  const hostStorageRoot = await temp('byok-reader-derive-');
  const manager = new AgentHomeManager({ hostStorageRoot });
  const agentRef = { agentId: 'reader-derive-agent', profileRevision: '1' };
  try {
    const fresh = await manager.acquireExecution(agentRef, { taskId: 'run-fresh-1', homeAccess: 'memory-reader' });
    expect(fresh.lease.cwd).toBe(path.join(fresh.resolution.canonicalHome, '.byok', 'runs', 'run-fresh-1'));
    await fresh.lease.release();

    const resumed = await manager.acquireExecution(agentRef, {
      taskId: 'run-resume-2',
      sessionRef: 'session-1',
      homeAccess: 'memory-reader',
      readerRunName: 'run-fresh-1',
    });
    expect(resumed.lease.cwd).toBe(path.join(resumed.resolution.canonicalHome, '.byok', 'runs', 'run-fresh-1'));
    await resumed.lease.release();

    await expect(manager.acquireExecution(agentRef, {
      taskId: 'run-trailing-dot.',
      homeAccess: 'memory-reader',
    })).rejects.toThrow('reader run directory name must be one plain path segment');

    await expect(manager.acquireExecution(agentRef, {
      taskId: 'run-fresh-2',
      homeAccess: 'memory-reader',
      readerRunName: 'other-run',
    })).rejects.toThrow('a fresh reader execution must derive its run directory from taskId');

    await expect(manager.acquireExecution(agentRef, {
      taskId: 'run-resume-3',
      sessionRef: 'session-1',
      homeAccess: 'memory-reader',
      readerRunName: '../escape',
    })).rejects.toThrow('reader run directory name must be one plain path segment');

    await expect(manager.acquireExecution(agentRef, {
      taskId: 'run-resume-4',
      sessionRef: 'session-1',
      homeAccess: 'memory-reader',
      readerRunName: 'bad-trailing.',
    })).rejects.toThrow('reader run directory name must be one plain path segment');

    await expect(manager.acquireExecution(agentRef, {
      taskId: 'writer-1',
      homeAccess: 'memory-writer',
      readerRunName: 'run-fresh-1',
    })).rejects.toThrow('readerRunName is only valid for a memory-reader execution');
  } finally {
    await fs.rm(hostStorageRoot, { recursive: true, force: true });
  }
});

describe('memory-reader Attempts in one Agent home (#317)', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  beforeEach(async () => { server = await TestServer.start(); });
  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server.close();
    vi.restoreAllMocks();
  });

  interface Harness {
    readonly daemon: Daemon;
    readonly pi: StubRuntimeAdapter;
    readonly hostStorageRoot: string;
    home(agentId: string): Promise<string>;
  }

  async function start(
    overrides: Partial<DaemonConfig> = {},
    options?: Parameters<typeof createTestDaemonWithAdapters>[2],
    extraAdapters: StubRuntimeAdapter[] = [],
  ): Promise<Harness> {
    const storeDir = await temp('byok-readers-store-');
    const hostStorageRoot = await temp('byok-readers-home-');
    const pi = new StubRuntimeAdapter('pi');
    Object.defineProperty(pi, 'descriptor', { value: freezeRuntimeAdapterDescriptor({
      ...pi.descriptor, mcpLoopbackGateway: true, coordinator: 'tools-off', readerResourceFolders: true,
      // As the real Pi adapter: its reader lane runs under the Host's file-scope gate (ADR-043).
      capabilities: { ...pi.descriptor.capabilities, toolAuthorizationAuto: true },
    }) });
    const started = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' },
      productName: 'Readers',
      productId: `readers-${path.basename(storeDir)}`,
      serverUrl: server.url,
      storeDir,
      agentHome: { hostStorageRoot },
      agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      ...overrides,
    }, [pi, ...extraAdapters], options);
    daemon = started;
    await started.pair('pairing-code');
    await started.start();
    await server.waitFor((entry) => entry.type === 'conn.hello');
    return {
      daemon: started,
      pi,
      hostStorageRoot,
      home: async (agentId) => path.join(await fs.realpath(hostStorageRoot), AGENT_HOME_DIRECTORY, agentId),
    };
  }

  function offer(taskId: string, agentId: string, options: {
    reader?: boolean;
    coordinator?: boolean;
    sessionRef?: string;
    agentMemory?: AgentMemorySelection;
    profileRevision?: string;
    /** `null` leaves the choice to the device. */
    runtime?: 'pi' | 'claude' | 'codex' | 'agy' | null;
    requiredToolsets?: string[];
  } = {}): void {
    server.send(createEnvelope('task.offer', {
      instruction: `work for ${agentId}`,
      agentRef: { agentId, profileRevision: options.profileRevision ?? 'r1' },
      target: options.runtime === null ? { lane: 'auto' }
        : { lane: 'harness', harnessId: options.runtime ?? 'pi', selection: { mode: 'device-default' } },
      ...(options.reader === true ? { homeAccess: 'memory-reader' as const } : {}),
      ...(options.coordinator ? { coordinator: options.coordinator } : {}),
      ...(options.requiredToolsets === undefined ? {} : { requiredToolsets: options.requiredToolsets }),
      ...(options.agentMemory === undefined ? {} : { agentMemory: options.agentMemory }),
      ...(options.sessionRef === undefined ? FRESH_OFFER : { session: { mode: 'resume' as const, sessionRef: options.sessionRef } }),
    }, { taskId, seq: server.nextSeq() }));
  }

  // The daemon claims first, then starts the runtime and records the handoff,
  // then sends task.started. Wait for task.started so that the runtime session
  // and the handoff exist before a test reads them.
  async function claimed(taskId: string): Promise<void> {
    await server.waitFor((entry) => entry.type === 'task.claim' && entry.task_id === taskId);
    await server.waitFor((entry) => entry.type === 'task.started' && entry.task_id === taskId);
  }

  async function declined(taskId: string): Promise<{ reason: string; retryable: boolean; code?: string }> {
    const envelope = await server.waitFor((entry) => entry.type === 'task.decline' && entry.task_id === taskId);
    const { reason, retryable, code } = envelope.payload as { reason: string; retryable: boolean; code?: string };
    return { reason, retryable, ...(code === undefined ? {} : { code }) };
  }

  async function complete(harness: Harness, sessionIndex: number, taskId: string): Promise<Envelope> {
    harness.pi.sessions[sessionIndex]!.emit({ type: 'turn_end' });
    return server.waitFor((entry) => entry.type === 'task.complete' && entry.task_id === taskId);
  }

  async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  it.each([
    ['acquireExecution', false, 'agent_home_writer_busy'],
    ['acquireExecution', true, 'agent_home_reader_busy'],
    ['initializeExecution', false, 'agent_home_writer_busy'],
    ['initializeExecution', true, 'agent_home_reader_busy'],
  ] as const)('tags a %s busy error for reader=%s before claim', async (method, reader, code) => {
    const harness = await start();
    const busy = vi.spyOn(AgentHomeManager.prototype, method)
      .mockRejectedValueOnce(new AgentHomeBusyError('display text without a busy prefix'));
    offer('lease-busy', 'lease-agent', { reader });
    expect(await declined('lease-busy')).toMatchObject({ retryable: true, code });
    expect(busy).toHaveBeenCalledOnce();
    expect(harness.pi.startCalls).toHaveLength(0);
    expect(server.received.some(entry => entry.type === 'task.claim' && entry.task_id === 'lease-busy')).toBe(false);
    expect(harness.daemon.status().agentHomeExecution.activeAttempts).toBe(0);
  });

  it('tags a reader-resume home-resolution conflict before handoff lookup', async () => {
    const harness = await start();
    offer('reader-first', 'resumed', { reader: true });
    await claimed('reader-first');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'reader-first');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'reader release');
    const resolution = vi.spyOn(AgentHomeLayout.prototype, 'resolve')
      .mockRejectedValueOnce(new AgentHomeBusyError('root relocation is in progress'));
    offer('reader-resume-busy', 'resumed', { reader: true, sessionRef });
    expect(await declined('reader-resume-busy')).toMatchObject({ retryable: true, code: 'agent_home_reader_busy' });
    expect(resolution).toHaveBeenCalledOnce();
    expect(harness.pi.startCalls).toHaveLength(1);
    expect(server.received.some(e => e.type === 'task.claim' && e.task_id === 'reader-resume-busy')).toBe(false);
  });

  it('does not label a non-busy initialization failure as home contention', async () => {
    const harness = await start();
    vi.spyOn(AgentHomeManager.prototype, 'initializeExecution').mockRejectedValueOnce(new Error('initialization rejected'));
    offer('init-failed', 'init-agent');
    const decline = await declined('init-failed');
    expect(decline.retryable).toBe(false);
    expect(decline).not.toHaveProperty('code');
    expect(harness.pi.startCalls).toHaveLength(0);
  });

  it('advertises agent-home-readers with the Agent home', async () => {
    await start();
    const hello = server.received.find((entry) => entry.type === 'conn.hello')!;
    expect(payloadOf(hello).capabilities).toContain('agent-home-readers');
  });

  it('runs N readers and one writer at once, counted apart, each reader in its own run directory', async () => {
    const harness = await start();
    const home = await harness.home('shared');

    offer('writer-1', 'shared');
    await claimed('writer-1');
    const readers = Array.from({ length: 8 }, (_, index) => `reader-${index + 1}`);
    for (const taskId of readers) {
      offer(taskId, 'shared', { reader: true });
      await claimed(taskId);
    }

    offer('reader-9', 'shared', { reader: true });
    expect(await declined('reader-9')).toEqual({ reason: 'agent home busy: 8 active reader attempt(s)', retryable: true, code: 'agent_home_reader_busy' });
    offer('writer-2', 'shared');
    expect(await declined('writer-2')).toEqual({ reason: 'agent home busy: 1 active attempt(s)', retryable: true, code: 'agent_home_writer_busy' });

    const cwds = harness.pi.startCalls.map((call) => call.ctx.workspaceDir);
    expect(cwds).toEqual([
      home,
      ...readers.map(taskId => path.join(home, '.byok', 'runs', taskId)),
    ]);
    expect(new Set(cwds).size).toBe(9);
    for (const cwd of cwds.slice(1)) {
      expect((await fs.lstat(cwd)).isDirectory()).toBe(true);
      expect(path.relative(home, cwd).split(path.sep)).toHaveLength(3);
    }
    expect(harness.daemon.status().agentHomeExecution).toEqual({
      maxConcurrentReaderAttemptsPerAgentHome: 8,
      activeHomes: 1,
      activeAttempts: 9,
      activeReaderAttempts: 8,
    });

    // The reader prompt points at the home's memory, not at its own cwd.
    expect(harness.pi.startCalls[1]!.task.instruction).toContain('../../../notes/');
    expect(harness.pi.startCalls[0]!.task.instruction).not.toContain('../../../notes/');
  });

  it('applies a configured reader limit and keeps the writer limit at one', async () => {
    const harness = await start({ maxConcurrentReaderAttemptsPerAgentHome: 2 });
    offer('limit-reader-1', 'limited', { reader: true });
    await claimed('limit-reader-1');
    offer('limit-reader-2', 'limited', { reader: true });
    await claimed('limit-reader-2');
    offer('limit-reader-3', 'limited', { reader: true });
    expect(await declined('limit-reader-3')).toEqual({ reason: 'agent home busy: 2 active reader attempt(s)', retryable: true, code: 'agent_home_reader_busy' });
    offer('limit-writer', 'limited');
    await claimed('limit-writer');
    expect(harness.daemon.status().agentHomeExecution.maxConcurrentReaderAttemptsPerAgentHome).toBe(2);
  });

  it('projects the Host effects runner defaults only into the reader offer', async () => {
    const runner = path.join(import.meta.dirname, 'fixtures', 'toolset-echo-mcp.mjs');
    const root = testScratchRoot();
    const browser = { command: process.execPath, args: [runner, path.join(root, 'browser.jsonl')] };
    const desktop = { command: process.execPath, args: [runner, path.join(root, 'desktop.jsonl')] };
    const harness = await start({
      hostReservedToolsets: {
        'agent-browser': { mcpServers: { 'agent-browser': browser } },
        'cua-driver': { mcpServers: { 'cua-driver': desktop } },
      },
      readerToolsetDefaults: ['agent-browser', 'cua-driver'],
    });
    const memoryAdmitted = harness.daemon.status().agentMemoryMcp === 'admitted';
    offer('effects-reader', 'effects', { reader: true });
    const admission = await server.waitFor(entry => ['task.claim', 'task.decline'].includes(entry.type) && entry.task_id === 'effects-reader');
    expect(admission.type, JSON.stringify(admission.payload)).toBe('task.claim');
    await claimed('effects-reader');
    const readerServers = harness.pi.startCalls[0]!.ctx.mcpServers;
    expect(readerServers).toEqual({
      'agent-browser': { type: 'http', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/u) },
      'cua-driver': { type: 'http', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/u) },
      ...(memoryAdmitted ? { byokagentmemory: expect.any(Object) } : {}),
    });
    if (memoryAdmitted) {
      expect(reservedMcpContext(readerServers?.byokagentmemory)).toMatchObject({ mode: 'read', toolList: 'granted' });
    }
    offer('effects-writer', 'effects');
    await claimed('effects-writer');
    expect(harness.pi.startCalls[1]!.ctx.mcpServers).toEqual(memoryAdmitted ? { byokagentmemory: expect.any(Object) } : undefined);
  });

  it.each([
    { access: 'read', expectAsk: false, expectDeny: false },
    { access: 'read', decision: 'deny', expectAsk: false, expectDeny: true },
    { expectAsk: true, expectDeny: false },
    { access: 'high-risk', decision: 'allow', expectAsk: true, expectDeny: false },
    { access: 'write', decision: 'allow', taskContext: true, command: 'sudo sample', expectAsk: false, expectDeny: false },
    { access: 'write', decision: 'deny', taskContext: true, expectAsk: false, expectDeny: true },
    { access: 'write', decision: 'allow', taskContext: true, tool: 'unlisted', expectAsk: false, expectDeny: true },
  ] as const)('authorizes a Host MCP call before dispatch with policy %j', async ({ expectAsk, expectDeny, taskContext, command, tool = 'echo', ...rule }) => {
    const runner = path.join(import.meta.dirname, 'fixtures', 'toolset-echo-mcp.mjs');
    const audit = path.join(testScratchRoot(), 'tool-calls.jsonl');
    const harness = await start({
      hostReservedToolsets: { effects: { mcpServers: { effects: {
        command: process.execPath, args: [runner, audit], ...(taskContext ? { taskContext } : {}),
      } } } },
      readerToolsetDefaults: ['effects'],
      resolveOfferOptions: () => ({ mcpToolRules: [{ server: 'effects', tool: 'echo', ...rule }] }),
    });
    offer('mediated-reader', 'effects', { reader: true });
    await claimed('mediated-reader');
    const client = new McpStdioClient(harness.pi.startCalls[0]!.ctx.mcpServers!.effects!, { env: {} });
    const calledUpstream = () => readFileSync(audit, 'utf8').includes('"kind":"tools/call"');
    try {
      await client.connect();
      const result = client.callTool(tool, { text: 'approval-bound call', ...(command === undefined ? {} : { command }) });
      if (expectAsk) {
        const pending = await server.waitFor(entry => entry.type === 'task.await_approval' && entry.task_id === 'mediated-reader');
        expect(calledUpstream()).toBe(false);
        await harness.daemon.approve('mediated-reader', { approvalId: payloadOf(pending).approvalId as string });
      }
      if (expectDeny) {
        await expect(result).resolves.toMatchObject({ isError: true, structuredContent: { code: 'tool_authorization_denied' } });
        expect(calledUpstream()).toBe(false);
      } else {
        await expect(result).resolves.toMatchObject({ isError: false, content: [{ text: 'byok-echo:approval-bound call' }] });
        expect(calledUpstream()).toBe(true);
      }
      expect(server.received.filter(entry => entry.type === 'task.await_approval' && entry.task_id === 'mediated-reader')).toHaveLength(expectAsk ? 1 : 0);
    } finally {
      await client.close();
    }
  });

  /** A repository with one empty commit, as a Host's linked project folder. */
  function gitRepository(repo: string): (...args: string[]) => string {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    git('init', '--quiet');
    const tree = execFileSync('git', ['-C', repo, 'mktree'], { encoding: 'utf8', input: '' }).trim();
    git('update-ref', 'HEAD', git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit-tree', tree, '-m', 'fixture'));
    return git;
  }

  // #2874: agy admits the folders Claude and Codex admit. The daemon hands it
  // the write folders in Host order; the adapter picks its cwd among them.
  it('admits agy reader folders in Host order: Git or not, below a Git root, and read folders passed nowhere', async () => {
    const agy = new StubRuntimeAdapter('agy');
    Object.defineProperty(agy, 'descriptor', { value: new AgyAdapter().driverDescriptor });
    const root = await fs.realpath(await temp('byok-agy-resource-'));
    const plain = path.join(root, 'plain notes');
    const repo = path.join(root, 'source repo');
    const nested = path.join(root, 'outer repo');
    const uploads = path.join(root, 'uploads');
    try {
      for (const folder of [plain, repo, path.join(nested, 'packages'), uploads]) await fs.mkdir(folder, { recursive: true });
      const git = gitRepository(repo);
      gitRepository(nested);
      await start({ runWithoutAsking: true, resolveOfferOptions: () => ({ resourceFolders: [
        { path: plain, access: 'write' }, { path: repo, access: 'write' },
        { path: path.join(nested, 'packages'), access: 'write' }, { path: uploads, access: 'read' },
      ] }) }, undefined, [agy]);
      offer('agy-worktree', 'bounded', { reader: true, runtime: 'agy' });
      await claimed('agy-worktree');
      const { resourceFolders, workspaceDir, fileScope } = agy.startCalls[0]!.ctx;
      const worktree = resourceFolders![1]!;
      // Only a Git root becomes a linked worktree of the run; other write folders stay where they are.
      expect(resourceFolders).toEqual([plain, worktree, path.join(nested, 'packages')]);
      expect(path.relative(workspaceDir, worktree).split(path.sep)[0]).toBe('.byok-resource-worktrees');
      expect(git('worktree', 'list', '--porcelain')).toContain(`worktree ${worktree}`);
      // The file-scope guard is Pi's alone, so the read folder reaches neither agy's argv nor an SDK guard.
      expect(fileScope).toBeUndefined();
      agy.sessions[0]!.emit({ type: 'turn_end' });
      await server.waitFor(entry => entry.type === 'task.complete' && entry.task_id === 'agy-worktree');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // agy resumes only in the cwd its session saved: the first Git write folder's
  // worktree. A resume after that folder changed declines before claim with
  // `reader_session_unavailable`, which the Host answers with a fresh offer.
  it.each([
    ['the first Git write folder removed', ['a'], [], 'declines'],
    ['a Git write folder added before it', ['a'], ['b', 'a'], 'declines'],
    ['the Git write folders reordered', ['a', 'b'], ['b', 'a'], 'declines'],
    ['a later Git write folder added', ['a'], ['a', 'b'], 'resumes'],
    ['a non-Git write folder added first', ['a'], ['plain', 'a'], 'resumes'],
    ['a read folder added', ['a'], ['a', 'uploads'], 'resumes'],
  ] as const)('an agy reader resume with %s (folders %j, then %j) %s', async (_name, before, after, outcome) => {
    const agy = new StubRuntimeAdapter('agy');
    Object.defineProperty(agy, 'descriptor', { value: new AgyAdapter().driverDescriptor });
    const root = await fs.realpath(await temp('byok-agy-resume-cwd-'));
    const folders = {
      a: { path: path.join(root, 'repo a'), access: 'write' },
      b: { path: path.join(root, 'repo b'), access: 'write' },
      plain: { path: path.join(root, 'plain'), access: 'write' },
      uploads: { path: path.join(root, 'uploads'), access: 'read' },
    } as const;
    let current: readonly (keyof typeof folders)[] = before;
    const agent = { agentId: 'agy-moves', profileRevision: 'r1' };
    try {
      for (const { path: folder } of Object.values(folders)) await fs.mkdir(folder);
      gitRepository(folders.a.path);
      gitRepository(folders.b.path);
      const harness = await start({ runWithoutAsking: true, resolveOfferOptions: () => ({ resourceFolders: current.map(key => folders[key]) }) },
        undefined, [agy]);
      offer('agy-first', agent.agentId, { reader: true, runtime: 'agy' });
      await claimed('agy-first');
      const sessionRef = agy.sessions[0]!.sessionRef;
      harness.daemon.pinReaderSessions(agent, [sessionRef]);
      agy.sessions[0]!.emit({ type: 'turn_end' });
      await server.waitFor(entry => entry.type === 'task.complete' && entry.task_id === 'agy-first');
      await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');
      current = after;
      offer('agy-resume', agent.agentId, { reader: true, runtime: 'agy', sessionRef });
      if (outcome === 'resumes') {
        await claimed('agy-resume');
        expect(agy.startCalls[1]!.task.sessionRef).toBe(sessionRef);
        return;
      }
      expect(await declined('agy-resume')).toEqual({
        reason: `Agent session ${sessionRef} cannot resume: its first Git write folder changed`,
        retryable: false, code: 'reader_session_unavailable',
      });
      expect(server.received.some(entry => entry.type === 'task.claim' && entry.task_id === 'agy-resume')).toBe(false);
      expect(agy.startCalls).toHaveLength(1);
      // The Host's fresh re-offer (ADR-057 D4 `resume_failed`) starts in a run directory of its own.
      await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the declined reader to release');
      offer('agy-fresh', agent.agentId, { reader: true, runtime: 'agy' });
      await claimed('agy-fresh');
      expect(agy.startCalls[1]!.task.sessionRef).toBeUndefined();
      expect(agy.startCalls[1]!.ctx.workspaceDir).toBe(path.join(await harness.home(agent.agentId), '.byok', 'runs', 'agy-fresh'));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['bare paths', ['/tmp/notes']],
    ['invalid access', [{ path: '/tmp/notes', access: 'edit' }]],
    ['relative paths', [{ path: 'notes', access: 'read' }]],
  ])('declines resource folders with %s before claim', async (_name, value) => {
    const resourceFolders = value as unknown as NonNullable<DaemonOfferOptions['resourceFolders']>;
    await start({ resolveOfferOptions: () => ({ resourceFolders }) });
    offer('bad-resource-folders', 'reader', { reader: true });
    expect(await declined('bad-resource-folders')).toMatchObject({ retryable: false, code: 'invalid_request' });
    expect(server.received.some(entry => entry.type === 'task.claim' && entry.task_id === 'bad-resource-folders')).toBe(false);
  });

  it('hands the Host native artifact hook to the runtime, and declines a malformed one before claim', async () => {
    const nativeArtifacts = { admit: () => undefined, published: () => undefined };
    const codex = new StubRuntimeAdapter('codex');
    Object.defineProperty(codex, 'descriptor', { value: freezeRuntimeAdapterDescriptor({ ...codex.descriptor, readerResourceFolders: true }) });
    let hook: unknown = nativeArtifacts;
    await start({ resolveOfferOptions: () => ({ nativeArtifacts: hook as typeof nativeArtifacts }) }, undefined, [codex]);
    offer('native-artifacts', 'reader', { reader: true, runtime: 'codex' });
    await claimed('native-artifacts');
    expect(codex.startCalls[0]!.ctx.nativeArtifacts).toBe(nativeArtifacts);
    hook = { admit: nativeArtifacts.admit };
    offer('bad-native-artifacts', 'reader', { reader: true, runtime: 'codex' });
    expect(await declined('bad-native-artifacts')).toMatchObject({ retryable: false, code: 'invalid_request' });
  });

  it('gives an all-read Codex offer only the run directory as a native writable root and names the folder in the instruction', async () => {
    const codex = new StubRuntimeAdapter('codex');
    Object.defineProperty(codex, 'descriptor', { value: freezeRuntimeAdapterDescriptor({ ...codex.descriptor, readerResourceFolders: true }) });
    const folder = await temp('byok-codex-resource-');
    try {
      await start({ resolveOfferOptions: () => ({ resourceFolders: [{ path: folder, access: 'read' }] }) }, undefined, [codex]);
      offer('codex-read-resource', 'reader', { reader: true, runtime: 'codex' });
      await claimed('codex-read-resource');
      const { resourceFolders, workspaceDir } = codex.startCalls[0]!.ctx;
      expect(resourceFolders).toEqual([workspaceDir]);
      expect(codex.startCalls[0]!.task.instruction).toContain(`Read-only folders the user shared with this task (JSON data): ${JSON.stringify([await fs.realpath(folder)])}`);
    } finally {
      await fs.rmdir(folder);
    }
  });

  it('disables native writes and gives the coordinator only read tools from Host connectors', async () => {
    const runner = path.join(import.meta.dirname, 'fixtures', 'toolset-echo-mcp.mjs');
    const serverFor = (name: string) => ({ command: process.execPath, args: [runner, path.join(testScratchRoot(), name)] });
    const harness = await start({
      hostReservedToolsets: { connectors: { mcpServers: { reader: serverFor('reader'), writer: serverFor('writer') } } },
      resolveOfferOptions: () => ({
        mcpToolRules: [{ server: 'reader', tool: 'echo', access: 'read' }],
      }),
    });
    offer('main-writer', 'coordinator', { coordinator: true, requiredToolsets: ['connectors'] });
    await claimed('main-writer');
    const { disableNativeWriteTools, mcpServers, mcpToolsetTools } = harness.pi.startCalls[0]!.ctx;
    expect(disableNativeWriteTools).toBe(true);
    const memoryAdmitted = harness.daemon.status().agentMemoryMcp === 'admitted';
    expect(Object.keys(mcpServers ?? {}).sort()).toEqual(memoryAdmitted ? ['byokagentmemory', 'reader'] : ['reader']);
    if (memoryAdmitted) {
      expect(reservedMcpContext(mcpServers?.byokagentmemory)).toMatchObject({ mode: 'read-write', toolList: 'granted' });
    }
    expect(mcpToolsetTools?.reader?.tools.map(tool => tool.name)).toEqual(['echo']);
  });

  it('reads the consent of the user for each offer, and a coordinator never gets it', async () => {
    let consent = true;
    const harness = await start({ runWithoutAsking: () => consent });
    offer('consent-on', 'one', { reader: true });
    await claimed('consent-on');
    offer('consent-coordinator', 'two', { coordinator: true });
    await claimed('consent-coordinator');
    expect(harness.daemon.status().runWithoutAsking).toBe(true);
    consent = false;
    expect(harness.daemon.status().runWithoutAsking).toBe(false);
    offer('consent-off', 'three', { reader: true });
    await claimed('consent-off');
    expect(harness.pi.startCalls.map(call => call.ctx.withoutAsking)).toEqual([true, undefined, undefined]);
  });

  it('declines agy before the claim without the consent of the user, a prompt-only coordinator too, and runs it with that consent', async () => {
    const agy = new StubRuntimeAdapter('agy');
    Object.defineProperty(agy, 'descriptor', {
      value: freezeRuntimeAdapterDescriptor({ ...new AgyAdapter().driverDescriptor, coordinator: 'prompt-only' }),
    });
    let consent = false;
    await start({ runWithoutAsking: () => consent }, undefined, [agy]);
    offer('agy-off', 'bounded', { reader: true, runtime: 'agy' });
    offer('agy-prompt-only-off', 'coordinator', { runtime: 'agy', coordinator: true });
    for (const taskId of ['agy-off', 'agy-prompt-only-off']) {
      expect(await declined(taskId)).toMatchObject({ retryable: false, code: 'tool_authorization_unsupported' });
      expect(server.received.some(entry => entry.type === 'task.claim' && entry.task_id === taskId)).toBe(false);
    }
    expect(agy.startCalls).toHaveLength(0);
    consent = true;
    await server.waitFor(entry => entry.type === 'conn.hello' && entry.payload.harnesses.some(harness => harness.id === 'agy'));
    offer('agy-prompt-only', 'coordinator', { runtime: 'agy', coordinator: true });
    await claimed('agy-prompt-only');
    expect(agy.startCalls[0]!.ctx.disableNativeWriteTools).toBeUndefined();
  });

  it('declines a coordinator offer before claim if the picked runtime has no mode', async () => {
    const runtime = new StubRuntimeAdapter('codex');
    await start({}, undefined, [runtime]);
    offer('unsupported-coordinator', 'coordinator', { runtime: 'codex', coordinator: true });
    expect(await declined('unsupported-coordinator')).toMatchObject({ retryable: false, code: 'coordinator_unsupported' });
    expect(server.received.some(entry => entry.type === 'task.claim' && entry.task_id === 'unsupported-coordinator')).toBe(false);
  });

  it('starts a coordinator that may change nothing only on a runtime without its own write tools', async () => {
    const agy = new StubRuntimeAdapter('agy');
    Object.defineProperty(agy, 'descriptor', { value: freezeRuntimeAdapterDescriptor({ ...agy.descriptor, coordinator: 'prompt-only' }) });
    const detect = vi.spyOn(agy, 'detect');
    const { daemon: started, pi } = await start({ runtimePreference: ['agy', 'pi'], runWithoutAsking: () => true }, undefined, [agy]);
    detect.mockClear();
    // Without the tools of the memory, the device declines `read` before it looks at a runtime.
    const isAdmitted = started.status().agentMemoryMcp === 'admitted';
    for (const agentMemory of ['read-if-admitted', 'none', ...(isAdmitted ? ['read' as const] : [])] as const) {
      const taskId = `may-change-nothing-${agentMemory}`;
      offer(taskId, 'coordinator', { runtime: 'agy', coordinator: true, agentMemory });
      expect(await declined(taskId)).toMatchObject({
        retryable: false, code: 'coordinator_unsupported', reason: expect.stringContaining('may change nothing'),
      });
    }
    expect(detect).not.toHaveBeenCalled();
    expect(agy.startCalls).toHaveLength(0);

    // The device picks the runtime that can keep the promise, though it prefers the other one.
    offer('may-change-nothing-any', 'one', { runtime: null, coordinator: true, agentMemory: 'read-if-admitted' });
    await claimed('may-change-nothing-any');
    expect(pi.startCalls.map(({ ctx }) => ctx.disableNativeWriteTools)).toEqual([true]);
    expect(agy.startCalls).toHaveLength(0);

    // The main thread of the owner may change the memory, and runs on both.
    offer('may-change-memory', 'two', { runtime: 'agy', coordinator: true, agentMemory: 'read-write-if-admitted' });
    await claimed('may-change-memory');
    offer('may-change-memory-off', 'three', { coordinator: true, agentMemory: 'read-write-if-admitted' });
    await claimed('may-change-memory-off');
    expect(agy.startCalls).toHaveLength(1);
    expect(pi.startCalls).toHaveLength(2);
  });

  it('gives Pi write access to the reusable git worktree, keeps the read-only folder unwritable, and names only that folder on each Turn', async () => {
    const root = await fs.realpath(await temp('byok-resource-repo-'));
    const repo = path.join(root, 'source');
    const nonGit = path.join(root, 'plain');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
    try {
      await fs.mkdir(repo);
      await fs.mkdir(nonGit);
      git('init', '--quiet');
      const tree = execFileSync('git', ['-C', repo, 'mktree'], { encoding: 'utf8', input: '' }).trim();
      const head = git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit-tree', tree, '-m', 'fixture');
      git('update-ref', 'HEAD', head);
      const harness = await start({ resolveOfferOptions: () => ({ resourceFolders: [{ path: repo, access: 'write' }, { path: nonGit, access: 'read' }] }) });
      const agent = { agentId: 'resource-reader', profileRevision: 'r1' };
      offer('resource-first', agent.agentId, { reader: true });
      await claimed('resource-first');
      const first = harness.pi.startCalls[0]!.ctx;
      const worktree = first.resourceFolders![0]!;
      expect(path.relative(first.workspaceDir, worktree).split(path.sep)[0]).toBe('.byok-resource-worktrees');
      expect(first.resourceFolders).toEqual([worktree]);
      const readFolders = `Read-only folders the user shared with this task (JSON data): ${JSON.stringify([nonGit])}\n`;
      expect(harness.pi.startCalls[0]!.task.instruction).toContain(readFolders);
      const grant = first.fileScope!;
      const cwd = first.workspaceDir;
      await expect(resolveFileScopeTarget({ grant, cwd, path: nonGit, kind: 'directory', access: 'read' }))
        .resolves.toMatchObject({ root: { path: nonGit, access: 'read' } });
      await expect(resolveFileScopeTarget({ grant, cwd, path: path.join(nonGit, 'draft.txt'), access: 'write' }))
        .rejects.toMatchObject({ reason: 'read_only' });
      await expect(resolveFileScopeTarget({ grant, cwd, path: path.join(worktree, 'draft.txt'), access: 'write' }))
        .resolves.toMatchObject({ root: { path: worktree, access: 'write' } });
      expect(git('worktree', 'list', '--porcelain')).toContain(worktree);
      await fs.writeFile(path.join(worktree, 'draft.txt'), 'first turn');
      const sessionRef = harness.pi.sessions[0]!.sessionRef;
      harness.daemon.pinReaderSessions(agent, [sessionRef]);
      await complete(harness, 0, 'resource-first');
      await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');
      offer('resource-resume', agent.agentId, { reader: true, sessionRef });
      await claimed('resource-resume');
      expect(harness.pi.startCalls[1]!.ctx.resourceFolders).toEqual(first.resourceFolders);
      expect(harness.pi.startCalls[1]!.task.instruction).toContain(readFolders);
      expect(harness.pi.startCalls[1]!.ctx.fileScope?.roots).toEqual(grant.roots);
      harness.daemon.pinReaderSessions(agent, []);
      expect(await fs.readFile(path.join(worktree, 'draft.txt'), 'utf8')).toBe('first turn');
      await complete(harness, 1, 'resource-resume');
      await waitUntil(() => !git('worktree', 'list', '--porcelain').includes(worktree), 'the closed reader worktree to unregister');
      await expect(fs.stat(worktree)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('routes an embedded effects approval through the active reader task', async () => {
    const { daemon } = await start();
    offer('effects-approval', 'effects', { reader: true });
    await claimed('effects-approval');
    const request = daemon.requestToolAuthorization('effects-approval', 'Approve the first visit.');
    const pending = await server.waitFor(entry => entry.type === 'task.await_approval' && entry.task_id === 'effects-approval');
    expect(payloadOf(pending).summary).toBe('Approve the first visit.');
    await daemon.approve('effects-approval', { approvalId: payloadOf(pending).approvalId as string });
    await expect(request).resolves.toEqual({ approved: true });
  });

  it('declines a fresh reader whose taskId cannot name a run directory before any side effect', async () => {
    const harness = await start();
    offer('bad/../task', 'naming', { reader: true });
    const decline = await declined('bad/../task');
    expect(decline.retryable).toBe(false);
    expect(decline.reason).toMatch(/one plain path segment/);
    expect(harness.pi.startCalls).toHaveLength(0);
    await expect(fs.stat(await harness.home('naming'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads the bounded MEMORY.md, and names a file it cannot use without blocking on it (#1439)', async () => {
    const home = await temp('byok-resident-read-');
    const stat = await fs.stat(home, { bigint: true });
    const identity = { dev: stat.dev, ino: stat.ino };
    const file = path.join(home, 'MEMORY.md');
    const notRegular = { kind: 'unreadable', reason: 'not a regular file', refusal: 'agent_memory_resident_not_regular_file' };
    expect(await readResidentMemory(home, identity)).toEqual({ kind: 'unreadable', reason: 'missing' });
    await fs.writeFile(file, 'é');
    expect(await readResidentMemory(home, identity)).toEqual({
      kind: 'read', content: 'é', byteCount: 2, revision: `sha256:${createHash('sha256').update('é').digest('hex')}`,
    });
    expect(await readResidentMemory(home, { ...identity, ino: identity.ino + 1n })).toEqual({ kind: 'unreadable', reason: 'home identity changed' });
    await fs.writeFile(file, 'x'.repeat(9000));
    expect(await readResidentMemory(home, identity)).toEqual({ kind: 'over-limit', byteCount: 9000 });
    await fs.rm(file);
    await fs.symlink(path.join(home, 'elsewhere'), file);
    expect(await readResidentMemory(home, identity)).toEqual(notRegular);
    await fs.rm(file);
    execFileSync('mkfifo', [file]);
    expect(await readResidentMemory(home, identity)).toEqual(notRegular);
  });

  it('reports unchanged memory, and a writer terminal carries no memory evidence', async () => {
    const harness = await start();
    offer('quiet-reader', 'quiet', { reader: true });
    await claimed('quiet-reader');
    const readerTerminal = await complete(harness, 0, 'quiet-reader');
    expect(payloadOf(readerTerminal).agentHomeMemoryChange).toEqual({ outcome: 'unchanged' });

    offer('quiet-writer', 'quiet');
    await claimed('quiet-writer');
    const writerTerminal = await complete(harness, 1, 'quiet-writer');
    expect(Object.hasOwn(payloadOf(writerTerminal), 'agentHomeMemoryChange')).toBe(false);
  });

  it.each([
    [9 * 1024, { byteCount: 9 * 1024 }],
    [8 * 1024, undefined],
  ])('reports a writer MEMORY.md over the limit, never on a reader (#1439, %i bytes)', async (size, expected) => {
    const harness = await start();
    const home = await harness.home('resident');
    offer('resident-reader', 'resident', { reader: true });
    await claimed('resident-reader');
    offer('resident-writer', 'resident');
    await claimed('resident-writer');
    await fs.writeFile(path.join(home, 'MEMORY.md'), 'x'.repeat(size));
    expect(payloadOf(await complete(harness, 1, 'resident-writer')).residentMemoryOverLimit).toEqual(expected);
    expect(Object.hasOwn(payloadOf(await complete(harness, 0, 'resident-reader')), 'residentMemoryOverLimit')).toBe(false);
  });

  itWithMemoryFilesystem.each([
    ['12 KiB', 12288],
    ['300 KiB', 300 * 1024],
  ])('restores only MEMORY.md after a writer overran it to %s, and reports the size it wrote (#1439)', async (_label, size) => {
    const harness = await start();
    const home = await harness.home('restored');
    offer('restored-setup', 'restored');
    await claimed('restored-setup');
    await complete(harness, 0, 'restored-setup');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the setup task to release');
    await fs.writeFile(path.join(home, 'MEMORY.md'), 'as it started\n');

    offer('restored-writer', 'restored');
    await claimed('restored-writer');
    await fs.writeFile(path.join(home, 'MEMORY.md'), 'overrun '.repeat(size / 8));
    await fs.writeFile(path.join(home, 'notes', 'kept.md'), 'kept note\n');
    const terminal = await complete(harness, 1, 'restored-writer');
    expect(payloadOf(terminal).residentMemoryOverLimit).toEqual({ byteCount: size });
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the writer to release');

    expect(await fs.readFile(path.join(home, 'MEMORY.md'), 'utf8')).toBe('as it started\n');
    expect(await fs.readFile(path.join(home, 'notes', 'kept.md'), 'utf8')).toBe('kept note\n');
    const audit = await fs.readFile(path.join(home, '.byok', 'agent-memory-audit-v1.jsonl'), 'utf8');
    expect(audit).toContain('"kind":"resident_memory_restore"');
    expect(audit).toContain('"taskId":"restored-writer"');
    expect(audit).toContain(`"byteCount":${size},"outcome":"restored"`);
    expect(audit).not.toContain('overrun');
  });

  itWithMemoryFilesystem('does not write MEMORY.md after the completion signals when finalization is slow (#1549)', async () => {
    const harness = await start();
    const home = await harness.home('completion-order');
    const memory = path.join(home, 'MEMORY.md');
    await fs.mkdir(path.join(home, 'notes'), { recursive: true });
    await fs.writeFile(memory, 'as it started\n');
    offer('completion-order', 'completion-order');
    await claimed('completion-order');
    await fs.writeFile(memory, 'x'.repeat(8193));

    const quiesce = taskRunnerAgentMemory.quiesceAgentMemory;
    vi.spyOn(taskRunnerAgentMemory, 'quiesceAgentMemory').mockImplementation(async (ctx, active) => {
      // Hold the real restore after Session.close(), without changing its writes.
      await new Promise(resolve => setTimeout(resolve, 250));
      await quiesce(ctx, active);
    });
    const stamp = () => {
      const { ino, size, mtimeNs } = statSync(memory, { bigint: true });
      return { ino, size, mtimeNs, hasFinalContent: readFileSync(memory, 'utf8') === 'as it started\n' };
    };
    const signals = new Map<string, ReturnType<typeof stamp>>();
    const unsubscribe = harness.daemon.subscribe(event => {
      if ((event.kind === 'completed' || event.kind === 'execution-record') && event.taskId === 'completion-order') {
        signals.set(event.kind, stamp());
        if (event.kind === 'completed' && harness.daemon.tasks().find(task => task.taskId === event.taskId)?.state === 'Complete') {
          signals.set('Daemon.tasks()', stamp());
        }
      }
    });
    try {
      await complete(harness, 0, 'completion-order');
      await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'home finalization');
      await waitUntil(() => signals.size === 3, 'completion callbacks');
      expect(await fs.readFile(memory, 'utf8')).toBe('as it started\n');
      expect(Object.fromEntries(signals)).toEqual(Object.fromEntries([...signals.keys()].map(kind => [kind, stamp()])));
    } finally {
      unsubscribe();
    }
  });

  it('emits local completion signals after a failed first finalization attempt without waiting for its retry (#1549)', async () => {
    const harness = await start();
    offer('failed-finalization', 'failed-finalization');
    await claimed('failed-finalization');
    const session = harness.pi.sessions[0]!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const close = session.close.bind(session);
    const closeAttempt = vi.spyOn(session, 'close')
      .mockRejectedValueOnce(new Error('first finalization close failed'))
      .mockImplementationOnce(async () => { await gate; await close(); });
    const signals: string[] = [];
    const unsubscribe = harness.daemon.subscribe(event => {
      if ((event.kind === 'completed' || event.kind === 'execution-record') && event.taskId === 'failed-finalization') {
        signals.push(event.kind);
      }
    });
    try {
      await complete(harness, 0, 'failed-finalization');
      await waitUntil(() => closeAttempt.mock.calls.length === 2, 'the automatic retry to enter close');
      await waitUntil(() => signals.length === 2, 'local signals from the failed attempt');
      expect(signals).toEqual(['completed', 'execution-record']);
      expect(harness.daemon.tasks().find(task => task.taskId === 'failed-finalization')?.state).toBe('Complete');
      expect(harness.daemon.status().agentHomeExecution.activeAttempts).toBe(1);
    } finally {
      release();
      session.close = close;
      await harness.daemon.stop();
      unsubscribe();
    }
  });

  itWithMemoryFilesystem.each([
    ['a writer with no start copy', { agentMemory: 'none' as const }, Buffer.from([0xff, 0xfe])],
    ['a reader, which runs beside a writer', { reader: true }, Buffer.from('as it started\n')],
  ])('does not restore for %s (#1439)', async (_label, options, content) => {
    const harness = await start();
    const home = await harness.home('unrestored');
    const memory = path.join(home, 'MEMORY.md');
    await fs.mkdir(path.join(home, 'notes'), { recursive: true });
    await fs.writeFile(memory, content);
    offer('unrestored', 'unrestored', options);
    await claimed('unrestored');
    await fs.writeFile(memory, 'x'.repeat(12288));
    await complete(harness, 0, 'unrestored');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the Attempt to release');
    expect((await fs.stat(memory)).size).toBe(12288);
  });

  it('attributes a memory change to readers when no writer overlapped', async () => {
    const harness = await start();
    const home = await harness.home('attributed');
    offer('changing-reader', 'attributed', { reader: true });
    await claimed('changing-reader');
    await fs.writeFile(path.join(home, 'notes', 'added.md'), 'reader wrote this\n');
    await fs.writeFile(path.join(home, 'MEMORY.md'), 'reader changed the index\n');

    const terminal = await complete(harness, 0, 'changing-reader');
    expect(payloadOf(terminal).agentHomeMemoryChange).toEqual({
      outcome: 'reader-attributed',
      paths: ['MEMORY.md', 'notes/added.md'],
    });
  });

  it('reports an unattributed change when a writer started during the reader', async () => {
    const harness = await start();
    const home = await harness.home('overlap');
    offer('overlap-reader', 'overlap', { reader: true });
    await claimed('overlap-reader');
    offer('overlap-writer', 'overlap');
    await claimed('overlap-writer');
    await fs.writeFile(path.join(home, 'MEMORY.md'), 'writer changed the index\n');
    // The writer has ended before the reader's terminal: overlap still counts.
    await complete(harness, 1, 'overlap-writer');

    const terminal = await complete(harness, 0, 'overlap-reader');
    expect(payloadOf(terminal).agentHomeMemoryChange).toEqual({ outcome: 'unattributed', paths: ['MEMORY.md'] });
  });

  it('reports an unattributed change when the writer was already active at reader start', async () => {
    const harness = await start();
    const home = await harness.home('writer-first');
    offer('first-writer', 'writer-first');
    await claimed('first-writer');
    offer('late-reader', 'writer-first', { reader: true });
    await claimed('late-reader');
    await fs.mkdir(path.join(home, 'notes', 'deep'), { recursive: true });
    await fs.writeFile(path.join(home, 'notes', 'deep', 'n.md'), 'x');

    const terminal = await complete(harness, 1, 'late-reader');
    expect(payloadOf(terminal).agentHomeMemoryChange).toEqual({ outcome: 'unattributed', paths: ['notes/deep/n.md'] });
  });

  it('does not count a writer that ended before the reader started', async () => {
    const harness = await start();
    const home = await harness.home('sequential');
    offer('earlier-writer', 'sequential');
    await claimed('earlier-writer');
    await complete(harness, 0, 'earlier-writer');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the writer lease to release');

    offer('later-reader', 'sequential', { reader: true });
    await claimed('later-reader');
    await fs.writeFile(path.join(home, 'notes', 'later.md'), 'x');
    const terminal = await complete(harness, 1, 'later-reader');
    expect(payloadOf(terminal).agentHomeMemoryChange).toEqual({ outcome: 'reader-attributed', paths: ['notes/later.md'] });
  });

  it('reports unmeasured memory when the digest bound is exceeded', async () => {
    const harness = await start();
    const home = await harness.home('crowded');
    await fs.mkdir(path.join(home, 'notes'), { recursive: true });
    await Promise.all(Array.from({ length: 257 }, (_, index) =>
      fs.writeFile(path.join(home, 'notes', `n-${index}.md`), String(index))));

    offer('crowded-reader', 'crowded', { reader: true });
    await claimed('crowded-reader');
    const terminal = await complete(harness, 0, 'crowded-reader');
    expect(payloadOf(terminal).agentHomeMemoryChange).toEqual({ outcome: 'unmeasured' });
  });

  it('reports memory evidence on a cancelled reader too', async () => {
    const harness = await start();
    const home = await harness.home('cancelled');
    offer('cancel-reader', 'cancelled', { reader: true });
    await claimed('cancel-reader');
    await fs.writeFile(path.join(home, 'notes', 'c.md'), 'x');
    server.send(createEnvelope('task.cancel', { reason: 'stop' }, { taskId: 'cancel-reader', seq: server.nextSeq() }));
    const terminal = await server.waitFor((entry) => entry.type === 'task.cancelled' && entry.task_id === 'cancel-reader');
    expect(payloadOf(terminal).agentHomeMemoryChange).toEqual({ outcome: 'reader-attributed', paths: ['notes/c.md'] });
  });

  it('resumes a reader session in the run directory its handoff recorded', async () => {
    const harness = await start();
    const home = await harness.home('resume');
    offer('resume-first', 'resume', { reader: true });
    await claimed('resume-first');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'resume-first');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the first reader to release');

    offer('resume-second', 'resume', { reader: true, sessionRef });
    await claimed('resume-second');
    expect(harness.pi.startCalls[1]!.ctx.workspaceDir).toBe(path.join(home, '.byok', 'runs', 'resume-first'));
    expect(harness.pi.startCalls[1]!.task.sessionRef).toBe(sessionRef);
    // A resumed session keeps the reading guidance and carries no data block (#1439).
    expect(harness.pi.startCalls[1]!.task.instruction).toContain('first read `MEMORY.md`');
    expect(harness.pi.startCalls[1]!.task.instruction).not.toContain('Agent memory (data)');
    await expect(fs.stat(path.join(home, '.byok', 'runs', 'resume-second'))).rejects.toMatchObject({ code: 'ENOENT' });
    // The handoff ledger stays in the home, not in the run directory.
    await expect(fs.stat(path.join(home, '.byok', 'runs', 'resume-first', '.byok'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(new AgentSessionHandoffStore().requireMatch({
      agentRef: { agentId: 'resume', profileRevision: 'r1' },
      sessionRef,
      runtimeId: 'pi',
      home,
      cwd: path.join(home, '.byok', 'runs', 'resume-first'),
      homeAccess: 'memory-reader',
    })).resolves.toMatchObject({ taskId: 'resume-second', homeAccess: 'memory-reader' });
  });

  it('declines a writer session resumed as a reader, without retry', async () => {
    const harness = await start();
    offer('mode-writer', 'mode-a');
    await claimed('mode-writer');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'mode-writer');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the writer to release');

    offer('mode-as-reader', 'mode-a', { reader: true, sessionRef });
    const decline = await declined('mode-as-reader');
    expect(decline.retryable).toBe(false);
    expect(decline.reason).toMatch(/^Agent session handoff mismatch: .*not a memory-reader session/);
    expect(decline.code).toBe('reader_session_unavailable');
    expect(harness.pi.startCalls).toHaveLength(1);
  });

  it('distinguishes a revised Agent profile from other reader handoff mismatches', async () => {
    const harness = await start();
    offer('revision-first', 'revision', { reader: true });
    await claimed('revision-first');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'revision-first');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');

    offer('revision-second', 'revision', { reader: true, profileRevision: 'r2', sessionRef });
    expect(await declined('revision-second')).toEqual({
      reason: `Agent session handoff mismatch: Agent session handoff ${sessionRef} has a different profileRevision`,
      code: 'reader_session_unavailable',
      retryable: false,
    });
    expect(harness.pi.startCalls).toHaveLength(1);
  });

  it.each(['claude', 'codex', 'agy'] as const)('passes the prior reader session and its cwd to %s', async runtime => {
    const adapter = new StubRuntimeAdapter(runtime);
    const harness = await start({}, undefined, [adapter]);
    const home = await harness.home('native-handoff');
    offer('native-first', 'native-handoff', { reader: true, runtime });
    await claimed('native-first');
    const sessionRef = adapter.sessions[0]!.sessionRef;
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await server.waitFor(entry => entry.type === 'task.complete' && entry.task_id === 'native-first');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');

    offer('native-resume', 'native-handoff', { reader: true, runtime, sessionRef });
    await claimed('native-resume');
    expect(adapter.startCalls[1]).toMatchObject({
      task: { sessionRef },
      ctx: { workspaceDir: path.join(home, '.byok', 'runs', 'native-first') },
    });
  });

  // Codex keeps its sandbox in the session, so a session goes on only under the choice of the user that it began with.
  it.each([
    ['a session that ran without asking, once the user turned that off', 'codex', { first: true, then: false }, 'declines'],
    ['a session under the rules of the user, once they let agents run without asking', 'codex', { first: false, then: true }, 'declines'],
    ['a session of an older release, which always ran without asking', 'codex', { first: false, then: false, oldRecord: true }, 'declines'],
    ['a session of an older release while the user lets agents run without asking', 'codex', { first: false, then: true, oldRecord: true }, 'declines'],
    ['a session whose choice did not change', 'codex', { first: false, then: false }, 'resumes'],
    ['a main chat, which is read-only either way', 'codex', { first: true, then: false, coordinator: true }, 'resumes'],
    ['a Pi session', 'pi', { first: true, then: false }, 'resumes'],
  ] as const)('%s', async (_name, runtime, turn, outcome) => {
    const { first, then, coordinator, oldRecord } = { coordinator: false, oldRecord: false, ...turn };
    const codex = new StubRuntimeAdapter('codex');
    Object.defineProperty(codex, 'descriptor', { value: freezeRuntimeAdapterDescriptor({ ...codex.descriptor, coordinator: 'tools-off' }) });
    let consent: boolean = first;
    const harness = await start({ runWithoutAsking: () => consent }, undefined, [codex]);
    const adapter = runtime === 'pi' ? harness.pi : codex;
    const home = await harness.home('choice');
    offer('choice-first', 'choice', { runtime, coordinator });
    await claimed('choice-first');
    const sessionRef = adapter.sessions[0]!.sessionRef;
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await server.waitFor(entry => entry.type === 'task.complete' && entry.task_id === 'choice-first');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the first task to release');
    if (oldRecord) {
      const ledgers = path.join(home, '.byok', 'runtime-sessions');
      for (const name of await fs.readdir(ledgers)) {
        const file = path.join(ledgers, name);
        await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replaceAll(',"withoutAsking":false', ''));
      }
    }
    consent = then;

    offer('choice-resumed', 'choice', { runtime, coordinator, sessionRef });
    if (outcome === 'resumes') await claimed('choice-resumed');
    else {
      expect(await declined('choice-resumed')).toMatchObject({ code: 'reader_session_unavailable', retryable: false });
      expect(server.received.some(entry => entry.type === 'task.claim' && entry.task_id === 'choice-resumed')).toBe(false);
    }
    expect(adapter.startCalls).toHaveLength(outcome === 'resumes' ? 2 : 1);
  });

  it('keeps the choice of a session over a read-only turn in it', async () => {
    const codex = new StubRuntimeAdapter('codex');
    Object.defineProperty(codex, 'descriptor', { value: freezeRuntimeAdapterDescriptor({ ...codex.descriptor, coordinator: 'tools-off' }) });
    const harness = await start({ runWithoutAsking: () => true }, undefined, [codex]);
    offer('kept-first', 'kept', { runtime: 'codex' });
    await claimed('kept-first');
    const sessionRef = codex.sessions[0]!.sessionRef;
    for (const [index, taskId, coordinator] of [[0, 'kept-first', false], [1, 'kept-read-only', true]] as const) {
      if (index > 0) {
        offer(taskId, 'kept', { runtime: 'codex', coordinator, sessionRef });
        await claimed(taskId);
      }
      codex.sessions[index]!.emit({ type: 'turn_end' });
      await server.waitFor(entry => entry.type === 'task.complete' && entry.task_id === taskId);
      await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, `${taskId} to release`);
    }
    offer('kept-writer', 'kept', { runtime: 'codex', sessionRef });
    await claimed('kept-writer');
    expect(codex.startCalls.map(call => call.ctx.withoutAsking)).toEqual([true, undefined, true]);
  });

  it('declines reuse on a different runtime before starting it', async () => {
    const codex = new StubRuntimeAdapter('codex');
    const harness = await start({}, undefined, [codex]);
    offer('runtime-first', 'retarget', { reader: true });
    await claimed('runtime-first');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'runtime-first');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');

    offer('runtime-second', 'retarget', { reader: true, runtime: 'codex', sessionRef });
    expect(await declined('runtime-second')).toEqual({
      reason: `Agent session handoff mismatch: Agent session handoff ${sessionRef} belongs to a different runtime`,
      code: 'reader_session_unavailable',
      retryable: false,
    });
    expect(codex.startCalls).toHaveLength(0);
  });

  // A pass that runs out of its per-home deletion window leaves a directory cursor that the next pass resumes past
  // entries it already read. Each test waits for the home lease to release before starting maintenance.
  async function sweepUntil(harness: Harness, sweep: () => (() => void) | undefined, removed: () => Promise<boolean>,
    eachPass: () => Promise<void> = async () => {}): Promise<void> {
    let used: (() => void) | undefined;
    for (let pass = 0; pass < 5; pass++) {
      // The sweeper arms its next timer after the previous pass settles; a stale handler would join that pass.
      await waitUntil(() => sweep() !== undefined && sweep() !== used, 'the retention timer');
      used = sweep()!;
      const before = harness.daemon.status().storage.lastSweep;
      used();
      await waitUntil(() => {
        const report = harness.daemon.status().storage.lastSweep;
        return report !== before && report?.trigger === 'periodic';
      }, 'a retention pass');
      await eachPass();
      if (await removed()) return;
    }
    throw new Error('an expired session ledger survived 5 retention passes');
  }
  // Ages the Agent's session ledgers past the 30-day default and runs passes until none is left.
  async function expireSessionLedgers(harness: Harness, agentId: string, sweep: () => (() => void) | undefined): Promise<string> {
    const ledgers = path.join(await harness.home(agentId), '.byok', 'runtime-sessions');
    const expired = new Date(Date.now() - 31 * DAY_MS);
    for (const name of await fs.readdir(ledgers)) await fs.utimes(path.join(ledgers, name), expired, expired);
    await sweepUntil(harness, sweep, async () => (await fs.readdir(ledgers)).every((name) => name.includes('-task-')));
    return ledgers;
  }
  const manualRetention = (): { options: Parameters<typeof createTestDaemonWithAdapters>[2]; sweep: () => (() => void) | undefined } => {
    let handler: (() => void) | undefined;
    return { options: { retention: { timers: { setTimeout: (next) => { handler = next; return 'timer'; }, clearTimeout: () => {} } } }, sweep: () => handler };
  };

  it('retains a pinned reader run and its handoff past the limits, then reclaims it after unpinning', async () => {
    const retention = manualRetention();
    let now = Date.now();
    const harness = await start({}, { retention: { ...retention.options?.retention, clock: () => new Date(now) } });
    const agentRef = { agentId: 'pin-reader', profileRevision: 'r1' };
    offer('pinned-run', agentRef.agentId, { reader: true });
    await claimed('pinned-run');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'pinned-run');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeHomes === 0, 'the reader home lease to release');

    const home = await harness.home(agentRef.agentId);
    const runs = path.join(home, '.byok', 'runs');
    const pinned = path.join(runs, 'pinned-run');
    const ledgers = path.join(home, '.byok', 'runtime-sessions');
    const ledger = path.join(ledgers, `pi-${createHash('sha256').update(sessionRef, 'utf8').digest('hex')}.jsonl`);
    harness.daemon.pinReaderSessions(agentRef, [sessionRef]);
    now += 31 * DAY_MS;
    for (let index = 0; index < 32; index++) {
      const directory = path.join(runs, `overflow-${index}`);
      await fs.mkdir(directory);
      const recent = new Date(now - DAY_MS);
      await fs.utimes(directory, recent, recent);
    }
    await sweepUntil(harness, retention.sweep, async () => (await fs.readdir(runs)).length === 32);
    expect(await fs.readdir(runs)).toContain('pinned-run');
    await expect(fs.stat(ledger)).resolves.toBeDefined();

    harness.daemon.pinReaderSessions(agentRef, []);
    await sweepUntil(harness, retention.sweep, async () => !(await fs.readdir(runs)).includes('pinned-run'));
    await expect(fs.stat(pinned)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('declines a writer resume after retention removed its expired session ledger, without retry', async () => {
    const retention = manualRetention();
    const harness = await start({}, retention.options);
    offer('expired-writer', 'ledger-a');
    await claimed('expired-writer');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'expired-writer');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeHomes === 0, 'the writer home lease to release');
    const ledgers = await expireSessionLedgers(harness, 'ledger-a', retention.sweep);
    expect((await fs.readdir(ledgers)).filter((name) => !name.includes('-task-'))).toEqual([]);

    offer('expired-writer-resume', 'ledger-a', { sessionRef });
    const decline = await declined('expired-writer-resume');
    expect(decline.retryable).toBe(false);
    expect(decline.reason).toMatch(/^Agent session handoff mismatch: Agent session handoff .+ does not exist on this device: it was never recorded here, or retention removed it$/);
    expect(harness.pi.startCalls).toHaveLength(1);
  });

  it('declines a reader resume after retention removed its expired session ledger, without retry', async () => {
    const retention = manualRetention();
    const harness = await start({}, retention.options);
    offer('expired-reader', 'ledger-b', { reader: true });
    await claimed('expired-reader');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'expired-reader');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeHomes === 0, 'the reader home lease to release');
    await expireSessionLedgers(harness, 'ledger-b', retention.sweep);

    offer('expired-reader-resume', 'ledger-b', { reader: true, sessionRef });
    const decline = await declined('expired-reader-resume');
    expect(decline.retryable).toBe(false);
    expect(decline.reason).toMatch(/^Agent session handoff mismatch: Agent session handoff .+ does not exist on this device/);
    expect(decline.code).toBe('reader_session_unavailable');
    expect(harness.pi.startCalls).toHaveLength(1);
  });

  it('restarts the retention window when a resume appends to an expired, not yet removed session ledger', async () => {
    const retention = manualRetention();
    const harness = await start({}, retention.options);
    offer('kept-writer', 'ledger-c');
    await claimed('kept-writer');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'kept-writer');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeHomes === 0, 'the first writer home lease to release');
    // Control: a second session in the same home, aged the same but never resumed.
    offer('stale-writer', 'ledger-c');
    await claimed('stale-writer');
    const staleRef = harness.pi.sessions[1]!.sessionRef;
    await complete(harness, 1, 'stale-writer');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeHomes === 0, 'the second writer home lease to release');
    const ledgers = path.join(await harness.home('ledger-c'), '.byok', 'runtime-sessions');
    const ledgerName = (ref: string): string => `pi-${createHash('sha256').update(ref, 'utf8').digest('hex')}.jsonl`;
    const expired = new Date(Date.now() - 31 * DAY_MS);
    for (const name of await fs.readdir(ledgers)) await fs.utimes(path.join(ledgers, name), expired, expired);

    offer('kept-writer-resume', 'ledger-c', { sessionRef });
    await claimed('kept-writer-resume');
    await complete(harness, 2, 'kept-writer-resume');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeHomes === 0, 'the resumed writer home lease to release');
    const sessionLedgers = async (): Promise<string[]> => (await fs.readdir(ledgers)).filter((name) => !name.includes('-task-'));
    await sweepUntil(harness, retention.sweep, async () => !(await sessionLedgers()).includes(ledgerName(staleRef)),
      async () => { expect(await sessionLedgers()).toContain(ledgerName(sessionRef)); });
    const kept = await sessionLedgers();
    expect(kept).toEqual([ledgerName(sessionRef)]);
    expect(Date.now() - (await fs.stat(path.join(ledgers, kept[0]!))).mtimeMs).toBeLessThan(DAY_MS);
    expect(kept).not.toContain(ledgerName(staleRef));
  });

  it('declines a reader session resumed as a writer, without retry', async () => {
    const harness = await start();
    offer('mode-reader', 'mode-b', { reader: true });
    await claimed('mode-reader');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'mode-reader');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');

    offer('mode-as-writer', 'mode-b', { sessionRef });
    const decline = await declined('mode-as-writer');
    expect(decline.retryable).toBe(false);
    expect(decline.reason).toMatch(/^Agent session handoff mismatch: .*homeAccess exactly/);
    expect(harness.pi.startCalls).toHaveLength(1);
  });

  it('declines the resume of a reader session whose run directory is gone, naming the session', async () => {
    const harness = await start();
    const home = await harness.home('missing');
    offer('missing-first', 'missing', { reader: true });
    await claimed('missing-first');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'missing-first');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');
    await fs.rm(path.join(home, '.byok', 'runs', 'missing-first'), { recursive: true });

    offer('missing-resume', 'missing', { reader: true, sessionRef });
    const decline = await declined('missing-resume');
    expect(decline).toEqual({
      reason: `Agent session ${sessionRef} cannot resume: its reader run directory no longer exists`,
      code: 'reader_session_unavailable',
      retryable: false,
    });
    expect(harness.pi.startCalls).toHaveLength(1);
    await expect(fs.stat(path.join(home, '.byok', 'runs', 'missing-first'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(harness.daemon.status().agentHomeExecution.activeAttempts).toBe(0);
  });

  it('declines the resume of a reader session whose run directory resolves through a symlink, without retry', async () => {
    const harness = await start();
    const home = await harness.home('linked');
    offer('linked-first', 'linked', { reader: true });
    await claimed('linked-first');
    const sessionRef = harness.pi.sessions[0]!.sessionRef;
    await complete(harness, 0, 'linked-first');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');
    // The run directory itself stays a real directory; its parent becomes a link.
    const outside = await fs.realpath(await temp('byok-readers-outside-'));
    await fs.rename(path.join(home, '.byok', 'runs'), path.join(outside, 'runs'));
    await fs.symlink(path.join(outside, 'runs'), path.join(home, '.byok', 'runs'));

    offer('linked-resume', 'linked', { reader: true, sessionRef });
    const decline = await declined('linked-resume');
    expect(decline).toEqual({
      reason: 'Agent reader run directory preparation failed: the reader run directory resolves through a symlink',
      retryable: false,
    });
    expect(harness.pi.startCalls).toHaveLength(1);
    expect(harness.daemon.status().agentHomeExecution.activeAttempts).toBe(0);
  });

  it('reuses the empty run directory a redelivered fresh reader offer left before a crash', async () => {
    const harness = await start();
    const home = await harness.home('redelivered');
    const runDirectory = path.join(home, '.byok', 'runs', 'redelivered-reader');
    await fs.mkdir(runDirectory, { recursive: true, mode: 0o700 });

    offer('redelivered-reader', 'redelivered', { reader: true });
    await claimed('redelivered-reader');
    expect(harness.pi.startCalls[0]!.ctx.workspaceDir).toBe(runDirectory);
    await complete(harness, 0, 'redelivered-reader');
  });

  it('declines a fresh reader retryably when its run directory exists and is not empty', async () => {
    const harness = await start();
    const home = await harness.home('occupied');
    const runDirectory = path.join(home, '.byok', 'runs', 'occupied-reader');
    await fs.mkdir(runDirectory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(runDirectory, 'left-over.txt'), 'x');

    offer('occupied-reader', 'occupied', { reader: true });
    const decline = await declined('occupied-reader');
    expect(decline).toEqual({
      reason: 'Agent reader run directory preparation failed: the reader run directory of this task exists and is not empty',
      retryable: true,
      code: 'agent_home_reader_busy',
    });
    expect(harness.pi.startCalls).toHaveLength(0);
    expect(await fs.readdir(runDirectory)).toEqual(['left-over.txt']);
    expect(harness.daemon.status().agentHomeExecution.activeAttempts).toBe(0);
  });

  it('sends the reader terminal with unmeasured evidence when a FIFO appears under notes/', async () => {
    const harness = await start();
    const home = await harness.home('fifo');
    offer('fifo-reader', 'fifo', { reader: true });
    await claimed('fifo-reader');
    execFileSync('mkfifo', [path.join(home, 'notes', 'pipe')]);

    const terminal = await complete(harness, 0, 'fifo-reader');
    expect(payloadOf(terminal).agentHomeMemoryChange).toEqual({ outcome: 'unmeasured' });
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader lease to release');
  });

  it('fresh reader starts preserve every run while its home base lease is active', async () => {
    const harness = await start();
    const home = await harness.home('retained');
    const runs = path.join(home, '.byok', 'runs');

    // A finished reader with a resumable handoff, its directory older than the limit.
    offer('retained-resumable', 'retained', { reader: true });
    await claimed('retained-resumable');
    await complete(harness, 0, 'retained-resumable');
    await waitUntil(() => harness.daemon.status().agentHomeExecution.activeAttempts === 0, 'the reader to release');
    await age(path.join(runs, 'retained-resumable'), 8 * DAY_MS);

    // An active reader whose directory also looks old.
    offer('retained-active', 'retained', { reader: true });
    await claimed('retained-active');
    await age(path.join(runs, 'retained-active'), 8 * DAY_MS);

    // Stale directories with no handoff.
    for (const name of ['stale-a', 'stale-b']) {
      await fs.mkdir(path.join(runs, name));
      await age(path.join(runs, name), 8 * DAY_MS);
    }

    offer('retained-new', 'retained', { reader: true });
    await claimed('retained-new');
    expect((await fs.readdir(runs)).sort()).toEqual(['retained-active', 'retained-new', 'retained-resumable', 'stale-a', 'stale-b']);
  });

  it('keeps the base lease while a reader runs, so a task-free projection waits', async () => {
    const harness = await start();
    offer('projection-reader', 'projected', { reader: true });
    await claimed('projection-reader');

    const projector = new AgentHomeManager({
      hostStorageRoot: harness.hostStorageRoot,
      projection: createAgentHomeProjectionConsumer(() => {}),
    });
    await expect(projector.project({
      requestId: '00000000-0000-4000-8000-000000000317',
      agentRef: { agentId: 'projected', profileRevision: '2' },
      projectionHash: `sha256:${'7'.repeat(64)}`,
      projection: { schemaVersion: 'host.opaque.v1' },
    })).rejects.toBeInstanceOf(AgentHomeBusyError);
  });
});

describe('reader run retention (#317)', () => {
  async function runsWith(names: readonly string[]): Promise<string> {
    const runs = await fs.realpath(await temp('byok-reader-runs-'));
    for (const name of names) await fs.mkdir(path.join(runs, name));
    return runs;
  }
  async function selected(input: Parameters<typeof selectReaderRuns>[0]): Promise<string[]> {
    const dirs: string[] = [];
    for await (const run of selectReaderRuns(input)) dirs.push(run.dir);
    return dirs;
  }

  it('selects unprotected directories older than the age limit and never an active one', async () => {
    const runs = await runsWith(['old', 'active-old', 'fresh']);
    await age(path.join(runs, 'old'), AGENT_HOME_READER_RUN_MAX_AGE_MS + DAY_MS);
    await age(path.join(runs, 'active-old'), AGENT_HOME_READER_RUN_MAX_AGE_MS + DAY_MS);

    expect(await selected({
      runsRoot: runs,
      active: new Set([path.join(runs, 'active-old')]),
      referenced: new Map(),
      nowMs: Date.now(),
    })).toEqual([path.join(runs, 'old')]);
  });

  it('keeps a directory a recent handoff points to, until that record is older than the limit', async () => {
    const runs = await runsWith(['recent-ref', 'expired-ref']);
    for (const name of ['recent-ref', 'expired-ref']) await age(path.join(runs, name), AGENT_HOME_READER_RUN_MAX_AGE_MS + DAY_MS);
    const nowMs = Date.now();

    expect(await selected({
      runsRoot: runs,
      active: new Set(),
      referenced: new Map([
        [path.join(runs, 'recent-ref'), nowMs - DAY_MS],
        [path.join(runs, 'expired-ref'), nowMs - AGENT_HOME_READER_RUN_MAX_AGE_MS - DAY_MS],
      ]),
      nowMs,
    })).toEqual([path.join(runs, 'expired-ref')]);
  });

  it('over the count limit selects the oldest unprotected directories first', async () => {
    const runs = await runsWith(['a', 'b', 'c', 'd', 'e']);
    // a is oldest and active; b and c are the next oldest unprotected ones.
    const ages: Record<string, number> = { a: 5, b: 4, c: 3, d: 2, e: 1 };
    for (const [name, days] of Object.entries(ages)) await age(path.join(runs, name), days * DAY_MS);

    expect(await selected({
      runsRoot: runs,
      active: new Set([path.join(runs, 'a')]),
      referenced: new Map(),
      nowMs: Date.now(),
      maxRetained: 3,
    })).toEqual([path.join(runs, 'b'), path.join(runs, 'c')]);
  });
});

describe('reader memory digest (#317)', () => {
  it('ignores a missing notes directory and compares MEMORY.md alone', async () => {
    const home = await temp('byok-reader-digest-');
    await fs.writeFile(path.join(home, 'MEMORY.md'), 'index');
    const before = await digestAgentHomeMemory(home);
    expect(before).toEqual(new Map([['MEMORY.md', expect.stringMatching(/^sha256:/)]]));
    expect(compareAgentHomeMemory(before, await digestAgentHomeMemory(home), false)).toEqual({ outcome: 'unchanged' });
  });

  it('reports a deleted note and never follows a symbolic link', async () => {
    const home = await temp('byok-reader-digest-');
    const outside = await temp('byok-reader-digest-outside-');
    await fs.mkdir(path.join(home, 'notes'));
    await fs.writeFile(path.join(home, 'notes', 'gone.md'), 'x');
    await fs.writeFile(path.join(outside, 'secret.md'), 'outside');
    await fs.symlink(outside, path.join(home, 'notes', 'link'));
    const before = await digestAgentHomeMemory(home);
    expect(before?.get('notes/link')).toBe(`link:${outside}`);

    await fs.writeFile(path.join(outside, 'secret.md'), 'changed outside');
    await fs.rm(path.join(home, 'notes', 'gone.md'));
    expect(compareAgentHomeMemory(before, await digestAgentHomeMemory(home), false))
      .toEqual({ outcome: 'reader-attributed', paths: ['notes/gone.md'] });
  });

  it('reports unmeasured for a FIFO and never opens it', async () => {
    const home = await temp('byok-reader-digest-');
    await fs.mkdir(path.join(home, 'notes'));
    execFileSync('mkfifo', [path.join(home, 'notes', 'pipe')]);
    await expect(digestAgentHomeMemory(home)).resolves.toBeUndefined();
  });

  it('fingerprints a link to a device by its target and never reads the device', async () => {
    const home = await temp('byok-reader-digest-');
    await fs.mkdir(path.join(home, 'notes'));
    await fs.symlink('/dev/zero', path.join(home, 'notes', 'zero'));
    expect((await digestAgentHomeMemory(home))?.get('notes/zero')).toBe('link:/dev/zero');
  });

  it('counts directories toward the entry bound', async () => {
    const home = await temp('byok-reader-digest-');
    await fs.mkdir(path.join(home, 'notes'));
    await Promise.all(Array.from({ length: 257 }, (_, index) => fs.mkdir(path.join(home, 'notes', `d-${index}`))));
    await expect(digestAgentHomeMemory(home)).resolves.toBeUndefined();
  });

  it('reports unmeasured when the files exceed the byte bound', async () => {
    const home = await temp('byok-reader-digest-');
    await fs.mkdir(path.join(home, 'notes'));
    const half = Buffer.alloc(AGENT_HOME_MEMORY_DIGEST_MAX_BYTES / 2, 1);
    await fs.writeFile(path.join(home, 'notes', 'a.bin'), half);
    await fs.writeFile(path.join(home, 'notes', 'b.bin'), half);
    expect((await digestAgentHomeMemory(home))?.size).toBe(2);
    await fs.writeFile(path.join(home, 'MEMORY.md'), 'one more byte');
    await expect(digestAgentHomeMemory(home)).resolves.toBeUndefined();
  });
});

describe('durable Pi and memory-reader Attempts (#317)', () => {
  it('declines a reader offer on durable Pi before the lease, without retry', async () => {
    const hostStorageRoot = await temp('byok-readers-durable-home-');
    const storeDir = await temp('byok-readers-durable-store-');
    const durable = new StubRuntimeAdapter('pi', { kind: 'available', version: '0.0.0' }, {
      steer: false, resume: false, approvalInteractive: true, mcpToolsets: true, durableLane: true,
    });
    const sent: Envelope[] = [];
    const agentHome = new AgentHomeManager({ hostStorageRoot });
    const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, ...freshOfferEgressDeps(), getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
      adapters: [durable],
      agentHome,
      agentSessionHandoffs: new AgentSessionHandoffStore(),
      deviceId: 'device-1',
      send: (envelope) => sent.push(envelope),
      blobClient: {
        resolveInstruction: async () => { throw new Error('not used'); },
        uploadArtifact: async () => { throw new Error('not used'); },
      },
      approvalRegistry: new ApprovalRegistry(),
      storeDir,
      productId: 'product-1',
    });

    await runner.handleEnvelope(createEnvelope('task.offer', {
      instruction: 'read on durable Pi', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: { agentId: 'durable-agent', profileRevision: 'r1' }, ...FRESH_OFFER,
      homeAccess: 'memory-reader',
    }, { taskId: 'durable-reader', seq: 1 }));

    expect(sent.map((entry) => entry.type)).toEqual(['task.decline']);
    expect(sent[0]!.payload).toMatchObject({
      reason: 'durable Pi runs only in the canonical Agent home; it does not run memory-reader Attempts',
      retryable: false,
    });
    expect(durable.startCalls).toHaveLength(0);
    expect(agentHome.executionLeaseManager.activeAttemptSummary()).toEqual({ homes: 0, attempts: 0, readerAttempts: 0 });
  });
});

describe('reader admission after a published reader terminal (#476)', () => {
  it('a fifth reader waits for a finishing reader and is admitted once its lease is released', async () => {
    const hostStorageRoot = await temp('byok-readers-finishing-home-');
    const storeDir = await temp('byok-readers-finishing-store-');
    const pi = new StubRuntimeAdapter('pi');
    const sent: Envelope[] = [];
    const agentHome = new AgentHomeManager({ hostStorageRoot });
    const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, ...freshOfferEgressDeps(), getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
      adapters: [pi],
      agentHome,
      agentSessionHandoffs: new AgentSessionHandoffStore(),
      deviceId: 'device-1',
      send: (envelope) => sent.push(envelope),
      blobClient: {
        resolveInstruction: async () => { throw new Error('not used'); },
        uploadArtifact: async () => { throw new Error('not used'); },
      },
      approvalRegistry: new ApprovalRegistry(),
      storeDir,
      productId: 'product-1',
      maxConcurrentReaderAttemptsPerAgentHome: 4,
    });
    const readerOffer = (taskId: string, seq: number): Envelope => createEnvelope('task.offer', {
      instruction: 'read', target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } }, agentRef: { agentId: 'finishing-readers', profileRevision: 'r1' }, ...FRESH_OFFER,
      homeAccess: 'memory-reader',
    }, { taskId, seq });
    const declinesOf = (taskId: string) => sent.filter((entry) => entry.type === 'task.decline' && entry.task_id === taskId);

    for (const [index, taskId] of ['reader-1', 'reader-2', 'reader-3', 'reader-4'].entries()) {
      await runner.handleEnvelope(readerOffer(taskId, index + 1));
    }
    expect(pi.startCalls).toHaveLength(4);

    // reader-1 publishes its terminal; its close, and so its lease release, is held.
    const releaseClose = pi.sessions[0]!.blockClose();
    pi.sessions[0]!.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(sent.some((entry) => entry.type === 'task.complete' && entry.task_id === 'reader-1')).toBe(true));
    expect(agentHome.executionLeaseManager.activeAttemptSummary()).toMatchObject({ readerAttempts: 4 });

    // The next busy-gate count opens the held close on the following microtask.
    const manager = agentHome.executionLeaseManager;
    const original = manager.activeAttemptCount.bind(manager);
    let armed = true;
    vi.spyOn(manager, 'activeAttemptCount').mockImplementation((home, access) => {
      const count = original(home, access);
      if (armed) { armed = false; queueMicrotask(releaseClose); }
      return count;
    });
    await runner.handleEnvelope(readerOffer('reader-5', 5));

    expect(declinesOf('reader-5')).toEqual([]);
    expect(pi.startCalls).toHaveLength(5);
    expect(path.basename(pi.startCalls[4]!.ctx.workspaceDir)).toBe('reader-5');
    expect(agentHome.executionLeaseManager.activeAttemptSummary()).toMatchObject({ readerAttempts: 4 });

    vi.restoreAllMocks();
    for (const session of pi.sessions.slice(1)) session.emit({ type: 'turn_end' });
    await vi.waitFor(() => expect(runner.activeTaskCount).toBe(0));
  });

  it('a resumed reader below the concurrency limit waits for its finishing predecessor and is admitted once its session lease is released', async () => {
    const hostStorageRoot = await temp('byok-readers-resume-finishing-home-');
    const storeDir = await temp('byok-readers-resume-finishing-store-');
    try {
      const pi = new StubRuntimeAdapter('pi');
      const sent: Envelope[] = [];
      const agentHome = new AgentHomeManager({ hostStorageRoot });
      const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, ...freshOfferEgressDeps(), getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
        adapters: [pi],
        agentHome,
        agentSessionHandoffs: new AgentSessionHandoffStore(),
        deviceId: 'device-1',
        send: (envelope) => sent.push(envelope),
        blobClient: {
          resolveInstruction: async () => { throw new Error('not used'); },
          uploadArtifact: async () => { throw new Error('not used'); },
        },
        approvalRegistry: new ApprovalRegistry(),
        storeDir,
        productId: 'product-1',
        maxConcurrentReaderAttemptsPerAgentHome: 4,
      });
      const readerOffer = (taskId: string, seq: number, sessionRef?: string): Envelope => createEnvelope('task.offer', {
        instruction: 'read',
        target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
        agentRef: { agentId: 'finishing-resume-reader', profileRevision: 'r1' },
        ...(sessionRef === undefined ? FRESH_OFFER : { session: { mode: 'resume' as const, sessionRef } }),
        homeAccess: 'memory-reader',
      }, { taskId, seq });
      const declinesOf = (taskId: string) => sent.filter((entry) => entry.type === 'task.decline' && entry.task_id === taskId);

      await runner.handleEnvelope(readerOffer('reader-1', 1));
      expect(pi.startCalls).toHaveLength(1);
      const sessionRef = pi.sessions[0]!.sessionRef;

      // reader-1 publishes its terminal while its close, and so its session lease release, is held.
      const releaseClose = pi.sessions[0]!.blockClose();
      pi.sessions[0]!.emit({ type: 'turn_end' });
      await vi.waitFor(() => expect(sent.some((entry) => entry.type === 'task.complete' && entry.task_id === 'reader-1')).toBe(true));
      expect(agentHome.executionLeaseManager.activeAttemptSummary()).toMatchObject({ readerAttempts: 1 });

      // Keep reader-1's close held until reader-2 checks home admission: without waiting on
      // the finishing session holder, reader-2 skips the capacity wait (1 < 4), advances to
      // prepare/acquireExecution while reader-1 still holds the session lease, and declines busy.
      const counted = vi.spyOn(agentHome.executionLeaseManager, 'activeAttemptCount');
      const prepare = vi.spyOn(pi, 'prepare');
      const offer = runner.handleEnvelope(readerOffer('reader-2', 2, sessionRef));
      await vi.waitFor(() => expect(counted).toHaveBeenCalled());
      await new Promise((resolve) => setImmediate(resolve));
      expect(prepare).not.toHaveBeenCalled();
      expect(declinesOf('reader-2')).toEqual([]);
      releaseClose();
      await offer;

      expect(declinesOf('reader-2')).toEqual([]);
      expect(pi.startCalls).toHaveLength(2);
      expect(pi.startCalls[1]!.ctx.workspaceDir).toBe(pi.startCalls[0]!.ctx.workspaceDir);
      const claim2 = sent.find((entry) => entry.type === 'task.claim' && entry.task_id === 'reader-2');
      expect((claim2?.payload as { admission?: unknown })?.admission).toEqual({
        totalMs: expect.any(Number),
        agentHomeWaitMs: expect.any(Number),
      });
      expect(agentHome.executionLeaseManager.activeAttemptSummary()).toMatchObject({ readerAttempts: 1 });

      vi.restoreAllMocks();
      pi.sessions[1]!.emit({ type: 'turn_end' });
      await vi.waitFor(() => expect(runner.activeTaskCount).toBe(0));
    } finally {
      vi.restoreAllMocks();
      await fs.rm(hostStorageRoot, { recursive: true, force: true });
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });
});
