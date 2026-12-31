// Test-only: an embedded Host and the MCP endpoint of this example on one loopback origin.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { openEmbeddedHost } from '@byok-sdk/host/node';
import { DEFAULT_KEEP } from '@byok-sdk/kernel';
import { type OpenedDevice, openDevice } from '@byok-sdk/device';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import {
  type Control,
  type Descriptor,
  type Event,
  type Found,
  type Launch,
  type Runtime,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type Session,
  type UserInput,
} from '@byok-sdk/runtime';
import { createRuntimes } from '@byok-sdk/worker';
import {
  type BlobRef,
  type Envelope,
  VERSION,
  createEnvelope,
} from '@byok-sdk/wire';
import { createDeviceSimulator } from '@byok-sdk/testkit';
import { expect, vi } from 'vitest';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { BetaLedger, Routines, createBetaMcpServer, createRoutineTools, createTaskTools } from './index';
import { AGENT_EXECUTION_CAPABILITIES, newDirectory, policy } from './store.test-support';

const FAKE_DESCRIPTOR: Descriptor = Object.freeze({
  id: 'pi',
  steer: false,
  resume: false,
  mcpServers: true,
  toolGate: false,
  providerKey: false,
  effort: false,
  instructions: true,
  fileScope: false,
  readOnly: false,
  provider: false,
  usagePerRequest: false,
  subscription: false,
  images: false,
  skills: false,
  search: false,
  prepareInput: false,
  onlyWithoutAsking: false,
});

export const PRODUCT_ID = 'mcp-example-test';
export const cleanup: Array<() => void | Promise<void>> = [];

/** A scripted coding agent behind the public Runtime contract. Tests emit its events. */
export class FakeSession implements Session {
  readonly sessionRef = `fake-${Math.random().toString(36).slice(2)}`;
  readonly control: Control;
  interrupted = false; closed = false;
  private pending: Event[] = [];
  private wake: (() => void) | undefined;
  constructor() {
    this.control = {
      sessionRef: () => this.sessionRef,
      prompt: async (_input: UserInput) => {},
      steer: async () => { throw new Error('fake runtime does not steer'); },
      followUp: async () => { throw new Error('fake runtime takes one instruction'); },
      interrupt: async () => { this.interrupted = true; },
      close: async () => { this.closed = true; this.wake?.(); this.wake = undefined; },
    };
  }
  readonly events: AsyncIterable<Event> = {
    [Symbol.asyncIterator]: async function* (this: FakeSession) {
      while (!this.closed) {
        const next = this.pending.shift();
        if (next) { yield next; continue; }
        await new Promise<void>(resolve => { this.wake = resolve; });
      }
    }.bind(this),
  };
  emit(event: Event): void { this.pending.push(event); this.wake?.(); this.wake = undefined; }
}
export class FakeRuntime implements Runtime {
  // Pi projects MCP toolsets. An Agent offer carries the Agent memory MCP whenever the daemon admits it.
  readonly sessions = new Map<string, FakeSession>();
  readonly sessionList: FakeSession[] = [];
  readonly offers: RuntimeAdapterPrepareInput['offer'][] = [];
  readonly starts: Launch[] = [];
  /** What the daemon reported, quoted when a session does not start. */
  diagnostics: () => unknown = () => undefined;
  descriptor(): Descriptor { return FAKE_DESCRIPTOR; }
  async probe(launch: Launch): Promise<Found> { return { executable: launch.executable ?? '/usr/bin/fake', version: '0.0.0-fake' }; }
  async prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    this.offers.push(input.offer);
    return { kind: 'prepared', operation: { start: async start => {
      const session = new FakeSession(); this.sessions.set(start.manifest.taskId, session); this.sessionList.push(session); return session as unknown as Awaited<ReturnType<Extract<RuntimeAdapterPrepareResult, { kind: 'prepared' }>['operation']['start']>>;
    } } };
  }
  async start(launch: Launch): Promise<Session> {
    const session = new FakeSession();
    this.starts.push(launch);
    this.sessionList.push(session);
    return session;
  }
  async session(instruction: string): Promise<FakeSession> {
    await vi.waitFor(() => expect(this.starts.some(start => start.instructions?.includes(instruction)), JSON.stringify(this.diagnostics())).toBe(true), { timeout: 3000, interval: 20 });
    return this.sessionList[this.starts.findIndex(start => start.instructions?.includes(instruction))]!;
  }
}

export async function openHost(options: { now?: () => number } = {}) {
  const root = newDirectory(cleanup);
  const host = await openEmbeddedHost({ productId: PRODUCT_ID, path: join(root, 'host.sqlite'), keepMs: DEFAULT_KEEP, longPollHoldMs: 200 });
  let mcp: ReturnType<typeof createBetaMcpServer> | undefined;
  const http = serve({ hostname: '127.0.0.1', port: 0,
    fetch: request => {
      let pathname: string;
      try { pathname = new URL(request.url).pathname; }
      catch { return new Response('Invalid request URL', { status: 400 }); }
      return mcp && pathname === '/mcp' ? mcp.fetch(request) : host.fetch(request);
    } });
  if (!http.listening) await new Promise<void>(resolve => http.once('listening', resolve));
  const address = http.address(); if (!address || typeof address === 'string') throw new Error('Missing HTTP address');
  const origin = `http://127.0.0.1:${address.port}`;
  const ledger = new BetaLedger(host, options);
  const routines = new Routines({ host, ledger, waitMs: 60_000, lateAfterMs: 60_000 });
  const endpoint = createBetaMcpServer({ ledger, origin, serverInfo: { name: 'Test host', version: '1' }, tools: [
    ...createTaskTools({ host, ledger, egressPolicy: policy, blobBaseUrl: origin }),
    ...createRoutineTools({ host, ledger, routines, egressPolicy: policy }),
  ] });
  mcp = endpoint;
  host.wake(routines);
  cleanup.push(async () => {
    endpoint.close(); if ('closeAllConnections' in http) http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve())); await host.close();
  });
  return { root, host, ledger, routines, origin, url: new URL('/mcp', origin) };
}
export type Host = Awaited<ReturnType<typeof openHost>>;

/** The real daemon of `@byok-sdk/device`, paired with the Host, with a scripted runtime. */
export async function openDaemonHost() {
  const runtime = new FakeRuntime();
  const opened = await withDaemon(runtime);
  runtime.diagnostics = opened.diagnostics;
  return { ...opened, runtime };
}
export async function withDaemon(adapter: Runtime) {
  const opened = await openHost();
  const storeDir = join(opened.root, 'sdk');
  const device: OpenedDevice = await openDevice({
    rootPath: storeDir,
    settings: { productId: PRODUCT_ID, deviceName: 'ci-smoke', serverUrl: opened.origin },
    runtimes: [{ runtime: adapter }],
    providerSecrets: new InMemoryKeyStore(),
    engine: {
      productId: PRODUCT_ID, productName: 'MCP example test', deviceName: 'ci-smoke', localAgentRelease: { version: '0.0.0-test' },
      serverUrl: opened.origin, storeDir,
      agentHome: { hostStorageRoot: join(opened.root, 'homes') }, agentEgress: { policy },
    },
    engineOverrides: { deviceCredentials: new InMemoryDeviceCredentialBackend(), longPoll: { retryDelayMs: 20, idleDelayMs: 20 } },
  });
  const events: unknown[] = [];
  const unsubscribe = device.subscribe(event => events.push(event)); cleanup.push(unsubscribe);
  const { installation: deviceId } = await device.pair((await opened.host.createPairingCode()).code);
  await device.start(); cleanup.push(() => device.close());
  await vi.waitFor(() => expect(device.connection.lifecycle()).toEqual({ phase: 'running', connection: 'open' }), { timeout: 3000, interval: 20 });
  return { ...opened, device, deviceId, diagnostics: (): unknown => ({ events, lifecycle: device.connection.lifecycle() }) };
}

/** The device simulator of the testkit over HTTP, for reports that the real daemon does not send (`artifactRefs`). */
export async function openSimulatorHost(options: { now?: () => number; capabilities?: string[] } = {}) {
  const opened = await openHost(options);
  const device = await createDeviceSimulator({ baseUrl: opened.origin });
  const session = await device.pair((await opened.host.createPairingCode()).code);
  const send = async (envelope: Envelope) => {
    const response = await device.request({ method: 'POST', path: '/byok/messages', body: { messages: [envelope] } });
    expect(response).toMatchObject({ status: 200, body: { accepted: 1 } });
  };
  await send(createEnvelope('conn.hello', { protocolVersions: [VERSION], capabilities: [...AGENT_EXECUTION_CAPABILITIES, ...options.capabilities ?? []], productId: PRODUCT_ID,
    deviceId: session.deviceId, harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default'], effort: false, steer: false, resume: false, approvalInteractive: false } }] }));
  /** Declare, upload and finalize one blob as the device, through the SDK's blob routes. */
  const uploadBlob = async (content: Buffer, contentType: string): Promise<BlobRef> => {
    const contentHash = `sha256:${createHash('sha256').update(content).digest('hex')}`;
    const headers = { authorization: `Bearer ${session.accessToken}`, 'idempotency-key': contentHash };
    const created = await fetch(`${opened.origin}/byok/blobs`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ size: content.length, contentType, contentHash }) });
    expect(created.status).toBe(200);
    const { blobId, uploadUrl } = await created.json() as { blobId: string; uploadUrl: string };
    expect((await fetch(`${opened.origin}${uploadUrl}`, { method: 'PUT', body: content })).status).toBe(204);
    expect((await fetch(`${opened.origin}/byok/blobs/${blobId}/finalize`, { method: 'POST', headers })).status).toBe(204);
    return { blobId, contentHash, size: content.length, contentType };
  };
  return { ...opened, deviceId: session.deviceId, send, uploadBlob };
}

export async function connect(host: Pick<Host, 'url'>, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(host.url, { requestInit: { headers: { authorization: `Bearer ${token}` } } });
  const client = new Client({ name: 'standard-client', version: '1' }, { capabilities: {}, supportedProtocolVersions: ['2025-11-25'] });
  await client.connect(transport); cleanup.push(async () => { await client.close(); });
  return client;
}
export async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const block = result.content[0];
  if (!block || block.type !== 'text') throw new Error('Expected JSON text');
  try {
    return { isError: result.isError === true, value: JSON.parse(block.text) };
  } catch (error) {
    throw new Error(`Expected a JSON response from ${name}`, { cause: error });
  }
}
