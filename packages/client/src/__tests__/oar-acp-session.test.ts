import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { expectProcessNotLive } from './support/process-liveness';
import { acpSession } from '../../vendor/oar/shared/acp/session';
import type { AcpSessionProfile } from '../../vendor/oar/shared/acp/profile';
import type { AdapterSession, RawEvent, RequestRecord } from '../../vendor/oar/contracts/session';
import { grokFailureOutcome } from '../../vendor/oar/runtimes/grok/failure';
import { runWithByokOarHost, type ByokOarHost } from '../../vendor/oar/shared/byok-host';
import { spawnOwnedLineProcess } from '../runtime/owned-line-process';
import { createOwnedTerminalSpawn, spawnOwnedTerminalProcess } from '../runtime/owned-terminal-process';
import { __hostExitBackstopForTests } from '../adapters/process-tree';
import { createAcpTurns } from '../../vendor/oar/shared/acp/turns';
import { createUsageUpdateGate } from '../../vendor/oar/shared/acp/profile';
import type { AcpProcess } from '../../vendor/oar/shared/acp/process';
import { createSessionKernel } from '../../vendor/oar/shared/session-kernel';
import { recordRetention } from '../../vendor/oar/shared/record-retention';
import { antigravityAcpProfile } from '../../vendor/oar/runtimes/antigravity/session';

type AcpSessionHooks = Pick<ByokOarHost, 'onRecord' | 'onReady' | 'onAcpPermission' | 'startupSignal' | 'explicitCredentials'>;

const FAKE = path.join(import.meta.dirname, 'fixtures/fake-acp-agent.mjs');
// A runtime-neutral profile: the shared stack under test, not a vendor's.
const profile: AcpSessionProfile = {
  args: ['agent', 'stdio'],
  capabilities: { queue: { durable: false }, attribution: 'nested' },
  terminalShellCommand: true,
  selectAuthMethod: () => 'cached_token',
};
const start = acpSession(profile);
const live: AdapterSession[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const session of live.splice(0)) await session.dispose().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'byok-acp-'));
  dirs.push(dir);
  return { dir, log: path.join(dir, 'agent.log') };
}
function facts(log: string): Array<Record<string, any>> {
  return readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
}
async function open(env: Record<string, string>, cwd: string, hooks: AcpSessionHooks = {}, spawnTerminal = spawnOwnedTerminalProcess) {
  const session = await runWithByokOarHost({ spawnLineProcess: spawnOwnedLineProcess, spawnTerminal, ...hooks }, () => start(
    { kind: 'available', via: 'executable', command: FAKE }, { cwd, env },
  ));
  live.push(session);
  return session;
}
async function turn(session: AdapterSession, records: RawEvent[], input: string): Promise<void> {
  const ended = new Promise<void>(resolve => session.rawEvents(record => {
    if (record.kind === 'frame' && record.body.events.some(event => event.kind === 'turn_ended')) resolve();
  }));
  expect((await session.prompt(input)).response.body.kind).toBe('accepted');
  await ended;
  expect(records.length).toBeGreaterThan(0);
}

describe('vendored OAR ACP session over SDK-owned processes', () => {
  it('derives Antigravity launch arguments only from the explicit environment', () => {
    vi.stubEnv('GEMINI_HOME', '/ambient-gemini');
    const launchArgs = antigravityAcpProfile.args;
    if (typeof launchArgs !== 'function') throw new Error('expected an environment-dependent launch profile');
    expect(launchArgs({ cwd: '/fixture', env: {} })).not.toContain('--gemini-dir');
    expect(launchArgs({ cwd: '/fixture', env: { GEMINI_HOME: '/owned-gemini' } }).slice(-2))
      .toEqual(['--gemini-dir', '/owned-gemini']);
  });
  it.each([true, false])('enforces opened image support and records paths only (images=%s)', async imagesSupported => {
    const { dir, log } = workspace();
    const pathToImage = path.join(dir, 'fixture.png');
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
    writeFileSync(pathToImage, Buffer.from(base64, 'base64'));
    const session = await open({ PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log, FAKE_ACP_IMAGES: imagesSupported ? '1' : '0', FAKE_ACP_ECHO_IMAGE: '1' }, dir);
    expect(session.capabilities.images).toBe(imagesSupported);
    const delivered = await session.prompt('image test', { images: [{ path: pathToImage, mediaType: 'image/png' }] });
    if (!imagesSupported) {
      expect(delivered.response.body).toMatchObject({ kind: 'rejected', code: 'unsupported' });
      expect(facts(log).some(fact => fact.kind === 'prompt')).toBe(false);
      return;
    }
    expect(delivered.response.body.kind).toBe('accepted');
    await vi.waitFor(() => expect(JSON.stringify(session.records())).toContain('[redacted]'));
    expect(facts(log).find(fact => fact.kind === 'images')?.images).toEqual([expect.objectContaining({ data: base64, mimeType: 'image/png' })]);
    const records = JSON.stringify(session.records());
    expect(records).toContain(pathToImage);
    expect(records).not.toContain(base64);
  });
  it.each(['spawn', 'dispatch'].flatMap(wait => ['settlement', 'interrupt'].map(transition => ({ wait, transition }))))('rejects a steer waiting on $wait after $transition', async ({ wait, transition }) => {
    const gate = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<{ stopReason: string }>();
    let waiting = false;
    let spawnReads = 0;
    const request = vi.fn(() => reply.promise);
    const runtime = {
      get spawned() {
        if (!waiting) return Promise.resolve();
        const read = ++spawnReads;
        return wait === 'dispatch' && read === 1 ? Promise.resolve() : gate.promise;
      }, closed: false, exitCode: null,
      connection: { agent: { request, notify: vi.fn(async () => {}) } },
      observeDescendants: () => {},
    } as unknown as AcpProcess;
    const kernel = createSessionKernel('race');
    const turns = createAcpTurns({ kernel, runtime, profile: antigravityAcpProfile,
      usageGate: createUsageUpdateGate(), capabilities: { images: false }, protectImage: vi.fn(), promptUsage: () => null });
    expect(turns.begin(null, 'first').kind).toBe('accepted');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    const state = turns.active()!;
    waiting = true;
    const steer = turns.steer(state, 'second', undefined, {});
    await vi.waitFor(() => expect(spawnReads).toBe(wait === 'dispatch' ? 2 : 1));
    if (transition === 'interrupt') await turns.abort(state);
    else {
      reply.resolve({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(turns.active()).toBeNull());
    }
    gate.resolve();
    expect(await steer).toEqual({ kind: 'rejected', code: 'no_active_turn', reason: 'not_steerable: no active turn' });
    if (transition === 'interrupt') reply.resolve({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(turns.active()).toBeNull());
    expect(request).toHaveBeenCalledTimes(1);
    expect(kernel.records().flatMap(record => record.kind === 'frame' ? record.body.events : []).filter(event => event.kind === 'turn_ended')).toHaveLength(1);
  });
  function cancelHarness(notify: ReturnType<typeof vi.fn>, abortTimeoutMs = 60_000) {
    const reply = Promise.withResolvers<{ stopReason: string }>();
    const runtime = {
      spawned: Promise.resolve(), closed: false, exitCode: null,
      connection: { agent: { request: vi.fn(() => reply.promise), notify } },
      observeDescendants: () => {}, kill: vi.fn(),
    } as unknown as AcpProcess;
    const kernel = createSessionKernel('cancel-write');
    const usageGate = createUsageUpdateGate();
    const settle = vi.spyOn(usageGate, 'settleAfterPrompt');
    const turns = createAcpTurns({ kernel, runtime, profile: { ...antigravityAcpProfile, abortTimeoutMs },
      usageGate, capabilities: { images: false }, protectImage: vi.fn(), promptUsage: () => null });
    expect(turns.begin(null, 'first').kind).toBe('accepted');
    const state = turns.active()!;
    const ended = async () => {
      await vi.waitFor(() => expect(turns.active()).toBeNull());
      const event = kernel.records().flatMap(record => record.kind === 'frame' ? record.body.events : []).find(e => e.kind === 'turn_ended');
      return event?.kind === 'turn_ended' ? event.outcome.kind : undefined;
    };
    // Handshake: the answer is decoded, and promptAcp's one event-loop turn (and the failure branch's) has run,
    // so the prompt's end is parked on the pending cancel write.
    const atWriteWait = async () => {
      await vi.waitFor(() => expect(state.answered.size).toBe(1));
      await new Promise(resolve => setImmediate(resolve));
      expect(turns.active()).toBe(state);
      expect(settle).not.toHaveBeenCalled();
    };
    return { reply, runtime, turns, state, ended, atWriteWait };
  }
  const writeRejected = { kind: 'rejected', code: 'error', reason: 'cancel write failed' };
  it('leaves the turn as it was when the cancel write rejects (#1957)', async () => {
    const write = Promise.withResolvers<void>();
    const notify = vi.fn().mockReturnValueOnce(write.promise).mockResolvedValue(undefined);
    const { reply, turns, state, ended } = cancelHarness(notify);
    const first = turns.abort(state);
    const during = turns.abort(state);
    write.reject(new Error('cancel write failed'));
    expect([await first, await during]).toEqual([writeRejected, writeRejected]);
    expect(state.abortRequested).toBe(false);
    reply.reject(new Error('unrelated prompt error'));
    expect(await ended()).toBe('failed');
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it('publishes a prompt failure that precedes a failing cancel write as that failure (#1957)', async () => {
    const write = Promise.withResolvers<void>();
    const { reply, turns, state, ended, atWriteWait } = cancelHarness(vi.fn(() => write.promise));
    const abort = turns.abort(state);
    reply.reject(new Error('unrelated prompt error'));
    await atWriteWait();
    write.reject(new Error('cancel write failed'));
    expect(await abort).toEqual(writeRejected);
    expect(await ended()).toBe('failed');
  });
  it('ends a prompt that answers during the cancel write with its answer, and the fallback stops nothing (#1957)', async () => {
    const write = Promise.withResolvers<void>();
    const { reply, runtime, turns, state, ended, atWriteWait } = cancelHarness(vi.fn(() => write.promise));
    const abort = turns.abort(state);
    reply.resolve({ stopReason: 'end_turn' });
    await atWriteWait();
    write.resolve();
    expect(await abort).toEqual({ kind: 'accepted' });
    expect(await ended()).toBe('completed');
    expect(state.fallback).toBeNull();
    expect(runtime.kill).not.toHaveBeenCalled();
  });
  it('counts a cancel write that never settles as failed at the abort bound and writes no second one (#1957)', async () => {
    const notify = vi.fn(() => new Promise<void>(() => {}));
    const { reply, turns, state, ended } = cancelHarness(notify, 50);
    const timedOut = { kind: 'rejected', code: 'error', reason: 'session/cancel write did not complete within 50 ms' };
    expect(await turns.abort(state)).toEqual(timedOut);
    expect(state.abortRequested).toBe(false);
    expect((await turns.abort(state)).kind).toBe('rejected');
    expect(notify).toHaveBeenCalledTimes(1);
    reply.reject(new Error('unrelated prompt error'));
    expect(await ended()).toBe('failed');
  });
  it('ends a prompt that answered first with its answer when the cancel write never settles (#1957)', async () => {
    // A bound the handshake's poll fits inside: the prompt end must be seen parked before the bound fails the write.
    const { reply, turns, state, ended, atWriteWait } = cancelHarness(vi.fn(() => new Promise<void>(() => {})), 1_000);
    const abort = turns.abort(state);
    reply.resolve({ stopReason: 'end_turn' });
    await atWriteWait();
    expect((await abort).kind).toBe('rejected');
    expect(await ended()).toBe('completed');
  });
  it('retries a cancel whose first write rejected (#1957)', async () => {
    const notify = vi.fn().mockRejectedValueOnce(new Error('cancel write failed')).mockResolvedValue(undefined);
    const { turns, state } = cancelHarness(notify);
    expect(await turns.abort(state)).toEqual(writeRejected);
    expect(await turns.abort(state)).toEqual({ kind: 'accepted' });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(state.fallback).not.toBeNull();
    clearTimeout(state.fallback!);
  });
  it('sends no cancel once the prompt answer is decoded, and answers after the turn closes with its real outcome (#1942)', async () => {
    const reply = Promise.withResolvers<{ stopReason: string }>();
    const notify = vi.fn(async () => {});
    const runtime = {
      spawned: Promise.resolve(), closed: false, exitCode: null,
      connection: { agent: { request: vi.fn(() => reply.promise), notify } },
      observeDescendants: () => {}, kill: vi.fn(),
    } as unknown as AcpProcess;
    const kernel = createSessionKernel('answered');
    const turns = createAcpTurns({ kernel, runtime, profile: antigravityAcpProfile,
      usageGate: createUsageUpdateGate(), capabilities: { images: false }, protectImage: vi.fn(), promptUsage: () => null });
    expect(turns.begin(null, 'first').kind).toBe('accepted');
    const state = turns.active()!;
    await vi.waitFor(() => expect(state.pending.size).toBe(1));
    reply.resolve({ stopReason: 'end_turn' });
    // The answer is decoded; promptAcp still waits one event-loop turn before the turn closes.
    while (state.answered.size === 0) await Promise.resolve();
    expect(turns.active()).toBe(state);
    expect(await turns.abort(state)).toEqual({ kind: 'rejected', code: 'no_active_turn', reason: 'turn ended before cancellation was sent' });
    expect(turns.active()).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    expect(state.abortRequested).toBe(false);
    const ended = kernel.records().flatMap(record => record.kind === 'frame' ? record.body.events : []).find(event => event.kind === 'turn_ended');
    expect(ended).toEqual({ kind: 'turn_ended', outcome: { kind: 'completed' } });
  });
  it('passes exactly the explicit env to the agent and to hosted terminals', async () => {
    vi.stubEnv('BYOK_ACP_AMBIENT_SECRET', 'must not inherit');
    const { dir, log } = workspace();
    const records: RawEvent[] = [];
    const env = { PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log };
    const session = await open(env, dir, { onRecord: record => records.push(record) });
    await turn(session, records, 'terminal');
    const [started] = facts(log).filter(fact => fact.kind === 'start');
    // Node's macOS spawn adds this platform baseline independently of the caller env.
    delete started!.env.__CF_USER_TEXT_ENCODING;
    expect(started!.env).toEqual(env);
    expect(started!.argv).toEqual(['agent', 'stdio']);
    const done = facts(log).find(fact => fact.kind === 'terminal-done');
    // The request's env entry overlays the session env inside the terminal.
    expect(done?.output.output).toBe('terminal-ok');
    expect(done?.exit.exitCode).toBe(0);
  });

  it('filters provider credentials and malformed names after the terminal env overlay', async () => {
    const { dir, log } = workspace();
    const records: RawEvent[] = [];
    const session = await open({ PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log,
      FAKE_TERMINAL_MARK: 'session', CURSOR_API_KEY: 'session-key' }, dir, { onRecord: record => records.push(record) });
    await turn(session, records, 'terminal-env');
    expect(JSON.parse(facts(log).find(fact => fact.kind === 'terminal-env')?.output)).toEqual(['peer', null, null, null, null]);
  });

  it('redacts terminal/create env values before pre-bind queueing and live recording while passing real env to the child (#2571)', async () => {
    const { dir, log } = workspace();
    const prebindOut = path.join(dir, 'prebind-env.txt');
    const liveOut = path.join(dir, 'live-env.txt');
    const records: RawEvent[] = [];
    const session = await open({
      PATH: process.env.PATH ?? '',
      FAKE_ACP_LOG: log,
      FAKE_ACP_PREBIND_TERMINAL_OUT: prebindOut,
      FAKE_ACP_LIVE_TERMINAL_OUT: liveOut,
    }, dir, { onRecord: record => records.push(record) });
    await turn(session, records, 'terminal-canary');

    const observedFacts = facts(log);
    expect(observedFacts.find(fact => fact.kind === 'initialize')?.params.clientCapabilities.terminal).toBe(true);
    const prebind = observedFacts.find(fact => fact.kind === 'prebind-terminal')!;
    const postOpen = observedFacts.find(fact => fact.kind === 'live-terminal')!;
    expect(readFileSync(prebindOut, 'utf8')).toBe('harmless-prebind-canary');
    expect(readFileSync(liveOut, 'utf8')).toBe('harmless-live-canary');
    expect(prebind.exit.exitCode).toBe(0);
    expect(postOpen.exit.exitCode).toBe(0);

    for (const stream of [records, session.records()]) {
      const serialized = JSON.stringify(stream);
      expect(serialized).not.toContain('harmless-prebind-canary');
      expect(serialized).not.toContain('harmless-live-canary');
      const sessionNewFrame = stream.find(record => record.kind === 'frame' && record.body.type === 'session/new')!;
      const creates = stream.filter((record): record is RequestRecord =>
        record.kind === 'request' && record.body.kind === 'native' && record.body.type === 'terminal/create');
      expect(creates.map(record => record.id)).toEqual([prebind.requestId, postOpen.requestId]);
      expect(creates[0]!.seq).toBeLessThan(sessionNewFrame.seq);
      expect(creates[1]!.seq).toBeGreaterThan(sessionNewFrame.seq);
      for (const [index, [fact, outFile]] of ([[prebind, prebindOut], [postOpen, liveOut]] as const).entries()) {
        const request = creates[index]!;
        expect(request.body).toMatchObject({
          kind: 'native',
          type: 'terminal/create',
          native: {
            command: process.execPath,
            args: [expect.any(String), expect.any(String), outFile],
            cwd: realpathSync(dir),
            env: [{ name: 'CANARY_ENV', value: '[redacted]' }],
          },
        });
        const response = stream.find(record => record.kind === 'response' && record.requestId === request.id);
        expect(response?.body).toEqual({ kind: 'answered', native: { terminalId: fact.created.terminalId } });
      }
    }
  });

  it('answers every permission request cancelled and records the request and answer', async () => {
    const { dir, log } = workspace();
    const records: RawEvent[] = [];
    const session = await open({ PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log }, dir, { onRecord: record => records.push(record) });
    await turn(session, records, 'permission');
    expect(facts(log).find(fact => fact.kind === 'permission')?.reply).toEqual({ outcome: { outcome: 'cancelled' } });
    const request = records.find((record): record is RequestRecord => record.kind === 'request' && record.body.kind === 'native' && record.body.type === 'session/request_permission');
    expect(request).toBeDefined();
    expect(records.some(record => record.kind === 'response' && record.requestId === request!.id && record.body.kind === 'answered')).toBe(true);
  });

  it('disposes a session whose cancel write never settles (#1957)', async () => {
    const { dir, log } = workspace();
    const stalling: typeof spawnOwnedLineProcess = (...args) => {
      const child = spawnOwnedLineProcess(...args);
      const write = child.writeAcknowledged.bind(child);
      child.writeAcknowledged = text => text.includes('"session/cancel"') ? new Promise<void>(() => {}) : write(text);
      return child;
    };
    const session = await runWithByokOarHost({ spawnLineProcess: stalling, spawnTerminal: spawnOwnedTerminalProcess }, () => start(
      { kind: 'available', via: 'executable', command: FAKE }, { cwd: dir, env: { PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log } },
    ));
    live.push(session);
    expect((await session.prompt('hold')).response.body.kind).toBe('accepted');
    await vi.waitFor(() => expect(facts(log).some(fact => fact.kind === 'prompt')).toBe(true));
    await session.dispose();
    expect(facts(log).some(fact => fact.kind === 'cancel')).toBe(false);
  });
  it('elides the native payload of an old runtime request and its reply past the retention limit (#1932)', async () => {
    const { dir, log } = workspace();
    const records: RawEvent[] = [];
    const session = await runWithByokOarHost({
      spawnLineProcess: spawnOwnedLineProcess, spawnTerminal: spawnOwnedTerminalProcess, onRecord: record => records.push(record),
    }, () => start({ kind: 'available', via: 'executable', command: FAKE },
      { cwd: dir, env: { PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log }, retainedBytes: 1 }));
    live.push(session);
    await turn(session, records, 'permission');
    const live_ = records.find((record): record is RequestRecord => record.kind === 'request' && record.body.kind === 'native' && record.body.type === 'session/request_permission')!;
    expect(live_.body).toMatchObject({ native: expect.anything() });
    const retained = session.records();
    const request = retained.find(record => record.kind === 'request' && record.id === live_.id)!;
    const reply = retained.find(record => record.kind === 'response' && record.requestId === live_.id)!;
    expect(request.body).toMatchObject({ kind: 'native', native: null, elided: true });
    expect(reply.body).toMatchObject({ kind: 'answered', native: null, elided: true });
  });
  // Native payloads of 100 B (`"…"` is 98 characters plus quotes) against a 150 B limit.
  const reply = (seq: number) => ({ kind: 'response', seq, requestId: `r${seq}`, body: { kind: 'answered', native: 'x'.repeat(98) } }) as unknown as RawEvent;
  const retain = (log: RawEvent[]) => { recordRetention(150)(log, log.length); return log.map(record => (record.body as { elided?: true }).elided === true); };
  it('elides consecutive large replies in a log with no frame (#1932)', () => {
    expect(retain([reply(0), reply(1), reply(2)])).toEqual([true, true, false]);
  });
  it('elides consecutive large replies after the last frame and keeps that frame (#1932)', () => {
    const frame = { kind: 'frame', seq: 0, body: { type: 'x', native: {}, events: [] } } as unknown as RawEvent;
    expect(retain([frame, reply(1), reply(2), reply(3)])).toEqual([false, true, true, false]);
  });
  it('bounds retained text and reasoning on their own limit and keeps native and tool payloads whole (#2056)', () => {
    const frame = (seq: number, events: unknown[], native: unknown = {}) => ({ kind: 'frame', seq, body: { type: 'x', native, events } }) as unknown as RawEvent;
    const tool = frame(0, [{ kind: 'tool_call_started', callId: 'c', tool: 'bash', input: 'ls' }], { id: 'tool' });
    const text = (seq: number) => frame(seq, [{ kind: 'reasoning', content: { kind: 'text', text: 'r'.repeat(50) } }, { kind: 'text_delta', text: 't'.repeat(100) }]);
    const last = frame(11, [{ kind: 'tool_call_ended', callId: 'c', content: 'out' }, { kind: 'text_delta', text: 't'.repeat(100) }], { id: 'last' });
    const log = [tool, ...Array.from({ length: 10 }, (_, index) => text(index + 1)), last];
    recordRetention(1024, 300)(log, log.length);
    const kept = log.flatMap(record => record.kind === 'frame' ? record.body.events : [])
      .reduce((bytes, event) => bytes + (event.kind === 'text_delta' ? event.text.length : event.kind === 'reasoning' && event.content.kind === 'text' ? event.content.text.length : 0), 0);
    expect(kept).toBeLessThanOrEqual(300);
    expect(log[0]).toBe(tool);
    expect(log[11]).toBe(last);
    expect(log[1]!.body).toEqual({ type: 'x', native: {}, elided: true, events: [{ kind: 'reasoning', content: { kind: 'text', text: '' } }, { kind: 'text_delta', text: '' }] });
  });
  it('reaps a hosted terminal tree when the session is disposed mid-turn', async () => {
    const { dir, log } = workspace();
    const records: RawEvent[] = [];
    const children: number[] = [];
    const spawnTerminal = createOwnedTerminalSpawn({
      spawnFn: (command, args, options) => {
        const child = spawn(command, [...args], options);
        if (child.pid !== undefined) children.push(child.pid);
        return child;
      },
    });
    const session = await open({ PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log }, dir, { onRecord: record => records.push(record) }, spawnTerminal);
    expect((await session.prompt('terminal-hang')).response.body.kind).toBe('accepted');
    await vi.waitFor(() => expect(facts(log).some(fact => fact.kind === 'terminal')).toBe(true));
    expect(children).toHaveLength(1);
    expect(__hostExitBackstopForTests.registeredPids()).toContain(children[0]);
    await session.dispose();
    expect(__hostExitBackstopForTests.registeredPids()).not.toContain(children[0]);
    if (process.platform !== 'win32') expect(() => process.kill(-children[0]!, 0)).toThrow();
  });

  it('reports a failed terminal reap and reaps the tree on the next dispose', async () => {
    const { dir, log } = workspace();
    const children: number[] = [];
    let failOnce = true;
    const owned = createOwnedTerminalSpawn({
      spawnFn: (command, args, options) => {
        const child = spawn(command, [...args], options);
        if (child.pid !== undefined) children.push(child.pid);
        return child;
      },
    });
    const spawnTerminal: typeof spawnOwnedTerminalProcess = (command, args, options) => {
      const terminal = owned(command, args, options);
      return {
        ...terminal,
        dispose: () => {
          if (!failOnce) return terminal.dispose();
          failOnce = false;
          return Promise.reject(new Error('terminal tree did not quiesce'));
        },
      };
    };
    const session = await open({ PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log }, dir, {}, spawnTerminal);
    expect((await session.prompt('terminal-hang')).response.body.kind).toBe('accepted');
    await vi.waitFor(() => expect(facts(log).some(fact => fact.kind === 'terminal')).toBe(true));
    await expect(session.dispose()).rejects.toThrow('terminal tree did not quiesce');
    expect(__hostExitBackstopForTests.registeredPids()).toContain(children[0]);
    await session.dispose();
    expect(__hostExitBackstopForTests.registeredPids()).not.toContain(children[0]);
    if (process.platform !== 'win32') expect(() => process.kill(-children[0]!, 0)).toThrow();
  });

  it('records a notification read with the prompt error before the failed turn reads its frames', async () => {
    // Grok's failure reader on the neutral profile: the -32603 class comes
    // from the retry_state notification that shares the error's pipe read.
    const startWithReader = acpSession({ ...profile, extensionNotifications: ['_x.ai/session_notification'], failureOutcome: grokFailureOutcome });
    const { dir } = workspace();
    const records: RawEvent[] = [];
    const session = await runWithByokOarHost({
      spawnLineProcess: spawnOwnedLineProcess, spawnTerminal: spawnOwnedTerminalProcess, onRecord: record => records.push(record),
    }, () => startWithReader({ kind: 'available', via: 'executable', command: FAKE }, {
      cwd: dir, env: { PATH: process.env.PATH ?? '' },
    }));
    live.push(session);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const since = records.length;
      await turn(session, records, 'retry-failed-one-write:context_length');
      const frames = records.slice(since).filter((record): record is Extract<RawEvent, { kind: 'frame' }> => record.kind === 'frame');
      const retry = frames.find(frame => frame.body.type === '_x.ai/session_notification');
      const failed = frames.find(frame => frame.body.type === 'session/prompt/error');
      expect(retry?.seq).toBeLessThan(failed!.seq);
      expect(failed!.body.events).toContainEqual({ kind: 'turn_ended', outcome: { kind: 'failed', reason: 'Internal error', failure: 'input_too_large' } });
    }
  });

  it('holds queued input until its adapter acceptance is recorded, then records the drain as a prompt that carries it', async () => {
    const { dir, log } = workspace();
    const records: RawEvent[] = [];
    const session = await open({ PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log, FAKE_ACP_REPLY_GATE: dir }, dir, { onRecord: record => records.push(record) });
    const queuedId = '00000000-0000-4000-8000-000000000011';
    expect((await session.prompt('first')).response.body.kind).toBe('accepted');
    expect((await session.queue('second', { inputId: queuedId })).response.body).toMatchObject({ kind: 'accepted', queued: 'adapter' });
    expect((await session.prompt('third')).response.body).toMatchObject({ kind: 'rejected', code: 'busy' });
    const drained = new Promise<RequestRecord>(resolve => session.rawEvents(record => {
      if (record.kind === 'request' && record.body.kind === 'prompt' && record.body.input === 'second') resolve(record);
    }));
    writeFileSync(path.join(dir, 'release'), '');
    const request = await drained;
    expect(request.body).toMatchObject({ kind: 'prompt', carries: [queuedId] });
    await vi.waitFor(() => expect(records.some(record => record.kind === 'frame' && record.seq > request.seq && record.body.events.some(event => event.kind === 'turn_ended'))).toBe(true));
    expect(records.some(record => record.kind === 'response' && record.requestId === request.id && record.body.kind === 'accepted')).toBe(true);
  });

  it('confirms a config option update from the session notification before the open settles', async () => {
    const { dir, log } = workspace();
    const startConfirming = acpSession({ ...profile, modelViaConfigOption: true, confirmConfigOptionUpdates: true });
    const session = await runWithByokOarHost({ spawnLineProcess: spawnOwnedLineProcess, spawnTerminal: spawnOwnedTerminalProcess }, () => startConfirming(
      { kind: 'available', via: 'executable', command: FAKE }, { cwd: dir, env: { PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log }, model: 'fake-model' },
    ));
    live.push(session);
    expect(facts(log).find(fact => fact.kind === 'config')?.params).toMatchObject({ configId: 'model', value: 'fake-model' });
  });

  it('uses a confirming effort notification after a stale RPC answer and preserves their wire order', async () => {
    const { dir, log } = workspace();
    const startConfirming = acpSession({ ...profile, confirmConfigOptionUpdates: true });
    const session = await runWithByokOarHost({ spawnLineProcess: spawnOwnedLineProcess, spawnTerminal: spawnOwnedTerminalProcess }, () => startConfirming(
      { kind: 'available', via: 'executable', command: FAKE }, {
        cwd: dir, effort: 'high', env: {
          PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log, FAKE_ACP_EFFORT_MENU: '1', FAKE_ACP_STALE_EFFORT_REPLY: '1',
        },
      }));
    live.push(session);
    const config = session.records().filter(record => record.kind === 'frame'
      && ['session/set_config_option', 'config_option_update'].includes(record.body.type));
    expect(config).toEqual([
      expect.objectContaining({ body: expect.objectContaining({ type: 'session/set_config_option', native: {
        configOptions: [expect.objectContaining({ currentValue: 'low' })],
      } }) }),
      expect.objectContaining({ body: expect.objectContaining({ type: 'config_option_update', native: expect.objectContaining({
        update: expect.objectContaining({ configOptions: [expect.objectContaining({ currentValue: 'high' })] }),
      }) }) }),
    ]);
  });

  it('settles a superseding steer on the latest prompt answer, not on the early answer to the first', async () => {
    const { dir, log } = workspace();
    const records: RawEvent[] = [];
    const startSteering = acpSession({ ...profile, steerParams: () => ({}), steerSupersedesPrompt: true, steerOutcomeIsLatest: true });
    const session = await runWithByokOarHost({
      spawnLineProcess: spawnOwnedLineProcess, spawnTerminal: spawnOwnedTerminalProcess, onRecord: record => records.push(record),
    }, () => startSteering({ kind: 'available', via: 'executable', command: FAKE },
      { cwd: dir, env: { PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log, FAKE_ACP_REPLY_GATE: dir } }));
    live.push(session);
    const turnsEnded = () => records.flatMap(record => record.kind === 'frame' ? record.body.events.filter(event => event.kind === 'turn_ended') : []);
    expect((await session.prompt('steer-first')).response.body.kind).toBe('accepted');
    expect((await session.steer!('steer-second')).response.body.kind).toBe('accepted');
    await vi.waitFor(() => expect(records.some(record => record.kind === 'frame' && record.body.type === 'session/prompt')).toBe(true));
    expect(turnsEnded()).toEqual([]);
    expect((await session.prompt('third')).response.body).toMatchObject({ kind: 'rejected', code: 'busy' });
    writeFileSync(path.join(dir, 'release'), '');
    await vi.waitFor(() => expect(turnsEnded()).toEqual([{ kind: 'turn_ended', outcome: { kind: 'completed' } }]));
  });

  it.each([true, false])('attributes a late steer failure with steerOutcomeIsLatest=%s', async (latest) => {
    const { dir, log } = workspace();
    const records: RawEvent[] = [];
    const startSteering = acpSession({ ...profile, steerParams: () => ({}), steerSupersedesPrompt: true, ...(latest ? { steerOutcomeIsLatest: true } : {}) });
    const session = await runWithByokOarHost({
      spawnLineProcess: spawnOwnedLineProcess, spawnTerminal: spawnOwnedTerminalProcess, onRecord: record => records.push(record),
    }, () => startSteering({ kind: 'available', via: 'executable', command: FAKE },
      { cwd: dir, env: { PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log, FAKE_ACP_REPLY_GATE: dir } }));
    live.push(session);
    const steerId = '00000000-0000-4000-8000-000000000012';
    expect((await session.prompt('steer-first')).response.body.kind).toBe('accepted');
    expect((await session.steer!('steer-fail', { inputId: steerId })).response.body.kind).toBe('accepted');
    await vi.waitFor(() => expect(records.some(record => record.kind === 'frame' && record.body.type === 'session/prompt')).toBe(true));
    writeFileSync(path.join(dir, 'release'), '');
    await vi.waitFor(() => expect(records.some(record => record.kind === 'frame' && record.body.type === 'session/prompt/error')).toBe(true));
    const events = records.flatMap(record => record.kind === 'frame' ? record.body.events : []);
    expect(events.filter(event => event.kind === 'turn_ended')).toEqual([{ kind: 'turn_ended', outcome: latest ? { kind: 'failed', reason: 'Internal error', failure: 'provider', fromText: true } : { kind: 'completed' } }]);
    expect(events.filter(event => event.kind === 'input_dropped')).toEqual(latest ? [] : [{ kind: 'input_dropped', inputId: steerId, reason: 'runtime_refused' }]);
  });

  it('delivers every record from seq 0 to the record consumer and swallows its errors', async () => {
    const { dir } = workspace();
    const seen: RawEvent[] = [];
    const session = await open({ PATH: process.env.PATH ?? '' }, dir, {
      onRecord: record => { seen.push(record); throw new Error('consumer failed'); },
    });
    expect((await session.prompt('huge')).response.body.kind).toBe('accepted');
    expect(seen[0]!.seq).toBe(0);
    expect(seen).toEqual(session.records());
  });

  it('releases the agent when onReady refuses the opened session', async () => {
    const { dir, log } = workspace();
    await expect(runWithByokOarHost({
      spawnLineProcess: spawnOwnedLineProcess, spawnTerminal: spawnOwnedTerminalProcess, onReady: () => { throw new Error('unexpected session id'); },
    }, () => start({ kind: 'available', via: 'executable', command: FAKE }, {
      cwd: dir, env: { PATH: process.env.PATH ?? '', FAKE_ACP_LOG: log },
    }))).rejects.toThrow('unexpected session id');
    const [started] = facts(log).filter(fact => fact.kind === 'start');
    if (process.platform !== 'win32') expectProcessNotLive(started!.pid);
  });
});
