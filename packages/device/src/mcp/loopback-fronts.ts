import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type McpLoopbackFrontDispatch = (
  request: IncomingMessage,
  response: ServerResponse,
) => void | Promise<void>;

export interface McpLoopbackFrontHostOptions {
  readonly defaultHandoffTimeoutMs?: number;
  readonly defaultMaxPendingRequests?: number;
}

export interface McpLoopbackFrontReserveOptions {
  readonly handoffTimeoutMs?: number;
  readonly maxPendingRequests?: number;
}

export interface McpLoopbackFrontReservation {
  readonly frontId: string;
  readonly url: string;
  readonly claimSecret: string;
}

export interface McpLoopbackFrontClaim {
  readonly frontId: string;
  readonly claimSecret: string;
  readonly dispatch: McpLoopbackFrontDispatch;
}

export interface McpLoopbackFrontLease {
  readonly frontId: string;
  readonly url: string;
  detach(): void;
  revoke(): void;
}

export interface McpLoopbackFrontBinding {
  readonly host: McpLoopbackFrontHost;
  readonly frontId: string;
  readonly claimSecret: string;
}

export interface McpLoopbackFrontHost {
  readonly port: number;
  readonly origin: string;
  reserve(options?: McpLoopbackFrontReserveOptions): McpLoopbackFrontReservation;
  claim(input: McpLoopbackFrontClaim): McpLoopbackFrontLease;
  revoke(frontId: string, claimSecret: string): void;
  close(): Promise<void>;
}

const PATH_PREFIX = '/mcp/';
const DEFAULT_HANDOFF_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_PENDING_REQUESTS = 32;
const CREDENTIAL_ENDED = 'CREDENTIAL_ENDED';
const QUEUE_FULL = 'MCP loopback front handoff queue full';
const ALLOWED_METHODS = new Set(['POST', 'GET', 'DELETE']);

interface ParkedRequest {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  detachListeners: () => void;
}

interface FrontEntry {
  readonly frontId: string;
  readonly url: string;
  readonly claimSecretBuf: Buffer;
  readonly handoffTimeoutMs: number;
  readonly maxPendingRequests: number;
  readonly pending: ParkedRequest[];
  readonly activeResponses: Set<ServerResponse>;
  state: 'parked' | 'claimed' | 'revoked';
  dispatch?: McpLoopbackFrontDispatch;
  activeLease?: symbol;
  handoffTimer?: ReturnType<typeof setTimeout>;
}

function positiveInt(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`MCP loopback front ${name} must be a positive integer`);
  }
  return value;
}

function secretMatches(expected: Buffer, actual: string): boolean {
  const actualBuf = Buffer.from(actual, 'utf8');
  if (actualBuf.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(expected, actualBuf);
}

function validLoopbackHeaders(request: IncomingMessage, expectedHost: string): boolean {
  let hosts = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const key = request.rawHeaders[i]!.toLowerCase();
    const val = request.rawHeaders[i + 1]!;
    if (key === 'host' && (++hosts !== 1 || val !== expectedHost)) return false;
    if (key === 'cookie') return false;
  }
  return hosts === 1;
}

function refuse(response: ServerResponse, status: number, extraHeaders?: Readonly<Record<string, string>>): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    Connection: 'close',
    'Cache-Control': 'no-store',
    'Content-Length': '0',
    ...extraHeaders,
  });
  response.end();
}

function writeJsonRpcError(response: ServerResponse, status: number, code: number, message: string): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code, message } }), 'utf8');
  response.writeHead(status, {
    Connection: 'close',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json',
    'Content-Length': String(payload.byteLength),
  });
  response.end(payload);
}

/**
 * Credential-free loopback front host (`127.0.0.1:0`). Keeps `/mcp/<token>`
 * URLs stable across upstream `McpLoopbackGateway` restarts by parking
 * requests in a bounded FIFO queue while detached and failing closed with
 * `CREDENTIAL_ENDED` on expiry or revocation.
 */
export async function startMcpLoopbackFrontHost(
  options?: McpLoopbackFrontHostOptions,
): Promise<McpLoopbackFrontHost> {
  const defaultHandoffTimeoutMs = positiveInt(
    options?.defaultHandoffTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS,
    'defaultHandoffTimeoutMs',
  );
  const defaultMaxPendingRequests = positiveInt(
    options?.defaultMaxPendingRequests ?? DEFAULT_MAX_PENDING_REQUESTS,
    'defaultMaxPendingRequests',
  );

  const frontsById = new Map<string, FrontEntry>();
  const frontsByToken = new Map<string, FrontEntry>();
  let closed = false;
  let port = 0;
  let expectedHost = '';
  let origin = '';

  function clearHandoffTimer(front: FrontEntry): void {
    if (front.handoffTimer !== undefined) {
      clearTimeout(front.handoffTimer);
      front.handoffTimer = undefined;
    }
  }

  function revokeFront(front: FrontEntry): void {
    if (front.state === 'revoked') return;
    front.state = 'revoked';
    clearHandoffTimer(front);
    front.dispatch = undefined;
    front.activeLease = undefined;
    for (const entry of front.pending.splice(0)) {
      entry.detachListeners();
      writeJsonRpcError(entry.response, 503, -32000, CREDENTIAL_ENDED);
    }
    for (const response of front.activeResponses) {
      if (!response.writableEnded && !response.destroyed) {
        response.socket?.destroy();
        response.destroy();
      }
    }
    front.activeResponses.clear();
  }

  function armHandoffTimer(front: FrontEntry): void {
    clearHandoffTimer(front);
    front.handoffTimer = setTimeout(() => {
      front.handoffTimer = undefined;
      revokeFront(front);
    }, front.handoffTimeoutMs);
    front.handoffTimer.unref();
  }

  function dispatchToFront(front: FrontEntry, request: IncomingMessage, response: ServerResponse): void {
    const dispatch = front.dispatch;
    if (dispatch === undefined || front.state !== 'claimed') {
      writeJsonRpcError(response, 503, -32000, CREDENTIAL_ENDED);
      return;
    }
    front.activeResponses.add(response);
    const cleanup = () => { front.activeResponses.delete(response); };
    response.once('close', cleanup);
    response.once('finish', cleanup);
    const fail = () => {
      if (!response.headersSent && !response.destroyed) {
        writeJsonRpcError(response, 500, -32603, 'Internal MCP loopback front error');
      } else if (!response.writableEnded && !response.destroyed) {
        response.destroy();
      }
    };
    try {
      void Promise.resolve(dispatch(request, response)).catch(fail);
    } catch {
      fail();
    }
  }

  function parkRequest(front: FrontEntry, request: IncomingMessage, response: ServerResponse): void {
    if (front.pending.length >= front.maxPendingRequests) {
      writeJsonRpcError(response, 503, -32000, QUEUE_FULL);
      return;
    }
    const entry: ParkedRequest = { request, response, detachListeners: () => {} };
    const remove = (): void => {
      const index = front.pending.indexOf(entry);
      if (index !== -1) front.pending.splice(index, 1);
      entry.detachListeners();
    };
    const onReqClose = (): void => {
      if (!request.complete || response.destroyed || request.socket?.destroyed) remove();
    };
    const onResClose = (): void => {
      if (!response.writableEnded) remove();
    };
    entry.detachListeners = () => {
      request.off('close', onReqClose);
      response.off('close', onResClose);
    };
    request.on('close', onReqClose);
    response.on('close', onResClose);
    front.pending.push(entry);
  }

  const server: Server = createServer((request, response) => {
    if (!validLoopbackHeaders(request, expectedHost)) {
      refuse(response, 403);
      return;
    }
    const rawUrl = request.url ?? '';
    const urlPath = rawUrl.split('?', 1)[0]!;
    if (!urlPath.startsWith(PATH_PREFIX) || rawUrl.includes('\\')) {
      refuse(response, 404);
      return;
    }
    const token = urlPath.slice(PATH_PREFIX.length);
    const front = token.length > 0 && !token.includes('/') ? frontsByToken.get(token) : undefined;
    if (front === undefined) {
      refuse(response, 404);
      return;
    }
    if (!ALLOWED_METHODS.has(request.method ?? '')) {
      refuse(response, 405, { Allow: 'POST, GET, DELETE' });
      return;
    }
    if (front.state === 'revoked') {
      writeJsonRpcError(response, 503, -32000, CREDENTIAL_ENDED);
      return;
    }
    if (front.state === 'parked') {
      parkRequest(front, request, response);
      return;
    }
    dispatchToFront(front, request, response);
  });
  server.on('upgrade', (_req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
  });
  server.on('connect', (_req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('MCP loopback front host failed to obtain a bound TCP port');
  }
  port = address.port;
  expectedHost = `127.0.0.1:${port}`;
  origin = `http://${expectedHost}`;

  let closing: Promise<void> | undefined;
  return {
    port,
    origin,
    reserve(reserveOptions?: McpLoopbackFrontReserveOptions): McpLoopbackFrontReservation {
      if (closed) throw new Error('MCP loopback front host is closed');
      const handoffTimeoutMs = positiveInt(
        reserveOptions?.handoffTimeoutMs ?? defaultHandoffTimeoutMs,
        'handoffTimeoutMs',
      );
      const maxPendingRequests = positiveInt(
        reserveOptions?.maxPendingRequests ?? defaultMaxPendingRequests,
        'maxPendingRequests',
      );
      const frontId = randomBytes(16).toString('hex');
      const token = randomBytes(32).toString('base64url');
      const claimSecret = randomBytes(32).toString('base64url');
      const url = `${origin}${PATH_PREFIX}${token}`;
      const front: FrontEntry = {
        frontId,
        url,
        claimSecretBuf: Buffer.from(claimSecret, 'utf8'),
        handoffTimeoutMs,
        maxPendingRequests,
        pending: [],
        activeResponses: new Set(),
        state: 'parked',
      };
      frontsById.set(frontId, front);
      frontsByToken.set(token, front);
      armHandoffTimer(front);
      return Object.freeze({ frontId, url, claimSecret });
    },
    claim(input: McpLoopbackFrontClaim): McpLoopbackFrontLease {
      const front = closed ? undefined : frontsById.get(input.frontId);
      if (front === undefined || front.state === 'revoked' || !secretMatches(front.claimSecretBuf, input.claimSecret)) {
        throw new Error('MCP loopback front claim rejected');
      }
      clearHandoffTimer(front);
      const leaseToken = Symbol(front.frontId);
      front.state = 'claimed';
      front.dispatch = input.dispatch;
      front.activeLease = leaseToken;
      for (const entry of front.pending.splice(0)) {
        entry.detachListeners();
        if (!entry.response.destroyed && !entry.response.writableEnded && !entry.request.socket?.destroyed) {
          dispatchToFront(front, entry.request, entry.response);
        }
      }
      return {
        frontId: front.frontId,
        url: front.url,
        detach(): void {
          if (front.state !== 'claimed' || front.activeLease !== leaseToken) return;
          front.state = 'parked';
          front.dispatch = undefined;
          front.activeLease = undefined;
          armHandoffTimer(front);
        },
        revoke(): void {
          if (front.activeLease !== leaseToken) return;
          revokeFront(front);
        },
      };
    },
    revoke(frontId: string, claimSecret: string): void {
      const front = frontsById.get(frontId);
      if (front === undefined || !secretMatches(front.claimSecretBuf, claimSecret)) {
        throw new Error('MCP loopback front revoke rejected');
      }
      revokeFront(front);
    },
    close(): Promise<void> {
      closed = true;
      closing ??= new Promise<void>((resolve) => {
        for (const front of frontsById.values()) revokeFront(front);
        const forceClose = setTimeout(() => server.closeAllConnections(), 50);
        forceClose.unref();
        server.close(() => {
          clearTimeout(forceClose);
          resolve();
        });
        server.closeIdleConnections();
      });
      return closing;
    },
  };
}
