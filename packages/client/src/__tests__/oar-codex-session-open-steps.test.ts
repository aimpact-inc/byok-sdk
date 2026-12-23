import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodexAppServerTransport, type CodexAppServerChild, type CodexRelayHost } from '../adapters/codex/transport';
import type { CodexOpenOptions } from '../adapters/codex/npm-driver';
import type { CodexRecord } from '../adapters/codex/projection';
import { sessionCredentialRedactor } from '../runtime/credential-redactor';
import type { codexRuntime } from './support/oar-npm-types';

type NpmCodexSession = Awaited<ReturnType<typeof codexRuntime.session>>;

function fakeServer(answers: Record<string, Record<string, unknown>> = {}) {
  let receive!: (line: string) => void;
  const exitHandlers: Array<(code: number | null) => void> = [];
  let resolveExit!: (code: number | null) => void;
  let ended = false;
  let exited = false;
  const writes: Record<string, any>[] = [];
  const child: CodexAppServerChild = {
    pid: undefined,
    exitedOnItsOwn: false,
    observeDescendants: vi.fn(),
    spawned: Promise.resolve(),
    exited: new Promise<number | null>(resolve => { resolveExit = resolve; }),
    onLine: fn => { receive = fn; },
    onExit: fn => { exitHandlers.push(fn); },
    write: vi.fn((line: string) => {
      const frame = JSON.parse(line);
      writes.push(frame);
      if (typeof frame.method !== 'string' || frame.id === undefined) return;
      const result = frame.method === 'thread/start' || frame.method === 'thread/resume'
        ? { thread: { id: 'thread-root' }, model: 'model', reasoningEffort: null, ...answers[frame.method] }
        : answers[frame.method] ?? {};
      receive(JSON.stringify({ id: frame.id, result }));
    }),
    writeAcknowledged: text => { child.write(text); return Promise.resolve(); },
    kill: vi.fn(() => {
      if (ended) return;
      ended = true;
      setTimeout(() => {
        exited = true;
        exitHandlers.forEach(fn => fn(null));
        resolveExit(null);
      }, 5);
    }),
    dispose: vi.fn(async () => {
      child.kill();
      await child.exited;
    }),
    exitError: () => new Error('fake app-server exited'),
  };
  const spawnAppServer = vi.fn((_args: readonly string[]) => child);
  return {
    child,
    spawnAppServer,
    writes,
    frame: (value: unknown) => receive(JSON.stringify(value)),
    exited: () => exited,
    methods: () => writes.filter(frame => frame.id !== undefined).map(frame => frame.method),
  };
}

const activeTransports: CodexAppServerTransport[] = [];
const activeSessions: NpmCodexSession[] = [];
const activeDirs: string[] = [];

afterEach(async () => {
  await Promise.all(activeSessions.splice(0).map(s => s.dispose().catch(() => {})));
  await Promise.all(activeTransports.splice(0).map(t => t.dispose().catch(() => {})));
  await Promise.all(activeDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

async function openRelay(
  fake: ReturnType<typeof fakeServer>,
  options: Omit<CodexOpenOptions, 'cwd'> = {},
  hooks: Partial<Pick<CodexRelayHost, 'beforeOpen' | 'afterOpen' | 'expectedSessionRef'>> & {
    onReady?: (id: string) => void;
    onRecord?: (record: CodexRecord) => void;
  } = {},
) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'byok-codex-open-steps-'));
  activeDirs.push(cwd);
  const transport = new CodexAppServerTransport();
  activeTransports.push(transport);
  const raw = await transport.start(
    {
      cwd,
      redactor: sessionCredentialRedactor({ env: {} }),
      spawnAppServer: fake.spawnAppServer,
      expectedSessionRef: hooks.expectedSessionRef,
      beforeOpen: hooks.beforeOpen,
      afterOpen: hooks.afterOpen,
      failed: () => {},
    },
    options,
    {
      own: () => {},
      bind: () => {},
      ready: id => hooks.onReady?.(id),
      record: record => hooks.onRecord?.(record),
      exited: () => {},
    },
  ) as unknown as NpmCodexSession;
  activeSessions.push(raw);
  return { raw, transport, cwd };
}

const servers = [{ name: 'task_tool', command: '/bin/task-tool' }];

describe('Codex relay caller-owned open steps', () => {
  it.each([undefined, 'thread-root'])('sends the unmodified open request without steps (resume=%s)', async (resume) => {
    const fake = fakeServer();
    const { cwd } = await openRelay(fake, { mcpServers: servers, ...(resume === undefined ? {} : { resume }) });
    const method = resume === undefined ? 'thread/start' : 'thread/resume';
    expect(fake.methods()).toEqual(['initialize', method]);
    expect(fake.writes.find(frame => frame.method === method)?.params).toMatchObject({
      cwd,
      approvalPolicy: 'never',
      config: {
        mcp_servers: { task_tool: { command: '/bin/task-tool', args: [], enabled: true } },
      },
      ...(resume === undefined ? { experimentalRawEvents: true } : { threadId: 'thread-root' }),
    });
  });

  it('runs beforeOpen/afterOpen with disjoint relay IDs before onReady and buffers post-open notifications', async () => {
    const fake = fakeServer({
      'config/read': { config: { model: 'm' } },
      'mcpServerStatus/list': { data: [], nextCursor: null },
    });
    const order: string[] = [];
    const records: CodexRecord[] = [];
    const { raw } = await openRelay(
      fake,
      { mcpServers: servers },
      {
        beforeOpen: async (request, params) => {
          order.push('beforeOpen');
          expect(await request('config/read', { cwd: '/workspace' })).toEqual({ config: { model: 'm' } });
          return { ...params, config: { ...(params.config as object), features: { plugins: false } } };
        },
        afterOpen: async (request, threadId) => {
          order.push(`afterOpen:${threadId}`);
          // Simulate a notification arriving from Codex while afterOpen is still in flight.
          fake.frame({ method: 'turn/started', params: { threadId, turn: { id: 'early-turn' } } });
          expect(await request('mcpServerStatus/list', { threadId })).toEqual({ data: [], nextCursor: null });
        },
        onReady: threadId => { order.push(`onReady:${threadId}`); },
        onRecord: record => { records.push(record); },
      },
    );
    expect(order).toEqual(['beforeOpen', 'afterOpen:thread-root', 'onReady:thread-root']);
    expect(fake.methods()).toEqual(['initialize', 'config/read', 'thread/start', 'mcpServerStatus/list']);
    // Relay-owned RPCs use disjoint string IDs and never leak into OAR's record stream.
    expect(fake.writes.find(frame => frame.method === 'config/read')?.id).toMatch(/^byok-relay:/);
    expect(fake.writes.find(frame => frame.method === 'mcpServerStatus/list')?.id).toMatch(/^byok-relay:/);
    expect(JSON.stringify(raw.records())).not.toContain('config/read');
    expect(JSON.stringify(raw.records())).not.toContain('mcpServerStatus/list');
    expect(fake.writes.find(frame => frame.method === 'thread/start')?.params.config).toEqual({
      mcp_servers: { task_tool: { command: '/bin/task-tool', args: [], enabled: true } },
      features: { plugins: false },
    });
    await vi.waitFor(() => {
      expect(records).toContainEqual(expect.objectContaining({
        kind: 'frame',
        body: expect.objectContaining({ type: 'turn/started', native: expect.objectContaining({ turn: { id: 'early-turn' } }) }),
      }));
    });
  });

  it('kills the app-server and rethrows after it exits when beforeOpen throws, before any open request', async () => {
    const fake = fakeServer();
    const refusal = new Error('before refused');
    await expect(openRelay(fake, {}, {
      beforeOpen: async () => { throw refusal; },
    })).rejects.toBe(refusal);
    expect(fake.child.kill).toHaveBeenCalledTimes(1);
    expect(fake.exited()).toBe(true);
    expect(fake.methods()).toEqual(['initialize']);
  });

  it('kills the app-server and rethrows after it exits when afterOpen throws, and never reports the thread ready', async () => {
    const fake = fakeServer();
    const refusal = new Error('after refused');
    const onReady = vi.fn();
    await expect(openRelay(fake, {}, {
      afterOpen: async () => { throw refusal; },
      onReady,
    })).rejects.toBe(refusal);
    expect(fake.child.kill).toHaveBeenCalledTimes(1);
    expect(fake.exited()).toBe(true);
    expect(onReady).not.toHaveBeenCalled();
  });

  it('rejects a wrong resume thread before afterOpen or onReady and kills the app-server', async () => {
    const fake = fakeServer({ 'thread/resume': { thread: { id: 'wrong-thread' } } });
    const afterOpen = vi.fn();
    const onReady = vi.fn();
    await expect(openRelay(fake, { resume: 'expected-thread' }, {
      expectedSessionRef: 'expected-thread',
      afterOpen,
      onReady,
    })).rejects.toThrow('different thread id');
    expect(afterOpen).not.toHaveBeenCalled();
    expect(onReady).not.toHaveBeenCalled();
    expect(fake.child.kill).toHaveBeenCalledTimes(1);
    expect(fake.exited()).toBe(true);
  });
});
