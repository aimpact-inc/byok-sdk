/**
 * Dedicated `127.0.0.1`-only HTTP + WebSocket listener for mobile direct-channel
 * remote control (ADR-0079 D2/D3, #3091). Never reuses `listenLoopback`.
 *
 * Security invariants enforced at this boundary before any crypto or `HostStore` access:
 * - Binds strictly to `127.0.0.1` on `<hostStorageRoot>/host/remote-port`.
 * - Never treats `Host` header or `127.0.0.1` IP as an auth boundary (tunnels rewrite `Host`).
 * - Enforces HTTP framing hygiene on both HTTP requests and WebSocket upgrades:
 *   canonical path, empty query, no `Cookie`, no browser `Origin`, no CORS, no browser
 *   `sec-fetch-*` metadata, strict body-size cap, and a narrow route table (`404` elsewhere).
 * - Enforces listener-wide pairing and handshake admission rate limits before body reads,
 *   WebSocket upgrades, asymmetric crypto, or store lookups.
 */
import { randomInt } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import type { LoopbackPortStore } from '@byok-sdk/server';
import { filePortStore } from '../loopback-port.ts';
import type { MobileAdmissionLimiters } from './mobile-rate-limit.ts';
import { MobileWebSocketConnection, validateWebSocketUpgradeHeaders } from './mobile-ws.ts';

export const MOBILE_REMOTE_PAIR_PATH = '/remote/v1/pair';
export const MOBILE_REMOTE_WS_PATH = '/remote/v1/ws';

export const remotePortFile = (hostStorageRoot: string): string =>
  path.join(hostStorageRoot, 'host', 'remote-port');

const DEFAULT_MAX_PAIR_BODY_BYTES = 64 * 1024;
const DEFAULT_MAX_HANDSHAKE_WS_BYTES = 64 * 1024;
const DEFAULT_MAX_PENDING_WS_SOCKETS = 32;
const DEFAULT_MAX_TOTAL_WS_SOCKETS = 64;
const DEFAULT_PORT_RANGE = { min: 24000, maxExclusive: 32768 } as const;

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
} as const;

export interface MobilePairHttpResult {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface MobileRemoteListenerOptions {
  readonly portStore: LoopbackPortStore;
  readonly limiters: MobileAdmissionLimiters;
  /** Returns true only when an unredeemed, uncancelled, unexpired QR pairing window is open. */
  readonly hasActivePairing: () => boolean;
  /** Runs after framing, active-QR gate, pairing rate limit, and bounded JSON body read pass. */
  readonly handlePair: (rawBody: unknown) => Promise<MobilePairHttpResult>;
  /** Called for each admitted WebSocket connection (already upgraded after framing & listener handshake limit). */
  readonly handleWebSocket: (ws: MobileWebSocketConnection) => void;
  readonly portRange?: { readonly min: number; readonly maxExclusive: number };
  readonly maxPairBodyBytes?: number;
  readonly maxHandshakeMessageBytes?: number;
  readonly maxPendingWebSockets?: number;
  readonly maxTotalWebSockets?: number;
  readonly signal?: AbortSignal;
}

export interface MobileRemoteListener {
  readonly port: number;
  readonly localUrl: string;
  readonly wsUrl: string;
  /** Closes the listener and destroys every HTTP and WebSocket connection immediately. */
  close(): Promise<void>;
  /** Tracks a live WebSocket connection so it can be torn down immediately on close/disable. */
  readonly activeSocketCount: () => number;
}

function validatePort(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new RangeError('Invalid persisted remote listener port');
  }
  return value;
}

function sendJson(response: ServerResponse, status: number, body: unknown, extraHeaders?: Readonly<Record<string, string>>): void {
  const encoded = JSON.stringify(body);
  response.writeHead(status, {
    ...NO_STORE_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(encoded, 'utf8')),
    ...extraHeaders,
  });
  response.end(encoded);
}

function sendEmpty(response: ServerResponse, status: number, extraHeaders?: Readonly<Record<string, string>>): void {
  response.writeHead(status, {
    ...NO_STORE_HEADERS,
    Connection: 'close',
    'Content-Length': '0',
    ...extraHeaders,
  });
  response.end();
}

function rejectUpgrade(socket: Duplex, status: number, reason: string, extraHeaders?: Readonly<Record<string, string>>): void {
  const headerLines = [
    `HTTP/1.1 ${status} ${reason}`,
    'Connection: close',
    'Cache-Control: no-store',
    'Content-Length: 0',
    ...Object.entries(extraHeaders ?? {}).map(([k, v]) => `${k}: ${v}`),
    '',
    '',
  ];
  socket.end(headerLines.join('\r\n'), () => socket.destroy());
}

/**
 * Validates HTTP framing hygiene on every request and WebSocket upgrade without trusting
 * `Host` or `127.0.0.1` as an auth boundary.
 */
export function checkHttpFraming(
  request: IncomingMessage,
  maxBodyBytes: number,
  isUpgrade: boolean,
): { readonly ok: true; readonly pathname: string } | { readonly ok: false; readonly status: number } {
  const rawUrl = request.url;
  if (rawUrl === undefined || !rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(rawUrl)) {
    return { ok: false, status: 400 };
  }
  const queryIndex = rawUrl.indexOf('?');
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, 'http://127.0.0.1');
  } catch {
    return { ok: false, status: 400 };
  }
  // Require canonical path (rejects dot segments, percent-encoded slashes, etc.) and reject query strings.
  if (parsed.pathname !== rawPath || parsed.search !== '' || rawUrl.includes('#')) {
    return { ok: false, status: 404 };
  }

  let hosts = 0;
  let contentLengthCount = 0;
  let contentLengthRaw: string | undefined;
  let hasTransferEncoding = false;
  const secFetchHeaders = new Map<string, string>();

  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i]!.toLowerCase();
    const value = request.rawHeaders[i + 1]!;
    if (name === 'host') {
      hosts++;
      if (hosts !== 1 || value.trim() === '' || /[\s\u0000-\u001f\u007f]/.test(value)) {
        return { ok: false, status: 400 };
      }
    } else if (name === 'cookie') {
      return { ok: false, status: 403 };
    } else if (name === 'origin') {
      return { ok: false, status: 403 };
    } else if (name === 'access-control-request-method' || name === 'access-control-request-headers') {
      return { ok: false, status: 403 };
    } else if (name.startsWith('sec-fetch-')) {
      if (secFetchHeaders.has(name)) return { ok: false, status: 403 };
      secFetchHeaders.set(name, value);
    } else if (name === 'content-length') {
      contentLengthCount++;
      contentLengthRaw = value.trim();
    } else if (name === 'transfer-encoding') {
      hasTransferEncoding = true;
    }
  }

  if (hosts !== 1) return { ok: false, status: 400 };

  for (const [name, value] of secFetchHeaders) {
    // Node/undici native fetch sends `sec-fetch-mode: cors` and native WebSocket sends `sec-fetch-mode: websocket`,
    // without `Origin` or other browser `sec-fetch-*` metadata.
    if (!isUpgrade && name === 'sec-fetch-mode' && value === 'cors') continue;
    if (isUpgrade && name === 'sec-fetch-mode' && value === 'websocket') continue;
    return { ok: false, status: 403 };
  }

  if (request.method === 'OPTIONS') {
    return { ok: false, status: 403 };
  }

  if (contentLengthCount > 1 || (contentLengthCount > 0 && hasTransferEncoding)) {
    return { ok: false, status: 400 };
  }

  if (contentLengthRaw !== undefined) {
    if (!/^\d+$/.test(contentLengthRaw)) return { ok: false, status: 400 };
    const len = Number(contentLengthRaw);
    if (!Number.isSafeInteger(len) || len < 0) return { ok: false, status: 400 };
    if ((isUpgrade || request.method === 'GET' || request.method === 'HEAD') && len > 0) {
      return { ok: false, status: 400 };
    }
    if (len > maxBodyBytes) {
      return { ok: false, status: 413 };
    }
  } else if ((isUpgrade || request.method === 'GET' || request.method === 'HEAD') && hasTransferEncoding) {
    return { ok: false, status: 400 };
  }

  return { ok: true, pathname: parsed.pathname };
}

async function readBoundedBody(request: IncomingMessage, maxBodyBytes: number): Promise<{ readonly ok: true; readonly body: Buffer } | { readonly ok: false; readonly status: number }> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: { readonly ok: true; readonly body: Buffer } | { readonly ok: false; readonly status: number }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    request.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBodyBytes) {
        request.destroy();
        finish({ ok: false, status: 413 });
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => finish({ ok: true, body: Buffer.concat(chunks, total) }));
    request.on('error', () => finish({ ok: false, status: 400 }));
    request.on('aborted', () => finish({ ok: false, status: 400 }));
  });
}

export async function listenMobileRemote(options: MobileRemoteListenerOptions): Promise<MobileRemoteListener> {
  const range = { ...(options.portRange ?? DEFAULT_PORT_RANGE) };
  if (!Number.isInteger(range.min) || !Number.isInteger(range.maxExclusive) || range.min < 1 || range.maxExclusive > 65536 || range.min >= range.maxExclusive) {
    throw new RangeError('Invalid mobile remote port range');
  }
  const maxPairBodyBytes = options.maxPairBodyBytes ?? DEFAULT_MAX_PAIR_BODY_BYTES;
  const maxHandshakeMessageBytes = options.maxHandshakeMessageBytes ?? DEFAULT_MAX_HANDSHAKE_WS_BYTES;
  const maxPendingWebSockets = options.maxPendingWebSockets ?? DEFAULT_MAX_PENDING_WS_SOCKETS;
  const maxTotalWebSockets = options.maxTotalWebSockets ?? DEFAULT_MAX_TOTAL_WS_SOCKETS;
  const { portStore, limiters, signal } = options;

  signal?.throwIfAborted();
  const startup = async <T>(operation: Promise<T>): Promise<T> => {
    if (!signal) return operation;
    if (signal.aborted) {
      void operation.catch(() => {});
      throw signal.reason;
    }
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([operation, cancelled]);
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };

  let server: Server | undefined;
  let active = false;
  let closing: Promise<void> | undefined;
  const sockets = new Set<MobileWebSocketConnection>();
  let pendingWebSockets = 0;
  const inflightHttp = new Set<Promise<unknown>>();

  const close = (): Promise<void> => {
    active = false;
    if (closing) return closing;
    const owned = server;
    server = undefined;
    for (const ws of [...sockets]) {
      ws.destroy();
    }
    sockets.clear();
    if (!owned) return Promise.resolve();
    closing = new Promise<void>(resolve => {
      owned.close(() => resolve());
      owned.closeAllConnections();
    }).then(() => Promise.allSettled(inflightHttp)).then(() => undefined).finally(() => {
      closing = undefined;
    });
    return closing;
  };

  const onAbort = () => { void close(); };
  signal?.addEventListener('abort', onAbort, { once: true });

  const handleHttp = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!active) {
      sendEmpty(response, 503);
      return;
    }
    const framing = checkHttpFraming(request, maxPairBodyBytes, false);
    if (!framing.ok) {
      sendEmpty(response, framing.status);
      return;
    }
    if (framing.pathname === MOBILE_REMOTE_WS_PATH) {
      if (request.method !== 'GET') {
        sendEmpty(response, 405, { Allow: 'GET' });
        return;
      }
      sendEmpty(response, 426, { Upgrade: 'websocket' });
      return;
    }
    if (framing.pathname !== MOBILE_REMOTE_PAIR_PATH) {
      sendEmpty(response, 404);
      return;
    }
    if (request.method !== 'POST') {
      sendEmpty(response, 405, { Allow: 'POST' });
      return;
    }

    // Active-QR gate BEFORE reading body, crypto, or HostStore.
    if (!options.hasActivePairing()) {
      sendJson(response, 404, { error: 'pairing_inactive' });
      return;
    }

    // Mandatory non-invalidating listener-wide pairing bucket BEFORE reading body / crypto.
    const rate = limiters.consumePairingAttempt();
    if (!rate.allowed) {
      sendJson(response, 429, { error: 'rate_limit_exceeded', retryAfterMs: rate.retryAfterMs }, {
        'Retry-After': String(rate.retryAfterSeconds),
      });
      return;
    }

    const read = await readBoundedBody(request, maxPairBodyBytes);
    if (!read.ok) {
      sendEmpty(response, read.status);
      return;
    }
    if (!active) {
      sendEmpty(response, 503);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.body.toString('utf8'));
    } catch {
      sendJson(response, 400, { error: 'invalid_json' });
      return;
    }
    try {
      const outcome = await options.handlePair(parsed);
      if (response.writableEnded) return;
      sendJson(response, outcome.status, outcome.body, outcome.headers);
    } catch {
      if (!response.writableEnded) {
        sendJson(response, 500, { error: 'pairing_failed' });
      }
    }
  };

  const onRequest = (request: IncomingMessage, response: ServerResponse) => {
    const task = handleHttp(request, response);
    inflightHttp.add(task);
    void task.finally(() => inflightHttp.delete(task));
  };

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!active) {
      rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }
    if (request.method !== 'GET') {
      rejectUpgrade(socket, 405, 'Method Not Allowed');
      return;
    }
    const framing = checkHttpFraming(request, 0, true);
    if (!framing.ok) {
      rejectUpgrade(socket, framing.status, framing.status === 404 ? 'Not Found' : 'Forbidden');
      return;
    }
    if (framing.pathname !== MOBILE_REMOTE_WS_PATH) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    const wsKey = validateWebSocketUpgradeHeaders(request);
    if (wsKey === null) {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    // Mandatory listener-wide handshake start bucket BEFORE 101 Switching Protocols / crypto / store.
    const rate = limiters.consumeHandshakeUpgrade();
    if (!rate.allowed) {
      rejectUpgrade(socket, 429, 'Too Many Requests', {
        'Retry-After': String(rate.retryAfterSeconds),
      });
      return;
    }

    if (sockets.size >= maxTotalWebSockets || pendingWebSockets >= maxPendingWebSockets) {
      rejectUpgrade(socket, 429, 'Too Many Requests', { 'Retry-After': '1' });
      return;
    }

    pendingWebSockets++;
    let settledPending = false;
    const releasePending = () => {
      if (settledPending) return;
      settledPending = true;
      pendingWebSockets = Math.max(0, pendingWebSockets - 1);
    };

    const ws = MobileWebSocketConnection.accept(socket, wsKey, head, {
      maxMessageBytes: maxHandshakeMessageBytes,
    });
    sockets.add(ws);
    ws.addCloseListener(() => {
      sockets.delete(ws);
      releasePending();
    });
    const origSetMax = ws.setMaxMessageBytes.bind(ws);
    ws.setMaxMessageBytes = (limit: number) => {
      releasePending();
      origSetMax(limit);
    };

    try {
      options.handleWebSocket(ws);
    } catch {
      ws.destroy();
    }
  };

  const bind = async (selected: number) => {
    signal?.throwIfAborted();
    const candidate = createServer(onRequest);
    server = candidate;
    candidate.on('upgrade', onUpgrade);
    candidate.on('connect', (_req, socket) => {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
    });
    try {
      await startup(new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => {
          candidate.off('listening', ready);
          reject(error);
        };
        const ready = () => {
          candidate.off('error', failed);
          resolve();
        };
        candidate.once('error', failed);
        candidate.once('listening', ready);
        candidate.listen({ host: '127.0.0.1', port: selected, exclusive: true });
      }));
      signal?.throwIfAborted();
    } catch (error) {
      await close();
      throw error;
    }
  };

  try {
    const persisted = await startup(portStore.read());
    signal?.throwIfAborted();
    let selected: number;
    if (persisted !== null) {
      selected = validatePort(persisted);
      await bind(selected);
    } else {
      const tried = new Set<number>();
      let lastError: unknown;
      selected = 0;
      for (let attempt = 0; attempt < 16 && tried.size < range.maxExclusive - range.min; attempt++) {
        let candidate = randomInt(range.min, range.maxExclusive);
        while (tried.has(candidate)) {
          candidate = candidate + 1 === range.maxExclusive ? range.min : candidate + 1;
        }
        tried.add(candidate);
        try {
          await bind(candidate);
          selected = candidate;
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error;
          lastError = error;
        }
      }
      if (!selected) throw lastError;
      const winner = validatePort(await startup(portStore.claim(selected)));
      signal?.throwIfAborted();
      if (winner !== selected) {
        await close();
        selected = winner;
        await bind(selected);
      }
    }
    const confirmed = await startup(portStore.read());
    if (confirmed !== selected) throw new Error('Remote listener port assignment changed during startup');
    signal?.throwIfAborted();
    active = true;
    const localUrl = `http://127.0.0.1:${selected}`;
    return {
      port: selected,
      localUrl,
      wsUrl: `ws://127.0.0.1:${selected}${MOBILE_REMOTE_WS_PATH}`,
      activeSocketCount: () => sockets.size,
      close: async () => {
        signal?.removeEventListener('abort', onAbort);
        await close();
      },
    };
  } catch (error) {
    signal?.removeEventListener('abort', onAbort);
    await close();
    throw error;
  }
}

export { filePortStore };
