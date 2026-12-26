import { expect, it, vi } from 'vitest';
import { indexOpenCodeRecords, openCodeRecord } from '../adapters/opencode/npm-records.mjs';
import { openCodePromptOrder } from '../adapters/opencode/child-order.mjs';
import { openOpenCodeSession, waitingOpenCodeStarts } from '../adapters/opencode/npm-session.mjs';

const options = { cwd: process.cwd(), env: { XDG_DATA_HOME: 'queue-fixture' } };
const open = (session, signal) => openOpenCodeSession({ session }, {}, options, signal);

it.each([
  [{ code: -32000 }, 'auth', 'auth'],
  [{ code: -32603, data: { errorName: 'APIError' } }, 'auth', 'unknown'],
  [{ code: -32603, data: { errorName: 'provider.rate-limit' } }, 'rate_limited', 'rate_limited'],
  [{ code: -32603, data: { errorName: 'provider.free-limit' } }, 'quota', 'quota'],
  [{ code: -32603 }, 'rate_limited', 'unknown'],
  [{ kind: 'process_exited' }, 'runtime_exited', 'runtime_exited'],
])('keeps the same OpenCode decision for %j before and after elision', (native, failure, expected) => {
  const outcome = { kind: 'failed', failure, reason: 'same words' };
  const body = { type: 'session/prompt/error', native, events: [{ kind: 'turn_ended', outcome }] };
  const record = { kind: 'frame', seq: 5, body };
  const session = { id: 's', rawEvents: receive => receive(record) };
  indexOpenCodeRecords(session);
  const replay = { ...record, body: { ...body, native: null, elided: true } };
  for (const frame of [record, replay]) {
    expect(openCodeRecord(frame, session).body.events[0].outcome).toEqual({ ...outcome, failure: expected });
  }
  expect(outcome.failure).toBe(failure);
});

it('uses the matching root prompt response, including an error, as the child output boundary', () => {
  const order = openCodePromptOrder();
  const prompt = id => ({ method: 'session/prompt', id, params: { sessionId: 'root' } });
  const child = {
    method: 'opencode/session/child_update',
    params: { type: 'update', rootSessionId: 'root', childSessionId: 'child', update: { sessionUpdate: 'tool_call' } },
  };
  const event = { kind: 'tool_call_started', callId: 'read' };
  const project = frame => openCodeRecord({
    kind: 'frame', seq: 8, sessionId: 'child',
    body: { type: frame.method, native: frame.params, events: [event] },
  });
  order.outgoing(prompt(0));
  order.incoming({ id: 0, method: 'session/request_permission', params: {} });
  order.incoming({ id: '0', result: {} });
  expect(order.incoming(child)).toBe(child);
  order.incoming({ id: 0, error: { code: -32603, message: 'failed' } });
  const late = order.incoming(child);
  const status = { method: child.method, params: { ...child.params, type: 'status', status: 'completed' } };
  expect(order.incoming(status)).toBe(status);
  order.outgoing(prompt('next'));
  expect(project(late)).toMatchObject({
    seq: 8, sessionId: 'child',
    body: { type: 'opencode/session/child_update/after_answer', events: [], native: { update: child.params.update } },
  });
  expect(project(order.incoming(child)).body.events).toEqual([event]);
});

it('withdraws the queued open before dispatch and releases the next one when initialization fails', async () => {
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  const first = open(() => { started.resolve(); return held.promise; });
  await started.promise;
  const cancel = new AbortController();
  const dispatch = vi.fn();
  const waiting = open(dispatch, cancel.signal);
  const next = {};
  const dispatchLater = vi.fn(async () => next);
  let later;
  try {
    await vi.waitFor(() => expect(waitingOpenCodeStarts()).toBe(1));
    cancel.abort();
    await expect(waiting).rejects.toBe(cancel.signal.reason);
    // The start that left must not let a later one pass the start that still runs.
    later = open(dispatchLater);
    await vi.waitFor(() => expect(waitingOpenCodeStarts()).toBe(1));
    expect(dispatchLater).not.toHaveBeenCalled();
  } finally {
    held.reject(new Error('initialization failed'));
    await expect(first).rejects.toThrow('initialization failed');
  }
  await expect(later).resolves.toBe(next);
  expect(dispatch).not.toHaveBeenCalled();
});

it('releases at initialize and disposes a late session if its caller cancelled during open', async () => {
  const cancel = new AbortController();
  const opening = Promise.withResolvers();
  const dispatched = Promise.withResolvers();
  const dispose = vi.fn();
  const first = open((_, { telemetry }) => {
    telemetry.onOpenStep({ method: 'initialize', outcome: 'success' });
    dispatched.resolve();
    return opening.promise;
  }, cancel.signal);
  await dispatched.promise;
  const next = {};
  await expect(open(async () => next)).resolves.toBe(next);
  cancel.abort();
  opening.resolve({ dispose });
  await expect(first).rejects.toBe(cancel.signal.reason);
  expect(dispose).toHaveBeenCalledOnce();
});
