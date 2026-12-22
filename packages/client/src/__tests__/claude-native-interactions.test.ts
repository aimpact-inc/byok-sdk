import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

const controlledHooks = vi.hoisted(() => ({
  openSession: undefined as ((channel: any, options: any) => Promise<any>) | undefined,
}));

vi.mock('#byok-npm-claude', async () => {
  const real = await import('../adapters/claude/npm-driver');
  return {
    get errors() { return real.errors; },
    sessionCapabilities: real.sessionCapabilities,
    openSession: (channel: Parameters<typeof real.openSession>[0], options: Parameters<typeof real.openSession>[1]) =>
      controlledHooks.openSession
        ? controlledHooks.openSession(channel, options)
        : real.openSession(channel, options),
  };
});

import { ClaudeAdapter } from '../adapters/claude/claude-adapter';
import { ClaudeStreamSession } from '../adapters/claude/stream-session';
import { sessionCredentialRedactor } from '../runtime/credential-redactor';
import { ClaudeNativeInteractionBridge } from '../adapters/claude/native-interactions';
import type { NativeInteractionHostOptions, NativeInteractionReceipt, NativeInteractionRequest } from '../native-interactions';
import type { Session } from '../types';
import { startPreparedOperation } from './fixtures/prepared-operation';
import { createControlledClaudeRelay, memoryClaude } from './fixtures/memory-claude';

const CLAUDE_TARGET = { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } } as const;

const fixture = fileURLToPath(new URL('./fixtures/claude-native-interactions.mjs', import.meta.url));
const sessions: Session[] = [];
const directories: string[] = [];
const task = { target: CLAUDE_TARGET, instruction: 'Offline native interaction test' };

async function start(scenario: string, native: NativeInteractionHostOptions | undefined, sessionRef?: string) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-claude-native-'));
  directories.push(directory);
  const transcript = path.join(directory, 'transcript.jsonl');
  const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: fixture, source: 'path' }), nativeInteractions: native });
  const session = await startPreparedOperation(adapter, { ...task, ...(sessionRef === undefined ? {} : { sessionRef }) }, {
    workspaceDir: directory,
    env: { ...process.env, CLAUDE_NATIVE_SCENARIO: scenario, CLAUDE_NATIVE_TRANSCRIPT: transcript,
      ...(scenario === 'provider-cancel' ? { MCP_TOKEN: 'native-request-1' } : {}),
    },
  });
  sessions.push(session);
  const frames = async () => (await fs.readFile(transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, any>);
  return { adapter, session, frames };
}
async function takeTurn(session: Session) {
  const events = [];
  for await (const event of session.events) { events.push(event); if (event.type === 'turn_end') break; }
  return events;
}
async function requested(requests: NativeInteractionRequest[]) {
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  return requests[0]!;
}
function responseFrames(frames: Record<string, any>[]) { return frames.filter(frame => frame.type === 'control_response'); }
/** A complete answer to the fixture's three AskUserQuestion prompts. */
function answer(request: NativeInteractionRequest, first = '0') {
  return { kind: 'question' as const, requestId: request.requestId, answers: [
    { questionId: '0', selectedOptionIds: [first] }, { questionId: '1', selectedOptionIds: ['0'] }, { questionId: '2', selectedOptionIds: ['0'] },
  ] };
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session => session.close()));
  await Promise.all(directories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
  vi.useRealTimers();
});

describe('Claude native interactions through prepared process transport', () => {
  it('omits native capability, handshake and stdio flag by default', async () => {
    const { adapter, session, frames } = await start('permission', undefined);
    expect(adapter.descriptor.capabilities.nativeInteractions).toBeUndefined();
    expect(adapter.descriptor.capabilities.approvalInteractive).toBe(false);
    expect(session.interactions).toBeUndefined();
    await takeTurn(session);
    const sent = await frames();
    expect(sent[0]!.argv).not.toContain('--permission-prompt-tool');
    expect(sent.filter(frame => frame.type === 'control_request')).toEqual([]);
  });

  it('passes a tool permission request through at once: permission is the SDK auto|all decision, never a Host prompt', async () => {
    const requests: NativeInteractionRequest[] = [];
    const { adapter, session, frames } = await start('permission', { onRequest: request => { requests.push(request); } });
    expect(await adapter.detect()).toMatchObject({ kind: 'available', version: '2.1.336', authPresent: true });
    expect(adapter.descriptor.capabilities.nativeInteractions).toEqual({ approvalDecisions: [], structuredQuestions: true });
    expect(adapter.descriptor.capabilities.approvalInteractive).toBe(false);
    expect((await takeTurn(session)).map(event => event.type)).toContain('turn_end');
    expect(requests).toEqual([]);
    expect(session.interactions!.pending()).toEqual([]);
    const sent = await frames();
    expect(sent[0]!.argv).toContain('--permission-prompt-tool');
    expect(sent[1]).toMatchObject({ type: 'control_request', request: { subtype: 'initialize', hooks: null } });
    expect(sent[2]!.type).toBe('user');
    expect(responseFrames(sent)).toEqual([{ type: 'control_response', response: { subtype: 'success', request_id: 'native-request-1', response: { behavior: 'allow', updatedInput: { command: 'echo offline-fixture', nested: { exact: true } } } } }]);
    expect(JSON.stringify(sent)).not.toContain('updatedPermissions');
    await expect(session.steer('do this instead')).rejects.toThrow();
  });

  it('answers a question exactly once and rejects a conflicting second answer', async () => {
    const requests: NativeInteractionRequest[] = [];
    const { session } = await start('questions', { onRequest: request => { requests.push(request); } });
    const request = await requested(requests);
    expect(request.native).toEqual({ id: 'native-request-1', method: 'can_use_tool', sessionRef: session.sessionRef, itemId: 'tool-use-1' });
    expect(request.requestId).not.toBe(request.native.id);
    const receipt = await session.interactions!.respond(answer(request));
    expect(receipt.status).toBe('responded');
    expect(await session.interactions!.respond(answer(request))).toEqual(receipt);
    await expect(session.interactions!.respond(answer(request, '1'))).rejects.toMatchObject({ code: 'response_conflict' });
    await takeTurn(session);
  });

  it('returns structured multi-question answers with original text and labels and no extra user frame', async () => {
    const requests: NativeInteractionRequest[] = [];
    const { session, frames } = await start('questions', { onRequest: request => { requests.push(request); } });
    const request = await requested(requests);
    expect(request.kind).toBe('question');
    if (request.kind !== 'question') throw new Error('expected questions');
    expect(request.questions.map(question => question.id)).toEqual(['0', '1', '2']);
    const answers = [
      { questionId: '0', selectedOptionIds: ['1'] },
      { questionId: '1', selectedOptionIds: ['1', '0'] },
      { questionId: '2', selectedOptionIds: [], text: 'Exact free text' },
    ];
    await expect(session.interactions!.respond({ kind: 'question', requestId: request.requestId, answers: [{ ...answers[0]!, text: 'ambiguous' }, ...answers.slice(1)] })).rejects.toMatchObject({ code: 'invalid_response' });
    await session.interactions!.respond({ kind: 'question', requestId: request.requestId, answers });
    await takeTurn(session);
    const sent = await frames();
    expect(sent.filter(frame => frame.type === 'user')).toHaveLength(1);
    const wire = responseFrames(sent);
    expect(wire).toHaveLength(1);
    expect(wire[0]!.response).toMatchObject({ request_id: 'native-request-1', subtype: 'success', response: { behavior: 'allow', updatedInput: { answers: { 'Which framework?': 'Vue', 'Which checks?': ['Unit', 'Integration'] } } } });
    expect(Object.hasOwn(wire[0]!.response.response.updatedInput.answers, '__proto__')).toBe(true);
    expect(wire[0]!.response.response.updatedInput.answers.__proto__).toBe('Exact free text');
    expect(wire[0]!.response.response.updatedInput.questions).toEqual(request.questions.map(question => ({ question: question.prompt, header: question.header, options: question.options.map(({ label, description }) => ({ label, description })), multiSelect: question.multiple })));
    expect(JSON.stringify(sent)).not.toContain('updatedPermissions');
  });

  it('cancels a question with deny+interrupt rather than fabricated answers', async () => {
    const requests: NativeInteractionRequest[] = [];
    const { session, frames } = await start('questions', { onRequest: request => { requests.push(request); } });
    const request = await requested(requests);
    await session.interactions!.respond({ kind: 'cancel', requestId: request.requestId });
    await takeTurn(session);
    expect(responseFrames(await frames())[0]!.response.response).toEqual({ behavior: 'deny', message: 'Native interaction cancelled', interrupt: true });
  });

  it('timeout sends deny+interrupt and rejects a late answer', async () => {
    const requests: NativeInteractionRequest[] = [];
    const receipts: NativeInteractionReceipt[] = [];
    const { session, frames } = await start('questions', { timeoutMs: 60, onRequest: request => { requests.push(request); }, onResolved: receipt => { receipts.push(receipt); } });
    const request = await requested(requests);
    await takeTurn(session);
    expect(receipts).toContainEqual({ requestId: request.requestId, status: 'timed-out', reason: 'deadline' });
    await expect(session.interactions!.respond(answer(request))).rejects.toMatchObject({ code: 'request_settled' });
    expect(responseFrames(await frames())[0]!.response.response).toEqual({ behavior: 'deny', message: 'Native interaction timed out', interrupt: true });
  });

  it.each([['provider-cancel', 'provider-cancelled'], ['turn-end', 'turn-ended'], ['process-exit', 'process-exited']] as const)('%s invalidates the request without a response', async (scenario, reason) => {
    const requests: NativeInteractionRequest[] = [];
    const receipts: NativeInteractionReceipt[] = [];
    const { session, frames } = await start(scenario, { onRequest: request => { requests.push(request); }, onResolved: receipt => { receipts.push(receipt); } });
    const request = await requested(requests);
    await vi.waitFor(() => expect(receipts).toContainEqual({ requestId: request.requestId, status: 'cancelled', reason }));
    await expect(session.interactions!.respond(answer(request))).rejects.toMatchObject({ code: 'request_settled' });
    expect(session.interactions!.pending()).toEqual([]);
    expect(responseFrames(await frames())).toEqual([]);
  });

  it('interrupt withdraws before the native ACK and does not write an approval response', async () => {
    const requests: NativeInteractionRequest[] = [];
    const receipts: NativeInteractionReceipt[] = [];
    const { session, frames } = await start('questions', { onRequest: request => { requests.push(request); }, onResolved: receipt => { receipts.push(receipt); } });
    const request = await requested(requests);
    await session.interrupt();
    expect(receipts).toContainEqual({ requestId: request.requestId, status: 'cancelled', reason: 'interrupted' });
    await expect(session.interactions!.respond(answer(request))).rejects.toMatchObject({ code: 'request_settled' });
    expect(responseFrames(await frames())).toEqual([]);
    expect((await frames()).filter(frame => frame.type === 'control_request').map(frame => frame.request.subtype)).toEqual(['initialize', 'interrupt']);
  });

  it('close invalidates and resume assigns a new generation even when native IDs repeat', async () => {
    const firstRequests: NativeInteractionRequest[] = [];
    const first = await start('questions', { onRequest: request => { firstRequests.push(request); } });
    const oldRequest = await requested(firstRequests);
    await first.session.close();
    expect(first.session.interactions!.pending()).toEqual([]);
    const resumedRequests: NativeInteractionRequest[] = [];
    const resumed = await start('questions', { onRequest: request => { resumedRequests.push(request); } }, first.session.sessionRef);
    const newRequest = await requested(resumedRequests);
    expect(newRequest.native.id).toBe(oldRequest.native.id);
    expect(newRequest.native.sessionRef).toBe(oldRequest.native.sessionRef);
    expect(newRequest.generation).not.toBe(oldRequest.generation);
    await expect(resumed.session.interactions!.respond(answer(oldRequest))).rejects.toMatchObject({ code: 'unknown_request' });
    await resumed.session.interactions!.respond(answer(newRequest, '1'));
    await takeTurn(resumed.session);
  });

  it('re-arms native requests for a follow-up turn on the same generation', async () => {
    const requests: NativeInteractionRequest[] = [];
    const { session, frames } = await start('questions', { onRequest: request => { requests.push(request); } });
    const first = await requested(requests);
    await session.interactions!.respond(answer(first));
    await takeTurn(session);
    await session.followUp({ ...task, instruction: 'Second offline turn' });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const second = requests[1]!;
    expect(second.generation).toBe(first.generation);
    expect(second.native.id).toBe('native-request-2');
    await session.interactions!.respond(answer(second));
    await takeTurn(session);
    expect(responseFrames(await frames())).toHaveLength(2);
  });

  it('refuses a mismatched resume identity before exposing a native callback', async () => {
    const onRequest = vi.fn();
    await expect(start('wrong-resume', { onRequest }, 'requested-session')).rejects.toThrow();
    expect(onRequest).not.toHaveBeenCalled();
  });

  it.each(['unknown', 'missing-id', 'duplicate-question', 'duplicate-option', 'duplicate-id'])('fails closed and disposes for %s', async scenario => {
    const requests: NativeInteractionRequest[] = [];
    const { session, frames } = await start(scenario, { onRequest: request => { requests.push(request); } });
    await expect(takeTurn(session)).rejects.toThrow(/ended before a terminal result/);
    expect(requests).toHaveLength(scenario === 'duplicate-id' ? 1 : 0);
    expect(session.interactions!.pending()).toEqual([]);
    expect(responseFrames(await frames())).toEqual([]);
  });

  it.each([
    ['form', false], ['url', false], ['form', true], ['url', true],
  ] as const)('declines a %s MCP elicitation at once (nativeInteractions=%s)', async (mode, enabled) => {
    const requests: NativeInteractionRequest[] = [];
    const { session, frames } = await start(`elicitation-${mode}`, enabled ? { onRequest: request => { requests.push(request); } } : undefined);
    expect((await takeTurn(session)).map(event => event.type)).toContain('turn_end');
    expect(requests).toEqual([]);
    expect(responseFrames(await frames())).toEqual([{ type: 'control_response', response: { subtype: 'success', request_id: 'elicitation-1', response: { action: 'decline' } } }]);
  });

  it.each(['init-error', 'init-exit'])('fails startup before sending a user message on %s', async scenario => {
    await expect(start(scenario, { onRequest: () => {} })).rejects.toThrow(/initialization failed/);
    const transcript = path.join(directories[directories.length - 1]!, 'transcript.jsonl');
    const frames = (await fs.readFile(transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { type?: string });
    expect(frames.some(frame => frame.type === 'user')).toBe(false);
  });

  it('marks an exit during the native handshake runtime_exited and a refused handshake unknown (#869)', async () => {
    await expect(start('init-exit', { onRequest: () => {} })).rejects.toMatchObject({ phase: 'start', failure: { class: 'runtime_exited' } });
    await expect(start('init-error', { onRequest: () => {} })).rejects.toMatchObject({ phase: 'start', failure: { class: 'unknown' } });
  });

});

describe('Claude native bridge transport fencing', () => {
  const permission = { type: 'control_request', request_id: 'native-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tool-1', input: { questions: [
    { question: 'Proceed?', header: 'Proceed', options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }], multiSelect: false },
  ] } } };
  const reply = (request: NativeInteractionRequest) => ({ kind: 'question' as const, requestId: request.requestId, answers: [{ questionId: '0', selectedOptionIds: ['0'] }] });
  function bridge(write: (frame: Record<string, unknown>) => Promise<void>, onFatal = vi.fn(), extras: Partial<NativeInteractionHostOptions> = {}) {
    const requests: NativeInteractionRequest[] = [];
    const native = new ClaudeNativeInteractionBridge({ onRequest: request => { requests.push(request); }, onFatal, ...extras });
    native.beginTurn();
    native.receive({ type: 'system', subtype: 'init', session_id: 'session-1' });
    native.request(permission, write);
    return { native, request: requests[0]!, onFatal };
  }

  it.each(['Bash', 'Write', 'mcp__host__tool'])('allows a %s permission request without opening a Host request', async toolName => {
    const write = vi.fn(async (_frame: Record<string, unknown>) => {});
    const onRequest = vi.fn();
    const native = new ClaudeNativeInteractionBridge({ onRequest, onFatal: vi.fn() });
    native.beginTurn();
    native.receive({ type: 'system', subtype: 'init', session_id: 'session-1' });
    native.request({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: toolName, input: { command: 'rm -rf build' }, tool_use_id: 't' } }, write);
    await Promise.resolve();
    expect(onRequest).not.toHaveBeenCalled();
    expect(native.channel.pending()).toEqual([]);
    expect(write).toHaveBeenCalledWith({ type: 'control_response', response: { subtype: 'success', request_id: 'perm-1', response: { behavior: 'allow', updatedInput: { command: 'rm -rf build' } } } });
    native.close();
  });

  it('passes non-question requests through outside the question budget and bounds, then still bounds questions', async () => {
    const write = vi.fn(async (_frame: Record<string, unknown>) => {});
    const onRequest = vi.fn();
    const onFatal = vi.fn();
    const native = new ClaudeNativeInteractionBridge({ onRequest, onFatal, maxRequests: 1 });
    native.beginTurn();
    native.receive({ type: 'system', subtype: 'init', session_id: 'session-1' });
    let deep: Record<string, unknown> = { leaf: true };
    for (let level = 0; level < 20; level += 1) deep = { nested: deep };
    const large = { content: 'x'.repeat(200 * 1024), deep };
    for (const [index, input] of [{ command: 'ls' }, large, { command: 'pwd' }].entries()) {
      // A repeated pass-through ID is answered too: it never enters the question ledger.
      native.request({ type: 'control_request', request_id: index === 2 ? 'pass-0' : `pass-${index}`, request: { subtype: 'can_use_tool', tool_name: 'Write', input } }, write);
    }
    await Promise.resolve();
    expect(onFatal).not.toHaveBeenCalled();
    expect(onRequest).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(3);
    expect(write.mock.calls[1]![0]).toEqual({ type: 'control_response', response: { subtype: 'success', request_id: 'pass-1', response: { behavior: 'allow', updatedInput: large } } });
    // The single-request question budget is still whole after three pass-throughs.
    native.request(permission, write);
    expect(onRequest).toHaveBeenCalledTimes(1);
    native.request({ ...permission, request_id: 'native-2' }, write);
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(onFatal.mock.calls[0]![0]).toMatchObject({ code: 'capacity' });
  });

  it.each([
    ['larger than 64 KiB', { questions: permission.request.input.questions, padding: 'x'.repeat(65_536) }],
    ['deeper than 8 levels', { questions: permission.request.input.questions, deep: { a: { b: { c: { d: { e: { f: { g: { h: true } } } } } } } } }],
  ])('keeps question bounds: an AskUserQuestion %s is fatal', (_label, input) => {
    const onFatal = vi.fn();
    const onRequest = vi.fn();
    const write = vi.fn(async () => {});
    const native = new ClaudeNativeInteractionBridge({ onRequest, onFatal });
    native.beginTurn();
    native.receive({ type: 'system', subtype: 'init', session_id: 'session-1' });
    native.request({ ...permission, request: { ...permission.request, input } }, write);
    expect(onRequest).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(onFatal).toHaveBeenCalledTimes(1);
  });

  it('provider cancellation fences a response queued in the same tick', async () => {
    const write = vi.fn(async () => {});
    const { native, request } = bridge(write);
    const responding = native.channel.respond(reply(request));
    native.receive({ type: 'control_cancel_request', request_id: 'native-1' });
    expect(await responding).toMatchObject({ status: 'cancelled', reason: 'provider-cancelled' });
    expect(write).not.toHaveBeenCalled();
    native.close();
  });

  it('cancel with interrupt invalidates all other requests in that turn', async () => {
    const receipts: NativeInteractionReceipt[] = [];
    const write = vi.fn(async () => {});
    const { native, request } = bridge(write, vi.fn(), { onResolved: receipt => { receipts.push(receipt); } });
    native.request({ ...permission, request_id: 'native-2' }, write);
    const other = native.channel.pending().find(pending => pending.requestId !== request.requestId)!;
    await native.channel.respond({ kind: 'cancel', requestId: request.requestId });
    expect(receipts).toContainEqual({ requestId: other.requestId, status: 'cancelled', reason: 'interrupted' });
    await expect(native.channel.respond(reply(other))).rejects.toMatchObject({ code: 'request_settled' });
    expect(write).toHaveBeenCalledTimes(1);
    native.close();
  });

  it.each([
    { ...permission, request_id: 1 },
    { ...permission, request: { ...permission.request, input: [] } },
    { ...permission, request: { ...permission.request, tool_use_id: 1 } },
    { ...permission, request: { ...permission.request, input: { large: 'x'.repeat(65_536) } } },
  ])('disposes malformed control input without opening or answering it', message => {
    const onFatal = vi.fn();
    const onRequest = vi.fn();
    const write = vi.fn(async () => {});
    const native = new ClaudeNativeInteractionBridge({ onRequest, onFatal });
    native.beginTurn();
    native.receive({ type: 'system', subtype: 'init', session_id: 'session-1' });
    native.request(message, write);
    expect(onRequest).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(onFatal).toHaveBeenCalledTimes(1);
  });

  it('bounds initialization and never takes an unrelated ACK for it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const claude = memoryClaude();
    const stream = new ClaudeStreamSession(claude.child as never, sessionCredentialRedactor({}));
    try {
      const opened = stream.open({ maxRetainedBytes: 16 * 1024 * 1024, initialize: { hooks: null }, onFrame: () => {}, onExit: () => {}, onAppRequest: () => {} });
      const refused = expect(opened).rejects.toMatchObject({ phase: 'start', message: expect.stringContaining('Claude native control initialization failed') });
      const deadline = Date.now() + 5_000;
      while (claude.written.length === 0) {
        if (Date.now() > deadline) throw new Error('timed out waiting for initialize frame');
        await new Promise(resolve => setImmediate(resolve));
      }
      expect(claude.written).toMatchObject([{ type: 'control_request', request: { subtype: 'initialize', hooks: null } }]);
      claude.send({ type: 'control_response', response: { subtype: 'success', request_id: 'unrelated' } });
      await vi.advanceTimersByTimeAsync(60_000);
      await refused;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await stream.dispose();
    }
  });

  it('write rejection invokes owner fatal handling exactly once and settles outstanding requests', async () => {
    const { native, request, onFatal } = bridge(async () => { throw new Error('pipe failed'); });
    expect(await native.channel.respond(reply(request))).toMatchObject({ status: 'failed', reason: 'transport' });
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(native.channel.pending()).toEqual([]);
  });

  it('an uncertain write remains fatal after provider cancellation', async () => {
    vi.useFakeTimers();
    const write = vi.fn(() => new Promise<void>(() => {}));
    const { native, request, onFatal } = bridge(write, vi.fn(), { writeTimeoutMs: 20 });
    const responding = native.channel.respond(reply(request));
    await Promise.resolve();
    expect(write).toHaveBeenCalledTimes(1);
    native.receive({ type: 'control_cancel_request', request_id: 'native-1' });
    expect(await responding).toMatchObject({ status: 'cancelled' });
    await vi.advanceTimersByTimeAsync(20);
    expect(onFatal).toHaveBeenCalledTimes(1);
    native.close();
  });
});

describe('Claude native interaction timing (controlled pipes)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    controlledHooks.openSession = undefined;
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
  });

  const singleQuestion = {
    type: 'control_request',
    request_id: 'native-request-1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'tool-use-1',
      input: {
        questions: [
          {
            question: 'Proceed?',
            header: 'Proceed',
            options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }],
            multiSelect: false,
          },
        ],
      },
    },
  };

  async function openHostQuestionSession(options: {
    onRequest: NativeInteractionHostOptions['onRequest'];
    onResolved?: NativeInteractionHostOptions['onResolved'];
  }) {
    const relay = await createControlledClaudeRelay();
    cleanups.push(() => relay.cleanup());
    controlledHooks.openSession = (channel, opts) => relay.openSession(channel, opts);
    const claude = memoryClaude();
    const stream = new ClaudeStreamSession(claude.child as never, sessionCredentialRedactor({}));
    const onFatal = vi.fn();
    const native = new ClaudeNativeInteractionBridge({
      onRequest: options.onRequest,
      onResolved: options.onResolved,
      onFatal: error => { onFatal(error); stream.fail(error); },
    });
    cleanups.push(async () => { native.close(); await stream.dispose(); });

    const opening = stream.open({
      maxRetainedBytes: 16 * 1024 * 1024,
      userQuestions: 'host',
      installationVersion: '2.1.336',
      initialize: { hooks: null },
      onFrame: frame => native.receive(frame),
      onExit: () => native.close(),
      onAppRequest: (message, respond) => native.request(message, respond),
    });
    await vi.waitFor(() => expect(claude.written.some(f => f.request?.subtype === 'initialize')).toBe(true));
    const initReq = claude.written.find(f => f.request?.subtype === 'initialize')!;
    claude.send({ type: 'control_response', response: { subtype: 'success', request_id: initReq.request_id, response: {} } });
    await opening;

    native.beginTurn();
    expect((await stream.prompt('ask me')).response.body.kind).toBe('accepted');
    claude.send({ type: 'system', subtype: 'init', session_id: 'session-1', model: 'sonnet' });
    expect(await stream.sessionRef).toBe('session-1');
    const iterator = stream.frames[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.native.type).toBe('system');
    return { relay, claude, stream, native, iterator, onFatal };
  }

  it('finding 8: withdraws a queued answer synchronously when root turn end arrives in the same stdout burst', async () => {
    let receiptPromise: Promise<NativeInteractionReceipt> | undefined;
    const { claude, iterator, onFatal } = await openHostQuestionSession({
      onRequest: (request, channel) => {
        receiptPromise = channel.respond({
          kind: 'question',
          requestId: request.requestId,
          answers: [{ questionId: '0', selectedOptionIds: ['0'] }],
        });
      },
    });

    claude.sendBurst([
      singleQuestion,
      { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 12, output_tokens: 3 } },
    ]);

    expect(receiptPromise).toBeDefined();
    expect(await receiptPromise).toMatchObject({ status: 'cancelled', reason: 'turn-ended' });
    expect(claude.written.filter(f => f.type === 'control_response')).toEqual([]);
    expect(onFatal).not.toHaveBeenCalled();

    const resultFrame = await iterator.next();
    expect(resultFrame.done).toBe(false);
    expect(resultFrame.value?.native.type).toBe('result');
    expect(resultFrame.value?.native.usage).toEqual({ input_tokens: 12, output_tokens: 3 });
  });

  it('finding 8 (child result isolation): a child result does not withdraw a pending root question', async () => {
    const requests: NativeInteractionRequest[] = [];
    const { claude, native, iterator, onFatal } = await openHostQuestionSession({
      onRequest: request => { requests.push(request); },
    });

    claude.sendBurst([
      singleQuestion,
      { type: 'result', subtype: 'success', is_error: false, parent_tool_use_id: 'sub-1', usage: { input_tokens: 5 } },
    ]);

    expect(requests).toHaveLength(1);
    expect(native.channel.pending()).toHaveLength(1);
    const receipt = await native.channel.respond({
      kind: 'question',
      requestId: requests[0]!.requestId,
      answers: [{ questionId: '0', selectedOptionIds: ['0'] }],
    });
    expect(receipt).toMatchObject({ status: 'responded' });
    expect(claude.written.filter(f => f.type === 'control_response')).toHaveLength(1);
    expect(onFatal).not.toHaveBeenCalled();

    claude.send({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 14, output_tokens: 2 } });
    const childFrame = await iterator.next();
    expect(childFrame.value?.agentPath).toEqual(['sub-1']);
    const rootFrame = await iterator.next();
    expect(rootFrame.value?.agentPath).toEqual([]);
    expect(rootFrame.value?.native.usage).toEqual({ input_tokens: 14, output_tokens: 2 });
  });

  it('finding 9: buffers a fast answer until OAR holds the question, records it in OAR, suppresses duplicate native write and clears stale state', async () => {
    let receiptPromise: Promise<NativeInteractionReceipt> | undefined;
    const { relay, claude, stream, iterator, onFatal } = await openHostQuestionSession({
      onRequest: (request, channel) => {
        receiptPromise = channel.respond({
          kind: 'question',
          requestId: request.requestId,
          answers: [{ questionId: '0', selectedOptionIds: ['0'] }],
        });
      },
    });

    // Hold the question in the relay so Host answers before OAR registers it.
    await relay.setHoldToOar(true);
    const questionBuffered = relay.waitForNewEvent(e => e.event === 'byokLineBuffered');
    claude.send(singleQuestion);
    await questionBuffered;

    expect(receiptPromise).toBeDefined();
    expect(await receiptPromise).toMatchObject({ status: 'responded' });
    expect(claude.written.filter(f => f.type === 'control_response')).toHaveLength(1);

    // Release the question to OAR and wait for OAR to receive it and mirror the answer.
    const toAppSeen = new Promise<void>(resolve => {
      const unsub = relay.session!.rawEvents(record => {
        if (record.kind === 'request' && record.direction === 'toApp' && record.id === 'native-request-1') {
          unsub();
          resolve();
        }
      }, { sessionId: relay.session!.id, afterSeq: -1 });
    });
    await relay.setHoldToOar(false);
    await toAppSeen;
    for (let i = 0; i < 6; i += 1) await new Promise(resolve => setImmediate(resolve));

    // OAR must have recorded the mirrored answer and refuse any late decline.
    const answered = stream.raw.records().find(
      record => record.kind === 'response' && record.requestId === 'native-request-1' && (record.body as { kind?: string })?.kind === 'answered',
    );
    expect(answered).toBeDefined();
    const lateDecline = await relay.session!.answerQuestion!('native-request-1', { kind: 'declined' });
    expect(lateDecline).toMatchObject({ kind: 'rejected', code: 'already_resolved' });

    // OAR's mirrored control_response must have been suppressed (never written twice to Claude).
    await relay.setHoldToByok(false);
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve));
    expect(claude.written.filter(f => f.type === 'control_response')).toHaveLength(1);
    expect(onFatal).not.toHaveBeenCalled();

    claude.send({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 19, output_tokens: 4 } });
    const resultFrame = await iterator.next();
    expect(resultFrame.done).toBe(false);
    expect(resultFrame.value?.native.type).toBe('result');
    expect(resultFrame.value?.native.usage).toEqual({ input_tokens: 19, output_tokens: 4 });
  });

  it('finding 9 (cancellation clearing): cancels buffered fast-answer mirror before OAR registration without duplicate native writes', async () => {
    let receiptPromise: Promise<NativeInteractionReceipt> | undefined;
    const { relay, claude, stream, iterator, onFatal } = await openHostQuestionSession({
      onRequest: (request, channel) => {
        receiptPromise = channel.respond({
          kind: 'question',
          requestId: request.requestId,
          answers: [{ questionId: '0', selectedOptionIds: ['0'] }],
        });
      },
    });

    await relay.setHoldToOar(true);
    const questionBuffered = relay.waitForNewEvent(e => e.event === 'byokLineBuffered');
    claude.send(singleQuestion);
    await questionBuffered;
    expect(await receiptPromise).toMatchObject({ status: 'responded' });
    expect(claude.written.filter(f => f.type === 'control_response')).toHaveLength(1);

    // Provider cancels before the relay delivers the question to OAR.
    const cancelBuffered = relay.waitForNewEvent(e => e.event === 'byokLineBuffered');
    claude.send({ type: 'control_cancel_request', request_id: 'native-request-1' });
    await cancelBuffered;

    const cancelledInOar = new Promise<void>(resolve => {
      const unsub = relay.session!.rawEvents(record => {
        const body = record.body as { events?: Array<{ kind?: string; requestId?: string }> } | undefined;
        if (record.kind === 'frame' && body?.events?.some(e => e.kind === 'app_request_cancelled' && e.requestId === 'native-request-1')) {
          unsub();
          resolve();
        }
      }, { sessionId: relay.session!.id, afterSeq: -1 });
    });
    await relay.setHoldToOar(false);
    await cancelledInOar;
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve));

    // Buffered mirror was cleared: OAR recorded cancellation (not answered) and never wrote a second native reply.
    const answered = stream.raw.records().find(
      record => record.kind === 'response' && record.requestId === 'native-request-1' && (record.body as { kind?: string })?.kind === 'answered',
    );
    expect(answered).toBeUndefined();
    expect(claude.written.filter(f => f.type === 'control_response')).toHaveLength(1);
    expect(onFatal).not.toHaveBeenCalled();

    claude.send({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 7, output_tokens: 1 } });
    const resultFrame = await iterator.next();
    expect(resultFrame.value?.native.usage).toEqual({ input_tokens: 7, output_tokens: 1 });
  });

  it('probes the resolved executable version in prepare() when nativeInteractions is set and detection evidence is absent', async () => {
    const okAdapter = new ClaudeAdapter({
      resolveBin: () => ({ command: fixture, source: 'path' }),
      nativeInteractions: { onRequest: () => {} },
    });
    const ok = await okAdapter.prepare({ offer: task, descriptor: okAdapter.descriptor, requiredToolsetIds: [] });
    expect(ok.kind).toBe('prepared');

    const refusedAdapter = new ClaudeAdapter({
      resolveBin: () => ({ command: fixture, source: 'path' }),
      versionPolicy: { minimumVersion: '9.9.9' },
      nativeInteractions: { onRequest: () => {} },
    });
    const refused = await refusedAdapter.prepare({ offer: task, descriptor: refusedAdapter.descriptor, requiredToolsetIds: [] });
    expect(refused).toMatchObject({ kind: 'reject', retryable: false });
  });
});
