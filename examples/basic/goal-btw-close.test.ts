import { afterEach, expect, it, vi } from 'vitest';
import type { Launch } from '@byok-sdk/runtime';
import { BotStubSession } from './goal-btw.test-support';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function heldRpc() {
  let resolve!: (value: Response) => void;
  let reject!: (error: unknown) => void;
  let arrived!: () => void;
  let aborted = false;
  const requested = new Promise<void>(r => { arrived = r; });
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    if (body.method === 'initialize') {
      return Promise.resolve(new Response(JSON.stringify({ result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' },
      }));
    }
    return new Promise<Response>((res, rej) => {
      resolve = res;
      reject = rej;
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        rej(init.signal?.reason ?? new Error('aborted'));
      }, { once: true });
      arrived();
    });
  });
  const launch = { cwd: '', state: '', subscription: false, readOnly: false, mcpServers: [{ name: 'byokagentresult', url: 'http://127.0.0.1:1/mcp' }] } as unknown as Launch;
  return {
    session: new BotStubSession(launch),
    fetchMock,
    requested,
    isAborted: () => aborted,
    release: () => resolve(new Response(JSON.stringify({ result: {} }), { status: 200, headers: { 'content-type': 'application/json' } })),
    fail: (error: unknown) => reject(error),
  };
}

it('close cancels its held result RPC and settles finish before returning', async () => {
  const f = heldRpc();
  let settled = false;
  const finishing = f.session.finish({ text: 'controlled' }).then(() => { settled = true; });
  await f.requested;
  await f.session.close();
  expect(f.isAborted()).toBe(true);
  expect(settled).toBe(true);
  await finishing;
});

it('does not inject result events after close even when the held RPC later completes', async () => {
  const f = heldRpc();
  const emit = vi.spyOn(f.session, 'emit');
  const finishing = f.session.finish({ text: 'controlled' });
  await f.requested;
  await f.session.close();
  f.release();
  await finishing;
  expect(emit).not.toHaveBeenCalled();
});

it('waits for the held RPC to settle after abort, and shares concurrent disposal', async () => {
  let arrived!: () => void;
  const requested = new Promise<void>(r => { arrived = r; });
  let release!: () => void;
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    if (body.method === 'initialize') {
      return Promise.resolve(new Response(JSON.stringify({ result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' },
      }));
    }
    return new Promise<Response>(res => {
      release = () => res(new Response(JSON.stringify({ result: {} }), { status: 200, headers: { 'content-type': 'application/json' } }));
      arrived();
    });
  });
  const session = new BotStubSession({ cwd: '', state: '', subscription: false, readOnly: false, mcpServers: [{ name: 'byokagentresult', url: 'http://127.0.0.1:1/mcp' }] } as unknown as Launch);
  const finishing = session.finish({});
  await requested;
  let closed = false;
  const first = session.close();
  expect(session.close()).toBe(first);
  void first.then(() => { closed = true; });
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(closed).toBe(false);
  release();
  await first;
  await finishing;
  await session.close();
  await session.finish({});
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('rejects bounded disposal while retaining the pending RPC for a later settlement', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let arrived!: () => void;
  let release!: () => void;
  const requested = new Promise<void>(r => { arrived = r; });
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    if (body.method === 'initialize') {
      return Promise.resolve(new Response(JSON.stringify({ result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' },
      }));
    }
    return new Promise<Response>(res => {
      release = () => res(new Response(JSON.stringify({ result: {} }), { status: 200, headers: { 'content-type': 'application/json' } }));
      arrived();
    });
  });
  const session = new BotStubSession({ cwd: '', state: '', subscription: false, readOnly: false, mcpServers: [{ name: 'byokagentresult', url: 'http://127.0.0.1:1/mcp' }] } as unknown as Launch);
  const finishing = session.finish({});
  await requested;
  const closing = session.close();
  const rejected = expect(closing).rejects.toMatchObject({ name: 'RuntimeDisposalFailure', stage: 'quiescence' });
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  release();
  await finishing;
  await session.close();
});

it('keeps independent finish injections concurrent and aborts every owned RPC', async () => {
  let aborted = 0;
  let calls = 0;
  let markBoth!: () => void;
  const both = new Promise<void>(r => { markBoth = r; });
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
    if (body.method === 'initialize') {
      return Promise.resolve(new Response(JSON.stringify({ result: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' },
      }));
    }
    return new Promise<Response>((_res, rej) => {
      calls += 1;
      init?.signal?.addEventListener('abort', () => {
        aborted += 1;
        rej(init.signal?.reason ?? new Error('aborted'));
      }, { once: true });
      if (calls === 2) markBoth();
    });
  });
  const session = new BotStubSession({ cwd: '', state: '', subscription: false, readOnly: false, mcpServers: [{ name: 'byokagentresult', url: 'http://127.0.0.1:1/mcp' }] } as unknown as Launch);
  const one = session.finish({ text: 'one' });
  const two = session.finish({ text: 'two' });
  await both;
  await session.close();
  await Promise.all([one, two]);
  expect(aborted).toBe(2);
});

it('injects a normal result only after the owned RPC completes', async () => {
  const f = heldRpc();
  const emit = vi.spyOn(f.session, 'emit');
  const finishing = f.session.finish({ text: 'ok' });
  await f.requested;
  f.release();
  await finishing;
  expect(emit.mock.calls.map(([event]) => event.kind)).toEqual(['text', 'turn_ended']);
  await f.session.close();
});

it('surfaces a failed RPC through session.events', async () => {
  const f = heldRpc();
  const finishing = f.session.finish({});
  const failure = new Error('controlled rpc failure');
  await f.requested;
  f.fail(failure);
  await finishing;
  await expect(f.session.events[Symbol.asyncIterator]().next()).rejects.toBe(failure);
  await f.session.close();
});
