import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type ToolAuthorizationVerdict } from '@byok-sdk/runtime';
import { formatToolAuthorizationDenial } from '@byok-sdk/runtime/internal';
import type { Tool } from '@modelcontextprotocol/client';
import {
  createMcpHttpServer,
  MCP_HTTP_MAX_BODY_BYTES,
  type McpHttpServer,
} from '../mcp-server/http.js';
import { McpServerToolError } from '../mcp-server/index.js';
import type { McpServerToolDefinition, McpServerToolHandler } from '../mcp-server/types.js';
import type { McpHttpServerConfig, McpRemoteClient, McpToolsetConnection } from '@byok-sdk/runtime';
import { type McpServerSpec } from '@byok-sdk/runtime';
import { McpStdioClient } from '@byok-sdk/runtime/internal';
import type { McpLoopbackFrontBinding, McpLoopbackFrontLease } from './loopback-fronts.js';
import { normalizeMcpToolSchemaForGemini } from './schema-normalizer.js';

export type McpGatewaySchemaDialect = 'preserve' | 'gemini';

export type McpLoopbackGatewayUpstream =
  | {
    readonly kind?: 'spec';
    readonly spec: McpServerSpec;
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly callTimeoutMs?: number;
    readonly exposeTool?: (name: string) => boolean;
    /** Every tool name the upstream lists, before `exposeTool`, each time the gateway connects to it. */
    readonly onListed?: (names: readonly string[]) => void;
    readonly authorize?: (call: Parameters<McpServerToolHandler>[0]) => Promise<ToolAuthorizationVerdict>;
  }
  | {
    readonly kind: 'connection';
    readonly connection: McpToolsetConnection;
    readonly callTimeoutMs?: number;
    readonly exposeTool?: (name: string) => boolean;
    /** Every tool name the upstream lists, before `exposeTool`, each time the gateway connects to it. */
    readonly onListed?: (names: readonly string[]) => void;
    readonly authorize: (call: Parameters<McpServerToolHandler>[0]) => Promise<ToolAuthorizationVerdict>;
  }
  | {
    readonly kind: 'custom';
    readonly serverInfo: { readonly name: string; readonly version: string };
    readonly tools: readonly McpServerToolDefinition[];
    readonly callTool: McpServerToolHandler;
  };

export interface McpLoopbackGatewayOptions {
  readonly servers: Readonly<Record<string, McpLoopbackGatewayUpstream>>;
  readonly fronts?: Readonly<Record<string, McpLoopbackFrontBinding>>;
  readonly baseEnv?: Readonly<Record<string, string>>;
  readonly schemaDialect?: McpGatewaySchemaDialect;
  readonly maxBodyBytes?: number;
}

export interface McpLoopbackGateway {
  readonly port: number;
  /** Zero-secret capability URL configs (`{ type: 'http', url }`), safe for every CLI. */
  readonly servers: Readonly<Record<string, McpHttpServerConfig>>;
  /** Revokes one server route and immediately aborts every in-flight upstream call on it. */
  revokeServer(name: string): Promise<void>;
  /**
   * Revokes all routes, aborts all in-flight calls, and closes the loopback listener. Idempotent.
   * When `preserveFronts` is true, detaches external front leases so a replacement gateway can
   * re-claim the same capability URLs instead of revoking them.
   */
  close(options?: { readonly preserveFronts?: boolean }): Promise<void>;
}

const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const UPSTREAM_CANCEL_DRAIN_TIMEOUT_MS = 500;
const PATH_PREFIX = '/mcp/';

interface RouteState {
  readonly name: string;
  readonly token: string;
  readonly origin: string;
  readonly stateless: boolean;
  readonly upstream: McpLoopbackGatewayUpstream;
  readonly activeCalls: Set<AbortController>;
  readonly activeUpstreamCalls: Set<Promise<void>>;
  revoked: boolean;
  revoking?: Promise<void>;
  frontLease?: McpLoopbackFrontLease;
  client?: McpRemoteClient;
  unsubscribe?: () => void;
  connectAbort?: AbortController;
  httpServer?: McpHttpServer;
  preparing?: Promise<McpHttpServer>;
}

async function waitForSettledWithTimeout(
  pending: readonly Promise<void>[],
  timeoutMs: number,
): Promise<void> {
  if (pending.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(pending),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function refuse(response: ServerResponse, status: number, message = ''): void {
  const payload = Buffer.from(message, 'utf8');
  response.writeHead(status, {
    Connection: 'close',
    'Cache-Control': 'no-store',
    'Content-Length': String(payload.byteLength),
  });
  response.end(payload);
}

function validLoopbackHost(request: IncomingMessage, expectedHost: string): boolean {
  if (!request.url?.startsWith(PATH_PREFIX) || request.url.includes('\\')) return false;
  let hosts = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const key = request.rawHeaders[i]!.toLowerCase();
    const val = request.rawHeaders[i + 1]!;
    if (key === 'host' && (++hosts !== 1 || val !== expectedHost)) return false;
    if (key === 'cookie') return false;
  }
  return hosts === 1;
}

function normalizeToolDefinition(
  tool: Tool | McpServerToolDefinition,
  dialect: McpGatewaySchemaDialect,
): McpServerToolDefinition {
  const rawInput = (tool.inputSchema !== null && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema))
    ? tool.inputSchema as Readonly<Record<string, unknown>>
    : { type: 'object' };
  const inputSchema = dialect === 'gemini' ? normalizeMcpToolSchemaForGemini(rawInput) : rawInput;
  const rawOutput = tool.outputSchema !== null && typeof tool.outputSchema === 'object' && !Array.isArray(tool.outputSchema)
    ? tool.outputSchema as Readonly<Record<string, unknown>>
    : undefined;
  const outputSchema = rawOutput === undefined
    ? undefined
    : dialect === 'gemini' ? normalizeMcpToolSchemaForGemini(rawOutput) : rawOutput;
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.title === undefined ? {} : { title: tool.title }),
    ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    inputSchema,
    ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
  };
}

async function readRequestBody(request: IncomingMessage, maxBytes: number): Promise<Buffer | 'too_large'> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) return 'too_large';
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

async function writeFetchResponse(response: ServerResponse, webResponse: Response): Promise<void> {
  const headers: Record<string, string> = {};
  webResponse.headers.forEach((value, key) => { headers[key] = value; });
  response.writeHead(webResponse.status, headers);
  if (webResponse.body === null) {
    response.end();
    return;
  }
  const reader = webResponse.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (response.destroyed || response.writableEnded) break;
      response.write(value);
    }
  } catch {
    // Stream aborted during credential revocation or client disconnect.
  } finally {
    reader.releaseLock();
    if (!response.writableEnded) response.end();
  }
}

/**
 * Per-task loopback Streamable HTTP MCP gateway (`127.0.0.1:0`).
 *
 * Exposes zero-secret capability URLs (`/mcp/<256-bit-token>`) to Agent CLIs,
 * injects upstream `env`/`headers` strictly inside the gateway, enforces
 * `approveTools` allowlists and Host call authorization before dispatch, optionally
 * normalizes tool schemas for Gemini/Antigravity within 16 MiB, and aborts all
 * in-flight upstream tool calls immediately upon revocation or teardown.
 */
export async function startMcpLoopbackGateway(
  options: McpLoopbackGatewayOptions,
): Promise<McpLoopbackGateway> {
  const dialect = options.schemaDialect ?? 'preserve';
  const maxBodyBytes = options.maxBodyBytes ?? MCP_HTTP_MAX_BODY_BYTES;
  const baseEnv = options.baseEnv ?? {};
  const routesByToken = new Map<string, RouteState>();
  const routesByName = new Map<string, RouteState>();
  let closed = false;
  let port = 0;
  let origin = '';
  let expectedHost = '';

  async function buildHttpServer(route: RouteState): Promise<McpHttpServer> {
    if (route.revoked || closed) throw new Error('CREDENTIAL_ENDED');
    let serverInfo: { readonly name: string; readonly version: string };
    let rawTools: readonly (Tool | McpServerToolDefinition)[];
    let invokeUpstream: McpServerToolHandler;

    if (route.upstream.kind === 'custom') {
      serverInfo = route.upstream.serverInfo;
      rawTools = route.upstream.tools;
      invokeUpstream = route.upstream.callTool;
    } else {
      const connectAbort = new AbortController();
      route.connectAbort = connectAbort;
      const upstream = route.upstream;
      let client: McpRemoteClient | undefined;
      try {
        if (upstream.kind === 'connection') {
          client = await upstream.connection.connect(connectAbort.signal);
          if (connectAbort.signal.aborted) {
            await client.close().catch(() => {});
            throw new Error('CREDENTIAL_ENDED');
          }
          route.client = client;
        } else {
          const local = new McpStdioClient(upstream.spec, {
            label: `MCP gateway upstream "${route.name}"`,
            env: upstream.env ?? baseEnv,
            ...(upstream.cwd === undefined ? {} : { cwd: upstream.cwd }),
          });
          route.client = client = local;
          await local.connect(connectAbort.signal);
        }
        const discovered = await client.listTools(connectAbort.signal);
        connectAbort.signal.throwIfAborted();
        rawTools = discovered;
        upstream.onListed?.(discovered.map(tool => tool.name));
        serverInfo = client.serverInfo();
        const timeoutMs = upstream.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
        const connected = client;
        invokeUpstream = async (call) => await connected.callTool(call.name, call.arguments, {
          signal: call.signal,
          timeoutMs,
          // Keep the tool definition we actually authorized; refreshing it can replay a call.
          ...(upstream.kind === 'connection' ? { toolDefinition: discovered.find(tool => tool.name === call.name) } : {}),
        }) as Record<string, unknown>;
      } catch (error) {
        if (client && route.client === client) {
          route.client = undefined;
          await client.close().catch(() => {});
        }
        throw error;
      } finally {
        if (route.connectAbort === connectAbort) route.connectAbort = undefined;
      }
    }

    const tools = rawTools
      .filter((tool) => route.upstream.kind === 'custom' || route.upstream.exposeTool?.(tool.name) !== false)
      .map((tool) => normalizeToolDefinition(tool, dialect));

    const httpServer = createMcpHttpServer({
      origin: route.origin,
      ...(route.stateless ? { sessionMode: 'stateless' as const } : {}),
      allowEmptyTools: true,
      maxBodyBytes,
      serverInfo,
      tools,
      callTool: async (call) => {
        if (route.revoked || closed) {
          throw new McpServerToolError(-32000, 'CREDENTIAL_ENDED');
        }
        const callAbort = new AbortController();
        route.activeCalls.add(callAbort);
        const signal = AbortSignal.any([call.signal, callAbort.signal]);
        try {
          const request = { ...call, signal };
          const verdict = route.upstream.kind === 'custom' ? undefined : await route.upstream.authorize?.(request);
          if (verdict?.decision === 'deny') {
            return {
              isError: true,
              content: [{ type: 'text', text: formatToolAuthorizationDenial(verdict) }],
              structuredContent: { code: verdict.code, reason: verdict.reason },
            };
          }
          if (route.upstream.kind === 'connection' && verdict?.decision !== 'allow') {
            throw new McpServerToolError(-32000, 'Tool authorization unavailable');
          }
          signal.throwIfAborted();
          const upstreamCall = invokeUpstream(request);
          if (route.upstream.kind !== 'custom') {
            let settled!: Promise<void>;
            const remove = () => { route.activeUpstreamCalls.delete(settled); };
            settled = upstreamCall.then(remove, remove);
            route.activeUpstreamCalls.add(settled);
          }
          return await upstreamCall;
        } finally {
          route.activeCalls.delete(callAbort);
        }
      },
    });
    if (route.revoked || closed) {
      httpServer.close();
      throw new Error('CREDENTIAL_ENDED');
    }
    route.httpServer = httpServer;
    return httpServer;
  }

  function ensureHttpServer(route: RouteState): Promise<McpHttpServer> {
    if (route.httpServer !== undefined) return Promise.resolve(route.httpServer);
    route.preparing ??= buildHttpServer(route).catch((error) => {
      route.preparing = undefined;
      throw error;
    });
    return route.preparing;
  }

  function revokeRoute(route: RouteState, preserveFront = false): Promise<void> {
    if (route.revoking !== undefined) return route.revoking;
    route.revoked = true;
    route.unsubscribe?.();
    if (preserveFront) route.frontLease?.detach();
    else route.frontLease?.revoke();
    const reason = new Error('CREDENTIAL_ENDED');
    route.connectAbort?.abort(reason);
    for (const controller of route.activeCalls) controller.abort(reason);
    route.activeCalls.clear();
    route.httpServer?.close();
    route.httpServer = undefined;
    const client = route.client;
    route.client = undefined;
    const pendingCalls = [...route.activeUpstreamCalls];
    route.revoking = (async () => {
      if (client === undefined) return;
      // Host-side abort and downstream HTTP teardown already ran synchronously above;
      // wait briefly for in-flight upstream abort settlement before closing the client.
      if (pendingCalls.length > 0) {
        await waitForSettledWithTimeout(pendingCalls, UPSTREAM_CANCEL_DRAIN_TIMEOUT_MS);
      }
      await client.close().catch(() => {});
    })();
    return route.revoking;
  }

  const handleRouteRequest = async (
    route: RouteState,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const revokedStatus = route.frontLease !== undefined ? 503 : 403;
    if (route.revoked || closed) {
      refuse(response, revokedStatus, 'CREDENTIAL_ENDED');
      return;
    }
    const method = request.method ?? 'GET';
    let body: Buffer | undefined;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') {
      const read = await readRequestBody(request, maxBodyBytes);
      if (read === 'too_large') {
        refuse(response, 413);
        return;
      }
      body = read;
    }
    let httpServer: McpHttpServer;
    try {
      httpServer = await ensureHttpServer(route);
    } catch {
      const ended = route.revoked || closed;
      refuse(response, ended ? revokedStatus : 503, ended ? 'CREDENTIAL_ENDED' : 'MCP upstream unavailable');
      return;
    }
    if (route.revoked || closed) {
      refuse(response, revokedStatus, 'CREDENTIAL_ENDED');
      return;
    }
    const headers = new Headers();
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      headers.append(request.rawHeaders[i]!, request.rawHeaders[i + 1]!);
    }
    const webRequest = new Request(`${route.origin}${request.url}`, {
      method,
      headers,
      ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
    });
    const webResponse = await httpServer.fetch(webRequest);
    await writeFetchResponse(response, webResponse);
  };

  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (closed || !validLoopbackHost(request, expectedHost)) {
      refuse(response, 403);
      return;
    }
    const urlPath = request.url!.split('?', 1)[0]!;
    const token = urlPath.slice(PATH_PREFIX.length);
    const route = token.length > 0 && !token.includes('/') ? routesByToken.get(token) : undefined;
    if (route === undefined) {
      refuse(response, 404);
      return;
    }
    await handleRouteRequest(route, request, response);
  };

  const serverEntries = Object.entries(options.servers);
  const needsOwnListener = serverEntries.some(([name]) => options.fronts?.[name] === undefined);
  let server: Server | undefined;
  if (needsOwnListener) {
    const boundServer = createServer((request, response) => {
      void handleRequest(request, response).catch(() => {
        if (!response.headersSent) refuse(response, 500);
        else if (!response.writableEnded) response.end();
      });
    });
    boundServer.on('upgrade', (_req, socket) => {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
    });
    boundServer.on('connect', (_req, socket) => {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n', () => socket.destroy());
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { boundServer.off('listening', onListening); reject(error); };
      const onListening = () => { boundServer.off('error', onError); resolve(); };
      boundServer.once('error', onError);
      boundServer.once('listening', onListening);
      boundServer.listen({ host: '127.0.0.1', port: 0, exclusive: true });
    });

    const address = boundServer.address();
    if (address === null || typeof address === 'string') {
      boundServer.close();
      throw new Error('MCP loopback gateway failed to obtain a bound TCP port');
    }
    server = boundServer;
    port = address.port;
    expectedHost = `127.0.0.1:${port}`;
    origin = `http://${expectedHost}`;
  }

  const projected: Record<string, McpHttpServerConfig> = {};
  const claimedLeases: McpLoopbackFrontLease[] = [];
  try {
    for (const [name, upstream] of serverEntries) {
      const front = options.fronts?.[name];
      const token = front === undefined ? randomBytes(32).toString('base64url') : '';
      const state: RouteState = {
        name,
        token,
        origin: front === undefined ? origin : front.host.origin,
        stateless: front !== undefined,
        upstream,
        activeCalls: new Set(),
        activeUpstreamCalls: new Set(),
        revoked: false,
      };
      routesByName.set(name, state);
      if (upstream.kind === 'connection') {
        const { signal } = upstream.connection;
        if (signal.aborted) throw new Error('CREDENTIAL_ENDED');
        const revoke = () => { void revokeRoute(state); };
        signal.addEventListener('abort', revoke, { once: true });
        state.unsubscribe = () => signal.removeEventListener('abort', revoke);
      }
      if (front !== undefined) {
        const lease = front.host.claim({
          frontId: front.frontId,
          claimSecret: front.claimSecret,
          dispatch: (request, response) => handleRouteRequest(state, request, response),
        });
        state.frontLease = lease;
        claimedLeases.push(lease);
        projected[name] = Object.freeze({ type: 'http' as const, url: lease.url });
      } else {
        routesByToken.set(token, state);
        projected[name] = Object.freeze({ type: 'http' as const, url: `${origin}${PATH_PREFIX}${token}` });
      }
    }
  } catch (error) {
    closed = true;
    for (const lease of claimedLeases) lease.detach();
    await Promise.all([...routesByName.values()].map((route) => revokeRoute(route, true)));
    if (server !== undefined) {
      const boundServer = server;
      await new Promise<void>((resolve) => {
        boundServer.close(() => resolve());
        boundServer.closeAllConnections();
      });
    }
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    port,
    servers: Object.freeze(projected),
    async revokeServer(name: string): Promise<void> {
      const route = routesByName.get(name);
      if (route !== undefined) await revokeRoute(route);
    },
    close(closeOptions?: { readonly preserveFronts?: boolean }): Promise<void> {
      const preserveFronts = closeOptions?.preserveFronts === true;
      if (closing === undefined) {
        if (preserveFronts) {
          for (const route of routesByName.values()) route.frontLease?.detach();
        }
        closed = true;
        closing = Promise.all([...routesByName.values()].map((route) => revokeRoute(route, preserveFronts))).then(
          () => server === undefined
            ? undefined
            : new Promise<void>((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections();
              }),
        );
      }
      return closing;
    },
  };
}
