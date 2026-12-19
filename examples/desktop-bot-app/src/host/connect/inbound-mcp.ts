import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { MCP_SERVER_SUPPORTED_PROTOCOL_VERSIONS, McpServerToolError } from '@byok-sdk/client/mcp-server';
import { createMcpHttpServer, type McpHttpServer } from '@byok-sdk/client/mcp-server/http';
import { listenLoopback, type LoopbackListener } from '@byok-sdk/server';
import { BridgeError } from '../../bridge/protocol.ts';
import { filePortStore } from '@byok-sdk/bot-collaboration/personal-host';
import type { HostStore } from '../store/store.ts';
import { inboundMcpEndpoint, inboundMcpPortFile, inboundMcpPost } from './endpoint.ts';
import { INBOUND_MCP_KEY_ENV, INBOUND_MCP_PATH, INBOUND_MCP_STDIO_PATH, type ConnectChange,
  type InboundMcpCallLogEntry, type InboundMcpKeyView, type InboundMcpProvider, type InboundMcpToolSpec,
  type InboundMcpView, type McpTestResult } from './types.ts';

export const inboundKeyId = /^[a-f0-9]{32}$/;
const KEY = /^byok_mcp_([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/;
const SCOPE = /^[a-z][a-z0-9._-]{0,63}$/;
const TOOL = /^[A-Za-z0-9_.-]{1,128}$/;
const NO_STORE = { 'cache-control': 'no-store' };
const unavailable = () => new Response(null, { status: 503, headers: NO_STORE });
const unauthorized = () => new Response(null, { status: 401, headers: {
  ...NO_STORE, 'www-authenticate': 'Bearer realm="byok-inbound-mcp"',
} });

type CallOutcome = InboundMcpCallLogEntry['outcome'];
function httpOutcome(status: number): CallOutcome {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return status >= 400 ? 'invalid_params' : 'ok';
}

interface InboundMcpOptions {
  readonly productId: string;
  readonly hostStorageRoot: string;
  readonly provider: InboundMcpProvider;
  readonly store: HostStore;
  readonly command: { readonly command: string; readonly args: readonly string[] };
  readonly changed: () => void;
  readonly shutdownSignal?: AbortSignal;
}

function issueKey() {
  const keyId = randomBytes(16).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return { keyId, secret, bearer: `byok_mcp_${keyId}.${secret}` };
}

function refusal(code: string, message: string): Record<string, unknown> {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] };
}

export class InboundMcpService {
  private readonly tools = new Map<string, InboundMcpToolSpec>();
  private readonly scopes: InboundMcpProvider['scopes'];
  private readonly serverInfo: InboundMcpProvider['serverInfo'];
  private readonly transports = new Map<string, McpHttpServer>();
  private readonly audit = new AsyncLocalStorage<{ outcome?: CallOutcome }>();
  private readonly probes = new Map<string, { secret: string; server: McpHttpServer }>();
  private listener: LoopbackListener | undefined;
  private queue = Promise.resolve();
  private closed = false;

  constructor(private readonly options: InboundMcpOptions) {
    this.scopes = options.provider.scopes.map(({ id, label, description, defaultSelected }) => ({
      id, label, description, ...(defaultSelected === undefined ? {} : { defaultSelected }),
    }));
    const ids = new Set(this.scopes.map(scope => scope.id));
    if (ids.size !== this.scopes.length || this.scopes.some(scope => !SCOPE.test(scope.id))) {
      throw new Error('Invalid inbound MCP scope registration');
    }
    const { name, version } = options.provider.serverInfo;
    this.serverInfo = { name, version };
    for (const { definition, scope, call } of options.provider.tools) {
      if (!TOOL.test(definition.name) || this.tools.has(definition.name) || !ids.has(scope) || typeof call !== 'function'
        || definition.annotations?.destructiveHint === true || definition.annotations?.readOnlyHint === false) {
        throw new Error('Invalid inbound MCP tool registration');
      }
      this.tools.set(definition.name, { definition: structuredClone(definition), scope, call });
    }
  }

  private async listen(): Promise<void> {
    this.listener = await listenLoopback({
      portStore: filePortStore(inboundMcpPortFile(this.options.hostStorageRoot)), sameUidOnly: true,
      createHandler: origin => request => this.handle(request, origin), signal: this.options.shutdownSignal,
    });
  }

  async start(): Promise<void> {
    if (this.options.store.inboundMcpEnabled()) await this.listen();
  }

  private drop(keyId: string): void {
    this.transports.get(keyId)?.close();
    this.transports.delete(keyId);
  }

  private async stop(): Promise<void> {
    const listener = this.listener;
    this.listener = undefined;
    for (const keyId of this.transports.keys()) this.drop(keyId);
    for (const probe of this.probes.values()) probe.server.close();
    this.probes.clear();
    await listener?.close();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.queue;
    await this.stop();
  }

  setEnabled(enabled: boolean): Promise<ConnectChange<InboundMcpView>> {
    const work = this.queue.then(async (): Promise<ConnectChange<InboundMcpView>> => {
      if (enabled === Boolean(this.listener)) return this.view();
      try {
        if (enabled) {
          await this.listen();
          try { this.options.store.setInboundMcpEnabled(true); }
          catch (error) { await this.stop(); throw error; }
        } else {
          this.options.store.setInboundMcpEnabled(false);
          await this.stop();
        }
      } catch {
        return { ok: false, code: 'mcp_unavailable', message: 'Could not change the inbound MCP listener' };
      }
      this.options.changed();
      return this.view();
    });
    this.queue = work.then(() => {}, () => {});
    return work;
  }

  view(): InboundMcpView {
    return {
      enabled: this.listener !== undefined,
      endpointUrl: this.listener ? inboundMcpEndpoint(this.listener.serverUrl) : null,
      stdio: { ...this.options.command, envVarName: INBOUND_MCP_KEY_ENV },
      scopes: this.scopes, keys: this.options.store.inboundMcpKeys(), recentCallsCount: this.options.store.inboundMcpCallCount(),
    };
  }

  private digest(keyId: string, salt: string, secret: string): Buffer {
    // A JSON tuple of strings already has canonical ordering.
    return createHash('sha256').update(JSON.stringify(['byok-inbound-mcp-key-v1', this.options.productId, keyId, salt, secret])).digest();
  }

  createKey(name: string, scopes: readonly string[]): { key: InboundMcpKeyView; secretOnce: string } {
    const granted = new Set(scopes);
    if (granted.size !== scopes.length || granted.size === 0 || scopes.some(scope => !this.scopes.some(spec => spec.id === scope))) {
      throw new BridgeError('invalid_params', 'Select one or more distinct inbound MCP scopes');
    }
    const { keyId, secret, bearer } = issueKey();
    const salt = randomBytes(16).toString('hex');
    const key = { keyId, name, scopes, createdAt: Date.now(), lastUsedAt: null, revokedAt: null };
    this.options.store.addInboundMcpKey({ ...key, salt, digest: this.digest(keyId, salt, secret).toString('hex') });
    this.options.changed();
    return { key, secretOnce: bearer };
  }

  revoke(keyId: string): ConnectChange<InboundMcpView> {
    if (!this.options.store.revokeInboundMcpKey(keyId)) {
      return { ok: false, code: 'mcp_key_not_found', message: 'Inbound MCP key does not exist' };
    }
    this.drop(keyId);
    this.options.changed();
    return this.view();
  }

  private transport(origin: string, key: InboundMcpKeyView): McpHttpServer {
    const existing = this.transports.get(key.keyId);
    if (existing) return existing;
    const server = createMcpHttpServer({
      origin, serverInfo: this.serverInfo, allowEmptyTools: true,
      tools: [...this.tools.values()].filter(tool => key.scopes.includes(tool.scope)).map(tool => tool.definition),
      callTool: async ({ name, arguments: args, signal }) => {
        const state = this.audit.getStore();
        const mark = (result: CallOutcome) => { if (state) state.outcome = result; };
        const active = this.options.store.inboundMcpKey(key.keyId);
        const tool = this.tools.get(name);
        if (!active || active.revokedAt !== null || signal.aborted) {
          mark('cancelled');
          return refusal('mcp_key_revoked', 'Inbound MCP authorization ended');
        }
        if (!tool || !active.scopes.includes(tool.scope)) {
          mark('forbidden');
          return refusal('mcp_scope_denied', 'Inbound MCP key does not grant this tool');
        }
        const cancel = () => mark('cancelled');
        signal.addEventListener('abort', cancel, { once: true });
        try {
          const result = await tool.call({ keyId: key.keyId }, args, signal);
          mark(signal.aborted ? 'cancelled' : result.isError === true ? 'tool_error' : 'ok');
          return result;
        } catch {
          mark(signal.aborted ? 'cancelled' : 'tool_error');
          return refusal('mcp_tool_failed', 'Inbound MCP tool failed');
        } finally {
          signal.removeEventListener('abort', cancel);
        }
      },
    });
    this.transports.set(key.keyId, server);
    return server;
  }

  private async handle(request: Request, origin: string): Promise<Response> {
    const route = new URL(request.url);
    if (route.search || (route.pathname !== INBOUND_MCP_PATH && route.pathname !== INBOUND_MCP_STDIO_PATH)) {
      return new Response(null, { status: 404 });
    }
    const transport = route.pathname === INBOUND_MCP_STDIO_PATH ? 'stdio' : 'http';
    const at = Date.now();
    const started = performance.now();
    const match = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '');
    const [, keyId, secret] = KEY.exec(match?.[1] ?? '') ?? [];
    const probe = keyId === undefined ? undefined : this.probes.get(keyId);
    // timingSafeEqual throws on unequal lengths; a wrong-length bearer is a mismatch, not a request failure.
    const isProbe = probe !== undefined && secret !== undefined && Buffer.byteLength(secret) === Buffer.byteLength(probe.secret)
      && timingSafeEqual(Buffer.from(probe.secret), Buffer.from(secret));
    const key = keyId === undefined ? undefined : this.options.store.inboundMcpKey(keyId);
    const digest = key && Buffer.from(key.digest, 'hex');
    let verified = key && secret !== undefined && digest?.length === 32
      && timingSafeEqual(digest, this.digest(key.keyId, key.salt, secret)) && key.revokedAt === null ? key : undefined;
    const message = (verified || isProbe) && request.method === 'POST'
      ? await request.clone().json().catch(() => null) as { method?: unknown; params?: { name?: unknown } } | null
      : null;
    if (isProbe) {
      if (transport !== 'http' || request.method !== 'POST'
        || typeof message?.method !== 'string' || !['initialize', 'tools/list', 'ping'].includes(message.method)) {
        return new Response(null, { status: 403, headers: NO_STORE });
      }
      return probe.server.fetch(request);
    }
    const method = message?.method === 'initialize' || message?.method === 'tools/list' || message?.method === 'tools/call'
      ? message.method : 'other';
    const tool = method === 'tools/call' && typeof message?.params?.name === 'string' ? this.tools.get(message.params.name) : undefined;
    const state: { outcome?: CallOutcome } = {};
    const record = (outcome: CallOutcome, httpStatus: number) => {
      if (this.closed) return;
      this.options.store.recordInboundMcpCall({ at, keyId: verified?.keyId ?? null, keyName: verified?.name ?? null,
        transport, method, toolName: tool?.definition.name ?? null, scope: tool?.scope ?? null,
        outcome, httpStatus, durationMs: Math.floor(performance.now() - started) });
      this.options.changed();
    };
    let response: Response;
    if (!verified) response = unauthorized();
    else if (!this.listener || this.closed) response = unavailable();
    // Reading the body yielded: a revoke or listener shutdown may already have closed the transport.
    else if (this.options.store.inboundMcpKey(verified.keyId)?.revokedAt !== null) {
      verified = undefined;
      response = unauthorized();
    } else {
      const server = this.transport(origin, verified);
      response = await this.audit.run(state, () => server.fetch(request)).catch(unavailable);
    }
    if (response.headers.get('content-type') === 'text/event-stream' && response.body) {
      const reader = response.body.getReader();
      const status = response.status;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              record(state.outcome ?? 'invalid_params', status);
              controller.close();
            } else controller.enqueue(value);
          } catch (error) {
            record(state.outcome ?? 'cancelled', status);
            controller.error(error);
          }
        },
        async cancel(reason) {
          record(state.outcome ?? 'cancelled', status);
          await reader.cancel(reason);
        },
      });
      return new Response(body, response);
    }
    let outcome = httpOutcome(response.status);
    if (outcome === 'ok' && response.headers.get('content-type') === 'application/json') {
      const reply = await response.clone().json().catch(() => null) as { error?: { code?: number } } | null;
      if (reply?.error) outcome = reply.error.code === -32000 ? 'rate_limited' : 'invalid_params';
    }
    record(state.outcome ?? outcome, response.status);
    return response;
  }

  async test(): Promise<McpTestResult> {
    const start = performance.now();
    const latency = () => Math.floor(performance.now() - start);
    const origin = this.listener?.serverUrl;
    const fail = (): McpTestResult => ({ ok: false, code: 'mcp_unavailable', message: 'Inbound MCP connection test failed', latencyMs: latency() });
    if (!origin) return fail();
    const endpointUrl = inboundMcpEndpoint(origin);
    const token = issueKey();
    const server = createMcpHttpServer({ origin, serverInfo: this.serverInfo, allowEmptyTools: true,
      tools: [...this.tools.values()].map(tool => tool.definition),
      callTool: async () => { throw new McpServerToolError(-32601, 'Probe cannot call tools'); },
    });
    this.probes.set(token.keyId, { secret: token.secret, server });
    const timeout = AbortSignal.timeout(5000);
    const signal = this.options.shutdownSignal ? AbortSignal.any([timeout, this.options.shutdownSignal]) : timeout;
    const send = (method: string, id: number, params?: object, sessionId?: string) => fetch(endpointUrl,
      inboundMcpPost(token.bearer, JSON.stringify({ jsonrpc: '2.0', id, method, params }), signal, sessionId));
    try {
      const initialized = await send('initialize', 1, { protocolVersion: MCP_SERVER_SUPPORTED_PROTOCOL_VERSIONS[0], capabilities: {}, clientInfo: { name: 'desktop-host-probe', version: '1' } });
      const session = initialized.headers.get('mcp-session-id');
      const reply = await initialized.json() as { result?: { protocolVersion?: unknown } };
      const protocolVersion = reply.result?.protocolVersion;
      if (!initialized.ok || !session || typeof protocolVersion !== 'string') return fail();
      const listed = await send('tools/list', 2, undefined, session);
      const list = await listed.json() as { result?: { tools?: unknown } };
      if (!listed.ok || !Array.isArray(list.result?.tools)) return fail();
      return { ok: true, endpointUrl, protocolVersion, toolCount: list.result.tools.length, latencyMs: latency() };
    } catch {
      return fail();
    } finally {
      this.probes.delete(token.keyId);
      server.close();
    }
  }
}
