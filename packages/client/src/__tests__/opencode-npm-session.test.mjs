import { locks } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { openOpenCodeSession } from '../adapters/opencode/npm-session.mjs';

const options = { cwd: process.cwd(), env: { XDG_DATA_HOME: 'queue-fixture' } };
const open = (session, signal) => openOpenCodeSession({ session }, {}, options, signal);

it('withdraws the queued open before dispatch and releases the next one when initialization fails', async () => {
  const held = Promise.withResolvers();
  const started = Promise.withResolvers();
  const first = open(() => { started.resolve(); return held.promise; });
  await started.promise;
  const cancel = new AbortController();
  const dispatch = vi.fn();
  const waiting = open(dispatch, cancel.signal);
  try {
    await vi.waitFor(async () => expect((await locks.query()).pending.some(lock => lock.name.endsWith('queue-fixture/opencode')
      || lock.name.endsWith('queue-fixture\\opencode'))).toBe(true));
    cancel.abort();
    await expect(waiting).rejects.toBe(cancel.signal.reason);
  } finally {
    held.reject(new Error('initialization failed'));
    await expect(first).rejects.toThrow('initialization failed');
  }
  const next = {};
  await expect(open(async () => next)).resolves.toBe(next);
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
