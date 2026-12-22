import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAdapter } from '../adapters/antigravity/agy-adapter';
import { CursorAdapter } from '../adapters/cursor/cursor-adapter';
import { connectMcpHttp } from '../daemon/remote-mcp-oauth';
import { McpToolsetRegistry } from '../daemon/toolset-registry';
import { McpStdioClient } from '../mcp/client';
import { startMcpLoopbackFrontHost, type McpLoopbackFrontHost } from '../mcp/loopback-fronts';
import { startMcpLoopbackGateway, type McpLoopbackGateway } from '../mcp/loopback-gateway';
import { MCP_SCHEMA_NORMALIZE_MAX_BYTES, normalizeMcpToolSchemaForGemini } from '../mcp/schema-normalizer';
import { createMcpHttpServer } from '../mcp-server/http';

const FIXTURE_SERVER = path.resolve(import.meta.dirname, 'fixtures/mcp-fixture-server.mjs');
const FAKE_GROK = path.resolve(import.meta.dirname, 'fixtures/fake-acp-agent.mjs');
const FAKE_CURSOR = path.resolve(import.meta.dirname, 'fixtures/fake-cursor-agent.mjs');

const gateways: McpLoopbackGateway[] = [];
const frontHosts: McpLoopbackFrontHost[] = [];
const httpServers: Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (gateways.length > 0) await gateways.pop()!.close().catch(() => {});
  while (frontHosts.length > 0) await frontHosts.pop()!.close().catch(() => {});
  while (httpServers.length > 0) {
    const server = httpServers.pop()!;
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
  }
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  vi.unstubAllEnvs();
});

async function startUpstreamHttpMcp(expectedAuth: string): Promise<{ url: string; seenAuth: string[] }> {
  const seenAuth: string[] = [];
  let port = 0;
  let mcpHttp: ReturnType<typeof createMcpHttpServer> | undefined;
  const server = createServer(async (req, res) => {
    seenAuth.push(req.headers.authorization ?? '');
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'Content-Length': '0' });
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    const webReq = new Request(`http://127.0.0.1:${port}${req.url}`, {
      method: req.method ?? 'POST',
      headers,
      ...(chunks.length > 0 ? { body: new Uint8Array(Buffer.concat(chunks)) } : {}),
    });
    const webRes = await mcpHttp!.fetch(webReq);
    const outHeaders: Record<string, string> = {};
    webRes.headers.forEach((v, k) => { outHeaders[k] = v; });
    const body = Buffer.from(await webRes.arrayBuffer());
    res.writeHead(webRes.status, outHeaders);
    res.end(body);
  });
  httpServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
  });
  port = (server.address() as { port: number }).port;
  mcpHttp = createMcpHttpServer({
    origin: `http://127.0.0.1:${port}`,
    serverInfo: { name: 'upstream-http', version: '1.0.0' },
    tools: [
      {
        name: 'allowed_tool',
        description: 'Approved upstream tool',
        inputSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: {
            query: { type: ['string', 'null'] },
            unionVal: { type: ['string', 'number'] },
            tag: { const: 'v1' },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'blocked_tool',
        description: 'Another upstream tool',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    callTool: async ({ name, arguments: args }) => ({
      content: [{ type: 'text', text: JSON.stringify({ ok: true, name, args }) }],
    }),
  });
  return { url: `http://127.0.0.1:${port}/mcp`, seenAuth };
}

interface SlowUpstreamHttpMcp {
  readonly url: string;
  readonly callRequestIds: (string | number)[];
  readonly cancellations: Array<{ readonly requestId?: unknown; readonly reason?: unknown }>;
  readonly toolStarted: Promise<void>;
  readonly toolAborted: Promise<void>;
  readonly cancellationReceived: Promise<void>;
  readonly closeServer: () => void;
}

async function startSlowUpstreamHttpMcp(
  options: { readonly stallCancellation?: boolean } = {},
): Promise<SlowUpstreamHttpMcp> {
  const callRequestIds: (string | number)[] = [];
  const cancellations: Array<{ readonly requestId?: unknown; readonly reason?: unknown }> = [];
  const toolStarted = Promise.withResolvers<void>();
  const toolAborted = Promise.withResolvers<void>();
  const cancellationReceived = Promise.withResolvers<void>();
  let port = 0;
  let mcpHttp: ReturnType<typeof createMcpHttpServer> | undefined;

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const bodyBuffer = Buffer.concat(chunks);
    if (bodyBuffer.byteLength > 0) {
      try {
        const parsed = JSON.parse(bodyBuffer.toString('utf8')) as {
          method?: unknown;
          id?: unknown;
          params?: { requestId?: unknown; reason?: unknown };
        };
        if (parsed.method === 'tools/call' && (typeof parsed.id === 'string' || typeof parsed.id === 'number')) {
          callRequestIds.push(parsed.id);
        } else if (parsed.method === 'notifications/cancelled') {
          cancellations.push({ requestId: parsed.params?.requestId, reason: parsed.params?.reason });
          cancellationReceived.resolve();
          if (options.stallCancellation) {
            // Intentionally hold the response open so teardown must rely on its bounded flush timeout.
            return;
          }
        }
      } catch {
        // Forward non-JSON payloads to the MCP handler unchanged.
      }
    }
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) headers.append(req.rawHeaders[i]!, req.rawHeaders[i + 1]!);
    const webReq = new Request(`http://127.0.0.1:${port}${req.url}`, {
      method: req.method ?? 'POST',
      headers,
      ...(bodyBuffer.byteLength > 0 ? { body: new Uint8Array(bodyBuffer) } : {}),
    });
    const webRes = await mcpHttp!.fetch(webReq);
    const outHeaders: Record<string, string> = {};
    webRes.headers.forEach((v, k) => { outHeaders[k] = v; });
    const body = Buffer.from(await webRes.arrayBuffer());
    res.writeHead(webRes.status, outHeaders);
    res.end(body);
  });
  httpServers.push(server);
  server.once('close', () => { mcpHttp?.close(); });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => resolve());
  });
  port = (server.address() as { port: number }).port;
  mcpHttp = createMcpHttpServer({
    origin: `http://127.0.0.1:${port}`,
    serverInfo: { name: 'slow-upstream-http', version: '1.0.0' },
    tools: [
      {
        name: 'slow_tool',
        description: 'Holds until cancelled',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    callTool: ({ signal }) => new Promise((_resolve, reject) => {
      toolStarted.resolve();
      const onAbort = () => {
        toolAborted.resolve();
        reject(new Error('upstream aborted'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }),
  });
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    callRequestIds,
    cancellations,
    toolStarted: toolStarted.promise,
    toolAborted: toolAborted.promise,
    cancellationReceived: cancellationReceived.promise,
    closeServer: () => { server.close(); },
  };
}

describe('normalizeMcpToolSchemaForGemini', () => {
  it('rewrites nullable and union type arrays, strips $schema, and enforces the 16 MiB cap', () => {
    const normalized = normalizeMcpToolSchemaForGemini({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        nullableText: { type: ['string', 'null'], description: 'Nullable text' },
        multi: { type: ['string', 'integer'], description: 'Multi type' },
        nullableMulti: { type: ['string', 'number', 'null'] },
      },
    });
    expect(normalized).toEqual({
      type: 'object',
      properties: {
        nullableText: { type: 'string', nullable: true, description: 'Nullable text' },
        multi: { anyOf: [{ type: 'string' }, { type: 'integer' }], description: 'Multi type' },
        nullableMulti: { anyOf: [{ type: 'string' }, { type: 'number' }], nullable: true },
      },
    });
    const oversized = { type: 'object', description: 'x'.repeat(MCP_SCHEMA_NORMALIZE_MAX_BYTES + 16) };
    expect(() => normalizeMcpToolSchemaForGemini(oversized)).toThrow(RangeError);
  });
});

describe('McpLoopbackGateway', () => {
  it('projects zero-secret capability URLs, injects upstream headers, and normalizes Gemini schemas', async () => {
    const secret = 'Bearer upstream-super-secret-token';
    const upstream = await startUpstreamHttpMcp(secret);
    const gateway = await startMcpLoopbackGateway({
      schemaDialect: 'gemini',
      servers: {
        crm: {
          spec: { type: 'http', url: upstream.url, headers: { Authorization: secret } },
        },
      },
    });
    gateways.push(gateway);

    const projected = gateway.servers.crm!;
    expect(projected.type).toBe('http');
    expect(projected.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${gateway.port}/mcp/[A-Za-z0-9_-]{40,}$`));
    expect(projected.headers).toBeUndefined();
    expect(JSON.stringify(projected)).not.toContain('upstream-super-secret-token');

    const client = new McpStdioClient(projected, { label: 'gateway-test', env: {} });
    await client.connect();
    try {
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['allowed_tool', 'blocked_tool']);
      const schema = tools[0]!.inputSchema as Record<string, unknown>;
      expect(schema.$schema).toBeUndefined();
      expect((schema.properties as Record<string, Record<string, unknown>>).query).toEqual({ type: 'string', nullable: true });
      expect((schema.properties as Record<string, Record<string, unknown>>).unionVal).toEqual({
        anyOf: [{ type: 'string' }, { type: 'number' }],
      });

      const okResult = await client.callTool('allowed_tool', { query: 'acme' });
      expect(okResult.isError).not.toBe(true);
      expect(JSON.stringify(okResult.content)).toContain('acme');
      expect(upstream.seenAuth.length).toBeGreaterThan(0);
      expect(upstream.seenAuth.every((header) => header === secret)).toBe(true);

      await expect(client.callTool('blocked_tool', {})).resolves.toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('blocked_tool') }],
      });
    } finally {
      await client.close();
    }
  });

  it('proxies stdio servers with secret env kept inside the gateway', async () => {
    const gateway = await startMcpLoopbackGateway({
      servers: {
        stdioSrv: {
          spec: {
            command: process.execPath,
            args: [FIXTURE_SERVER, JSON.stringify({})],
            env: { GATEWAY_ONLY_SECRET: 'hidden-secret' },
          },
        },
      },
    });
    gateways.push(gateway);

    expect(gateway.servers.stdioSrv!.headers).toBeUndefined();
    const client = new McpStdioClient(gateway.servers.stdioSrv!, { label: 'stdio-gw', env: {} });
    await client.connect();
    try {
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(['find_leads', 'echo']);
      const res = await client.callTool('echo', { text: 'hello' });
      expect(JSON.stringify(res.content)).toContain('hello');
      await expect(client.callTool('find_leads', { query: 'x' })).resolves.toMatchObject({
        content: [{ type: 'text', text: expect.stringContaining('find_leads') }],
      });
    } finally {
      await client.close();
    }
  });

  it('closes a late Host client if the connection was revoked during startup', async () => {
    const lifetime = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const ready = Promise.withResolvers<void>();
    const close = vi.fn(async () => {});
    const listTools = vi.fn(async () => []);
    const gateway = await startMcpLoopbackGateway({ servers: {
      docs: {
        kind: 'connection', authorize: async () => ({ decision: 'allow' }),
        connection: {
          signal: lifetime.signal,
          async connect(signal) {
            started.resolve(signal);
            await ready.promise;
            return { serverInfo: () => ({ name: 'docs', version: '1' }), listTools,
              callTool: async () => ({ content: [] }), close };
          },
        },
      },
    } });
    gateways.push(gateway);
    const pending = fetch(gateway.servers.docs!.url);
    const signal = await started.promise;
    lifetime.abort();
    expect(signal.aborted).toBe(true);
    ready.resolve();
    expect((await pending).status).toBe(403);
    expect(listTools).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('aborts in-flight calls immediately on revokeServer and refuses subsequent requests with 403 CREDENTIAL_ENDED', async () => {
    let signalAborted = false;
    let callStarted!: () => void;
    const started = new Promise<void>((resolve) => { callStarted = resolve; });

    const gateway = await startMcpLoopbackGateway({
      servers: {
        slow: {
          kind: 'custom',
          serverInfo: { name: 'slow', version: '1.0.0' },
          tools: [{ name: 'wait', inputSchema: { type: 'object' } }],
          callTool: ({ signal }) => new Promise((_resolve, reject) => {
            callStarted();
            signal.addEventListener('abort', () => {
              signalAborted = true;
              reject(new Error('CREDENTIAL_ENDED'));
            }, { once: true });
          }),
        },
      },
    });
    gateways.push(gateway);

    const url = gateway.servers.slow!.url;
    // Bad Host and Cookie are refused before reaching the MCP handler.
    const cookieRes = await fetch(url, { method: 'POST', headers: { Cookie: 'sid=1', 'Content-Type': 'application/json' }, body: '{}' });
    expect(cookieRes.status).toBe(403);

    const client = new McpStdioClient(gateway.servers.slow!, { label: 'abort-test', env: {} });
    await client.connect();
    const inFlight = client.callTool('wait', {});
    await started;
    await gateway.revokeServer('slow');
    await expect(inFlight).rejects.toThrow();
    expect(signalAborted).toBe(true);

    const afterRevoke = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(afterRevoke.status).toBe(403);
    expect(await afterRevoke.text()).toBe('CREDENTIAL_ENDED');
    await client.close().catch(() => {});
  });

  it('flushes notifications/cancelled to an HTTP upstream on revokeServer and connection abort', async () => {
    const specUpstream = await startSlowUpstreamHttpMcp();
    const specGateway = await startMcpLoopbackGateway({
      servers: {
        slow: { spec: { type: 'http', url: specUpstream.url } },
      },
    });
    gateways.push(specGateway);

    const specClient = new McpStdioClient(specGateway.servers.slow!, { label: 'spec-cancel-test', env: {} });
    await specClient.connect();
    try {
      const inFlight = specClient.callTool('slow_tool', {});
      const inFlightError = inFlight.then(() => undefined, (error: unknown) => error);
      await specUpstream.toolStarted;
      await specGateway.revokeServer('slow');
      expect(await inFlightError).toBeInstanceOf(Error);
      await specUpstream.toolAborted;
      expect(specUpstream.cancellations).toHaveLength(1);
      expect(specUpstream.cancellations[0]!.requestId).toBe(specUpstream.callRequestIds[0]);
      expect(String(specUpstream.cancellations[0]!.reason)).toContain('CREDENTIAL_ENDED');
    } finally {
      await specClient.close().catch(() => {});
    }

    const connUpstream = await startSlowUpstreamHttpMcp();
    const lifetime = new AbortController();
    const connGateway = await startMcpLoopbackGateway({
      servers: {
        slowConn: {
          kind: 'connection',
          authorize: async () => ({ decision: 'allow' }),
          connection: {
            signal: lifetime.signal,
            connect: (signal) => connectMcpHttp({ type: 'http', url: connUpstream.url }, signal),
          },
        },
      },
    });
    gateways.push(connGateway);

    const connClient = new McpStdioClient(connGateway.servers.slowConn!, { label: 'conn-cancel-test', env: {} });
    await connClient.connect();
    try {
      const inFlight = connClient.callTool('slow_tool', {});
      const inFlightError = inFlight.then(() => undefined, (error: unknown) => error);
      await connUpstream.toolStarted;
      lifetime.abort();
      await connGateway.close();
      expect(await inFlightError).toBeInstanceOf(Error);
      await connUpstream.toolAborted;
      expect(connUpstream.cancellations).toHaveLength(1);
      expect(connUpstream.cancellations[0]!.requestId).toBe(connUpstream.callRequestIds[0]);
      expect(String(connUpstream.cancellations[0]!.reason)).toContain('CREDENTIAL_ENDED');
    } finally {
      await connClient.close().catch(() => {});
    }
  });

  it('aborts Host-side calls immediately and bounds teardown when the upstream stalls on notifications/cancelled', async () => {
    const upstream = await startSlowUpstreamHttpMcp({ stallCancellation: true });
    const gateway = await startMcpLoopbackGateway({
      servers: {
        stalled: { spec: { type: 'http', url: upstream.url } },
      },
    });
    gateways.push(gateway);

    const client = new McpStdioClient(gateway.servers.stalled!, { label: 'stalled-cancel-test', env: {} });
    await client.connect();
    try {
      const inFlight = client.callTool('slow_tool', {});
      const inFlightError = inFlight.then(() => undefined, (error: unknown) => error);
      await upstream.toolStarted;
      const startedAt = performance.now();
      const revoking = gateway.revokeServer('stalled');
      expect(await inFlightError).toBeInstanceOf(Error);
      expect(performance.now() - startedAt).toBeLessThan(250);
      await upstream.cancellationReceived;
      expect(upstream.cancellations).toHaveLength(1);
      await revoking;
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    } finally {
      await client.close().catch(() => {});
    }
  });

  it('tears down cleanly and promptly when the upstream transport is already closed before revocation', async () => {
    const upstream = await startSlowUpstreamHttpMcp();
    const gateway = await startMcpLoopbackGateway({
      servers: {
        dead: { spec: { type: 'http', url: upstream.url } },
      },
    });
    gateways.push(gateway);

    const client = new McpStdioClient(gateway.servers.dead!, { label: 'closed-upstream-test', env: {} });
    await client.connect();
    try {
      const inFlight = client.callTool('slow_tool', {});
      const inFlightError = inFlight.then(() => undefined, (error: unknown) => error);
      await upstream.toolStarted;
      // Stop accepting new connections so the `notifications/cancelled` POST fails immediately with ECONNREFUSED.
      upstream.closeServer();
      const startedAt = performance.now();
      await gateway.revokeServer('dead');
      const elapsedMs = performance.now() - startedAt;
      expect(await inFlightError).toBeInstanceOf(Error);
      expect(elapsedMs).toBeLessThan(400);
    } finally {
      await client.close().catch(() => {});
    }
  });

  it('waits for custom connection abort settlement before close and bounds unresponsive custom clients', async () => {
    const order: string[] = [];
    const coopStarted = Promise.withResolvers<void>();
    const coopLifetime = new AbortController();
    const coopGateway = await startMcpLoopbackGateway({
      servers: {
        coop: {
          kind: 'connection',
          authorize: async () => ({ decision: 'allow' }),
          connection: {
            signal: coopLifetime.signal,
            connect: async () => ({
              serverInfo: () => ({ name: 'coop', version: '1' }),
              listTools: async () => [{ name: 'slow', inputSchema: { type: 'object' } }],
              callTool: (_name, _args, options) => new Promise((_resolve, reject) => {
                coopStarted.resolve();
                options?.signal?.addEventListener('abort', () => {
                  setTimeout(() => {
                    order.push('cancelled');
                    reject(new Error('aborted'));
                  }, 20);
                }, { once: true });
              }),
              close: async () => { order.push('closed'); },
            }),
          },
        },
      },
    });
    gateways.push(coopGateway);

    const coopClient = new McpStdioClient(coopGateway.servers.coop!, { label: 'coop-custom-test', env: {} });
    await coopClient.connect();
    try {
      const inFlight = coopClient.callTool('slow', {});
      const inFlightError = inFlight.then(() => undefined, (error: unknown) => error);
      await coopStarted.promise;
      await coopGateway.revokeServer('coop');
      expect(await inFlightError).toBeInstanceOf(Error);
      expect(order).toEqual(['cancelled', 'closed']);
    } finally {
      await coopClient.close().catch(() => {});
    }

    const hungStarted = Promise.withResolvers<void>();
    const hungClose = vi.fn(async () => {});
    const hungLifetime = new AbortController();
    const hungGateway = await startMcpLoopbackGateway({
      servers: {
        hung: {
          kind: 'connection',
          authorize: async () => ({ decision: 'allow' }),
          connection: {
            signal: hungLifetime.signal,
            connect: async () => ({
              serverInfo: () => ({ name: 'hung', version: '1' }),
              listTools: async () => [{ name: 'hang', inputSchema: { type: 'object' } }],
              callTool: () => {
                hungStarted.resolve();
                return new Promise(() => {});
              },
              close: hungClose,
            }),
          },
        },
      },
    });
    gateways.push(hungGateway);

    const hungClient = new McpStdioClient(hungGateway.servers.hung!, { label: 'hung-custom-test', env: {} });
    await hungClient.connect();
    try {
      const inFlight = hungClient.callTool('hang', {});
      const inFlightError = inFlight.then(() => undefined, (error: unknown) => error);
      await hungStarted.promise;
      const startedAt = performance.now();
      const revoking = hungGateway.revokeServer('hung');
      expect(await inFlightError).toBeInstanceOf(Error);
      expect(performance.now() - startedAt).toBeLessThan(250);
      await revoking;
      expect(hungClose).toHaveBeenCalledTimes(1);
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    } finally {
      await hungClient.close().catch(() => {});
    }
  });
});

describe('McpLoopbackFrontHost cross-restart handoff', () => {
  it('keeps capability URLs secret-free and parks tools/call across gateway restart until re-claim', async () => {
    const secret = 'Bearer restart-secret-token';
    const upstream = await startUpstreamHttpMcp(secret);
    const frontHost = await startMcpLoopbackFrontHost();
    frontHosts.push(frontHost);

    const reservation = frontHost.reserve();
    expect(reservation.frontId).toMatch(/^[0-9a-f]{32}$/);
    expect(reservation.claimSecret).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(reservation.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${frontHost.port}/mcp/[A-Za-z0-9_-]{40,}$`));
    expect(JSON.stringify(reservation)).not.toContain(secret);
    expect(JSON.stringify(reservation)).not.toContain(upstream.url);

    const binding = {
      host: frontHost,
      frontId: reservation.frontId,
      claimSecret: reservation.claimSecret,
    };
    const serverConfig = {
      spec: { type: 'http' as const, url: upstream.url, headers: { Authorization: secret } },
    };

    const gateway1 = await startMcpLoopbackGateway({
      servers: { crm: serverConfig },
      fronts: { crm: binding },
    });
    gateways.push(gateway1);
    expect(gateway1.port).toBe(0);
    expect(gateway1.servers.crm).toEqual({ type: 'http', url: reservation.url });

    const client = new McpStdioClient(gateway1.servers.crm!, { label: 'front-handoff', env: {} });
    await client.connect();
    try {
      expect((await client.listTools()).map((t) => t.name)).toEqual(['allowed_tool', 'blocked_tool']);

      await gateway1.close({ preserveFronts: true });

      let settled = false;
      const parkedCall = client.callTool('allowed_tool', { query: 'across-restart' });
      void parkedCall.finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(settled).toBe(false);

      const gateway2 = await startMcpLoopbackGateway({
        servers: { crm: serverConfig },
        fronts: { crm: binding },
      });
      gateways.push(gateway2);
      expect(gateway2.port).toBe(0);
      expect(gateway2.servers.crm).toEqual({ type: 'http', url: reservation.url });

      const result = await parkedCall;
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain('across-restart');

      expect((await client.listTools()).map((t) => t.name)).toEqual(['allowed_tool', 'blocked_tool']);
    } finally {
      await client.close().catch(() => {});
    }
  });

  it('rejects bad claim secrets, enforces handoff timeout/queue bounds with 503 CREDENTIAL_ENDED, and revokes on default gateway.close()', async () => {
    const frontHost = await startMcpLoopbackFrontHost();
    frontHosts.push(frontHost);

    const unknownRes = await fetch(`${frontHost.origin}/mcp/does-not-exist`, { method: 'POST', body: '{}' });
    expect(unknownRes.status).toBe(404);

    const rAuth = frontHost.reserve();
    const badMethodRes = await fetch(rAuth.url, { method: 'PUT', body: '{}' });
    expect(badMethodRes.status).toBe(405);
    expect(() => frontHost.claim({
      frontId: rAuth.frontId,
      claimSecret: 'wrong-claim-secret',
      dispatch: () => {},
    })).toThrow(/MCP loopback front claim rejected/);
    await expect(startMcpLoopbackGateway({
      servers: {
        s: { kind: 'custom', serverInfo: { name: 's', version: '1.0.0' }, tools: [], callTool: async () => ({}) },
      },
      fronts: { s: { host: frontHost, frontId: rAuth.frontId, claimSecret: 'wrong-claim-secret' } },
    })).rejects.toThrow(/MCP loopback front claim rejected/);

    // Bounded FIFO parking queue + disconnect cleanup while parked.
    const rQueue = frontHost.reserve({ maxPendingRequests: 1 });
    const ac = new AbortController();
    const firstParked = fetch(rQueue.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: ac.signal,
    }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 25));
    const overflow = await fetch(rQueue.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(overflow.status).toBe(503);
    expect(await overflow.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'MCP loopback front handoff queue full' },
    });
    ac.abort();
    await firstParked;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const afterDisconnect = fetch(rQueue.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const qLease = frontHost.claim({
      frontId: rQueue.frontId,
      claimSecret: rQueue.claimSecret,
      dispatch: (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      },
    });
    expect((await afterDisconnect).status).toBe(200);
    qLease.revoke();

    // Handoff timeout while detached fails parked requests with 503 CREDENTIAL_ENDED and refuses later claims.
    const rTimeout = frontHost.reserve({ handoffTimeoutMs: 80 });
    const gwTimeout = await startMcpLoopbackGateway({
      servers: {
        t: { kind: 'custom', serverInfo: { name: 't', version: '1.0.0' }, tools: [], callTool: async () => ({}) },
      },
      fronts: { t: { host: frontHost, frontId: rTimeout.frontId, claimSecret: rTimeout.claimSecret } },
    });
    gateways.push(gwTimeout);
    await gwTimeout.close({ preserveFronts: true });

    const expiredRes = await fetch(rTimeout.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(expiredRes.status).toBe(503);
    expect(await expiredRes.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'CREDENTIAL_ENDED' },
    });
    const postExpiryRes = await fetch(rTimeout.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(postExpiryRes.status).toBe(503);
    expect(await postExpiryRes.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'CREDENTIAL_ENDED' },
    });
    expect(() => frontHost.claim({
      frontId: rTimeout.frontId,
      claimSecret: rTimeout.claimSecret,
      dispatch: () => {},
    })).toThrow(/MCP loopback front claim rejected/);

    // Default gateway.close() revokes the front immediately and refuses re-claim.
    const rRevoke = frontHost.reserve();
    const gwRevoke = await startMcpLoopbackGateway({
      servers: {
        r: { kind: 'custom', serverInfo: { name: 'r', version: '1.0.0' }, tools: [], callTool: async () => ({}) },
      },
      fronts: { r: { host: frontHost, frontId: rRevoke.frontId, claimSecret: rRevoke.claimSecret } },
    });
    gateways.push(gwRevoke);
    await gwRevoke.close();

    const afterDefaultClose = await fetch(rRevoke.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(afterDefaultClose.status).toBe(503);
    expect(await afterDefaultClose.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32000, message: 'CREDENTIAL_ENDED' },
    });
    expect(() => frontHost.claim({
      frontId: rRevoke.frontId,
      claimSecret: rRevoke.claimSecret,
      dispatch: () => {},
    })).toThrow(/MCP loopback front claim rejected/);
  });
});

describe('Adapter and registry boundaries with gateway capability URLs', () => {
  it('AgyAdapter and CursorAdapter accept zero-secret HTTP capability URLs while Cursor rejects raw env/headers in prepare', async () => {
    const agyHome = await mkdtemp(path.join(os.tmpdir(), 'byok-agy-gw-'));
    tempDirs.push(agyHome);
    const agy = new AgyAdapter({
      home: agyHome,
      resolveKey: async () => 'fake-agy-key',
      resolveBin: () => ({ command: FAKE_GROK, source: 'path' }),
      runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_ACP_*', 'PATH'] },
    });
    vi.stubEnv('FAKE_ACP_VERSION', agy.descriptor.versionPolicy?.minimumVersion ?? '1.5.25');
    const fakeCursorBin = path.join(agyHome, 'cursor-agent');
    await copyFile(FAKE_CURSOR, fakeCursorBin);
    await chmod(fakeCursorBin, 0o755);
    vi.stubEnv('FAKE_CURSOR_LOG', path.join(agyHome, 'cursor.jsonl'));
    const cursor = new CursorAdapter({
      resolveBin: () => ({ command: fakeCursorBin, source: 'path' }),
      runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_CURSOR_*', 'PATH'] },
    });
    const agyDetected = await agy.detect();
    expect(agyDetected.kind).toBe('available');
    const cursorDetected = await cursor.detect();
    expect(cursorDetected.kind).toBe('available');
    const agyPrepared = await agy.prepare({
      signal: new AbortController().signal,
      offer: {
        target: { lane: 'harness', harnessId: 'agy', selection: { mode: 'byok', providerId: 'google', modelId: 'gemini-2.5-pro' } },
        instruction: 'hello',
      },
      descriptor: agy.descriptor,
      detected: agyDetected,
      requiredToolsetIds: ['crm'],
      mcpServers: { crm: { type: 'http', url: 'http://127.0.0.1:41234/mcp/capability-token' } },
    });
    expect(agyPrepared.kind).toBe('prepared');

    const cursorBase = {
      signal: new AbortController().signal,
      offer: {
        target: { lane: 'harness' as const, harnessId: 'cursor', selection: { mode: 'device-default' as const } },
        instruction: 'hello',
      },
      descriptor: cursor.descriptor,
      detected: cursorDetected,
      requiredToolsetIds: ['crm'],
    };
    const cursorRawHeaders = await cursor.prepare({
      ...cursorBase,
      mcpServers: { crm: { type: 'http', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer x' } } },
    });
    expect(cursorRawHeaders.kind).toBe('reject');

    const cursorRawEnv = await cursor.prepare({
      ...cursorBase,
      mcpServers: { crm: { command: '/opt/mcp', env: { API_KEY: 'secret' } } },
    });
    expect(cursorRawEnv.kind).toBe('reject');

    const cursorGatewayUrl = await cursor.prepare({
      ...cursorBase,
      mcpServers: { crm: { type: 'http', url: 'http://127.0.0.1:41234/mcp/capability-token' } },
    });
    expect(cursorGatewayUrl.kind).toBe('prepared');
    expect(agy.descriptor.mcpLoopbackGateway).toBe(true);
    expect(cursor.descriptor.mcpLoopbackGateway).toBe(true);
  });

  it('McpToolsetRegistry admits HTTP and stdio env on hostReservedToolsets while preserving mcpToolsets restrictions and digests', () => {
    const legacyRegistry = 'sha256:55cdc00045a53e0e39649389abc2e7d5e0dc2041ebf52b2dbec32d7ff27adb6e';
    const registry = new McpToolsetRegistry(
      { host: { mcpServers: { host: { command: '/opt/host-mcp' } } } },
      {
        remote: {
          mcpServers: {
            cloud: { type: 'http', url: 'https://mcp.example.com/v1', headers: { Authorization: 'Bearer secret' }, approveTools: ['read'] },
            local: { command: '/opt/local-mcp', env: { API_KEY: 'top-secret' }, approveTools: ['ping'] },
          },
        },
      },
    );
    expect(registry.status().revision).toBe(legacyRegistry);
    expect(registry.snapshot().toolsets.get('remote')?.mcpServers.cloud).toEqual({
      type: 'http',
      url: 'https://mcp.example.com/v1',
      headers: { Authorization: 'Bearer secret' },
      approveTools: ['read'],
    });
    expect(() => new McpToolsetRegistry({
      bad: { mcpServers: { s: { type: 'http', url: 'https://mcp.example.com' } } },
    } as never)).toThrow(/accepts only command, args, approveTools and taskContext/);
    expect(() => new McpToolsetRegistry(undefined, {
      bad_url: { mcpServers: { s: { type: 'http', url: 'http://remote.example.com/mcp' } } },
    })).toThrow(/https:\/\/ or a loopback http:\/\//);
    expect(() => new McpToolsetRegistry(undefined, {
      bad_cred_url: { mcpServers: { s: { type: 'http', url: 'https://user:pass@mcp.example.com/mcp' } } },
    })).toThrow(/must not embed credentials/);
  });
});
