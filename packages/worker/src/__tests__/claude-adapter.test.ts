import type { RuntimeTaskInput } from '@byok-sdk/runtime';
import { fileURLToPath } from 'node:url';
import { spawn as realSpawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { inspect } from 'node:util';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@byok-sdk/wire';
import { ClaudeAdapter, claudeProbeTimeouts, type SpawnFn } from '../adapters/claude/claude-adapter';
import { type MessageDraftDelta } from '@byok-sdk/runtime';
import { SteerUnsupportedError } from '@byok-sdk/runtime/internal';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { RuntimeExecutionFailure, projectRuntimeBoundaryFailure } from '@byok-sdk/runtime/internal';
import { createEnvelope, decodeEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { startPreparedOperation, type PreparedOperationResources } from './fixtures/prepared-operation';
import { memoryClaude } from './fixtures/memory-claude';
import { ClaudeStreamSession } from '../adapters/claude/stream-session';
import { observationOf } from '../../../runtime/src/__tests__/fixtures/mcp-observation';
import { testExecutionScratch } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { captureProcessIdentity, expectProcessNotLive } from '../../../platform/src/__tests__/support/process-liveness';
import { createOwnedLineProcessSpawn } from '@byok-sdk/platform';
import type { RawEvent } from '@botiverse/oar/browser';
import { sessionCredentialRedactor } from '../runtime/credential-redactor';
import { observeAdmissionDetection } from '@byok-sdk/runtime/internal';
import type { DriverSession } from '../adapters/runtime-session.js';

const CLAUDE_TARGET = { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } } as const;

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));

function fakeClaudeAdapter(): ClaudeAdapter {
  return new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), runtimeEnvironment: { base: 'allowlist', allow: ['FAKE_CLAUDE_*'] } });
}

async function takeEvents(session: DriverSession, count: number): Promise<Array<AgentEvent | MessageDraftDelta>> {
  const results: Array<AgentEvent | MessageDraftDelta> = [];
  for await (const event of session.events) {
    results.push(event);
    if (results.length >= count) break;
  }
  return results;
}

async function takeTurn(session: DriverSession): Promise<Array<AgentEvent | MessageDraftDelta>> {
  const events: Array<AgentEvent | MessageDraftDelta>=[];
  for await (const event of session.events) { events.push(event); if(event.type==='turn_end')break; }
  return events;
}

async function makeCtx(env: NodeJS.ProcessEnv = process.env): Promise<PreparedOperationResources> {
  const workspaceDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-claude-adapter-test-')));
  return { workspaceDir, env };
}

async function startAdapter(adapter: ClaudeAdapter, task: RuntimeTaskInput, resources: PreparedOperationResources): Promise<DriverSession> {
  return startPreparedOperation(adapter, task, resources);
}

const baseTask: RuntimeTaskInput = { target: CLAUDE_TARGET,
  instruction: 'say hi',
};

describe('ClaudeAdapter against the fake-claude fixture', () => {
  const openSessions: DriverSession[] = [];

  afterEach(async () => {
    await Promise.all(openSessions.splice(0).map((s) => s.close()));
    vi.restoreAllMocks();
  });

  it.each(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])('refuses a short %s before spawning the BYOK process', async name => {
    const spawnFn = vi.fn();
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), runtimeEnvironment: { base: 'allowlist' }, spawnFn });
    const resources = await makeCtx({ PATH: process.env.PATH, [name]: 'short-placeholder' });
    try {
      await expect(startAdapter(adapter, baseTask, resources)).rejects.toMatchObject({
        phase: 'start', retry: 'non-retryable', failure: { class: 'auth' }, message: expect.stringContaining('at least 20 characters'),
      });
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['ANTHROPIC_API_KEY', ' '],
    ['ANTHROPIC_AUTH_TOKEN', '\t'],
  ])('refuses %s with edge whitespace before spawn', async (name, whitespace) => {
    const key = 'synthetic-claude-edge-whitespace-key';
    const spawnFn = vi.fn(() => { throw new Error('unexpected spawn'); });
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), runtimeEnvironment: { base: 'allowlist' }, spawnFn });
    const value = name === 'ANTHROPIC_API_KEY' ? whitespace + key : key + whitespace;
    const resources = await makeCtx({ PATH: process.env.PATH, [name]: value });
    try {
      await expect(startAdapter(adapter, baseTask, resources)).rejects.toMatchObject({
        phase: 'start', retry: 'non-retryable', failure: { class: 'auth' }, message: expect.stringContaining('leading or trailing whitespace'),
      });
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it.each(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])('redacts a path-like %s echoed by Claude', async name => {
    const key = '/synthetic/provider/credential';
    const resources = await makeCtx({ PATH: process.env.PATH, [name]: key });
    try {
      const session = await startAdapter(fakeClaudeAdapter(), { ...baseTask, instruction: key }, resources);
      openSessions.push(session);
      const events = await takeEvents(session, 5);
      expect(events).toContainEqual({ type: 'progress', text: 'reply-1:[redacted]' });
      expect(JSON.stringify(events)).not.toContain(key);
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('refuses to expose a startup session id containing a registered credential (resume=%s)', async resume => {
    const key = 'fixture-claude-resume-key';
    const sessionRef = `fixture-${key}`;
    const resources = await makeCtx({ ...process.env, ANTHROPIC_API_KEY: key, FAKE_CLAUDE_SESSION_ID: sessionRef });
    try {
      const failure = await startAdapter(fakeClaudeAdapter(), { ...baseTask, ...(resume ? { sessionRef } : {}) }, resources).then(session => {
        openSessions.push(session);
        return undefined;
      }, (error: unknown) => error);
      expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
      expect(failure).toMatchObject({ phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' } });
      expect(String(failure)).not.toContain(key);
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it.each(['FAKE_CLAUDE_MULTI_BLOCK_CLOSING_TEXT', 'FAKE_CLAUDE_SPLIT_CLOSING_TEXT'])('redacts a durable assistant credential split by %s', async shape => {
    const key = 'fixture-claude-split-assistant-credential';
    const resources = await makeCtx({ PATH: process.env.PATH, ANTHROPIC_API_KEY: key, [shape]: '1' });
    try {
      const session = await startAdapter(fakeClaudeAdapter(), { ...baseTask, instruction: key }, resources);
      openSessions.push(session);
      const events: AgentEvent[] = [];
      for await (const event of session.events) {
        if (event.type !== 'message_draft_delta') events.push(event);
        if (event.type === 'turn_end') break;
      }
      expect(events.filter(event => event.type === 'progress').map(event => event.text).join('')).toBe('reply-1:[redacted]');
      expect(events.filter(event => event.type === 'turn_end')).toHaveLength(1);
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it('settles a Claude result whose status field matches an MCP credential', async () => {
    const resources = await makeCtx();
    try {
      const session = await startAdapter(fakeClaudeAdapter(), baseTask, { ...resources,
        mcpServers: { fixture: { command: process.execPath, env: { MCP_TOKEN: 'is_error' } } },
      });
      openSessions.push(session);
      const events: AgentEvent[] = [];
      for await (const event of session.events) {
        if (event.type !== 'message_draft_delta') events.push(event);
        if (event.type === 'turn_end') break;
      }
      expect(events.at(-1)).toEqual({ type: 'turn_end' });
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('keeps a deferred Claude suffix in its message (separate message: %s)', async separateMessage => {
    const resources = await makeCtx(separateMessage ? { PATH: process.env.PATH, FAKE_CLAUDE_FINAL_SHORT_MESSAGE: 'sk' } : undefined);
    try {
      const session = await startAdapter(fakeClaudeAdapter(), { ...baseTask, instruction: 'The task' }, { ...resources,
        mcpServers: { fixture: { command: process.execPath, env: { MCP_TOKEN: 'sk-fixture' } } },
      });
      openSessions.push(session);
      let finalText = '';
      for await (const event of session.events) {
        if (event.type === 'progress') {
          if (session.progressStartsMessage?.(event)) finalText = '';
          finalText += event.text;
        }
        if (event.type === 'turn_end') break;
      }
      expect(finalText).toBe(separateMessage ? 'sk' : 'reply-1:The task');
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it('detect() reports present + version + authPresent from the fake binary and refuses below minimum', async () => {
    const adapter = fakeClaudeAdapter();
    const result = await adapter.detect();
    expect(result.kind).toBe('available');
    if (result.kind !== 'available') throw new Error('expected available runtime');
    expect(result.version).toBe('2.1.336');
    expect(result.versionVerdict).toEqual({ state: 'allow', minimumVersion: '2.1.336' });
    expect(result.authPresent).toBe(true);
    const oldAdapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_CLAUDE_*'] },
    });
    vi.stubEnv('FAKE_CLAUDE_VERSION', '2.1.335 (Claude Code)');
    try {
      expect(await oldAdapter.detect()).toEqual({
        kind: 'refused',
        reason: 'version_unsupported',
        unsupportedVersion: { installedVersion: '2.1.335', requiredVersion: '2.1.336' },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('detect() reports authPresent:false when the fake `auth status --json` fails, without affecting present', async () => {
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), runtimeEnvironment: { base: 'allowlist', allow: ['FAKE_CLAUDE_*'] },
    });
    const original = process.env.FAKE_CLAUDE_AUTH_STATUS_FAIL;
    process.env.FAKE_CLAUDE_AUTH_STATUS_FAIL = '1';
    try {
      const result = await adapter.detect();
      expect(result.kind).toBe('available');
      if (result.kind !== 'available') throw new Error('expected available runtime');
      expect(result.authPresent).toBe(false);
    } finally {
      if (original === undefined) delete process.env.FAKE_CLAUDE_AUTH_STATUS_FAIL;
      else process.env.FAKE_CLAUDE_AUTH_STATUS_FAIL = original;
    }
  });

  it('detect() reports timeout at its own deadline when the fake `--version` hangs', async () => {
    const adapter = fakeClaudeAdapter();
    claudeProbeTimeouts.override(adapter, { version: 200 });
    vi.stubEnv('FAKE_CLAUDE_VERSION_HANG', '1');
    try {
      expect(await adapter.detect()).toEqual({ kind: 'timeout' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('#2468: detect() reports timeout, not a sign-out, when `auth status --json` hangs past its deadline', async () => {
    const adapter = fakeClaudeAdapter();
    claudeProbeTimeouts.override(adapter, { authStatus: 200 });
    vi.stubEnv('FAKE_CLAUDE_AUTH_HANG', '1');
    try {
      expect(await adapter.detect()).toEqual({ kind: 'timeout' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('#2469: detect(signal) rethrows a pre-aborted reason and stops a hung `auth status --json` on abort', async () => {
    const adapter = fakeClaudeAdapter();
    const reason = new Error('doctor cancelled');
    await expect(adapter.detect(AbortSignal.abort(reason))).rejects.toBe(reason);
    const pidFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-claude-auth-')), 'pid');
    vi.stubEnv('FAKE_CLAUDE_AUTH_HANG', '1');
    vi.stubEnv('FAKE_CLAUDE_HANG_PID_FILE', pidFile);
    try {
      const controller = new AbortController();
      const pending = adapter.detect(controller.signal);
      const pid = await vi.waitFor(async () => {
        const value = Number(await fs.readFile(pidFile, 'utf8'));
        expect(value).toBeGreaterThan(0);
        return value;
      }, { timeout: 5_000 });
      const child = captureProcessIdentity(pid);
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      await vi.waitFor(() => expectProcessNotLive(child));
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(path.dirname(pidFile), { recursive: true, force: true });
    }
  });

  it('#2468: detect() reports timeout at the auth deadline while a grandchild holds the status pipes', async () => {
    const adapter = fakeClaudeAdapter();
    claudeProbeTimeouts.override(adapter, { authStatus: 1_000 });
    const pidFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-claude-grandchild-')), 'pid');
    /** The fixture writes `<auth status pid> <grandchild pid>`, then exits. */
    const readPids = async (): Promise<[number, number] | undefined> => {
      const [parent, grandchild] = (await fs.readFile(pidFile, 'utf8').catch(() => '')).split(' ').map(Number);
      return parent! > 0 && grandchild! > 0 ? [parent!, grandchild!] : undefined;
    };
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    vi.stubEnv('FAKE_CLAUDE_AUTH_GRANDCHILD_PID_FILE', pidFile);
    // Freeze only the probe deadlines; the CLI, its grandchild and the pipes stay real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = adapter.detect();
      const settled = vi.fn();
      void pending.then(settled);
      // setTimeout is faked: wait on real I/O turns, bounded by the real clock.
      const until = Date.now() + 10_000;
      let pids = await readPids();
      while ((pids === undefined || alive(pids[0])) && Date.now() < until) {
        await new Promise(resolve => setImmediate(resolve));
        pids = await readPids();
      }
      expect(pids).toBeDefined();
      const [parent, grandchild] = pids!;
      expect(alive(parent)).toBe(false);
      expect(alive(grandchild)).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toEqual({ kind: 'timeout' });
      // The grandchild outlived the probe: the deadline, not its exit, ended the read.
      expect(alive(grandchild)).toBe(true);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      const pids = await readPids();
      if (pids !== undefined) try { process.kill(pids[1], 'SIGKILL'); } catch { /* already gone */ }
      await fs.rm(path.dirname(pidFile), { recursive: true, force: true });
    }
  });

  it('#2468: detect() reads the logged-out answer `auth status --json` gives with exit 1', async () => {
    vi.stubEnv('FAKE_CLAUDE_AUTH_STATUS', JSON.stringify({ loggedIn: false }));
    vi.stubEnv('FAKE_CLAUDE_AUTH_STATUS_EXIT', '1');
    try {
      expect(await fakeClaudeAdapter().detect()).toMatchObject({ kind: 'available', authPresent: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('#2468: a subscription launch whose login read times out is retryable, not SUBSCRIPTION_REQUIRED', async () => {
    const spawnFn = vi.fn(() => { throw new Error('unexpected Claude session spawn'); });
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), spawnFn });
    claudeProbeTimeouts.override(adapter, { authStatus: 200 });
    const target = { lane: 'harness', harnessId: 'claude', selection: { mode: 'subscription', modelId: 'opus' } } as const;
    const resources = await makeCtx({ ...process.env, FAKE_CLAUDE_AUTH_HANG: '1' });
    await expect(startAdapter(adapter, { ...baseTask, target }, resources)).rejects.toMatchObject({
      phase: 'start', retry: 'retryable', message: 'Claude login status did not answer before its deadline',
    });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('descriptor advertises exactly what was empirically confirmed (no mid-turn steer, resume yes, confirm rejected)', () => {
    const adapter = fakeClaudeAdapter();
    expect(adapter.driverDescriptor.capabilities).toEqual({
      steer: false,
      resume: true,
      approvalInteractive: false,
      mcpToolsets: true,
      skills: true,
      messageDraft: true,
      toolAuthorizationAuto: true,
      preparedLane: false,
      isolation: { userInstructions: false, userOutputStyle: false, userMemory: false, userSkills: false, userHookContext: false, userMcpServers: false, sessionPersistence: false },
    });
    // Claude reads MCP tools itself; the daemon takes no tools/list observation for it.
    expect(adapter.driverDescriptor.requiresMcpToolsetToolObservation).not.toBe(true);
  });

  it('start() drives the canned prompt sequence into normalized AgentEvents (Bash tool_use/tool_result, progress, turn_end)', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx();
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    expect(typeof session.sessionRef).toBe('string');
    expect(session.sessionRef).toBe('fake-claude-session-1');

    const events = await takeEvents(session, 5);
    expect(events).toEqual([
      { type: 'tool_use', tool: 'Bash', input: { command: 'echo hi' }, toolCallId: 'toolu_fake_1' },
      { type: 'tool_result', tool: 'Bash', output: { content: 'hi\n' }, toolCallId: 'toolu_fake_1', isError: false },
      { type: 'progress', text: 'reply-1:say hi' },
      // Pre-freeze protocol addition: the result frame's usage now maps to
      // a usage AgentEvent (emitted before turn_end — see events.ts's
      // mapResult doc comment on why the ordering matters).
      { type: 'usage', inputTokens: 15, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20 },
      { type: 'turn_end' },
    ]);
  });

  it.each([
    { label: 'one model on every root frame', extra: [], model: 'fake-model' },
    { label: 'a subagent frame on another model', extra: [{ model: 'subagent-model', parent_tool_use_id: 'toolu_fake_1' }], model: 'fake-model' },
    { label: 'a frame claude synthesized', extra: [{ model: '<synthetic>', parent_tool_use_id: null }], model: 'fake-model' },
    { label: 'a second root model', extra: [{ model: 'other-model', parent_tool_use_id: null }], model: undefined },
    { label: 'a root frame without a model', extra: [{ parent_tool_use_id: null }], model: undefined },
  ])('reports the served model on the turn usage only when the root agent saw exactly one: $label (#1014)', async ({ extra, model }) => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_ROOT_FRAMES: '1', FAKE_CLAUDE_EXTRA_ASSISTANT: JSON.stringify(extra) });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const usage = (await takeTurn(session)).filter((event) => event.type === 'usage');
    expect(usage).toEqual([{ type: 'usage', inputTokens: 15, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20, ...(model === undefined ? {} : { model }) }]);
  });

  it('passes the subscription selection model to Claude without provider credentials', async () => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      spawnFn: ((command: string, args: string[], options: object) => {
        calls.push({ args: [...args], env: (options as { env?: NodeJS.ProcessEnv }).env ?? {} });
        return realSpawn(command, args, options);
      }) as never,
    });
    const session = await startAdapter(adapter,
      {
        ...baseTask,
        target: {
          lane: 'harness',
          harnessId: 'claude',
          selection: { mode: 'subscription', modelId: 'opus' },
        },
      },
      await makeCtx({ ...process.env, ANTHROPIC_API_KEY: 'fixture-ambient-claude-key', CLAUDE_CODE_OAUTH_TOKEN: 'ambient-token',
        CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', Claude_Code_Use_Foundry: '1' }),
    );
    openSessions.push(session);
    expect(calls[0]?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(calls[0]?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(calls[0]?.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(calls[0]?.env.CLAUDE_CODE_USE_VERTEX).toBeUndefined();
    expect(calls[0]?.env.Claude_Code_Use_Foundry).toBeUndefined();
    expect(calls[0]?.args).toContain('--model');
    expect(calls[0]?.args[calls[0].args.indexOf('--model') + 1]).toBe('opus');
    await expect(session.followUp({
      instruction: 'switch model',
      target: {
        lane: 'harness',
        harnessId: 'claude',
        selection: { mode: 'subscription', modelId: 'sonnet' },
      },
    })).rejects.toThrow(/persistent session cannot change its explicit selection/);
  });

  it('detects a native gateway login and launches device-default with the CLI model and effort', async () => {
    const status = { loggedIn: true, authMethod: 'api_key', apiKeySource: 'apiKeyHelper' };
    vi.stubEnv('FAKE_CLAUDE_AUTH_STATUS', JSON.stringify(status));
    const launches: string[][] = [];
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      spawnFn: ((command: string, args: string[], options: object) => {
        launches.push(args);
        return realSpawn(command, args, options);
      }) as never,
    });
    try {
      await expect(adapter.detect()).resolves.toMatchObject({ kind: 'available', authPresent: true, subscriptionAuth: false });
      const session = await startAdapter(adapter, baseTask, await makeCtx({ ...process.env }));
      openSessions.push(session);
      expect((await takeTurn(session)).at(-1)).toEqual({ type: 'turn_end' });
      expect(launches).toHaveLength(1);
      expect(launches[0]).not.toContain('--model');
      expect(launches[0]).not.toContain('--effort');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { loggedIn: true, authMethod: 'api_key', apiKeySource: 'apiKeyHelper' },
    { loggedIn: true, authMethod: 'bedrock', apiProvider: 'bedrock' },
    { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'vertex' },
    { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', apiKeySource: 'apiKeyHelper' },
    { loggedIn: true },
    { loggedIn: false, authMethod: 'claude.ai' },
  ])('declines Claude subscription before spawning a session for native auth status %j', async status => {
    const spawnFn = vi.fn(() => { throw new Error('unexpected Claude session spawn'); });
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), spawnFn });
    const target = { lane: 'harness', harnessId: 'claude', selection: { mode: 'subscription', modelId: 'opus' } } as const;
    const resources = await makeCtx({ ...process.env, FAKE_CLAUDE_AUTH_STATUS: JSON.stringify(status) });
    await expect(startAdapter(adapter, { ...baseTask, target }, resources)).rejects.toMatchObject({
      phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' },
      message: 'Claude subscription selection requires a Claude.ai login',
    });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('resolves the declared Host key only when launching its configured BYOK selection', async () => {
    const key = 'fixture-host-claude-provider-key';
    const resolveKey = vi.fn(async () => key);
    const spawnEnvs: NodeJS.ProcessEnv[] = [];
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      byok: { providerId: 'anthropic', resolveKey },
      spawnFn: ((command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
        spawnEnvs.push(options.env);
        return realSpawn(command, args, options);
      }) as never,
    });
    const target = { lane: 'harness', harnessId: 'claude', selection: {
      mode: 'byok', providerId: 'anthropic', modelId: 'opus',
    } } as const;
    const mismatched = { ...target, selection: { ...target.selection, providerId: 'openai' } };
    expect(adapter.driverDescriptor.byokProviderId).toBe('anthropic');
    expect(adapter.driverDescriptor.defaultModelModes).toBeUndefined();
    await expect(adapter.prepare({ descriptor: adapter.driverDescriptor, requiredToolsetIds: [], offer: { ...baseTask,
      target: { ...target, selection: { mode: 'byok', providerId: 'anthropic' } },
    } })).resolves.toMatchObject({ kind: 'reject', code: 'invalid_request' });
    await expect(adapter.prepare({ descriptor: adapter.driverDescriptor, requiredToolsetIds: [], offer: { ...baseTask, target: mismatched } }))
      .resolves.toMatchObject({ kind: 'reject', retryable: false });
    expect(resolveKey).not.toHaveBeenCalled();
    const session = await startAdapter(adapter, { ...baseTask, target }, await makeCtx({ ...process.env,
      ANTHROPIC_API_KEY: 'fixture-ambient-claude-key', CLAUDE_CODE_OAUTH_TOKEN: 'ambient-token', CLAUDE_CODE_USE_BEDROCK: '1',
    }));
    openSessions.push(session);
    expect(resolveKey).toHaveBeenCalledExactlyOnceWith();
    expect(spawnEnvs[0]?.ANTHROPIC_API_KEY).toBe(key);
    expect(spawnEnvs[0]?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(spawnEnvs[0]?.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
  });

  it.each(['spawn', 'open', 'startup'] as const)('redacts the exact BYOK key from the %s failure and its cause chain', async phase => {
    const key = 'fixture-claude-redaction-key';
    const echoed = `fixture refused ${key}`;
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      byok: { providerId: 'anthropic', resolveKey: async () => key },
      spawnFn: ((command: string, args: string[], options: Parameters<SpawnFn>[2]) => {
        if (phase === 'spawn') throw Object.assign(new Error(echoed), { code: echoed });
        const child = realSpawn(command, args, options);
        if (phase === 'open') child.prependOnceListener('spawn', () => child.emit('error', Object.assign(new Error(echoed), { code: echoed })));
        return child;
      }) as SpawnFn,
    });
    const target = { lane: 'harness', harnessId: 'claude', selection: { mode: 'byok', providerId: 'anthropic', modelId: 'opus' } } as const;
    const resources = await makeCtx({ ...process.env, ...(phase === 'startup' ? { FAKE_CLAUDE_CRASH_WITH_STDERR: echoed } : {}) });
    const failure = await startAdapter(adapter, { ...baseTask, target }, resources).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    const diagnostic = inspect(failure, { depth: null, showHidden: true });
    expect(diagnostic).toContain('fixture refused [redacted]');
    expect(diagnostic).not.toContain(key);
  });

  it.each([undefined, 'resume-me-123'])('passes the effort from the selected Claude model menu (resume=%s)', async sessionRef => {
    const calls: string[][] = [];
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      spawnFn: ((command: string, args: string[], options: object) => { calls.push([...args]); return realSpawn(command, args, options); }) as never });
    vi.spyOn(adapter, 'listModels').mockResolvedValue({ kind: 'ok', models: [
      { id: 'sonnet', effortLevels: ['low'] }, { id: 'opus', effortLevels: ['future-level'] },
    ] });
    const session = await startAdapter(adapter, {
      ...baseTask, target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'subscription', modelId: 'opus' } }, effort: 'future-level', sessionRef,
    }, await makeCtx({ ...process.env, FAKE_CLAUDE_SESSION_ID: 'resume-me-123' }));
    openSessions.push(session);
    expect(calls[0]).toEqual(expect.arrayContaining(['--model', 'opus', '--effort', 'future-level']));
    if (sessionRef) expect(calls[0]).toContain(`--resume=${sessionRef}`);
  });

  it.each([
    [{ kind: 'unauthenticated' }, 'claude_effort_catalog_unavailable'],
    [{ kind: 'ok', models: [{ id: 'opus' }] }, 'claude_effort_menu_unavailable'],
    [{ kind: 'ok', models: [{ id: 'opus', effortLevels: ['low'] }, { id: 'sonnet', effortLevels: ['high'] }] }, 'claude_effort_unsupported'],
  ] as const)('fails before Claude starts when the catalog does not admit effort (%s)', async (catalog, message) => {
    const spawnFn = vi.fn((command: string, args: string[], options: object) => realSpawn(command, args, options));
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), spawnFn: spawnFn as never });
    vi.spyOn(adapter, 'listModels').mockResolvedValue(catalog);
    await expect(startAdapter(adapter, {
      ...baseTask, target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'subscription', modelId: 'opus' } }, effort: 'high',
    }, await makeCtx())).rejects.toMatchObject({ message, phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' } });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it.each([
    { serviceTier: 'fast', sessionRef: undefined, fallback: undefined, readback: undefined, applied: 'fast' },
    { serviceTier: 'default', sessionRef: 'resume-me', fallback: undefined, readback: undefined, applied: 'default' },
    { serviceTier: 'fast', sessionRef: 'resume-me', fallback: 'default' as const, readback: 'cooldown', applied: 'default' },
  ])('applies and projects $serviceTier (resume=$sessionRef, fallback=$fallback)', async ({ serviceTier, sessionRef, fallback, readback, applied }) => {
    const calls: string[][] = [];
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), agentUserContext: 'excluded',
      spawnFn: ((command: string, args: string[], options: Parameters<SpawnFn>[2]) => { calls.push([...args]); return realSpawn(command, args, options); }) as SpawnFn });
    const resources = await makeCtx({ ...process.env, FAKE_CLAUDE_SESSION_ID: sessionRef, FAKE_CLAUDE_TIER_READBACK: readback, FAKE_CLAUDE_TIER_UPDATE: 'on' });
    try {
      const session = await startAdapter(adapter, { ...baseTask, serviceTier, serviceTierFallback: fallback, sessionRef },
        { ...resources, agentHome: resources.workspaceDir });
      openSessions.push(session);
      const args = calls[0]!;
      expect(args.filter(arg => arg === '--settings')).toHaveLength(1);
      expect(JSON.parse(await fs.readFile(args[args.indexOf('--settings') + 1]!, 'utf8'))).toMatchObject({
        fastMode: serviceTier === 'fast', outputStyle: 'default', env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
      });
      expect((await takeTurn(session)).filter(event => event.type === 'service_tier')).toEqual([
        { type: 'service_tier', serviceTier: applied }, { type: 'service_tier', serviceTier: 'fast' },
      ]);
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it.each([
    { readback: 'off', fallback: undefined },
    { readback: 'missing', fallback: 'default' as const },
  ])('fails before prompting for tier $readback (fallback=$fallback)', async ({ readback, fallback }) => {
    const resources = await makeCtx({ ...process.env, FAKE_CLAUDE_TIER_READBACK: readback });
    const receipt = path.join(resources.workspaceDir, 'prompt.txt');
    resources.env.FAKE_CLAUDE_USER_RECEIPT = receipt;
    try {
      await expect(startAdapter(fakeClaudeAdapter(), { ...baseTask, serviceTier: 'fast', serviceTierFallback: fallback }, resources)).rejects.toMatchObject({
        phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' },
      });
      await expect(fs.stat(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it('keeps a refused tier handshake retryable before prompting Claude', async () => {
    const resources = await makeCtx({ ...process.env, FAKE_CLAUDE_TIER_READBACK: 'initialize-error' });
    const receipt = path.join(resources.workspaceDir, 'prompt.txt');
    resources.env.FAKE_CLAUDE_USER_RECEIPT = receipt;
    try {
      await expect(startAdapter(fakeClaudeAdapter(), { ...baseTask, serviceTier: 'fast' }, resources)).rejects.toMatchObject({
        phase: 'start', retry: 'retryable', failure: { class: 'unknown' }, message: 'Claude native control initialization failed',
      });
      await expect(fs.stat(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it('refuses an unsupported service tier before spawning Claude', async () => {
    const spawnFn = vi.fn(() => { throw new Error('Claude must not spawn'); });
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), spawnFn });
    const resources = await makeCtx();
    try {
      await expect(startAdapter(adapter, { ...baseTask, serviceTier: 'turbo' }, resources)).rejects.toMatchObject({
        phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' }, message: 'claude_service_tier_unsupported',
      });
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it('refuses a manifest that adds a tier fallback before spawning Claude', async () => {
    const spawnFn = vi.fn(() => { throw new Error('Claude must not spawn'); });
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }), spawnFn });
    const resources = await makeCtx();
    try {
      await expect(startAdapter(adapter, { ...baseTask, serviceTier: 'fast' }, {
        ...resources, startTierOptions: { serviceTierFallback: 'default' },
      })).rejects.toMatchObject({ phase: 'start', retry: 'non-retryable', message: expect.stringContaining('different runtime selection') });
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      await fs.rm(resources.workspaceDir, { recursive: true, force: true });
    }
  });

  it('a task.offer carrying a known sessionRef resumes via the real --resume flag, matching session_id', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_SESSION_ID: 'resume-me-123' });
    const task: RuntimeTaskInput = { ...baseTask, sessionRef: 'resume-me-123' };
    const session = await startAdapter(adapter, task, ctx);
    openSessions.push(session);
    expect(session.sessionRef).toBe('resume-me-123');
  });

  it('cross-model review (Fix 2): fails closed when claude --resume echoes a session id different from the one requested (never silently continues in a possibly-wrong session)', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({
      ...process.env,
      FAKE_CLAUDE_SESSION_ID: 'resume-me-123', // what the --resume-target validation checks against (so the resume itself "succeeds")
      FAKE_CLAUDE_REPORTED_SESSION_ID: 'other-session-id',
    });
    const task: RuntimeTaskInput = { ...baseTask, sessionRef: 'resume-me-123' };
    let failure: unknown;
    try {
      await startAdapter(adapter, task, ctx);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({ phase: 'start', retry: 'non-retryable' });
    expect(failure).toHaveProperty('message', 'claude --resume echoed a different session id than requested');
  });

  it('an unresolvable sessionRef surfaces claude\'s real resume rejection as a clean start() failure, not a hang (empirically confirmed against real claude: "No conversation found with session ID: ...", exit 1)', async () => {
    const adapter = fakeClaudeAdapter();
    // FAKE_CLAUDE_SESSION_ID defaults to 'fake-claude-session-1' — this ref never matches it.
    const ctx = await makeCtx();
    const task: RuntimeTaskInput = { ...baseTask, sessionRef: 'some-other-unknown-id' };
    await expect(startAdapter(adapter, task, ctx)).rejects.toThrow(/No conversation found with session ID/);
  });

  it('surfaces a bad-flag-class crash\'s stderr in the start() failure (finding #1-class failure, mirroring the pi adapter\'s own stderr-ring-buffer finding)', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_CRASH_WITH_STDERR: 'error: simulated crash for stderr-capture test' });
    let failure: unknown;
    try {
      await startAdapter(adapter, baseTask, ctx);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({ phase: 'start', retry: 'retryable' });
    expect(failure).toHaveProperty('message', expect.stringMatching(/simulated crash for stderr-capture test/));
  });

  it('redacts registered credentials from startup stderr and its public cause before wire projection', async () => {
    const key = '/synthetic/provider/startup-credential';
    const stderr = `proxy: Authorization: Bearer opaqueBearerValue0123 rejected; stderr echoes ${key}`;
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ PATH: process.env.PATH, ANTHROPIC_API_KEY: key, FAKE_CLAUDE_CRASH_WITH_STDERR: stderr });
    const failure = await startAdapter(adapter, baseTask, ctx).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({ phase: 'start', failure: { class: 'runtime_exited' },
      message: expect.stringContaining('stderr echoes [redacted]'), cause: { message: expect.stringContaining('stderr echoes [redacted]') } });
    expect(String(failure)).not.toContain(key);
    expect(String((failure as Error).cause)).not.toContain(key);
    const projection = projectRuntimeBoundaryFailure(failure, 'start');
    const wire = encodeEnvelope(createEnvelope('task.fail', { reason: projection.reason, retryable: projection.retryable },
      { taskId: '7c5b6b0e-7d0b-4d5f-9b0a-2b9f8b4f0c11' }));
    expect(wire).not.toContain(key);
    expect(wire).not.toContain('opaqueBearerValue0123');
    expect((decodeEnvelope(wire).payload as { reason: string }).reason)
      .toMatch(/stderr: proxy: Authorization: \[redacted\] rejected; stderr echoes \[redacted\]/);
  });

  it.each(['start', 'run'])('redacts the credential before applying the stderr tail limit during %s', async phase => {
    const prefix = 'unique-claude-key-prefix';
    const suffix = 'unique-claude-key-suffix';
    const key = prefix + suffix;
    const ending = 'stderr-tail-end';
    // With one newline from the fixture, the old 64 KiB tail starts at the key's second half.
    const stderr = key + '.'.repeat(64 * 1024 - suffix.length - ending.length - 1) + ending;
    const ctx = await makeCtx({ PATH: process.env.PATH, ANTHROPIC_API_KEY: key,
      ...(phase === 'start' ? { FAKE_CLAUDE_CRASH_WITH_STDERR: 'fixture crash' }
        : { FAKE_CLAUDE_FAILURES: JSON.stringify([{ exit: true }]) }),
    });
    try {
      const stderrFile = path.join(ctx.workspaceDir, 'fixture-stderr');
      await fs.writeFile(stderrFile, stderr);
      ctx.env = { ...ctx.env, FAKE_CLAUDE_STDERR_FILE: stderrFile };
      const run = async () => {
        const session = await startAdapter(fakeClaudeAdapter(), baseTask, ctx);
        openSessions.push(session);
        return takeTurn(session);
      };
      const failure = await run().then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
      expect(failure).toMatchObject({ phase, failure: { class: 'runtime_exited' } });
      const cause = (failure as Error).cause as Error;
      expect(cause.message.includes(ending)).toBe(true);
      for (const message of [String(failure), cause.message, cause.stack ?? '']) {
        expect(message.includes(prefix)).toBe(false);
        expect(message.includes(suffix)).toBe(false);
      }
      expect(cause.message.includes('[redacted]')).toBe(true);
    } finally {
      await fs.rm(ctx.workspaceDir, { recursive: true, force: true });
    }
  });

  it('redacts registered credentials from runtime stderr exposed on the error cause', async () => {
    const key = '/synthetic/provider/runtime-credential';
    const ctx = await makeCtx({ PATH: process.env.PATH, ANTHROPIC_AUTH_TOKEN: key,
      FAKE_CLAUDE_FAILURES: JSON.stringify([{ exit: true, stderr: `run stderr echoes ${key}` }]) });
    const session = await startAdapter(fakeClaudeAdapter(), baseTask, ctx);
    openSessions.push(session);
    const failure = await takeTurn(session).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({ phase: 'run', failure: { class: 'runtime_exited' },
      cause: { message: expect.stringContaining('run stderr echoes [redacted]') } });
    expect(String(failure)).not.toContain(key);
    expect(String((failure as Error).cause)).not.toContain(key);
  });

  it('redacts credentials through nested runtime causes', async () => {
    const key = '/synthetic/provider/nested-credential';
    const cause = new Error(`outer ${key}`, { cause: new Error(`inner ${key}`) });
    let child!: ChildProcessWithoutNullStreams;
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      runtimeEnvironment: { base: 'allowlist', allow: ['FAKE_CLAUDE_*'] },
      spawnFn: ((...args: Parameters<SpawnFn>) => {
        child = realSpawn(...args) as ChildProcessWithoutNullStreams;
        return child;
      }) as SpawnFn,
    });
    const ctx = await makeCtx({ PATH: process.env.PATH, ANTHROPIC_API_KEY: key, FAKE_CLAUDE_HANG_AFTER_TOOL: '1' });
    try {
      const session = await startAdapter(adapter, baseTask, ctx);
      openSessions.push(session);
      child.stdin.emit('error', cause);
      const failure = await takeTurn(session).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
      expect(failure).toMatchObject({ phase: 'run', cause: { message: 'outer [redacted]', cause: { message: 'inner [redacted]' } } });
      for (let current: unknown = failure; current instanceof Error; current = current.cause) {
        expect(current.stack).not.toContain(key);
      }
      expect(cause.message).toContain(key);
      await session.close();
    } finally {
      await fs.rm(ctx.workspaceDir, { recursive: true, force: true });
    }
  });

  it('surfaces task-scoped MCP cleanup failure as typed disposal evidence and permits a clean retry', async () => {
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
    });
    const ctx = await makeCtx();
    ctx.mcpServers = { byokagentmessage: { command: '/bin/true' } };
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    const rm = vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('fixture cleanup denial'));

    const failure = await session.close().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RuntimeDisposalFailure);
    expect(failure).toMatchObject({ stage: 'cleanup' });
    rm.mockRestore();
    await expect(session.close()).resolves.toBeUndefined();
    openSessions.pop();
  });

  it('projects task-scoped local MCP servers through one strict config without enabling the approval tool', async () => {
    const spawnCalls: { args: string[] }[] = [];
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      spawnFn: ((command: string, args: readonly string[] = [], options: object = {}) => {
        const argsArray = [...args];
        spawnCalls.push({ args: argsArray });
        return realSpawn(command, argsArray, options);
      }) as unknown as SpawnFn,
    });
    const ctx = await makeCtx();
    ctx.mcpServers = {
      acme: { command: process.execPath, args: ['/opt/acme/fake-mcp.mjs'], env: { BYOK_AGENT_MESSAGE_CONTEXT: 'sealed-context' } },
    };
    ctx.mcpToolsetTools = observationOf({ acme: ['find_leads'] });

    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    const args = spawnCalls[0]?.args ?? [];
    expect(args).toContain('--mcp-config');
    expect(args).not.toContain('--permission-prompt-tool');
    // The server is granted in the settings file, not tool by tool. The
    // observation never enters the generated config file either.
    expect(JSON.parse(await fs.readFile(args[args.indexOf('--settings') + 1]!, 'utf8'))).toMatchObject({
      permissions: { allow: expect.arrayContaining(['mcp__acme__*']) },
    });
    expect(args).not.toContain('--allowedTools');
    expect(args.slice(args.indexOf('--disallowed-tools'), args.indexOf('--disallowed-tools') + 3)).toEqual([
      '--disallowed-tools', 'EnterPlanMode', 'ExitPlanMode',
    ]);
    const configPath = args[args.indexOf('--mcp-config') + 1];
    if (typeof configPath !== 'string') throw new Error('missing mcp config path');
    // claude spawns this server itself, in its own cwd, as in OAR. The
    // operator's command/args and the task-scoped env reach it unchanged.
    expect(JSON.parse(await fs.readFile(configPath, 'utf8'))).toEqual({
      mcpServers: {
        acme: {
          command: process.execPath,
          args: ['/opt/acme/fake-mcp.mjs'],
          env: { BYOK_AGENT_MESSAGE_CONTEXT: 'sealed-context' },
        },
      },
    });

    await session.close();
    openSessions.pop();
    await expect(fs.access(configPath)).rejects.toThrow();
  });

  it('prepares a valid blob-ref without fetching it; TaskRunner resolves its string after claim', async () => {
    const adapter = fakeClaudeAdapter();
    const task: RuntimeTaskInput = {
      ...baseTask,
      instruction: { blobRef: { blobId: 'b1', contentHash: `sha256:${'0'.repeat(64)}`, size: 10, contentType: 'text/plain' } },
    };
    await expect(adapter.prepare({
      offer: task,
      descriptor: adapter.driverDescriptor,
      requiredToolsetIds: [],
    })).resolves.toMatchObject({ kind: 'prepared' });
  });

  it('#2495: prepare() returns the version of the admission observation it reuses', async () => {
    const adapter = fakeClaudeAdapter();
    const detected = await observeAdmissionDetection(adapter);
    if (detected.kind !== 'available') throw new Error('fixture claude is unavailable');
    const input = { offer: baseTask, descriptor: adapter.driverDescriptor, requiredToolsetIds: [] };
    expect(await adapter.prepare({ ...input, detected })).toMatchObject({ kind: 'prepared', detected: { version: detected.version } });
    expect(await adapter.prepare(input)).not.toHaveProperty('detected');
  });

  it('FAKE_CLAUDE_HANG_AFTER_TOOL keeps the session running past the tool call; interrupt ACK + close tear it down cleanly', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_HANG_AFTER_TOOL: '1' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const events = await takeEvents(session, 2);
    expect(events).toEqual([
      { type: 'tool_use', tool: 'Bash', input: { command: 'echo hi' }, toolCallId: 'toolu_fake_1' },
      { type: 'tool_result', tool: 'Bash', output: { content: 'hi\n' }, toolCallId: 'toolu_fake_1', isError: false },
    ]);

    // No turn_end ever arrives on its own — mirrors the daemon's real cancel
    // path (task-runner.ts's handleCancel), which never waits on drained
    // events: bounded native interrupt ACK + close must still resolve cleanly.
    await expect(session.interrupt()).resolves.toBeUndefined();
    await expect(session.close()).resolves.toBeUndefined();
  });

  it('native interrupt sends a correlated control request and keeps the process alive until close', async () => {
    let pid=0;
    const adapter=new ClaudeAdapter({resolveBin:()=>({command:FIXTURE_PATH,source:'path'}),spawnFn:((...args:Parameters<typeof realSpawn>)=>{const child=realSpawn(...args);pid=child.pid??0;return child;}) as typeof realSpawn});
    const ctx=await makeCtx();ctx.env={...ctx.env,FAKE_CLAUDE_HANG_AFTER_TOOL:'1'};
    const receipt=path.join(ctx.workspaceDir,'interrupt.json');ctx.env.FAKE_CLAUDE_CONTROL_RECEIPT=receipt;
    const session=await startAdapter(adapter,baseTask,ctx);openSessions.push(session);
    await session.interrupt();
    const frame=JSON.parse(await fs.readFile(receipt,'utf8'));
    expect(frame).toMatchObject({type:'control_request',request:{subtype:'interrupt'}});expect(typeof frame.request_id).toBe('string');
    expect(()=>process.kill(pid,0)).not.toThrow();
    const events=await takeTurn(session);expect(events.some(e=>e.type==='error')).toBe(false);expect(events.at(-1)?.type).toBe('turn_end');
  });
  it('missing interrupt ACK reaches owned termination fallback within the configured deadline', async () => {
    let pid=0;const adapter=new ClaudeAdapter({resolveBin:()=>({command:FIXTURE_PATH,source:'path'}),interruptTimeoutMs:40,spawnFn:((...args:Parameters<typeof realSpawn>)=>{const child=realSpawn(...args);pid=child.pid??0;return child;}) as typeof realSpawn});
    const ctx=await makeCtx();ctx.env={...ctx.env,FAKE_CLAUDE_HANG_AFTER_TOOL:'1',FAKE_CLAUDE_INTERRUPT_NO_ACK:'1'};
    const session=await startAdapter(adapter,baseTask,ctx);openSessions.push(session);
    const identity = captureProcessIdentity(pid);
    await session.interrupt();
    expectProcessNotLive(identity);
    await session.close();
  });
  it('an interrupt Claude refuses reaches owned termination fallback at once, not at the deadline', async () => {
    let pid=0;const adapter=new ClaudeAdapter({resolveBin:()=>({command:FIXTURE_PATH,source:'path'}),interruptTimeoutMs:10_000,spawnFn:((...args:Parameters<typeof realSpawn>)=>{const child=realSpawn(...args);pid=child.pid??0;return child;}) as typeof realSpawn});
    const ctx=await makeCtx();ctx.env={...ctx.env,FAKE_CLAUDE_HANG_AFTER_TOOL:'1',FAKE_CLAUDE_INTERRUPT_ERROR:'1'};
    const session=await startAdapter(adapter,baseTask,ctx);openSessions.push(session);
    const identity = captureProcessIdentity(pid);
    const started = Date.now();
    await session.interrupt();
    expect(Date.now() - started).toBeLessThan(5_000);
    expectProcessNotLive(identity);
    await session.close();
  });
  it.each([
    ['an unwritable interrupt', 'interrupt', (_claude: ReturnType<typeof memoryClaude>) => {}],
    ['a process exit during the interrupt', undefined, (claude: ReturnType<typeof memoryClaude>) => { claude.exit(1); }],
  ] as const)('settles %s as not interrupted, so the owner terminates', async (_label, refuse, during) => {
    const claude = memoryClaude(refuse);
    const stream = new ClaudeStreamSession(claude.child as never, sessionCredentialRedactor({}));
    try {
      await stream.open({ maxRetainedBytes: 16 * 1024 * 1024, onFrame: () => {}, onExit: () => {}, onAppRequest: () => {} });
      expect((await stream.raw.prompt('go')).response.body.kind).toBe('accepted');
      const settled = stream.interruptAndSettle(1_000);
      during(claude);
      await expect(settled).resolves.toBe(false);
    } finally {
      await stream.dispose();
    }
  });
  it('ACK does not synthesize terminal completion; a late real result remains a runtime fact', async () => {
    const ctx=await makeCtx();ctx.env={...ctx.env,FAKE_CLAUDE_HANG_AFTER_TOOL:'1',FAKE_CLAUDE_INTERRUPT_LATE_SUCCESS:'1',FAKE_CLAUDE_INTERRUPT_RESULT_DELAY_MS:'40'};
    const session=await startAdapter(fakeClaudeAdapter(),baseTask,ctx);openSessions.push(session);
    await session.interrupt();const events=await takeTurn(session);expect(events.at(-1)?.type).toBe('turn_end');expect(events.some(e=>e.type==='error')).toBe(false);
  });

  it('interrupt during the tool phase (terminal_reason aborted_tools) ends the turn at turn_end with no error', async () => {
    const ctx=await makeCtx();ctx.env={...ctx.env,FAKE_CLAUDE_HANG_AFTER_TOOL:'1',FAKE_CLAUDE_INTERRUPT_TERMINAL_REASON:'aborted_tools'};
    const session=await startAdapter(fakeClaudeAdapter(),baseTask,ctx);openSessions.push(session);
    await session.interrupt();const events=await takeTurn(session);expect(events.at(-1)?.type).toBe('turn_end');expect(events.some(e=>e.type==='error')).toBe(false);
  });

  it('a denied (headless auto-deny) tool call surfaces tool_result with isError:true, and the run still completes to turn_end — never a hang, never a paused needs_approval-style event', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_DENY: '1' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const events = await takeEvents(session, 5);
    expect(events[0]).toEqual({ type: 'tool_use', tool: 'Bash', input: { command: 'echo hi' }, toolCallId: 'toolu_fake_1' });
    expect(events[1]).toMatchObject({ type: 'tool_result', tool: 'Bash', toolCallId: 'toolu_fake_1', isError: true });
    expect(events[2]).toEqual({ type: 'progress', text: 'reply-1:say hi' });
    expect(events[3]).toEqual({ type: 'usage', inputTokens: 15, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20 });
    expect(events[4]).toEqual({ type: 'turn_end' });
  });

  it('cross-model re-review (P1 regression): a malformed claude `result` (missing is_error) ends THIS TURN\'s event stream as a failure — never a hang, even though the persistent claude process itself stays alive awaiting a possible followUp', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_RESULT_MALFORMED: '1' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    // A bare, UNBOUNDED for-await here is the whole point: pre-fix, claude's
    // own process never exits after `result` (it waits on stdin for a
    // possible followUp — see process-client.ts), `mapResult` maps a
    // malformed result to a plain `error` AgentEvent with no `turn_end`, and
    // nothing else ever ended `ClaudeSession.events`'s iterator — so this
    // loop hung forever (confirmed: reverting the claude-adapter.ts fix
    // reproduces this test timing out at the bound below instead of
    // resolving). Post-fix, the iterator itself ends once this turn's own
    // `result` frame has been fully drained, so this loop terminates well
    // under the timeout without the process ever being killed here.
    const events: Array<AgentEvent | MessageDraftDelta> = [];
    let failure: unknown;
    try {
      for await (const event of session.events) events.push(event);
    } catch (error) {
      failure = error;
    }

    expect(events.some((e) => e.type === 'turn_end')).toBe(false);
    const lastEvent = events[events.length - 1] as { type: string; message?: string };
    expect(lastEvent.type).toBe('error');
    expect(lastEvent.message).toMatch(/missing\/invalid is_error flag/);
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({ phase: 'run', retry: 'non-retryable' });
  }, 5000);

  it('followUp() sends a new turn on the SAME persistent process/session, confirmed by an unchanged sessionRef and a second full event cycle', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx();
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const firstTurn = await takeEvents(session, 5);
    expect(firstTurn[2]).toEqual({ type: 'progress', text: 'reply-1:say hi' });
    expect(firstTurn[3]).toEqual({ type: 'usage', inputTokens: 15, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20 });
    expect(firstTurn[4]).toEqual({ type: 'turn_end' });

    await session.followUp({ target: CLAUDE_TARGET, instruction: 'say bye' });

    const secondTurn = await takeEvents(session, 5);
    expect(secondTurn).toEqual([
      { type: 'tool_use', tool: 'Bash', input: { command: 'echo hi' }, toolCallId: 'toolu_fake_2' },
      { type: 'tool_result', tool: 'Bash', output: { content: 'hi\n' }, toolCallId: 'toolu_fake_2', isError: false },
      { type: 'progress', text: 'reply-2:say bye' },
      { type: 'usage', inputTokens: 15, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20 },
      { type: 'turn_end' },
    ]);

    expect(session.sessionRef).toBe('fake-claude-session-1');
  });

  it.each(['success', 'EPIPE', 'stdin error', 'close'] as const)('followUp() waits for its write callback and surfaces %s to the writer (#1941)', async outcome => {
    let child!: ChildProcessWithoutNullStreams;
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      spawnFn: ((command: string, args: readonly string[], options: object) => {
        child = realSpawn(command, args, options) as ChildProcessWithoutNullStreams;
        return child;
      }) as SpawnFn,
    });
    const session = await startAdapter(adapter, baseTask, await makeCtx());
    openSessions.push(session);
    await takeTurn(session);

    let complete!: (error?: Error | null) => void;
    let written!: () => void;
    const writing = new Promise<void>(resolve => { written = resolve; });
    vi.spyOn(child.stdin, '_write').mockImplementation((chunk, _encoding, callback) => {
      expect(JSON.parse(chunk.toString()).message.content).toEqual([{ type: 'text', text: 'next' }]);
      complete = callback;
      written();
    });
    let settled = false;
    const followUp = session.followUp({ target: CLAUDE_TARGET, instruction: 'next' });
    void followUp.then(() => { settled = true; }, () => { settled = true; });
    await writing;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(settled).toBe(false);

    if (outcome === 'success') {
      complete();
      await expect(followUp).resolves.toBeUndefined();
      return;
    }
    const events = session.events[Symbol.asyncIterator]().next();
    const error = Object.assign(new Error('synthetic stdin EPIPE'), { code: 'EPIPE' });
    const failedEvents = expect(events).rejects.toMatchObject({
      phase: 'run', failure: { class: 'unknown' },
      ...(outcome === 'close' ? {} : { cause: error }),
    });
    if (outcome === 'EPIPE') complete(error);
    else if (outcome === 'stdin error') child.stdin.emit('error', error);
    else await session.close();
    await expect(followUp).rejects.toMatchObject({
      phase: 'run',
      cause: outcome === 'close' ? expect.objectContaining({ message: 'owned line process closed during write' }) : error,
    });
    await failedEvents;
    if (outcome !== 'EPIPE') complete();
  });

  it('rejects an unwritable prompt in OAR before the exit callback runs (#1941)', async () => {
    let native!: ChildProcessWithoutNullStreams;
    const child = createOwnedLineProcessSpawn({ spawnFn: (command, args, options) => {
      native = realSpawn(command, args, options) as ChildProcessWithoutNullStreams;
      return native;
    } })(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: {} });
    const stream = new ClaudeStreamSession(child, sessionCredentialRedactor({}));
    try {
      await stream.open({ maxRetainedBytes: 16 * 1024 * 1024, onFrame: () => {}, onExit: () => {}, onAppRequest: () => {} });
      native.stdin.emit('error', new Error('stdin already failed'));
      const control = await stream.prompt('must not be accepted');
      expect(control.response.body).toMatchObject({ kind: 'rejected', code: 'error', reason: 'stdin already failed' });
    } finally { await stream.dispose(); }
  });

  it('classifies an exit during the initial prompt receipt as runtime_exited (#1941)', async () => {
    let child!: ChildProcessWithoutNullStreams;
    let written!: () => void;
    const writing = new Promise<void>(resolve => { written = resolve; });
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      spawnFn: ((command: string, args: readonly string[], options: object) => {
        child = realSpawn(command, args, options) as ChildProcessWithoutNullStreams;
        vi.spyOn(child.stdin, '_write').mockImplementation(() => { written(); });
        return child;
      }) as SpawnFn,
    });
    const start = startAdapter(adapter, baseTask, await makeCtx());
    const failed = expect(start).rejects.toMatchObject({
      phase: 'start', message: 'claude exited before yielding an authoritative session id: owned line process closed during write', failure: { class: 'runtime_exited' },
      cause: expect.objectContaining({ message: 'owned line process closed during write' }),
    });
    await writing;
    child.kill(); // An exit outside owned disposal leaves the runtime_exited evidence intact.
    await failed;
  });

  it('delivers stdout buffered before close to a handler registered after close (#1941)', async () => {
    const child = createOwnedLineProcessSpawn()(process.execPath, ['-e', 'console.log("buffered before close")'], { env: {} });
    try {
      await child.spawned;
      expect(await child.exited).toBe(0);
      const lines: string[] = [];
      child.onLine(line => { lines.push(line); });
      expect(lines).toEqual(['buffered before close']);
    } finally { await child.dispose(); }
  });

  it('delivers stdout before close and ignores a late stdout emission after onExit (#1941)', async () => {
    let native!: ChildProcessWithoutNullStreams;
    const child = createOwnedLineProcessSpawn({ spawnFn: (command, args, options) => {
      native = realSpawn(command, args, options) as ChildProcessWithoutNullStreams;
      return native;
    } })(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'], { env: {} });
    const lines: string[] = [];
    const ready = new Promise<void>(resolve => child.onLine(line => { lines.push(line); resolve(); }));
    try {
      await child.spawned;
      await ready;
      expect(lines).toEqual(['ready']);
      const exited = vi.fn();
      child.onExit(exited);
      await child.dispose();
      await child.exited;
      expect(exited).toHaveBeenCalledTimes(1);
      native.stdout.emit('data', Buffer.from('late\n'));
      expect(lines).toEqual(['ready']);
    } finally { await child.dispose(); }
  });

  it('classifies a failed turn from the frames, per turn, with the reason unchanged (#869)', async () => {
    const resetsAt = 1_792_832_400;
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_FAILURES: JSON.stringify([
      { rateLimit: { status: 'rejected', resetsAt, rateLimitType: 'five_hour' }, error: 'rate_limit', status: 429 },
      { error: 'model_not_found', status: 404 },
    ]) });
    const session = await startAdapter(fakeClaudeAdapter(), baseTask, ctx);
    openSessions.push(session);
    const failedTurn = async () => takeTurn(session).then(() => undefined, (error: unknown) => error);

    const first = await failedTurn();
    expect(first).toBeInstanceOf(RuntimeExecutionFailure);
    expect(first).toMatchObject({ message: 'claude reported terminal task failure', failure: { class: 'quota', resetsAt: new Date(resetsAt * 1000).toISOString() } });

    await session.followUp({ target: CLAUDE_TARGET, instruction: 'again' });
    const second = await failedTurn();
    expect((second as RuntimeExecutionFailure).failure).toEqual({ class: 'model_unavailable' });
  });

  it('marks a process exit before the result frame runtime_exited (#869)', async () => {
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_FAILURES: JSON.stringify([{ exit: true }]) });
    const session = await startAdapter(fakeClaudeAdapter(), baseTask, ctx);
    openSessions.push(session);
    await expect(takeTurn(session)).rejects.toMatchObject({ failure: { class: 'runtime_exited' } });
  });

  it('marks claude exiting before system/init on a --resume of a missing session runtime_exited (#869)', async () => {
    const task: RuntimeTaskInput = { ...baseTask, sessionRef: 'some-other-unknown-id' };
    await expect(startAdapter(fakeClaudeAdapter(), task, await makeCtx())).rejects.toMatchObject({
      phase: 'start', message: expect.stringMatching(/No conversation found/), failure: { class: 'runtime_exited' },
    });
  });

  it('followUp() during a turn Claude runs on its own is held and sent when that turn ends', async () => {
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_OWN_TURN: '1' });
    const gate = path.join(ctx.workspaceDir, 'own-turn-release');
    ctx.env.FAKE_CLAUDE_OWN_TURN_GATE = gate;
    const session = await startAdapter(fakeClaudeAdapter(), baseTask, ctx);
    openSessions.push(session);
    const records = () => (session as unknown as { stream: { raw: { records(): readonly RawEvent[] } } }).stream.raw.records();
    await takeTurn(session);
    // Claude's own turn has started: its system/init is the second one.
    await vi.waitFor(() => expect(records().filter(record => record.kind === 'frame' && (record.body.native as { subtype?: unknown } | null)?.subtype === 'init')).toHaveLength(2));
    await expect(session.followUp({ target: CLAUDE_TARGET, instruction: 'next' })).resolves.toBeUndefined();
    expect(records().filter(record => record.kind === 'request' && record.body.kind === 'queue')).toHaveLength(1);
    await fs.writeFile(gate, '');
    expect((await takeTurn(session)).filter(event => event.type === 'progress')).toEqual([{ type: 'progress', text: 'own turn' }]);
    expect((await takeTurn(session)).filter(event => event.type === 'progress')).toEqual([{ type: 'progress', text: 'reply-2:next' }]);
    // The delivered follow-up is no longer held: a later interrupt has nothing to withdraw (#1940).
    await session.interrupt();
    expect(records().filter(record => record.kind === 'request' && record.body.kind === 'withdraw')).toEqual([]);
  });

  it('interrupt() withdraws a follow-up held during a Claude-own turn: the instruction is never written', async () => {
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_OWN_TURN: '1' });
    const receipt = path.join(ctx.workspaceDir, 'user.log');
    ctx.env.FAKE_CLAUDE_USER_RECEIPT = receipt;
    const session = await startAdapter(fakeClaudeAdapter(), baseTask, ctx);
    openSessions.push(session);
    await takeTurn(session);
    await new Promise(resolve => setTimeout(resolve, 100));
    await session.followUp({ target: CLAUDE_TARGET, instruction: 'next' });
    await session.interrupt();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect((await fs.readFile(receipt, 'utf8')).split('\n')).not.toContain('next');
  });

  it('followUp() fails closed on a blob-ref instruction, same as start()', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx();
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    await takeEvents(session, 5); // drain the full turn, including the trailing usage + turn_end

    await expect(
      session.followUp({ target: CLAUDE_TARGET, instruction: { blobRef: { blobId: 'b', contentHash: 'sha256:x', size: 1, contentType: 'text/plain' } } }),
    ).rejects.toThrow(/only supports string instructions/);
  });

  it('emits an artifact AgentEvent for a Write inside the workspace, with a workspace-relative name, and the file genuinely exists on disk', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_ARTIFACT_PATH: 'out.txt', FAKE_CLAUDE_ARTIFACT_CONTENT: 'artifact-body' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    // The spawned child process's own `process.cwd()` (what the fixture
    // uses to build the absolute `file_path`/`filePath` it reports) is
    // POSIX-realpath-resolved regardless of which symlink alias `cwd` was
    // set to when spawning it — e.g. on macOS, `os.tmpdir()` itself is a
    // symlink (`/var/folders/... -> /private/var/folders/...`), so
    // `mkdtemp`'s own return value and the child's reported cwd can be two
    // different (but equally valid) spellings of the same real directory.
    // This is exactly the aliasing `events.ts`'s `tryBuildArtifactEvent`
    // resolves internally to still produce a correct workspace-relative
    // `artifact.name` (asserted below) — but the RAW `tool_use`/`tool_result`
    // strings this test also asserts must match what the child process
    // itself actually reported, hence resolving `ctx.workspaceDir` the
    // same way here for the expected values.
    const realWorkspaceDir = await fs.realpath(ctx.workspaceDir);

    const events = await takeEvents(session, 6);
    expect(events).toEqual([
      { type: 'tool_use', tool: 'Write', input: { file_path: path.join(realWorkspaceDir, 'out.txt'), content: 'artifact-body' }, toolCallId: 'toolu_fake_1' },
      {
        type: 'tool_result',
        tool: 'Write',
        output: { content: `File created successfully at: ${path.join(realWorkspaceDir, 'out.txt')}` },
        toolCallId: 'toolu_fake_1',
        isError: false,
      },
      { type: 'artifact', name: 'out.txt', contentType: 'text/plain' },
      { type: 'progress', text: 'reply-1:say hi' },
      { type: 'usage', inputTokens: 15, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 20 },
      { type: 'turn_end' },
    ]);

    // Real, on-disk side effect (mirrors the actual daemon's own
    // sendArtifact() path, which reads the file back off disk by this same
    // workspace-relative name — see task-runner.ts's openArtifact()).
    const written = await fs.readFile(path.join(ctx.workspaceDir, 'out.txt'), 'utf8');
    expect(written).toBe('artifact-body');
  });

  it('never emits an artifact AgentEvent for a Write outside the workspace (plan-mode-style side effect), even though the tool_result itself still surfaces', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-claude-adapter-outside-'));
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({
      ...process.env,
      FAKE_CLAUDE_ARTIFACT_PATH: path.join(outsideDir, 'plan.md'),
      FAKE_CLAUDE_ARTIFACT_CONTENT: 'plan-body',
    });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const events = await takeEvents(session, 5);
    expect(events.map((e) => e.type)).toEqual(['tool_use', 'tool_result', 'progress', 'usage', 'turn_end']);
    expect(events.some((e) => e.type === 'artifact')).toBe(false);
  });

  it('steer() throws a typed SteerUnsupportedError (mid-turn stdin writes were empirically found to queue, not redirect)', async () => {
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx();
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    // Typed, not string-matched: the daemon classifies this as permanently
    // unsupported (non-retryable) rather than a transient handler failure.
    await expect(session.steer('change course')).rejects.toBeInstanceOf(SteerUnsupportedError);
    await expect(session.steer('change course')).rejects.toThrow(/does not support mid-turn steering/);
    await expect(session.steer('change course')).rejects.toMatchObject({ runtimeId: 'claude' });
  });

  it('records an unmapped top-level frame type once, and still processes the rest of the turn normally', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_UNKNOWN_TOP_LEVEL: '1' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const events = await takeEvents(session, 5);
    expect(events.map((e) => e.type)).toEqual(['tool_use', 'tool_result', 'progress', 'usage', 'turn_end']);

    const matching = warnSpy.mock.calls.filter((call) => String(call[0]).includes('top-level:totally_novel_top_level_frame'));
    expect(matching).toHaveLength(1);
  });

  it('records an unmapped system subtype once', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_UNKNOWN_SYSTEM_SUBTYPE: '1' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    await takeEvents(session, 5);

    const matching = warnSpy.mock.calls.filter((call) => String(call[0]).includes('system:totally_novel_subtype'));
    expect(matching).toHaveLength(1);
  });

  it('records an unmapped assistant content-block type once, without dropping the real text block in the same frame', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const adapter = fakeClaudeAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_CLAUDE_UNKNOWN_ASSISTANT_BLOCK: '1' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const events = await takeEvents(session, 5);
    expect(events).toContainEqual({ type: 'progress', text: 'reply-1:say hi' });

    const matching = warnSpy.mock.calls.filter((call) => String(call[0]).includes('assistant-block:totally_novel_block_type'));
    expect(matching).toHaveLength(1);
  });
});

describe('ClaudeAdapter agentUserContext', () => {
  const openSessions: DriverSession[] = [];
  afterEach(async () => { await Promise.all(openSessions.splice(0).map((s) => s.close())); });

  function recordingAdapter(agentUserContext?: 'inherit' | 'excluded'): { adapter: ClaudeAdapter; spawned: string[][] } {
    const spawned: string[][] = [];
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      ...(agentUserContext === undefined ? {} : { agentUserContext }),
      spawnFn: ((command: string, args: readonly string[] = [], options: object = {}) => {
        spawned.push([...args]);
        return realSpawn(command, [...args], options);
      }) as unknown as SpawnFn,
    });
    return { adapter, spawned };
  }

  async function agentCtx(): Promise<PreparedOperationResources & { configDir: string }> {
    const ctx = await makeCtx();
    const configDir = path.join(ctx.workspaceDir, '..', `${path.basename(ctx.workspaceDir)}-config`);
    return { ...ctx, env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }, agentHome: ctx.workspaceDir, configDir };
  }

  const flagValue = (args: string[], flag: string): string => {
    const value = args[args.indexOf(flag) + 1];
    if (!args.includes(flag) || typeof value !== 'string') throw new Error(`missing ${flag}`);
    return value;
  };
  const slash = (file: string) => file.replaceAll('\\', '/');

  it('rejects an unknown option value', () => {
    expect(() => new ClaudeAdapter({ agentUserContext: 'strict' as never })).toThrow(TypeError);
  });

  it('leaves the default Agent launch additive, with no strict MCP flag or user-context settings', async () => {
    const { adapter, spawned } = recordingAdapter();
    const ctx = await agentCtx();
    openSessions.push(await startAdapter(adapter, baseTask, ctx));
    expect(spawned[0]).not.toContain('--strict-mcp-config');
    expect(Object.keys(JSON.parse(await fs.readFile(flagValue(spawned[0]!, '--settings'), 'utf8')) as object)).toEqual(['permissions']);
  });

  it('starts an Agent task with only the task servers, the parent and config instruction files excluded, and auto memory off', async () => {
    const { adapter, spawned } = recordingAdapter('excluded');
    const ctx = await agentCtx();
    ctx.mcpServers = { acme: { command: process.execPath, args: ['/opt/acme/fake-mcp.mjs'] } };
    ctx.mcpToolsetTools = observationOf({ acme: ['find_leads'] });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    const args = spawned[0] ?? [];
    expect(args).toContain('--strict-mcp-config');
    const mcpConfigPath = flagValue(args, '--mcp-config');
    expect(JSON.parse(await fs.readFile(mcpConfigPath, 'utf8'))).toEqual({ mcpServers: ctx.mcpServers });

    const settingsPath = flagValue(args, '--settings');
    expect(path.dirname(settingsPath)).toBe(path.dirname(mcpConfigPath));
    if (process.platform !== 'win32') expect((await fs.stat(settingsPath)).mode & 0o777).toBe(0o600);
    const settings = JSON.parse(await fs.readFile(settingsPath, 'utf8')) as { claudeMdExcludes: string[]; env: unknown };
    expect(settings.env).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    const parentDir = path.dirname(ctx.workspaceDir);
    expect(settings.claudeMdExcludes).toEqual(expect.arrayContaining([
      slash(path.join(ctx.configDir, 'CLAUDE.md')),
      slash(path.join(parentDir, 'CLAUDE.md')),
      slash(path.join(parentDir, 'CLAUDE.local.md')),
      slash(path.join(parentDir, '.claude', 'CLAUDE.md')),
    ]));
    expect(settings.claudeMdExcludes.some(pattern => pattern.startsWith(`${slash(ctx.workspaceDir)}/`))).toBe(false);

    await session.close();
    openSessions.pop();
    await expect(fs.access(settingsPath)).rejects.toThrow();
    await expect(fs.access(mcpConfigPath)).rejects.toThrow();
  });

  it('passes the strict MCP flag without --mcp-config when the Agent task has no servers', async () => {
    const { adapter, spawned } = recordingAdapter('excluded');
    openSessions.push(await startAdapter(adapter, baseTask, await agentCtx()));
    expect(spawned[0]).toContain('--strict-mcp-config');
    expect(spawned[0]).toContain('--settings');
    expect(spawned[0]).not.toContain('--mcp-config');
  });

  it('anchors a memory reader in its run directory on the canonical home', async () => {
    const { adapter, spawned } = recordingAdapter('excluded');
    const ctx = await agentCtx();
    const runDir = path.join(ctx.workspaceDir, '.byok', 'runs', 'adapter-unit-test');
    await fs.mkdir(runDir, { recursive: true });
    openSessions.push(await startAdapter(adapter, baseTask, { ...ctx, workspaceDir: runDir, agentHome: undefined, reader: { canonicalHome: ctx.workspaceDir } }));
    const settings = JSON.parse(await fs.readFile(flagValue(spawned[0] ?? [], '--settings'), 'utf8')) as { claudeMdExcludes: string[] };
    expect(settings.claudeMdExcludes).toContain(slash(path.join(path.dirname(ctx.workspaceDir), 'CLAUDE.md')));
    expect(settings.claudeMdExcludes.some(pattern => pattern.startsWith(`${slash(ctx.workspaceDir)}/`))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps the home files when CLAUDE_CONFIG_DIR is a symlink into the Agent home', async () => {
    const { adapter, spawned } = recordingAdapter('excluded');
    const ctx = await agentCtx();
    await fs.mkdir(path.join(ctx.workspaceDir, '.claude'));
    await fs.symlink(path.join(ctx.workspaceDir, '.claude'), ctx.configDir);
    openSessions.push(await startAdapter(adapter, baseTask, ctx));
    const settings = JSON.parse(await fs.readFile(flagValue(spawned[0] ?? [], '--settings'), 'utf8')) as { claudeMdExcludes: string[] };
    expect(settings.claudeMdExcludes.some(pattern => pattern.startsWith(`${slash(ctx.configDir)}/`))).toBe(false);
    expect(settings.claudeMdExcludes).toContain(slash(path.join(path.dirname(ctx.workspaceDir), 'CLAUDE.md')));
  });

  it('leaves an ordinary task unchanged', async () => {
    const { adapter, spawned } = recordingAdapter('excluded');
    const ctx = await makeCtx();
    ctx.mcpServers = { acme: { command: process.execPath, args: ['/opt/acme/fake-mcp.mjs'] } };
    ctx.mcpToolsetTools = observationOf({ acme: ['find_leads'] });
    openSessions.push(await startAdapter(adapter, baseTask, ctx));
    expect(spawned[0]).toContain('--mcp-config');
    expect(spawned[0]).not.toContain('--strict-mcp-config');
    expect(Object.keys(JSON.parse(await fs.readFile(flagValue(spawned[0]!, '--settings'), 'utf8')) as object)).toEqual(['permissions']);
  });

  it.each([
    ['an Agent home that is not absolute', async (ctx: PreparedOperationResources) => ({ ...ctx, agentHome: 'agents/a1' })],
    ['a cwd outside the Agent home', async (ctx: PreparedOperationResources) => ({ ...ctx, agentHome: undefined, reader: { canonicalHome: await fs.mkdtemp(path.join(os.tmpdir(), 'byok-claude-other-home-')) } })],
  ])('refuses %s before spawning or writing any file', async (_label, shape) => {
    const { adapter, spawned } = recordingAdapter('excluded');
    const ctx = await agentCtx();
    ctx.mcpServers = { acme: { command: process.execPath, args: ['/opt/acme/fake-mcp.mjs'] } };
    ctx.mcpToolsetTools = observationOf({ acme: ['find_leads'] });
    const owned = await testExecutionScratch();
    let filesAtRelease: string[] | undefined;
    const scratch = { ...owned, release: async () => { filesAtRelease ??= await fs.readdir(owned.sdkDir); await owned.release(); } };
    const failure = await startAdapter(adapter, baseTask, { ...await shape(ctx), scratch }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({ phase: 'start', retry: 'non-retryable' });
    expect((failure as Error).message).not.toContain(path.basename(ctx.workspaceDir));
    expect(spawned).toEqual([]);
    expect(filesAtRelease).toEqual([]);
  });
});

describe('ClaudeAdapter agentSessionPersistence', () => {
  const openSessions: DriverSession[] = [];
  afterEach(async () => { await Promise.all(openSessions.splice(0).map((s) => s.close())); });

  function recordingAdapter(options: Pick<ConstructorParameters<typeof ClaudeAdapter>[0] & object, 'agentSessionPersistence' | 'agentUserContext'> = {}): { adapter: ClaudeAdapter; spawned: string[][] } {
    const spawned: string[][] = [];
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
      ...options,
      spawnFn: ((command: string, args: readonly string[] = [], spawnOptions: object = {}) => {
        spawned.push([...args]);
        return realSpawn(command, [...args], spawnOptions);
      }) as unknown as SpawnFn,
    });
    return { adapter, spawned };
  }

  /** The fixture saves each turn under `<configDir>/projects/` unless argv turns persistence off. */
  async function persistingAgentCtx(extraEnv: NodeJS.ProcessEnv = {}): Promise<PreparedOperationResources & { configDir: string }> {
    const ctx = await makeCtx();
    const configDir = path.join(ctx.workspaceDir, '..', `${path.basename(ctx.workspaceDir)}-config`);
    return {
      ...ctx,
      env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, FAKE_CLAUDE_PERSIST_SESSIONS: '1', ...extraEnv },
      agentHome: ctx.workspaceDir,
      configDir,
    };
  }

  async function projectFiles(configDir: string): Promise<string[]> {
    try {
      return (await fs.readdir(path.join(configDir, 'projects'), { recursive: true, withFileTypes: true }))
        .filter(entry => entry.isFile()).map(entry => entry.name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async function runTwoTurns(session: DriverSession): Promise<void> {
    await takeTurn(session);
    await session.followUp({ target: CLAUDE_TARGET, instruction: 'say bye' });
    await takeTurn(session);
    await session.close();
  }

  it('rejects an unknown option value', () => {
    expect(() => new ClaudeAdapter({ agentSessionPersistence: 'off' as never })).toThrow(TypeError);
  });

  it('saves the Agent session by default, with no persistence flag', async () => {
    const { adapter, spawned } = recordingAdapter();
    const ctx = await persistingAgentCtx();
    await runTwoTurns(await startAdapter(adapter, baseTask, ctx));
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).not.toContain('--no-session-persistence');
    expect(await projectFiles(ctx.configDir)).toEqual(['fake-claude-session-1.jsonl']);
  });

  it('starts an Agent task with --no-session-persistence on its one process, and a follow-up saves nothing either', async () => {
    const { adapter, spawned } = recordingAdapter({ agentSessionPersistence: 'disabled' });
    const ctx = await persistingAgentCtx();
    await runTwoTurns(await startAdapter(adapter, baseTask, ctx));
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toContain('--no-session-persistence');
    expect(await projectFiles(ctx.configDir)).toEqual([]);
  });

  it('applies both options together', async () => {
    const { adapter, spawned } = recordingAdapter({ agentSessionPersistence: 'disabled', agentUserContext: 'excluded' });
    const ctx = await persistingAgentCtx();
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    const args = spawned[0] ?? [];
    expect(args).toEqual(expect.arrayContaining(['--no-session-persistence', '--strict-mcp-config', '--settings']));
    const settings = JSON.parse(await fs.readFile(args[args.indexOf('--settings') + 1] ?? '', 'utf8')) as { env: unknown };
    expect(settings.env).toEqual({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    openSessions.pop();
    await runTwoTurns(session);
    expect(await projectFiles(ctx.configDir)).toEqual([]);
  });

  it('still resumes an Agent session by default', async () => {
    const { adapter, spawned } = recordingAdapter();
    const ctx = await persistingAgentCtx({ FAKE_CLAUDE_SESSION_ID: 'agent-session-1' });
    const session = await startAdapter(adapter, { ...baseTask, sessionRef: 'agent-session-1' }, ctx);
    openSessions.push(session);
    expect(session.sessionRef).toBe('agent-session-1');
    expect(spawned[0]).toContain('--resume=agent-session-1');
  });

  it('leaves an ordinary task unchanged, including its resume', async () => {
    const { adapter, spawned } = recordingAdapter({ agentSessionPersistence: 'disabled' });
    const session = await startAdapter(adapter, { ...baseTask, sessionRef: 'resume-me-123' }, await makeCtx({ ...process.env, FAKE_CLAUDE_SESSION_ID: 'resume-me-123' }));
    openSessions.push(session);
    expect(session.sessionRef).toBe('resume-me-123');
    expect(spawned[0]).toContain('--resume=resume-me-123');
    expect(spawned[0]).not.toContain('--no-session-persistence');
  });

  it('declares resume unavailable when Agent session persistence is disabled', () => {
    expect(new ClaudeAdapter({ agentSessionPersistence: 'disabled' }).driverDescriptor.capabilities.resume).toBe(false);
    expect(new ClaudeAdapter().driverDescriptor.capabilities.resume).toBe(true);
  });

  it('stages task-scoped Host skills into an isolated session --plugin-dir and refuses paths outside execution scratch', async () => {
    const { adapter, spawned } = recordingAdapter();
    const scratch = await testExecutionScratch();
    const ctx = await makeCtx();
    try {
      const skillDir = path.join(scratch.sdkDir, 'skills/0-deep-research');
      await fs.mkdir(skillDir, { recursive: true });
      const body = '---\nname: deep-research\ndescription: Research workflow\n---\nVerify primary sources.\n';
      await fs.writeFile(path.join(skillDir, 'SKILL.md'), body);
      const session = await startAdapter(adapter, baseTask, {
        ...ctx,
        scratch,
        skills: [{ id: 'deep-research', name: 'deep-research', description: 'Research workflow', dir: skillDir }],
      });
      openSessions.push(session);
      const args = spawned[0] ?? [];
      const pluginIdx = args.indexOf('--plugin-dir');
      expect(pluginIdx).toBeGreaterThanOrEqual(0);
      const pluginDir = args[pluginIdx + 1]!;
      expect(JSON.parse(await fs.readFile(path.join(pluginDir, '.claude-plugin/plugin.json'), 'utf8'))).toMatchObject({
        name: 'byok-skills',
      });
      expect(await fs.readFile(path.join(pluginDir, 'skills/0-deep-research/SKILL.md'), 'utf8')).toBe(body);

      const neverSpawn = new ClaudeAdapter({
        resolveBin: () => ({ command: FIXTURE_PATH, source: 'path' }),
        runtimeEnvironment: { base: 'allowlist', allow: ['FAKE_CLAUDE_*'] },
        spawnFn: (() => { throw new Error('unexpected spawn'); }) as unknown as SpawnFn,
      });
      await expect(startAdapter(neverSpawn, baseTask, {
        ...ctx,
        scratch,
        skills: [{ id: 'deep-research', name: 'deep-research', description: 'Outside', dir: ctx.workspaceDir }],
      })).rejects.toMatchObject({
        name: 'RuntimeExecutionFailure',
        phase: 'start',
        retry: 'non-retryable',
        message: 'Claude skill path must be inside execution scratch',
      });
    } finally {
      await scratch.release();
      await fs.rm(ctx.workspaceDir, { recursive: true, force: true });
    }
  });
});

describe('ClaudeAdapter against the real installed claude binary (no network/task dispatch required)', () => {
  it('detect() returns a well-formed result whether or not claude is actually installed on PATH here', async () => {
    const adapter = new ClaudeAdapter();
    const result = await adapter.detect();
    expect(typeof result.kind).toBe('string');
    if (result.kind === 'available') {
      expect(typeof result.version).toBe('string');
      expect(result.version?.length).toBeGreaterThan(0);
      expect(typeof result.authPresent).toBe('boolean');
    }
  });
});
