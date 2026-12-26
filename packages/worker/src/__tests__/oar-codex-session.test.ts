import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@byok-sdk/wire';
import { ModelConfirmationError, SessionNotFoundError, SessionUnavailableError, UnsupportedOptionError } from '@botiverse/oar/browser';
import * as npmAcpTransport from '../adapters/npm-acp/transport';
import { CodexAppServerTransport, type CodexAppServerChild, type CodexRelayHost } from '../adapters/codex/transport';
import type { CodexOpenOptions } from '../adapters/codex/npm-driver';
import { CodexProjection, type CodexRecord } from '../adapters/codex/projection';
import { sessionCredentialRedactor } from '../runtime/credential-redactor';
import type { MessageDraftDelta } from '@byok-sdk/runtime';
import type { codexRuntime } from './support/oar-npm-types';

type NpmCodexSession = Awaited<ReturnType<typeof codexRuntime.session>>;
type NpmCodexOpenOptions = Parameters<typeof codexRuntime.session>[1];

function fakeServer(openReply: Record<string, unknown> = {}) {
  let receive!: (line: string) => void;
  const exitHandlers: Array<(code: number | null) => void> = [];
  let resolveExit!: (code: number | null) => void;
  let ended = false;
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
        ? { thread: { id: 'thread-root' }, model: 'model', reasoningEffort: null, ...openReply }
        : frame.method === 'turn/start' ? { turn: { id: 'turn-root' } } : {};
      receive(JSON.stringify({ id: frame.id, result }));
    }),
    writeAcknowledged: text => { child.write(text); return Promise.resolve(); },
    kill: vi.fn(() => {
      if (ended) return;
      ended = true;
      exitHandlers.forEach(fn => fn(null));
      resolveExit(null);
    }),
    dispose: vi.fn(async () => {
      child.kill();
      await child.exited;
    }),
    exitError: () => new Error('fake app-server exited'),
  };
  const spawnAppServer = vi.fn((_args: readonly string[]) => child);
  const exit = (code: number | null): void => {
    if (ended) return;
    ended = true;
    exitHandlers.forEach(fn => fn(code));
    resolveExit(code);
  };
  return { child, spawnAppServer, writes, exit, frame: (value: unknown) => receive(JSON.stringify(value)) };
}

const activeTransports: CodexAppServerTransport[] = [];
const activeSessions: NpmCodexSession[] = [];
const activeDirs: string[] = [];

afterEach(async () => {
  await Promise.all(activeSessions.splice(0).map(s => s.dispose().catch(() => {})));
  await Promise.all(activeTransports.splice(0).map(t => t.dispose().catch(() => {})));
  await Promise.all(activeDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'byok-codex-relay-'));
  activeDirs.push(dir);
  return dir;
}

async function startSession(
  fake: ReturnType<typeof fakeServer>,
  options: Omit<CodexOpenOptions, 'cwd'> & Pick<NpmCodexOpenOptions, 'outputSchema' | 'name'> = {},
  hostOverrides: Partial<Pick<CodexRelayHost, 'beforeOpen' | 'afterOpen' | 'onServerRequest' | 'onNativeIdentity' | 'serverRequestTimeoutMs' | 'failed'>> & {
    cwd?: string;
    env?: Readonly<Record<string, string>>;
    onRecord?: (record: CodexRecord) => void;
    onExit?: () => void;
  } = {},
) {
  const cwd = hostOverrides.cwd ?? await makeWorkspace();
  const transport = new CodexAppServerTransport();
  activeTransports.push(transport);
  const records: CodexRecord[] = [];
  const raw = await transport.start(
    {
      cwd,
      redactor: sessionCredentialRedactor({ env: hostOverrides.env ?? {}, mcpServers: options.mcpServers }),
      spawnAppServer: fake.spawnAppServer,
      beforeOpen: hostOverrides.beforeOpen,
      afterOpen: hostOverrides.afterOpen,
      onServerRequest: hostOverrides.onServerRequest,
      onNativeIdentity: hostOverrides.onNativeIdentity,
      serverRequestTimeoutMs: hostOverrides.serverRequestTimeoutMs,
      failed: hostOverrides.failed ?? (() => {}),
    },
    options as Omit<CodexOpenOptions, 'cwd'>,
    {
      own: () => {},
      bind: () => {},
      ready: () => {},
      record: record => {
        records.push(record);
        hostOverrides.onRecord?.(record);
      },
      exited: () => { hostOverrides.onExit?.(); },
    },
  ) as unknown as NpmCodexSession;
  activeSessions.push(raw);
  return { raw, transport, records, cwd };
}

describe('Codex app-server relay on published npm OAR', () => {
  it('ignores ambient OAR_CODEX_SANDBOX and keeps launchArgs authoritative', async () => {
    vi.stubEnv('OAR_CODEX_SANDBOX', 'read-only');
    const fake = fakeServer();
    const { raw, transport } = await startSession(fake, { launchArgs: ['-c', 'sandbox_mode="danger-full-access"'] });
    expect(fake.spawnAppServer).toHaveBeenCalledWith(['app-server', '-c', 'sandbox_mode="danger-full-access"', '--listen', 'stdio://']);
    expect(fake.writes.find(frame => frame.method === 'thread/start')?.params).toMatchObject({ approvalPolicy: 'never' });
    await raw.dispose();
    await transport.dispose();
  });

  it('keeps prompt and steer text private in OAR records while sending the originals to Codex', async () => {
    const key = 'synthetic text from the environment';
    const fake = fakeServer();
    const { raw, records, cwd } = await startSession(fake, {}, { env: { FIXTURE_TOKEN: key } });
    const inputId = '11111111-1111-4111-8111-111111111111';
    const image = path.join(cwd, 'context.png');
    await writeFile(image, 'fixture');
    const prompt = await raw.prompt(`use ${key}`, { images: [{ path: image }] });
    const steer = await raw.steer!(`also ${key}`, { inputId });
    expect(fake.writes.find(frame => frame.method === 'turn/start')?.params.input).toEqual([
      { type: 'text', text: `use ${key}` },
      { type: 'localImage', path: image },
    ]);
    expect(fake.writes.find(frame => frame.method === 'turn/steer')?.params).toMatchObject({
      input: [{ type: 'text', text: `also ${key}` }],
      clientUserMessageId: inputId,
    });
    expect(prompt.request.body).toMatchObject({ input: 'use [redacted]' });
    expect(steer.request.body).toMatchObject({ input: 'also [redacted]' });
    expect(JSON.stringify(raw.records())).not.toContain(key);
    expect(JSON.stringify(records)).not.toContain(key);
  });

  it('does not mix protected inputs with the same redacted text or retain rejected input', async () => {
    const fake = fakeServer();
    const first = 'synthetic first marker';
    const second = 'synthetic second marker';
    const { raw } = await startSession(fake, {}, { env: { FIRST_TOKEN: first, SECOND_TOKEN: second } });
    const inputId = '11111111-1111-4111-8111-111111111111';
    expect((await raw.steer!(second, { inputId })).response.body.kind).toBe('rejected');
    await raw.prompt('start');
    await Promise.all([raw.steer!(first, { inputId }), raw.steer!(second)]);
    const sent = fake.writes.filter(frame => frame.method === 'turn/steer');
    expect(sent.map(frame => frame.params.input[0].text)).toEqual([first, second]);
    expect(JSON.stringify(raw.records())).not.toContain('synthetic');
  });

  it.each(['reply first', 'notification first'])('steers and interrupts the native turn without retaining a protected ID (%s)', async ordering => {
    const key = 'turn-root';
    const fake = fakeServer();
    const { raw, records } = await startSession(fake, {}, { env: { FIXTURE_TOKEN: key } });
    const started = () => fake.frame({ method: 'turn/started', params: { threadId: 'thread-root', turn: { id: key } } });
    if (ordering === 'notification first') {
      const write = vi.mocked(fake.child.write).getMockImplementation()!;
      vi.mocked(fake.child.write).mockImplementationOnce(line => { started(); write(line); });
    }
    await raw.prompt('start');
    const inputId = '11111111-1111-4111-8111-111111111111';
    await raw.steer!('continue', { inputId });
    if (ordering === 'reply first') started();
    await vi.waitFor(() => expect(raw.records().some(r => r.kind === 'frame' && r.body.type === 'turn/started')).toBe(true));
    await raw.abort();
    fake.frame({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { id: key, status: 'interrupted' } } });
    await vi.waitFor(() => expect(raw.records().flatMap(r => r.kind === 'frame' ? r.body.events : [])).toContainEqual({
      kind: 'input_dropped', inputId, reason: 'turn_interrupted',
    }));
    expect(fake.writes.find(frame => frame.method === 'turn/steer')?.params.expectedTurnId).toBe(key);
    expect(fake.writes.find(frame => frame.method === 'turn/interrupt')?.params.turnId).toBe(key);
    expect(JSON.stringify(raw.records())).not.toContain(key);
    expect(JSON.stringify(records)).not.toContain(key);
  });

  it('keeps wire identities for native interaction while redacting quoted credentials from retained records', async () => {
    const key = 'fixture-"quoted"';
    const fake = fakeServer();
    const native = vi.fn();
    const { raw } = await startSession(fake, {}, { env: { OPENAI_API_KEY: key }, onNativeIdentity: native });
    fake.frame({ method: 'turn/started', params: { threadId: 'thread-root', turn: { id: key } } });
    fake.frame({ method: 'item/agentMessage/delta', params: { threadId: 'thread-root', turnId: '[redacted]', itemId: 'm', delta: 'stale' } });
    await vi.waitFor(() => expect(raw.records().some(r => r.kind === 'frame' && (r.body as { type?: string }).type === 'item/agentMessage/delta')).toBe(true));
    expect(native).toHaveBeenCalledWith('turn/started', { threadId: 'thread-root', turn: { id: key } });
    expect(JSON.stringify(raw.records())).not.toContain('quoted');
  });

  it.each(['notification first', 'reply first'])('drops stale Codex turn/completed without settling the active turn (%s)', async ordering => {
    const fake = fakeServer();
    const identity = vi.fn();
    const { raw } = await startSession(fake, {}, { onNativeIdentity: identity });
    const activeId = ordering === 'reply first' ? 'turn-root' : 'turn-B';
    if (ordering === 'reply first') {
      expect((await raw.prompt('accepted input')).response.body.kind).toBe('accepted');
    } else {
      fake.frame({ method: 'turn/started', params: { threadId: 'thread-root', turn: { id: activeId } } });
      await vi.waitFor(() => expect(identity).toHaveBeenCalledWith('turn/started', { threadId: 'thread-root', turn: { id: activeId } }));
    }
    fake.frame({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { id: 'turn-A', status: 'completed' } } });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(identity).not.toHaveBeenCalledWith('turn/completed', expect.anything());
    if (ordering === 'reply first') {
      expect((await raw.prompt('another input')).response.body).toMatchObject({ kind: 'rejected', code: 'busy' });
    }
    fake.frame({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { id: activeId, status: 'completed' } } });
    await vi.waitFor(() => expect(identity).toHaveBeenCalledWith('turn/completed', { threadId: 'thread-root', turn: { id: activeId } }));
    await vi.waitFor(() => expect(raw.records().some(r => r.kind === 'frame' && (r.body as { type?: string }).type === 'turn/completed')).toBe(true));
  });

  it.each(['item/agentMessage/delta', 'item/commandExecution/outputDelta'])('redacts or withholds Codex streamed content for %s', async method => {
    const key = 'synthetic-secret-for-codex';
    const fake = fakeServer();
    const { raw } = await startSession(fake, {}, { env: { OPENAI_API_KEY: key } });
    for (const delta of [key.slice(0, 12), key.slice(12)]) {
      fake.frame({ method, params: { threadId: method === 'item/agentMessage/delta' ? 'child' : 'thread-root', itemId: 'm', delta } });
    }
    await vi.waitFor(() => {
      expect(raw.records()).toContainEqual(expect.objectContaining({
        kind: 'frame',
        body: expect.objectContaining({
          type: method,
          native: method === 'item/agentMessage/delta'
            ? expect.objectContaining({ delta: '[redacted]' })
            : { threadId: 'thread-root', itemId: 'm' },
        }),
      }));
    });
    expect(JSON.stringify(raw.records())).not.toContain(key.slice(0, 12));
    expect(JSON.stringify(raw.records())).not.toContain(key.slice(12));
  });

  it('flushes the buffered Codex draft suffix once on item/completed', async () => {
    const fake = fakeServer();
    const { raw } = await startSession(fake, {}, { env: { API_KEY: 'synthetic-secret-for-codex' } });
    fake.frame({ method: 'item/agentMessage/delta', params: { threadId: 'thread-root', itemId: 'm', delta: 'A synthetic' } });
    fake.frame({ method: 'item/completed', params: { threadId: 'thread-root', item: { id: 'm', type: 'agentMessage', text: 'A synthetic' } } });
    await vi.waitFor(() => {
      const text = raw.records().flatMap(record => record.kind === 'frame'
        ? record.body.events.flatMap(event => event.kind === 'text_delta' ? [event.text] : [])
        : []);
      expect(text).toEqual(['A ', 'synthetic']);
    });
  });

  it('rejects an invalid MCP server name before spawning without leaking the protected value', async () => {
    const key = 'fixture-"quoted"';
    const fake = fakeServer();
    const error = await startSession(fake, { mcpServers: [{ name: key, command: 'fake' }] }, { env: { API_KEY: key } }).catch(caught => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('its names match');
    expect((error as Error).message).not.toContain('quoted');
    expect(fake.spawnAppServer).not.toHaveBeenCalled();
  });

  it('passes launch arguments to the owned spawn without adding them to records', async () => {
    const fake = fakeServer();
    const launchArgs = ['-c', 'service_tier="fast"'];
    const { raw } = await startSession(fake, { launchArgs });
    expect(fake.spawnAppServer).toHaveBeenCalledWith(['app-server', ...launchArgs, '--listen', 'stdio://']);
    expect(JSON.stringify(raw.records())).not.toContain('service_tier="fast"');
  });

  it.each([
    { resume: undefined, serviceTier: 'priority', nativeTier: 'priority' },
    { resume: 'thread-root', serviceTier: 'priority', nativeTier: 'priority' },
    { resume: undefined, serviceTier: 'default', nativeTier: null },
    { resume: 'thread-root', serviceTier: 'default', nativeTier: null },
  ])('verifies service tier $serviceTier on open with resume=$resume and folds native updates', async ({ resume, serviceTier, nativeTier }) => {
    const fake = fakeServer({ serviceTier: nativeTier });
    const { raw } = await startSession(fake, { serviceTier, ...(resume === undefined ? {} : { resume }) });
    const method = resume === undefined ? 'thread/start' : 'thread/resume';
    expect(fake.writes.find(frame => frame.method === method)?.params).toMatchObject({ serviceTier });
    expect(raw.records()).toContainEqual(expect.objectContaining({
      kind: 'frame',
      body: expect.objectContaining({ type: method, events: expect.arrayContaining([{ kind: 'service_tier', serviceTier }]) }),
    }));
    fake.frame({ method: 'thread/settings/updated', params: { threadId: 'thread-root', threadSettings: { serviceTier: null } } });
    await vi.waitFor(() => {
      expect(raw.records().at(-1)).toMatchObject({ kind: 'frame', body: { events: [{ kind: 'service_tier', serviceTier: 'default' }] } });
    });
  });

  it.each([{ serviceTier: 'flex' }, {}])('kills the owned process if the requested tier is substituted or unreported: %j', async openReply => {
    const fake = fakeServer(openReply);
    await expect(startSession(fake, { serviceTier: 'priority' })).rejects.toThrow('although priority was requested');
    expect(fake.child.kill).toHaveBeenCalled();
    await fake.child.exited;
  });

  it('names an unconfirmed tier when the native open RPC fails and releases the process', async () => {
    const fake = fakeServer();
    const write = vi.mocked(fake.child.write).getMockImplementation()!;
    vi.mocked(fake.child.write).mockImplementation(line => {
      const frame = JSON.parse(line);
      if (frame.method === 'thread/start') {
        fake.frame({ id: frame.id, error: { code: -32602, message: 'unsupported tier' } });
      } else {
        write(line);
      }
    });
    await expect(startSession(fake, { serviceTier: 'priority' })).rejects.toThrow('serviceTier priority could not be confirmed');
    expect(fake.child.kill).toHaveBeenCalled();
    await fake.child.exited;
  });

  it('translates a refused effort on thread/start into UnsupportedOptionError', async () => {
    const fake = fakeServer({ reasoningEffort: 'low' });
    const error = await startSession(fake, { effort: 'high' }).catch(caught => caught);
    expect(error).toBeInstanceOf(UnsupportedOptionError);
    expect(error).toMatchObject({ name: 'UnsupportedOptionError', option: 'effort' });
    expect(fake.child.kill).toHaveBeenCalled();
  });

  it('keeps the model refusal when effort also mismatches', async () => {
    const fake = fakeServer({ model: 'model', reasoningEffort: 'low' });
    const transport = new CodexAppServerTransport();
    activeTransports.push(transport);
    const cwd = await makeWorkspace();
    const error = await transport.start(
      {
        cwd: cwd,
        redactor: sessionCredentialRedactor({ env: {} }),
        spawnAppServer: fake.spawnAppServer,
        failed: () => {},
      },
      { model: 'other', effort: 'high' },
      { own: () => {}, bind: () => {}, ready: () => {}, record: () => {}, exited: () => {} },
    ).catch(caught => caught);
    expect(error).toBeInstanceOf(ModelConfirmationError);
    expect(error).not.toBeInstanceOf(UnsupportedOptionError);
    expect(transport.startFailure(error, { exitedOnItsOwn: false })).toMatchObject({
      phase: 'start',
      retry: 'non-retryable',
      failure: { class: 'model_unavailable' },
      message: 'model_rejected',
    });
  });

  it.each([{ resume: undefined }, { resume: 'thread-root' }])('sends additionalDirectories as cwd-first runtimeWorkspaceRoots with resume=$resume', async ({ resume }) => {
    const cwd = await makeWorkspace();
    const roots = [path.resolve(cwd), path.resolve(cwd, 'lib'), path.resolve('/shared')];
    const fake = fakeServer({ runtimeWorkspaceRoots: roots });
    await startSession(fake, { additionalDirectories: ['lib', '/shared', 'lib'], ...(resume === undefined ? {} : { resume }) }, { cwd });
    const method = resume === undefined ? 'thread/start' : 'thread/resume';
    expect(fake.writes.find(frame => frame.method === method)?.params).toMatchObject({ cwd, runtimeWorkspaceRoots: roots });
  });

  it('refuses the open and releases the process when codex does not confirm additionalDirectories', async () => {
    const cwd = await makeWorkspace();
    const fake = fakeServer({ runtimeWorkspaceRoots: [path.resolve(cwd)] });
    await expect(startSession(fake, { additionalDirectories: ['lib'] }, { cwd })).rejects.toThrow('additionalDirectories');
    expect(fake.child.kill).toHaveBeenCalled();
    await fake.child.exited;
  });

  it('sends outputSchema on turn/start and refuses queue while a schema is set', async () => {
    const outputSchema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] };
    const fake = fakeServer();
    const { raw } = await startSession(fake, { outputSchema });
    expect((await raw.prompt('hello')).response.body.kind).toBe('accepted');
    expect(fake.writes.find(frame => frame.method === 'turn/start')?.params).toMatchObject({ outputSchema });
    expect((await raw.queue('later')).response.body).toMatchObject({
      kind: 'rejected', code: 'unsupported', reason: expect.stringContaining('outputSchema'),
    });
    expect(fake.writes.some(frame => frame.method === 'thread/queue/add')).toBe(false);
  });

  it('keeps child turn/completed separate from root turn controls', async () => {
    const fake = fakeServer();
    const { raw } = await startSession(fake);
    await raw.prompt('hello');
    fake.frame({ method: 'turn/completed', params: { threadId: 'child', turn: { status: 'completed' } } });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect((await raw.prompt('still busy')).response.body).toMatchObject({ kind: 'rejected', code: 'busy' });
    fake.frame({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { status: 'completed' } } });
    await vi.waitFor(async () => {
      const result = await raw.prompt('next');
      expect(result.response.body.kind).toBe('accepted');
    });
  });

  it('rejects a missing resume target with SessionNotFoundError', async () => {
    const fake = fakeServer();
    const write = vi.mocked(fake.child.write).getMockImplementation()!;
    vi.mocked(fake.child.write).mockImplementation(line => {
      const frame = JSON.parse(line);
      if (frame.method === 'thread/resume') {
        fake.frame({ id: frame.id, error: { code: -32600, message: 'no rollout found for thread id gone-thread' } });
      } else {
        write(line);
      }
    });
    const error = await startSession(fake, { resume: 'gone-thread' }).catch(caught => caught);
    expect(error).toBeInstanceOf(SessionNotFoundError);
    expect(error).toMatchObject({ name: 'SessionNotFoundError', sessionId: 'gone-thread' });
    expect(fake.child.kill).toHaveBeenCalled();
  });

  it.each([
    { message: 'session gone-thread is archived. Unarchive it first.', reason: 'archived' },
    { message: 'thread gone-thread already has an active writer', reason: 'in_use' },
  ])('rejects a kept but unopenable resume target with SessionUnavailableError: $reason', async ({ message, reason }) => {
    const fake = fakeServer();
    const write = vi.mocked(fake.child.write).getMockImplementation()!;
    vi.mocked(fake.child.write).mockImplementation(line => {
      const frame = JSON.parse(line);
      if (frame.method === 'thread/resume') fake.frame({ id: frame.id, error: { code: -32600, message } });
      else write(line);
    });
    const error = await startSession(fake, { resume: 'gone-thread' }).catch(caught => caught);
    expect(error).toBeInstanceOf(SessionUnavailableError);
    expect(error).not.toBeInstanceOf(SessionNotFoundError);
    expect(error).toMatchObject({ name: 'SessionUnavailableError', sessionId: 'gone-thread', reason });
    expect(fake.child.kill).toHaveBeenCalled();
  });

  it.each(['  ', 'a\0b'])('refuses a blank or NUL name before spawning: %j', async name => {
    const fake = fakeServer();
    await expect(startSession(fake, { name })).rejects.toBeInstanceOf(UnsupportedOptionError);
    expect(fake.spawnAppServer).not.toHaveBeenCalled();
  });

  it.each(['__proto__', '__lookupSetter__'])('refuses a reserved MCP server name before spawning: %j', async name => {
    const fake = fakeServer();
    await expect(startSession(fake, { mcpServers: [{ name, command: 'mcp-fake' }] })).rejects.toMatchObject({
      name: 'UnsupportedOptionError', option: 'mcpServers',
    });
    expect(fake.spawnAppServer).not.toHaveBeenCalled();
  });

  it('redacts credential-named env values from inbound frames, open RPC errors, and spawn errors', async () => {
    const secret = 'sk-test-credential-0123456789';
    const fake = fakeServer();
    const { raw } = await startSession(fake, {}, { env: { HOME: '/home', OPENAI_API_KEY: secret, NODE_ENV: 'production' } });
    fake.frame({ method: 'item/agentMessage/delta', params: { threadId: 'thread-root', delta: `echo ${secret} in production` } });
    await vi.waitFor(() => {
      expect(raw.records()).toContainEqual(expect.objectContaining({
        kind: 'frame',
        body: expect.objectContaining({ native: expect.objectContaining({ delta: 'echo [redacted] in production' }) }),
      }));
    });
    expect(JSON.stringify(raw.records())).not.toContain(secret);

    const openErrFake = fakeServer();
    const write = vi.mocked(openErrFake.child.write).getMockImplementation()!;
    vi.mocked(openErrFake.child.write).mockImplementation(line => {
      const frame = JSON.parse(line);
      if (frame.method === 'thread/start') openErrFake.frame({ id: frame.id, error: { code: -32602, message: `bad key ${secret}` } });
      else write(line);
    });
    const openError = await startSession(openErrFake, {}, { env: { OPENAI_API_KEY: secret } }).catch(caught => caught);
    expect(JSON.stringify(openError, Object.getOwnPropertyNames(openError))).not.toContain(secret);

    class SpawnFailure extends Error {}
    const spawnFailFake = fakeServer();
    spawnFailFake.spawnAppServer.mockImplementationOnce(() => { throw new SpawnFailure(`spawn saw ${secret}`); });
    const spawnError = await startSession(spawnFailFake, {}, { env: { OPENAI_API_KEY: secret } }).catch(caught => caught);
    expect(spawnError).toBeInstanceOf(SpawnFailure);
    expect((spawnError as Error).message).toBe('spawn saw [redacted]');
    expect(String((spawnError as Error).stack)).not.toContain(secret);
  });

  it('scrubs registered credentials and token shapes from JSON-RPC error keys, message, and nested data', async () => {
    const skMsg = 'sk-msg0123456789abcdef';
    const skData = 'sk-data0123456789abcd';
    const skKey = 'sk-key0123456789abcdef';
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig0123456789';
    const registered = 'synthetic-registered-1234';

    let promptAttempt = 0;
    const fake = fakeServer();
    const baseWrite = vi.mocked(fake.child.write).getMockImplementation()!;
    vi.mocked(fake.child.write).mockImplementation(line => {
      const frame = JSON.parse(line);
      if (frame.method === 'turn/start') {
        promptAttempt += 1;
        if (promptAttempt === 1) {
          fake.frame({
            id: frame.id,
            error: {
              code: -32602,
              message: `failed ${skMsg}`,
              data: { detail: skData, list: [jwt], inner: { [skKey]: 'secret-nested' } },
            },
          });
        } else {
          fake.frame({
            id: frame.id,
            error: {
              code: -32602,
              message: `top ${skMsg}`,
              [skKey]: 'top-secret',
            },
          });
        }
        return;
      }
      baseWrite(line);
    });

    const { raw } = await startSession(fake);
    const first = await raw.prompt('first');
    expect(first.response.body).toMatchObject({ kind: 'rejected', reason: 'failed [redacted]' });
    const second = await raw.prompt('second');
    expect(second.response.body).toMatchObject({ kind: 'rejected', reason: 'top [redacted]' });
    const serialized = JSON.stringify(raw.records());
    for (const leaked of [skMsg, skData, skKey, jwt, 'secret-nested', 'top-secret']) {
      expect(serialized).not.toContain(leaked);
    }

    const relayFake = fakeServer();
    const relayBaseWrite = vi.mocked(relayFake.child.write).getMockImplementation()!;
    vi.mocked(relayFake.child.write).mockImplementation(line => {
      const frame = JSON.parse(line);
      if (frame.method === 'config/read') {
        relayFake.frame({
          id: frame.id,
          error: {
            code: -32602,
            message: `cfg ${registered} ${skMsg}`,
            data: { detail: skData, nested: { [registered]: 'reg-secret' } },
          },
        });
        return;
      }
      relayBaseWrite(line);
    });
    const relayError = await startSession(
      relayFake,
      {},
      {
        env: { FIXTURE_TOKEN: registered },
        beforeOpen: async (request, params) => {
          await request('config/read', {});
          return params;
        },
      },
    ).catch(caught => caught);
    expect(relayError).toBeInstanceOf(Error);
    expect((relayError as Error).message).toBe('cfg [redacted] [redacted]');
    const causeText = JSON.stringify((relayError as Error).cause);
    for (const leaked of [registered, skMsg, skData, 'reg-secret']) {
      expect(causeText).not.toContain(leaked);
    }
  });

  it('answers every non-interactive server request with schema-specific refusals preserving numeric and string IDs', async () => {
    const fake = fakeServer();
    await startSession(fake);
    const methods = [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
      'item/tool/requestUserInput',
      'mcpServer/elicitation/request',
      'item/tool/call',
      'account/chatgptAuthTokens/refresh',
      'unknown/method',
    ];
    for (const [index, method] of methods.entries()) {
      fake.frame({ id: index % 2 ? `${index}` : index, method, params: {} });
    }
    const replies = fake.writes.filter(frame => frame.id !== undefined && frame.method === undefined);
    const unsupported = expect.objectContaining({ code: -32601 });
    expect(replies).toEqual([
      { id: 0, result: { decision: 'decline' } },
      { id: '1', result: { decision: 'decline' } },
      { id: 2, result: { permissions: {} } },
      { id: '3', error: unsupported },
      { id: 4, result: { action: 'decline' } },
      { id: '5', error: unsupported },
      { id: 6, error: unsupported },
      { id: '7', error: unsupported },
    ]);
  });

  it('kills the app-server and fails transport when a server request reply exceeds its write deadline', async () => {
    const fake = fakeServer();
    const failed = vi.fn();
    await startSession(fake, {}, { serverRequestTimeoutMs: 40, failed });
    fake.child.writeAcknowledged = () => new Promise(() => {});
    fake.frame({ id: 'late', method: 'item/commandExecution/requestApproval', params: {} });
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
    expect(failed.mock.calls[0]![0]).toMatchObject({ message: 'codex native reply write deadline exceeded' });
    expect(fake.child.kill).toHaveBeenCalled();
  });

  it('refuses empty prompt and steer input before any RPC is written', async () => {
    const fake = fakeServer();
    const { raw } = await startSession(fake);
    const before = fake.writes.length;
    expect((await raw.prompt('')).response.body).toEqual({ kind: 'rejected', code: 'unsupported', reason: 'empty input: give text or images' });
    await raw.prompt('hello');
    const steerAt = fake.writes.length;
    expect((await raw.steer!('')).response.body).toMatchObject({ kind: 'rejected', code: 'unsupported' });
    expect(fake.writes.length).toBe(steerAt);
    expect(fake.writes.slice(before).filter(frame => frame.method === 'turn/start')).toHaveLength(1);
  });

  it('reports an accepted steer as dropped when its turn is interrupted before codex echoes it', async () => {
    const echoedId = '11111111-1111-4111-8111-111111111111';
    const droppedId = '22222222-2222-4222-8222-222222222222';
    const fake = fakeServer();
    const { raw } = await startSession(fake);
    await raw.prompt('long turn');
    fake.frame({ method: 'turn/started', params: { threadId: 'thread-root', turn: { id: 'turn-root' } } });
    await vi.waitFor(async () => {
      expect((await raw.steer!('more', { inputId: echoedId })).response.body.kind).toBe('accepted');
    });
    expect((await raw.steer!('lost', { inputId: droppedId })).response.body.kind).toBe('accepted');
    fake.frame({ method: 'item/started', params: { threadId: 'thread-root', turnId: 'turn-root', item: { type: 'userMessage', clientId: echoedId } } });
    fake.frame({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { id: 'turn-root', status: 'interrupted' } } });
    await vi.waitFor(() => {
      const events = raw.records().flatMap(record => record.kind === 'frame' ? record.body.events : []);
      expect(events.filter(event => event.kind === 'input_dropped')).toEqual([{ kind: 'input_dropped', inputId: droppedId, reason: 'turn_interrupted' }]);
    });
  });

  it('close joins a pending pipe acquisition, disposes the late endpoint, and never spawns a child', async () => {
    const cwd = await makeWorkspace();
    const fake = fakeServer();
    const own = vi.fn();
    const endpointDispose = vi.fn(async () => {});
    const pipeRequested = Promise.withResolvers<void>();
    const pipeDeferred = Promise.withResolvers<Awaited<ReturnType<typeof npmAcpTransport.openCommandPipe>>>();
    let capturedAccept: Parameters<typeof npmAcpTransport.openCommandPipe>[0] | undefined;

    vi.spyOn(npmAcpTransport, 'openCommandPipe').mockImplementation((accept) => {
      capturedAccept = accept;
      pipeRequested.resolve();
      return pipeDeferred.promise;
    });

    const transport = new CodexAppServerTransport();
    activeTransports.push(transport);
    const startError = transport.start(
      {
        cwd,
        redactor: sessionCredentialRedactor({ env: {} }),
        spawnAppServer: fake.spawnAppServer,
        failed: () => {},
      },
      {},
      {
        own,
        bind: () => {},
        ready: () => {},
        record: () => {},
        exited: () => {},
      },
    ).then(() => undefined, caught => caught);

    await Promise.race([
      pipeRequested.promise,
      startError.then(error => { throw error ?? new Error('transport.start resolved unexpectedly'); }),
    ]);

    let disposeSettled = false;
    const disposePromise = transport.dispose().then(() => { disposeSettled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(disposeSettled).toBe(false);

    const lateSocket = { destroy: vi.fn() } as unknown as Socket;
    expect(capturedAccept?.(lateSocket, ['app-server', '--listen', 'stdio://'])).toBeUndefined();
    expect(lateSocket.destroy).toHaveBeenCalledTimes(1);
    expect(fake.spawnAppServer).not.toHaveBeenCalled();
    expect(own).not.toHaveBeenCalled();

    pipeDeferred.resolve({
      pipe: path.join(cwd, 'late-pipe.sock'),
      nonce: '00000000-0000-4000-8000-000000000001',
      dispose: endpointDispose,
    });

    await disposePromise;
    expect(disposeSettled).toBe(true);
    const thrown = await startError;
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('codex relay disposed during open');
    expect(endpointDispose).toHaveBeenCalledTimes(1);
    expect(fake.spawnAppServer).not.toHaveBeenCalled();
    expect(own).not.toHaveBeenCalled();
  });

  it.each(['inputTokens', 'cacheWriteInputTokens'])('preserves Codex counters through the relay when a credential coincides with %s', async key => {
    const fake = fakeServer();
    const projection = new CodexProjection('/workspace', 'thread-root');
    const stream = {};
    const out: Array<AgentEvent | MessageDraftDelta> = [];
    await startSession(fake, {}, {
      env: { API_KEY: key },
      onRecord: record => projection.consume(stream, record, event => out.push(event)),
    });
    fake.frame({ method: 'turn/started', params: { threadId: 'thread-root', turn: { id: 't' } } });
    fake.frame({
      method: 'thread/tokenUsage/updated',
      params: {
        threadId: 'thread-root',
        tokenUsage: {
          total: { inputTokens: 7, outputTokens: 4, cacheWriteInputTokens: 2 },
          last: { totalTokens: 11, cacheWriteInputTokens: 2 },
        },
      },
    });
    fake.frame({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { id: 't', status: 'completed' } } });
    await vi.waitFor(() => {
      expect(out).toEqual([expect.objectContaining({ type: 'usage', inputTokens: 7, outputTokens: 4, contextTokens: 11 }), { type: 'turn_end' }]);
    });
  });

  it('ends a Codex turn through the relay when a credential-bearing key withholds the native turn object', async () => {
    const key = 'synthetic-opaque-extension';
    const fake = fakeServer();
    const projection = new CodexProjection('/workspace', 'thread-root');
    const stream = {};
    const out: Array<AgentEvent | MessageDraftDelta> = [];
    const { records } = await startSession(fake, {}, {
      env: { API_KEY: key },
      onRecord: record => projection.consume(stream, record, event => out.push(event)),
    });
    fake.frame({ method: 'turn/completed', params: { threadId: 'thread-root', turn: { id: 't', status: 'completed', [key]: 'value' } } });
    await vi.waitFor(() => expect(out).toEqual([{ type: 'turn_end' }]));
    const frame = records.find(r => r.kind === 'frame' && (r.body as { type?: string }).type === 'turn/completed');
    expect(frame).toBeDefined();
    expect((frame!.body as { native: unknown }).native).toEqual({ threadId: 'thread-root', turn: { status: 'completed' } });
    expect(JSON.stringify(frame)).not.toContain(key);
  });

  it('redacts id and type values inside Codex MCP arguments and structured results through the relay', async () => {
    const key = 'synthetic-codex-mcp-credential';
    const fake = fakeServer();
    const projection = new CodexProjection('/workspace', 'thread-root');
    const stream = {};
    const output: Array<AgentEvent | MessageDraftDelta> = [];
    const item = { id: 'tool-call', type: 'mcpToolCall', server: 'host', tool: 'lookup' };
    const payload = { id: key, type: key, nested: [{ id: key, type: key }], keep: true };
    const expected = { id: '[redacted]', type: '[redacted]', nested: [{ id: '[redacted]', type: '[redacted]' }], keep: true };
    const { raw, records } = await startSession(fake, {}, {
      env: { API_KEY: key },
      onRecord: record => projection.consume(stream, record, event => output.push(event)),
    });
    fake.frame({ method: 'item/started', params: { threadId: 'thread-root', item: { ...item, arguments: payload } } });
    fake.frame({ method: 'item/completed', params: { threadId: 'thread-root', item: { ...item, result: { structuredContent: payload }, status: 'completed' } } });
    await vi.waitFor(() => expect(output).toHaveLength(2));
    expect(JSON.stringify(raw.records())).not.toContain(key);
    const itemFrames = records.filter(
      r => r.kind === 'frame' && ((r.body as { type?: string }).type === 'item/started' || (r.body as { type?: string }).type === 'item/completed'),
    );
    expect(itemFrames).toMatchObject([
      { body: { native: { item: { ...item, arguments: expected } } } },
      { body: { native: { item: { ...item, result: { structuredContent: expected } } } } },
    ]);
    expect(output).toMatchObject([
      { type: 'tool_use', toolCallId: 'tool-call', mcp: { server: 'host', tool: 'lookup' }, input: expected },
      { type: 'tool_result', toolCallId: 'tool-call', mcp: { server: 'host', tool: 'lookup' }, isError: false, output: { content: [], structuredContent: expected } },
    ]);
  });

  it('redacts session credentials inside turn/plan/updated step and explanation text through the relay (#2763)', async () => {
    const secret = 'sk-plan-secret-0123456789';
    const fake = fakeServer();
    const projection = new CodexProjection('/workspace', 'thread-root');
    const stream = {};
    const out: Array<AgentEvent | MessageDraftDelta> = [];
    const { raw, records } = await startSession(fake, {}, {
      env: { OPENAI_API_KEY: secret },
      onRecord: record => projection.consume(stream, record, event => out.push(event)),
    });
    fake.frame({
      method: 'turn/plan/updated',
      params: {
        threadId: 'thread-root',
        turnId: 'turn-1',
        explanation: `Using ${secret}`,
        plan: [{ step: `Call endpoint with ${secret}`, status: 'inProgress' }],
      },
    });
    await vi.waitFor(() => expect(out).toHaveLength(2));
    const frame = records.find(r => r.kind === 'frame' && (r.body as { type?: string }).type === 'turn/plan/updated');
    expect(frame).toBeDefined();
    expect(JSON.stringify(raw.records())).not.toContain(secret);
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(out).toEqual([
      {
        type: 'tool_use',
        tool: 'update_plan',
        toolCallId: `codex:update_plan:${frame!.seq}`,
        input: {
          explanation: 'Using [redacted]',
          plan: [{ step: 'Call endpoint with [redacted]', status: 'in_progress' }],
        },
      },
      { type: 'tool_result', tool: 'update_plan', toolCallId: `codex:update_plan:${frame!.seq}`, isError: false, output: { status: 'completed' } },
    ]);
  });
});
