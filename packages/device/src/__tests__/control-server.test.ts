import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectControlClient } from '../daemon/control-client';
import { PrivateDirectoryRefusedError, PrivateSocketPathError } from '@byok-sdk/platform';
import {
  AnotherControlServerRunningError,
  startControlServer,
  type ControlMethods,
  type ControlServerHandle,
} from '../daemon/control-server';
import {
  CONTROL_PROTOCOL_VERSION,
  ControlError,
  INPUT_PREPARATION_CANCEL_METHOD,
  INPUT_PREPARATION_LOOKUP_METHOD,
  INPUT_PREPARATION_PREPARE_METHOD,
  computeClientAuth,
  controlSocketPath,
  controlTokenPath,
  encodeFrame,
  NdjsonLineReader,
  randomNonceHex,
} from '../daemon/control-protocol';

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function noopMethods(): ControlMethods {
  return { unary: {}, stream: {} };
}

async function readToken(storeDir: string): Promise<string> {
  return (await fs.readFile(controlTokenPath(storeDir), 'utf8')).trim();
}

function connectRaw(endpoint: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function waitForClose(socket: net.Socket, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for socket close')), timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Performs the real client-side handshake against a raw socket, using a possibly-WRONG `auth` value (see `corruptAuth`) — used to prove the SERVER's own auth verification (not just the client's), which `connectControlClient` alone can never exercise (it always sends a correct auth once it has verified the server's proof). */
function handshakeWithAuthOverride(endpoint: string, token: string, corruptAuth: (correct: string) => string): Promise<'ready' | 'rejected'> {
  return new Promise((resolve) => {
    const socket = net.createConnection(endpoint);
    const reader = new NdjsonLineReader();
    const clientNonce = randomNonceHex();
    let phase: 'hello' | 'auth' = 'hello';
    socket.on('error', () => {
      // a destroy from the server surfaces as ECONNRESET here on some platforms — 'close' below is the authoritative signal
    });
    socket.once('connect', () => {
      socket.write(encodeFrame({ v: CONTROL_PROTOCOL_VERSION, hello: 'client', nonce: clientNonce }));
    });
    socket.on('data', (chunk: Buffer) => {
      for (const line of reader.push(chunk)) {
        const parsed = JSON.parse(line) as { nonce: string };
        if (phase === 'hello') {
          const correctAuth = computeClientAuth(token, parsed.nonce);
          socket.write(encodeFrame({ v: CONTROL_PROTOCOL_VERSION, auth: corruptAuth(correctAuth) }));
          phase = 'auth';
        } else {
          resolve('ready');
        }
      }
    });
    socket.once('close', () => resolve('rejected'));
  });
}

/** Raw handshake using the CORRECT token/auth throughout, leaving the socket ready for hand-written request frames — used for the RPC-dispatch tests below (`unknown_method`/`bad_version`), which need to control `v` on the wire, something `connectControlClient` never does (it always sends the current protocol version). */
async function rawConnectAndHandshake(endpoint: string, token: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    const reader = new NdjsonLineReader();
    const clientNonce = randomNonceHex();
    let phase: 'hello' | 'auth' = 'hello';

    function onData(chunk: Buffer): void {
      for (const line of reader.push(chunk)) {
        const parsed = JSON.parse(line) as { nonce: string };
        if (phase === 'hello') {
          socket.write(encodeFrame({ v: CONTROL_PROTOCOL_VERSION, auth: computeClientAuth(token, parsed.nonce) }));
          phase = 'auth';
        } else {
          socket.removeListener('data', onData);
          socket.removeListener('error', onError);
          resolve(socket);
          return;
        }
      }
    }
    function onError(err: unknown): void {
      reject(err instanceof Error ? err : new Error(String(err)));
    }

    socket.once('error', onError);
    socket.once('connect', () => {
      socket.write(encodeFrame({ v: CONTROL_PROTOCOL_VERSION, hello: 'client', nonce: clientNonce }));
      socket.on('data', onData);
    });
  });
}

/** Reads subsequent NDJSON frames off an already-handshaken raw socket, one at a time, in arrival order. */
function frameStream(socket: net.Socket): { next(): Promise<Record<string, unknown>> } {
  const reader = new NdjsonLineReader();
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(value: Record<string, unknown>) => void> = [];
  socket.on('data', (chunk: Buffer) => {
    for (const line of reader.push(chunk)) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(parsed);
      else queue.push(parsed);
    }
  });
  return {
    next(): Promise<Record<string, unknown>> {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

/**
 * A genuinely stale Unix socket file (a listener that's gone, but the path
 * still exists) can only happen from a process that dies WITHOUT running
 * any cleanup — Node's own `net.Server.close()` (even via a raw
 * `_handle.close()` in the SAME process) always unlinks the socket file
 * itself as part of the underlying libuv pipe handle's own close path
 * (empirically confirmed while writing this test — there is no in-process
 * way to leave the file behind). A real crash is the only way to produce
 * this, so this spawns a genuine child process that starts listening, then
 * SIGKILLs it — no cleanup code in the child ever gets a chance to run,
 * leaving exactly the stale-file condition the shared private Unix socket
 * listener recovers from.
 */
async function createStaleSocketFile(socketPath: string): Promise<void> {
  const child = spawn(
    process.execPath,
    ['-e', `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => process.send('listening'));`],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  );
  await new Promise<void>((resolve, reject) => {
    child.once('message', (msg) => {
      if (msg === 'listening') resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`stale-socket helper child exited early with code ${code}`)));
  });
  child.kill('SIGKILL');
  await new Promise<void>((resolve) => child.once('exit', () => resolve()));
}

describe('control-server: handshake', () => {
  let handle: ControlServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it('a correct handshake succeeds and a request round-trips', async () => {
    const storeDir = await tmpDir('byok-ctl-handshake-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: { unary: { ping: async () => 'pong' }, stream: {} } });

    const conn = await connectControlClient({ storeDir, productId: 'acme' });
    expect(conn.ok).toBe(true);
    if (!conn.ok) throw new Error('unreachable');
    await expect(conn.client.request('ping')).resolves.toBe('pong');
    conn.client.close();
  });

  it('a client holding the wrong token fails the handshake (client-side verification of the server proof)', async () => {
    const storeDir = await tmpDir('byok-ctl-wrongtoken-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });
    // Overwrite the on-disk token AFTER the server captured its own copy in
    // memory — the client now reads a token that no longer matches what the
    // server actually holds.
    await fs.writeFile(controlTokenPath(storeDir), '0'.repeat(64), 'utf8');

    const conn = await connectControlClient({ storeDir, productId: 'acme' });
    expect(conn.ok).toBe(false);
  });

  it('the server rejects a wrong client auth proof (mutual — not just the client verifying the server)', async () => {
    const storeDir = await tmpDir('byok-ctl-wrongauth-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });
    const token = await readToken(storeDir);

    const outcome = await handshakeWithAuthOverride(handle.endpoint, token, () => '0'.repeat(64));
    expect(outcome).toBe('rejected');
  });

  it('a malformed client hello (missing nonce) is rejected — connection closed, never hangs', async () => {
    const storeDir = await tmpDir('byok-ctl-malformed-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });

    const socket = await connectRaw(handle.endpoint);
    socket.on('error', () => {});
    socket.write(encodeFrame({ v: 1, hello: 'client' })); // missing nonce
    await waitForClose(socket);
  });

  it('a handshake that never completes is closed once the timeout elapses', async () => {
    const storeDir = await tmpDir('byok-ctl-timeout-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods(), handshakeTimeoutMs: 50 });

    const socket = await connectRaw(handle.endpoint);
    socket.on('error', () => {});
    // Deliberately send nothing at all.
    await waitForClose(socket, 2000);
  });
});

describe('control-server: RPC dispatch', () => {
  let handle: ControlServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it('an unknown method fails closed with {ok:false, error:{code:"unknown_method"}}', async () => {
    const storeDir = await tmpDir('byok-ctl-unknown-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    const frames = frameStream(socket);

    socket.write(encodeFrame({ v: 1, id: 'req-1', method: 'no.such.method' }));
    const response = await frames.next();

    expect(response).toMatchObject({ v: 1, id: 'req-1', ok: false, error: { code: 'unknown_method' } });
    socket.destroy();
  });

  it('a request naming an unsupported protocol version fails closed with {ok:false, error:{code:"bad_version"}} rather than being guessed at', async () => {
    const storeDir = await tmpDir('byok-ctl-badversion-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: { unary: { status: async () => ({}) }, stream: {} } });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    const frames = frameStream(socket);

    socket.write(encodeFrame({ v: 2, id: 'req-1', method: 'status' }));
    const response = await frames.next();

    expect(response).toMatchObject({ v: 1, id: 'req-1', ok: false, error: { code: 'bad_version' } });
    socket.destroy();
  });

  it('a handler that throws a plain Error surfaces as {ok:false, error:{code:"internal_error"}}', async () => {
    const storeDir = await tmpDir('byok-ctl-internalerror-');
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {
          boom: async () => {
            throw new Error('kaboom');
          },
        },
        stream: {},
      },
    });
    const conn = await connectControlClient({ storeDir, productId: 'acme' });
    if (!conn.ok) throw new Error('expected reachable');

    await expect(conn.client.request('boom')).rejects.toMatchObject({ code: 'internal_error', message: expect.stringContaining('kaboom') });
    conn.client.close();
  });

  it('supports multiple independent concurrent connections against the same server', async () => {
    const storeDir = await tmpDir('byok-ctl-concurrent-');
    let counter = 0;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: { unary: { next: async () => ++counter }, stream: {} },
    });

    const [connA, connB] = await Promise.all([
      connectControlClient({ storeDir, productId: 'acme' }),
      connectControlClient({ storeDir, productId: 'acme' }),
    ]);
    if (!connA.ok || !connB.ok) throw new Error('expected both connections to succeed');

    const [a, b] = await Promise.all([connA.client.request<number>('next'), connB.client.request<number>('next')]);
    expect(new Set([a, b]).size).toBe(2); // two independent calls, the shared counter incremented twice

    connA.client.close();
    connB.client.close();
  });

  it('aborts an active unary request when its authenticated client disconnects', async () => {
    const storeDir = await tmpDir('byok-ctl-unary-abort-');
    const started = Promise.withResolvers<AbortSignal>();
    const ended = Promise.withResolvers<void>();
    handle = await startControlServer({ storeDir, productId: 'acme', methods: {
      unary: { wait: async (_params, signal) => {
        signal.addEventListener('abort', () => ended.resolve(), { once: true });
        started.resolve(signal);
        await ended.promise;
        return 'done';
      } }, stream: {},
    } });
    const conn = await connectControlClient({ storeDir, productId: 'acme' });
    if (!conn.ok) throw new Error('expected reachable');
    const request = expect(conn.client.request('wait')).rejects.toThrow('control connection closed');
    const signal = await started.promise;
    expect(signal.aborted).toBe(false);
    conn.client.close();
    await request;
    await ended.promise;
    expect(signal.aborted).toBe(true);
  });

  it('a streaming method emits event frames live and cleans up (aborts) once the client disconnects', async () => {
    const storeDir = await tmpDir('byok-ctl-stream-');
    let aborted = false;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          ticks: (_params, ctx) => {
            ctx.emit({ n: 1 });
            ctx.emit({ n: 2 });
            return new Promise<void>((resolve) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  aborted = true;
                  resolve();
                },
                { once: true },
              );
            });
          },
        },
      },
    });

    const conn = await connectControlClient({ storeDir, productId: 'acme' });
    if (!conn.ok) throw new Error('expected reachable');
    const events: unknown[] = [];
    const subscription = conn.client.subscribe('ticks', {}, (event) => events.push(event));

    await vi.waitFor(() => expect(events).toEqual([{ n: 1 }, { n: 2 }]));
    expect(aborted).toBe(false);

    subscription.close();
    await vi.waitFor(() => expect(aborted).toBe(true));
  });
});

/**
 * B-P2 local primitive: the three `input_preparation.*` methods are ordinary
 * unary methods on this same dispatch table — they are reached only after the
 * handshake, they have no streaming half, and their typed refusals ride the
 * existing `ControlError` shape. This is the dispatch-level half; the whole
 * stack lives in `input-preparation-control.test.ts`.
 */
describe('control-server: input_preparation dispatch', () => {
  let handle: ControlServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it('dispatches the three methods post-handshake and carries their typed error code back', async () => {
    const storeDir = await tmpDir('byok-ctl-input-prep-');
    const seen: string[] = [];
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {
          [INPUT_PREPARATION_PREPARE_METHOD]: () => {
            seen.push('prepare');
            return { receipt: { reference: 'ref-1' } };
          },
          [INPUT_PREPARATION_LOOKUP_METHOD]: () => {
            seen.push('lookup');
            throw new ControlError('not_found', 'no preparation record for this requestId in this scope');
          },
          [INPUT_PREPARATION_CANCEL_METHOD]: () => {
            seen.push('cancel');
            throw new ControlError('input_preparation_unconfigured', 'this daemon is not configured for input preparation');
          },
        },
        stream: {},
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    const frames = frameStream(socket);

    socket.write(encodeFrame({ v: 1, id: 'p1', method: INPUT_PREPARATION_PREPARE_METHOD, params: {} }));
    expect(await frames.next()).toMatchObject({ id: 'p1', ok: true, result: { receipt: { reference: 'ref-1' } } });

    socket.write(encodeFrame({ v: 1, id: 'p2', method: INPUT_PREPARATION_LOOKUP_METHOD, params: {} }));
    expect(await frames.next()).toMatchObject({ id: 'p2', ok: false, error: { code: 'not_found' } });

    socket.write(encodeFrame({ v: 1, id: 'p3', method: INPUT_PREPARATION_CANCEL_METHOD, params: {} }));
    expect(await frames.next()).toMatchObject({ id: 'p3', ok: false, error: { code: 'input_preparation_unconfigured' } });

    expect(seen).toEqual(['prepare', 'lookup', 'cancel']);
    socket.destroy();
  });

  it('never reaches a handler for a peer that has not completed the handshake', async () => {
    const storeDir = await tmpDir('byok-ctl-input-prep-unauth-');
    const seen: string[] = [];
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {
          [INPUT_PREPARATION_PREPARE_METHOD]: () => {
            seen.push('prepare');
            return {};
          },
        },
        stream: {},
      },
    });

    const closed = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection(handle!.endpoint);
      socket.on('error', () => undefined);
      socket.once('connect', () => {
        socket.write(encodeFrame({ v: 1, id: 'p1', method: INPUT_PREPARATION_PREPARE_METHOD, params: {} }));
      });
      socket.on('data', () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('close', () => resolve(true));
    });

    expect(closed).toBe(true);
    expect(seen).toEqual([]);
  });
});

describe('control-server: connection-local request ID ownership', () => {
  let handle: ControlServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it('rejects a duplicate active stream ID before a second handler starts, then releases the original owner after completion', async () => {
    const storeDir = await tmpDir('byok-ctl-duplicate-stream-id-');
    let starts = 0;
    const releases: Array<() => void> = [];
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          hold: () => {
            starts += 1;
            return new Promise<void>((resolve) => releases.push(resolve));
          },
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const frames = frameStream(socket);

    socket.write(
      Buffer.concat([
        Buffer.from(encodeFrame({ v: 1, id: 'same-stream-id', method: 'hold' })),
        Buffer.from(encodeFrame({ v: 1, id: 'same-stream-id', method: 'hold' })),
      ]),
    );

    await vi.waitFor(() => expect(starts).toBe(1));
    await expect(frames.next()).resolves.toMatchObject({
      v: 1,
      id: 'same-stream-id',
      ok: false,
      error: { code: 'duplicate_request_id' },
    });

    releases[0]!();
    await expect(frames.next()).resolves.toMatchObject({ v: 1, id: 'same-stream-id', ok: true, done: true });

    socket.write(encodeFrame({ v: 1, id: 'same-stream-id', method: 'hold' }));
    await vi.waitFor(() => expect(starts).toBe(2));
    releases[1]!();
    await expect(frames.next()).resolves.toMatchObject({ v: 1, id: 'same-stream-id', ok: true, done: true });
    socket.destroy();
  });

  it('rejects a unary request that collides with an active stream on the same authenticated connection', async () => {
    const storeDir = await tmpDir('byok-ctl-cross-kind-id-');
    let streamStarts = 0;
    let unaryStarts = 0;
    let releaseStream: (() => void) | undefined;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {
          status: () => {
            unaryStarts += 1;
            return 'unexpected';
          },
        },
        stream: {
          hold: () => {
            streamStarts += 1;
            return new Promise<void>((resolve) => {
              releaseStream = resolve;
            });
          },
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const frames = frameStream(socket);

    socket.write(encodeFrame({ v: 1, id: 'cross-kind-id', method: 'hold' }));
    await vi.waitFor(() => expect(streamStarts).toBe(1));
    socket.write(encodeFrame({ v: 1, id: 'cross-kind-id', method: 'status' }));

    await expect(frames.next()).resolves.toMatchObject({
      v: 1,
      id: 'cross-kind-id',
      ok: false,
      error: { code: 'duplicate_request_id' },
    });
    expect(unaryStarts).toBe(0);

    releaseStream!();
    await expect(frames.next()).resolves.toMatchObject({ v: 1, id: 'cross-kind-id', ok: true, done: true });
    socket.destroy();
  });

  it('rejects a duplicate active unary ID before a second handler starts, then permits reuse after completion', async () => {
    const storeDir = await tmpDir('byok-ctl-duplicate-unary-id-');
    let starts = 0;
    let release: (() => void) | undefined;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {
          hold: async () => {
            starts += 1;
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return starts;
          },
        },
        stream: {},
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const frames = frameStream(socket);

    socket.write(encodeFrame({ v: 1, id: 'same-unary-id', method: 'hold' }));
    await vi.waitFor(() => expect(starts).toBe(1));
    socket.write(encodeFrame({ v: 1, id: 'same-unary-id', method: 'hold' }));

    await expect(frames.next()).resolves.toMatchObject({
      v: 1,
      id: 'same-unary-id',
      ok: false,
      error: { code: 'duplicate_request_id' },
    });
    expect(starts).toBe(1);

    release!();
    await expect(frames.next()).resolves.toMatchObject({ v: 1, id: 'same-unary-id', ok: true, result: 1 });

    socket.write(encodeFrame({ v: 1, id: 'same-unary-id', method: 'hold' }));
    await vi.waitFor(() => expect(starts).toBe(2));
    release!();
    await expect(frames.next()).resolves.toMatchObject({ v: 1, id: 'same-unary-id', ok: true, result: 2 });
    socket.destroy();
  });

  it('releases a rejected unary request ID so a later request can reuse it', async () => {
    const storeDir = await tmpDir('byok-ctl-rejected-id-release-');
    let succeedingHandlerStarts = 0;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {
          reject: () => {
            throw new Error('expected rejection');
          },
          succeed: () => {
            succeedingHandlerStarts += 1;
            return 'reused';
          },
        },
        stream: {},
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const frames = frameStream(socket);

    socket.write(encodeFrame({ v: 1, id: 'rejected-id', method: 'reject' }));
    await expect(frames.next()).resolves.toMatchObject({ v: 1, id: 'rejected-id', ok: false, error: { code: 'internal_error' } });

    socket.write(encodeFrame({ v: 1, id: 'rejected-id', method: 'succeed' }));
    await expect(frames.next()).resolves.toMatchObject({ v: 1, id: 'rejected-id', ok: true, result: 'reused' });
    expect(succeedingHandlerStarts).toBe(1);
    socket.destroy();
  });

  it('aborts every distinct active stream exactly once when the authenticated connection closes', async () => {
    const storeDir = await tmpDir('byok-ctl-stream-teardown-');
    const starts: string[] = [];
    const aborts = new Map<string, number>();
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          hold: (params, ctx) => {
            const id = (params as { id: string }).id;
            starts.push(id);
            return new Promise<void>((resolve) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  aborts.set(id, (aborts.get(id) ?? 0) + 1);
                  resolve();
                },
                { once: true },
              );
            });
          },
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});

    socket.write(
      Buffer.concat([
        Buffer.from(encodeFrame({ v: 1, id: 'stream-a', method: 'hold', params: { id: 'a' } })),
        Buffer.from(encodeFrame({ v: 1, id: 'stream-b', method: 'hold', params: { id: 'b' } })),
      ]),
    );
    await vi.waitFor(() => expect(starts).toEqual(['a', 'b']));

    socket.destroy();
    await vi.waitFor(() => expect([...aborts.entries()].sort()).toEqual([['a', 1], ['b', 1]]));
  });
});

describe('control-server: outbound backpressure', () => {
  let handle: ControlServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it('does not write a second stream event after write(false) until the connection drains', async () => {
    const storeDir = await tmpDir('byok-ctl-backpressure-order-');
    const marker = 'issue-109-backpressure-order';
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          burst: (_params, ctx) => {
            ctx.emit({ marker, index: 1 });
            ctx.emit({ marker, index: 2 });
            return new Promise<void>((resolve) => {
              ctx.signal.addEventListener('abort', () => resolve(), { once: true });
            });
          },
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const frames = frameStream(socket);
    const originalWrite = net.Socket.prototype.write;
    let eventWriteCalls = 0;
    let serverSocket: net.Socket | undefined;
    net.Socket.prototype.write = function (this: net.Socket, chunk: string | Uint8Array, ...args: unknown[]): boolean {
      const encoded = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (encoded.includes(marker)) {
        eventWriteCalls += 1;
        serverSocket ??= this;
        Reflect.apply(originalWrite, this, [chunk, ...args]);
        return false;
      }
      return Reflect.apply(originalWrite, this, [chunk, ...args]) as boolean;
    } as typeof net.Socket.prototype.write;

    try {
      socket.write(encodeFrame({ v: 1, id: 'backpressure-order', method: 'burst' }));
      await expect(frames.next()).resolves.toMatchObject({ id: 'backpressure-order', event: { marker, index: 1 } });
      await vi.waitFor(() => expect(eventWriteCalls).toBe(1));
      expect(serverSocket).toBeDefined();

      net.Socket.prototype.write = originalWrite;
      serverSocket!.emit('drain');
      await expect(frames.next()).resolves.toMatchObject({ id: 'backpressure-order', event: { marker, index: 2 } });
    } finally {
      net.Socket.prototype.write = originalWrite;
      socket.destroy();
    }
  });

  it('closes and aborts the stream when its first outbound frame exceeds the byte ceiling', async () => {
    const storeDir = await tmpDir('byok-ctl-backpressure-oversized-');
    let aborts = 0;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          oversized: (_params, ctx) =>
            new Promise<void>((resolve) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  aborts += 1;
                  resolve();
                },
                { once: true },
              );
              ctx.emit({ payload: 'x'.repeat(1024 * 1024) });
            }),
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const closed = waitForClose(socket);

    socket.write(encodeFrame({ v: 1, id: 'oversized-frame', method: 'oversized' }));

    await closed;
    expect(aborts).toBe(1);
  });

  it('closes and aborts the stream when blocked queued frames exceed the byte ceiling', async () => {
    const storeDir = await tmpDir('byok-ctl-backpressure-overflow-');
    const marker = 'issue-109-backpressure-overflow';
    let aborts = 0;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          overflow: (_params, ctx) =>
            new Promise<void>((resolve) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  aborts += 1;
                  resolve();
                },
                { once: true },
              );
              ctx.emit({ marker, index: 1 });
              ctx.emit({ marker, index: 2, payload: 'x'.repeat(700 * 1024) });
              ctx.emit({ marker, index: 3, payload: 'x'.repeat(700 * 1024) });
            }),
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const originalWrite = net.Socket.prototype.write;
    let firstEventWrites = 0;
    net.Socket.prototype.write = function (this: net.Socket, chunk: string | Uint8Array, ...args: unknown[]): boolean {
      const encoded = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (encoded.includes(marker) && encoded.includes('"index":1')) {
        firstEventWrites += 1;
        Reflect.apply(originalWrite, this, [chunk, ...args]);
        return false;
      }
      return Reflect.apply(originalWrite, this, [chunk, ...args]) as boolean;
    } as typeof net.Socket.prototype.write;

    try {
      const closed = waitForClose(socket);
      socket.write(encodeFrame({ v: 1, id: 'queue-overflow', method: 'overflow' }));
      await closed;
      expect(firstEventWrites).toBe(1);
      expect(aborts).toBe(1);
    } finally {
      net.Socket.prototype.write = originalWrite;
      socket.destroy();
    }
  });

  it('drops queued output and removes the drain listener when the peer disconnects before drain', async () => {
    const storeDir = await tmpDir('byok-ctl-backpressure-disconnect-');
    const marker = 'issue-109-backpressure-disconnect';
    let aborts = 0;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          burst: (_params, ctx) =>
            new Promise<void>((resolve) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  aborts += 1;
                  resolve();
                },
                { once: true },
              );
              ctx.emit({ marker, index: 1 });
              ctx.emit({ marker, index: 2 });
            }),
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const originalWrite = net.Socket.prototype.write;
    let eventWriteCalls = 0;
    let serverSocket: net.Socket | undefined;
    net.Socket.prototype.write = function (this: net.Socket, chunk: string | Uint8Array, ...args: unknown[]): boolean {
      const encoded = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (encoded.includes(marker)) {
        eventWriteCalls += 1;
        serverSocket ??= this;
        Reflect.apply(originalWrite, this, [chunk, ...args]);
        return false;
      }
      return Reflect.apply(originalWrite, this, [chunk, ...args]) as boolean;
    } as typeof net.Socket.prototype.write;

    try {
      socket.write(encodeFrame({ v: 1, id: 'disconnect-before-drain', method: 'burst' }));
      await vi.waitFor(() => expect(eventWriteCalls).toBe(1));
      expect(serverSocket).toBeDefined();

      const closed = waitForClose(socket);
      socket.destroy();
      await closed;
      await vi.waitFor(() => expect(aborts).toBe(1));
      expect(serverSocket!.listenerCount('drain')).toBe(0);
      serverSocket!.emit('drain');
      expect(eventWriteCalls).toBe(1);
    } finally {
      net.Socket.prototype.write = originalWrite;
      socket.destroy();
    }
  });

  it('closes and aborts the stream when a socket write throws', async () => {
    const storeDir = await tmpDir('byok-ctl-backpressure-write-error-');
    const marker = 'issue-109-backpressure-write-error';
    let aborts = 0;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          writeError: (_params, ctx) =>
            new Promise<void>((resolve) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  aborts += 1;
                  resolve();
                },
                { once: true },
              );
              ctx.emit({ marker });
            }),
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const originalWrite = net.Socket.prototype.write;
    let writeAttempts = 0;
    net.Socket.prototype.write = function (this: net.Socket, chunk: string | Uint8Array, ...args: unknown[]): boolean {
      const encoded = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (encoded.includes(marker)) {
        writeAttempts += 1;
        throw new Error('simulated outbound write failure');
      }
      return Reflect.apply(originalWrite, this, [chunk, ...args]) as boolean;
    } as typeof net.Socket.prototype.write;

    try {
      const closed = waitForClose(socket);
      socket.write(encodeFrame({ v: 1, id: 'write-error', method: 'writeError' }));
      await closed;
      expect(writeAttempts).toBe(1);
      expect(aborts).toBe(1);
    } finally {
      net.Socket.prototype.write = originalWrite;
      socket.destroy();
    }
  });

  it('closes an authenticated connection and drops queued output after an asynchronous socket error', async () => {
    const storeDir = await tmpDir('byok-ctl-backpressure-async-error-');
    const marker = 'issue-109-backpressure-async-error';
    let aborts = 0;
    handle = await startControlServer({
      storeDir,
      productId: 'acme',
      methods: {
        unary: {},
        stream: {
          asyncError: (_params, ctx) =>
            new Promise<void>((resolve) => {
              ctx.signal.addEventListener(
                'abort',
                () => {
                  aborts += 1;
                  resolve();
                },
                { once: true },
              );
              ctx.emit({ marker, index: 1 });
              ctx.emit({ marker, index: 2 });
            }),
        },
      },
    });
    const token = await readToken(storeDir);
    const socket = await rawConnectAndHandshake(handle.endpoint, token);
    socket.on('error', () => {});
    const frames = frameStream(socket);
    const originalWrite = net.Socket.prototype.write;
    let eventWriteCalls = 0;
    let serverSocket: net.Socket | undefined;
    net.Socket.prototype.write = function (this: net.Socket, chunk: string | Uint8Array, ...args: unknown[]): boolean {
      const encoded = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      if (encoded.includes(marker)) {
        eventWriteCalls += 1;
        serverSocket ??= this;
        Reflect.apply(originalWrite, this, [chunk, ...args]);
        return false;
      }
      return Reflect.apply(originalWrite, this, [chunk, ...args]) as boolean;
    } as typeof net.Socket.prototype.write;

    try {
      socket.write(encodeFrame({ v: 1, id: 'async-socket-error', method: 'asyncError' }));
      await expect(frames.next()).resolves.toMatchObject({ id: 'async-socket-error', event: { marker, index: 1 } });
      await vi.waitFor(() => expect(eventWriteCalls).toBe(1));
      expect(serverSocket).toBeDefined();
      expect(serverSocket!.listenerCount('drain')).toBe(1);

      const closed = waitForClose(socket);
      setTimeout(() => serverSocket!.emit('error', new Error('simulated asynchronous socket failure')), 0);
      await closed;
      await vi.waitFor(() => expect(aborts).toBe(1));
      expect(serverSocket!.listenerCount('drain')).toBe(0);
      serverSocket!.emit('drain');
      expect(eventWriteCalls).toBe(1);
    } finally {
      net.Socket.prototype.write = originalWrite;
      socket.destroy();
    }
  });
});

describe('control-server: stale socket cleanup + "another daemon running"', () => {
  let handle: ControlServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it.each(['file', 'dangling symlink'] as const)('refuses a %s endpoint without unlinking it or creating its target', async (kind) => {
    if (process.platform === 'win32') return;
    const storeDir = await tmpDir('byok-ctl-nonsocket-');
    const endpoint = controlSocketPath(storeDir);
    await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
    const target = path.join(storeDir, 'missing-target');
    if (kind === 'file') await fs.writeFile(endpoint, 'keep me');
    else await fs.symlink(target, endpoint);
    try {
      const error = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() }).catch((error) => error);
      expect(error).toBeInstanceOf(PrivateSocketPathError);
      expect(error).toMatchObject({ code: 'socket_path_not_socket', path: endpoint });
      expect(error.message).toContain('remove ' + endpoint + ' if no byok process uses it');
      if (kind === 'file') expect(await fs.readFile(endpoint, 'utf8')).toBe('keep me');
      else expect(await fs.readlink(endpoint)).toBe(target);
      await expect(fs.lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.unlink(endpoint);
      if (path.dirname(endpoint) !== storeDir) await fs.rmdir(path.dirname(endpoint));
    }
  });

  it('binds when the socket disappears between lstat and the connect probe (ENOENT)', async () => {
    if (process.platform === 'win32') return;
    const storeDir = await tmpDir('byok-ctl-vanished-');
    const endpoint = controlSocketPath(storeDir);
    await fs.mkdir(path.dirname(endpoint), { recursive: true, mode: 0o700 });
    await createStaleSocketFile(endpoint);
    const realLstat = fs.lstat;
    const realStat = fs.stat;
    let removed = false;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, ...rest) => {
      const stat = await realLstat(target, ...(rest as []));
      if (target === endpoint && !removed) {
        removed = true;
        await fs.unlink(endpoint);
      }
      return stat;
    });
    // Exercise the same race against the pre-refactor implementation's stat.
    const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (target, ...rest) => {
      const stat = await realStat(target, ...(rest as []));
      if (target === endpoint && !removed) {
        removed = true;
        await fs.unlink(endpoint);
      }
      return stat;
    });
    try {
      handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });
      expect(removed).toBe(true);
      expect(handle.endpoint).toBe(endpoint);
    } finally {
      spy.mockRestore();
      statSpy.mockRestore();
    }
  });

  it('cleans up a stale (no-listener) Unix socket file left behind by a crashed daemon before binding', async () => {
    if (process.platform === 'win32') return; // stale socket FILES only exist on darwin/linux
    const storeDir = await tmpDir('byok-ctl-stale-');
    await fs.mkdir(storeDir, { recursive: true });
    const socketPath = controlSocketPath(storeDir);

    await createStaleSocketFile(socketPath);
    await expect(fs.stat(socketPath)).resolves.toBeDefined();

    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });
    expect(handle.endpoint).toBe(socketPath);

    const conn = await connectControlClient({ storeDir, productId: 'acme' });
    expect(conn.ok).toBe(true);
    if (conn.ok) conn.client.close();
  }, 10000);

  it('throws AnotherControlServerRunningError when a live listener already owns this storeDir\'s endpoint, and leaves the first daemon\'s token untouched', async () => {
    const storeDir = await tmpDir('byok-ctl-running-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });
    const originalToken = await readToken(storeDir);

    await expect(startControlServer({ storeDir, productId: 'acme', methods: noopMethods() })).rejects.toBeInstanceOf(
      AnotherControlServerRunningError,
    );

    // The first daemon must still be fully reachable — its token must not
    // have been corrupted or deleted by the second, failed attempt.
    expect(await readToken(storeDir)).toBe(originalToken);
    const conn = await connectControlClient({ storeDir, productId: 'acme' });
    expect(conn.ok).toBe(true);
    if (conn.ok) conn.client.close();
  });
});

describe('control-server: finding F9 — a post-bind token-write failure must not orphan the listener', () => {
  let handle: ControlServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it('startControlServer rejects AND the endpoint is closed — a subsequent bind at the SAME storeDir/productId succeeds', async () => {
    if (process.platform === 'win32') return; // the failure below is injected via a POSIX rename-onto-a-directory error
    const storeDir = await tmpDir('byok-ctl-token-write-fail-');
    await fs.mkdir(storeDir, { recursive: true });

    // Real, deterministic failure injection (mirrors
    // bin-start-command.test.ts's own "storeDir itself is a FILE" trick):
    // pre-create `control.token` AS A DIRECTORY. `atomicWriteFile`'s temp
    // file write succeeds (it's an unrelated, freshly-named path), but the
    // final `fs.rename(tmpPath, tokenPath)` onto an existing DIRECTORY
    // fails (EISDIR/ENOTDIR/EPERM depending on platform) — a real
    // post-bind token-write failure, not a mocked one.
    await fs.mkdir(controlTokenPath(storeDir), { recursive: true });

    await expect(startControlServer({ storeDir, productId: 'acme-f9', methods: noopMethods() })).rejects.toThrow();

    // The listener from the failed attempt must be gone — not orphaned,
    // unreachable, and blocking every future bind at this exact endpoint.
    // Prove it by actually reaching the endpoint: a fresh connect attempt
    // must be REFUSED (nothing listening), not accepted by a leftover
    // half-initialized server. (Already known non-win32 here — see the
    // early return at the top of this test.)
    const socketPath = controlSocketPath(storeDir);
    // The socket FILE was actually removed (not merely left dangling) — a
    // fresh connect attempt fails with ENOENT (no such file), not
    // ECONNREFUSED (which would mean the file still exists but nothing is
    // listening) and CERTAINLY not a successful connect (which would mean
    // the old, half-initialized listener is still alive).
    await expect(fs.stat(socketPath)).rejects.toThrow();
    await expect(connectRaw(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Clear the way for a real retry (remove the directory blocking the
    // token path — a real operator/redeploy would fix the underlying
    // condition the same way) and confirm the endpoint is genuinely free:
    // a subsequent bind at the identical storeDir/productId must succeed,
    // not fail with AnotherControlServerRunningError/EADDRINUSE against a
    // ghost listener from the first, failed attempt.
    await fs.rm(controlTokenPath(storeDir), { recursive: true, force: true });
    handle = await startControlServer({ storeDir, productId: 'acme-f9', methods: noopMethods() });

    const conn = await connectControlClient({ storeDir, productId: 'acme-f9' });
    expect(conn.ok).toBe(true);
    if (conn.ok) conn.client.close();
  });
});

describe('control-server: defensive hardening (gatekeeper advisories)', () => {
  let handle: ControlServerHandle | undefined;
  const fallbackDirectories: string[] = [];
  afterEach(async () => {
    try {
      await handle?.close();
    } finally {
      handle = undefined;
      for (const directory of fallbackDirectories.splice(0)) {
        await fs.rm(directory, { recursive: true, force: true });
      }
    }
  });

  it('the tmpdir long-path fallback socket lives inside a subdirectory that is 0700 BEFORE the socket becomes reachable', async () => {
    if (process.platform === 'win32') return; // Unix file-mode concept only
    const longStoreDir = path.join(await tmpDir('byok-ctl-perms-'), 'x'.repeat(200));
    const socketPath = controlSocketPath(longStoreDir);
    expect(path.dirname(socketPath)).not.toBe(longStoreDir); // confirms this really is the nested-fallback path, not <storeDir>/control.sock
    await expect(fs.lstat(path.dirname(socketPath))).rejects.toMatchObject({ code: 'ENOENT' });
    fallbackDirectories.push(path.dirname(socketPath));

    handle = await startControlServer({ storeDir: longStoreDir, productId: 'acme', methods: noopMethods() });
    expect(handle.endpoint).toBe(socketPath);

    const dirMode = (await fs.stat(path.dirname(socketPath))).mode & 0o777;
    expect(dirMode).toBe(0o700);

    const conn = await connectControlClient({ storeDir: longStoreDir, productId: 'acme' });
    expect(conn.ok).toBe(true);
    if (conn.ok) conn.client.close();
  });

  it('P2 re-gate hardening: refuses to bind when the tmpdir fallback directory is a SYMLINK rather than a real directory (possible attacker-controlled path in a shared temp dir)', async () => {
    if (process.platform === 'win32') return; // Unix symlink/uid concept only
    const longStoreDir = path.join(await tmpDir('byok-ctl-symlink-'), 'x'.repeat(200));
    const socketPath = controlSocketPath(longStoreDir);
    const endpointDir = path.dirname(socketPath);
    await expect(fs.lstat(endpointDir)).rejects.toMatchObject({ code: 'ENOENT' });
    fallbackDirectories.push(endpointDir);

    // Simulate an attacker pre-creating the exact deterministic byok-<hash>
    // directory name as a symlink to somewhere else, BEFORE this daemon ever
    // starts — mkdir(recursive) never throws on an existing path and never
    // fixes an existing symlink's target, so nothing upstream of the new
    // check would have caught this.
    const attackerTarget = await tmpDir('byok-ctl-symlink-target-');
    await fs.chmod(attackerTarget, 0o755);
    await fs.mkdir(path.dirname(endpointDir), { recursive: true });
    await fs.symlink(attackerTarget, endpointDir);

    const error = await startControlServer({ storeDir: longStoreDir, productId: 'acme', methods: noopMethods() }).catch((error) => error);
    expect(error).toBeInstanceOf(PrivateDirectoryRefusedError);
    expect(error).toMatchObject({ code: 'private_dir_symlink', path: endpointDir, processUid: process.getuid?.() });
    expect(error.message).toMatch(/is a symlink/);

    // Confirms this genuinely never bound inside the attacker's directory.
    expect(await fs.readdir(attackerTarget)).toEqual([]);
    expect((await fs.stat(attackerTarget)).mode & 0o777).toBe(0o755);
  });

  it('P2 re-gate hardening: refuses to bind when the tmpdir fallback directory is owned by a DIFFERENT uid (possible attacker-controlled path in a shared temp dir)', async () => {
    if (process.platform === 'win32') return; // Unix uid concept only
    const longStoreDir = path.join(await tmpDir('byok-ctl-uidmismatch-'), 'x'.repeat(200));
    const socketPath = controlSocketPath(longStoreDir);
    const endpointDir = path.dirname(socketPath);
    await expect(fs.lstat(endpointDir)).rejects.toMatchObject({ code: 'ENOENT' });
    fallbackDirectories.push(endpointDir);
    const realLstat = fs.lstat;
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, ...rest) => {
      const real = await realLstat(target, ...(rest as []));
      if (target === endpointDir) {
        // A directory genuinely owned by someone else — same shape lstat
        // would report, only the uid differs (chmod having already failed
        // silently against it is exactly the pre-fix swallowed case).
        return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: real.uid + 1 });
      }
      return real;
    });

    try {
      const error = await startControlServer({ storeDir: longStoreDir, productId: 'acme', methods: noopMethods() }).catch((error) => error);
      expect(error).toBeInstanceOf(PrivateDirectoryRefusedError);
      expect(error).toMatchObject({ code: 'private_dir_foreign_owner', path: endpointDir, processUid: process.getuid?.(), ownerUid: (process.getuid?.() ?? 0) + 1 });
      expect(error.message).toMatch(/owned by uid/);
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('binds a natural control socket even when storeDir has a foreign owner', async () => {
    if (process.platform === 'win32') return;
    const storeDir = await fs.mkdtemp('/tmp/byok-ctl-owner-');
    expect(controlSocketPath(storeDir)).toBe(path.join(storeDir, 'control.sock'));
    const realLstat = fs.lstat;
    const spy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, ...rest) => {
      const real = await realLstat(target, ...(rest as []));
      return target === storeDir ? Object.assign(Object.create(Object.getPrototypeOf(real)), real, { uid: real.uid + 1 }) : real;
    });
    try {
      handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });
      expect(handle.endpoint).toBe(path.join(storeDir, 'control.sock'));
      const conn = await connectControlClient({ storeDir, productId: 'acme' });
      expect(conn.ok).toBe(true);
      if (conn.ok) conn.client.close();
    } finally {
      spy.mockRestore();
      await handle?.close();
      await fs.rm(storeDir, { recursive: true, force: true });
    }
  });

  it('an NDJSON line exceeding MAX_LINE_BYTES closes the connection (fail-closed), never grows the buffer unbounded', async () => {
    const storeDir = await tmpDir('byok-ctl-maxline-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods() });

    const socket = await connectRaw(handle.endpoint);
    socket.on('error', () => {});
    socket.write(`{"v":1,"hello":"client","nonce":"${'a'.repeat(70 * 1024)}`); // no terminating newline, well over 64 KiB
    await waitForClose(socket, 3000);
  });

  it('caps concurrent half-open (pre-handshake) connections — beyond the cap, a new connection is closed immediately', async () => {
    const storeDir = await tmpDir('byok-ctl-halfopen-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods(), maxHalfOpenConnections: 2 });

    // Two connections that never complete their handshake occupy both slots.
    const stuck1 = await connectRaw(handle.endpoint);
    stuck1.on('error', () => {});
    const stuck2 = await connectRaw(handle.endpoint);
    stuck2.on('error', () => {});

    // A third is over the cap and must be closed immediately, without ever
    // getting a handshake timer of its own.
    const third = await connectRaw(handle.endpoint);
    third.on('error', () => {});
    await waitForClose(third, 2000);

    stuck1.destroy();
    stuck2.destroy();
  });

  it('a slot freed by a settled handshake (success or failure) can be reused by a later connection', async () => {
    const storeDir = await tmpDir('byok-ctl-halfopen-reuse-');
    handle = await startControlServer({ storeDir, productId: 'acme', methods: noopMethods(), maxHalfOpenConnections: 1 });

    // First connection completes its handshake, freeing the one slot.
    const conn = await connectControlClient({ storeDir, productId: 'acme' });
    expect(conn.ok).toBe(true);
    if (conn.ok) conn.client.close();

    // A second connection now must be able to acquire that freed slot and
    // complete its OWN handshake — not be rejected as "over cap".
    const conn2 = await connectControlClient({ storeDir, productId: 'acme' });
    expect(conn2.ok).toBe(true);
    if (conn2.ok) conn2.client.close();
  });
});
