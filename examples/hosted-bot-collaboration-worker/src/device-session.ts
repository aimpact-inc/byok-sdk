/** One device of the example: it pairs with the Host, keeps the homes of its Bots, and runs their work. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type DaemonEvent,
  type DeviceEngineOptions,
  type DeviceEngineOverrides,
  type OpenedDevice,
  openDevice,
} from '@byok-sdk/device';
import { InMemoryKeyStore, RuntimeDisposalFailure } from '@byok-sdk/platform';
import {
  OpenError,
  type Descriptor,
  type Runtime,
  type RuntimeAdapterPrepareResult,
  type RuntimeOperationStartInput,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import { stubRuntimeDescriptor } from '@byok-sdk/runtime/testing';
import { buildRuntimeEnvironment, createRuntimes } from '@byok-sdk/worker';
import { EGRESS, PRODUCT_ID } from './product';

/** What a device tells whoever drives it. A task is an attempt of a run, and nothing here holds its content. */
export type DeviceEvent =
  | { readonly type: 'ready'; readonly deviceId: string }
  | { readonly type: 'started'; readonly taskId: string; readonly agentId: string }
  | { readonly type: 'finished'; readonly taskId: string }
  | { readonly type: 'error'; readonly taskId?: string; readonly message: string };

/** `real` starts the runtimes that are installed on this computer. `stub` runs no model, and its driver ends each task. */
export type RuntimeMode = 'stub' | 'real';

/** How long the device has to connect after it has paired. */
const READY_MS = 30_000;

export function deviceConfig(serverUrl: string, root: string, macosKeychainPath?: string): DeviceEngineOptions {
  return {
    productId: PRODUCT_ID,
    productName: 'Hosted collaboration Worker',
    deviceName: PRODUCT_ID,
    localAgentRelease: { version: '0.0.0-example' },
    serverUrl,
    storeDir: path.join(root, 'sdk'),
    agentHome: {
      hostStorageRoot: path.join(root, 'homes'),
      // The Host sends who the Bot is before its first turn. Every runtime reads this file at the start of a session.
      projection: Object.freeze({
        async apply({ projection, writeHomeFile }: { readonly projection: unknown; readonly writeHomeFile: (name: string, content: string | Uint8Array) => Promise<void> }) {
          const { persona } = projection as { readonly persona?: unknown };
          if (typeof persona !== 'string') throw new Error('The Host sent no introduction of the Bot');
          await writeHomeFile('AGENTS.md', persona);
        },
      }),
    },
    agentEgress: { policy: EGRESS },
    ...(macosKeychainPath === undefined ? {} : { deviceCredentials: { macosKeychainPath } }),
  };
}

/** The runtime, which also tells when a session of it has started. */
function reportStarts(runtime: Runtime, send: (event: DeviceEvent) => void): Runtime {
  const host = runtime as Runtime & {
    readonly driverDescriptor?: unknown;
    readonly detect?: (signal?: AbortSignal) => Promise<unknown>;
    readonly runtimeEnvironment?: () => Promise<unknown>;
    readonly projectMcpEnvironment?: (env: Readonly<Record<string, string>>) => Readonly<Record<string, string>>;
    readonly listModels?: (options?: { signal?: AbortSignal }) => Promise<unknown>;
    readonly accountUsage?: Runtime['accountUsage'];
  };
  const wrapped: Runtime & typeof host = {
    descriptor: () => runtime.descriptor(),
    probe: launch => runtime.probe(launch),
    ...(host.driverDescriptor === undefined ? {} : { driverDescriptor: host.driverDescriptor }),
    ...(host.detect === undefined ? {} : { detect: host.detect.bind(runtime) }),
    ...(host.runtimeEnvironment === undefined ? {} : { runtimeEnvironment: host.runtimeEnvironment.bind(runtime) }),
    ...(host.projectMcpEnvironment === undefined ? {} : { projectMcpEnvironment: host.projectMcpEnvironment.bind(runtime) }),
    ...(host.listModels === undefined ? {} : { listModels: host.listModels.bind(runtime) }),
    ...(runtime.accountStatus === undefined ? {} : { accountStatus: runtime.accountStatus.bind(runtime) }),
    ...(runtime.accountUsage === undefined ? {} : { accountUsage: runtime.accountUsage.bind(runtime) }),
    async start(launch, signal) {
      return runtime.start(launch, signal);
    },
    ...(runtime.prepare === undefined ? {} : {
      async prepare(input) {
        const result = await runtime.prepare!(input);
        if (result.kind === 'reject') return result;
        const { operation } = result;
        return {
          kind: 'prepared',
          operation: {
            ...(operation.acquireSessionLease === undefined ? {} : { acquireSessionLease: operation.acquireSessionLease.bind(operation) }),
            ...(operation.resolveRuntimeLaunch === undefined ? {} : { resolveRuntimeLaunch: operation.resolveRuntimeLaunch.bind(operation) }),
            async start(start) {
              const session = await operation.start(start);
              send({ type: 'started', taskId: start.manifest.taskId, agentId: start.manifest.agentRef?.agentId ?? '' });
              return session;
            },
          },
        };
      },
    }),
  };
  return wrapped;
}

type DriverSession = Awaited<ReturnType<Extract<RuntimeAdapterPrepareResult, { kind: 'prepared' }>['operation']['start']>>;
type DriverEvent = DriverSession['events'] extends AsyncIterable<infer E> ? E : never;

const STUB_CLOSE_MS = 1_000;

async function callStubSubmitResult(
  { mcpServers }: RuntimeOperationStartInput,
  result: unknown,
  signal: AbortSignal,
): Promise<void> {
  const server = mcpServers?.byokagentresult;
  if (server === undefined || 'url' in server) throw new Error('The run has no local tool for its result');
  signal.throwIfAborted();
  const helper = spawn(server.command, [...(server.args ?? [])], {
    env: { ...process.env, ...server.env },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const ended = new Promise<void>(resolve => { helper.once('close', () => resolve()); });
  const failed = new Promise<never>((_resolve, reject) => {
    helper.once('error', reject);
    helper.once('exit', () => reject(new Error('The tool for the result ended before it answered')));
    signal.addEventListener('abort', () => reject(new Error('The session was closed')), { once: true });
  });
  failed.catch(() => {});
  const answers = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
  const ask = async (id: number, method: string, params: object): Promise<void> => {
    helper.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    for (;;) {
      const line = await Promise.race([answers.next(), failed]);
      if (line.done === true) throw new Error('The tool for the result said nothing more');
      const answer = JSON.parse(line.value) as { id?: number; error?: { message: string } };
      if (answer.id !== id) continue;
      if (answer.error !== undefined) throw new Error(answer.error.message);
      return;
    }
  };
  try {
    await ask(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'worker-stub', version: '1' } });
    helper.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await ask(2, 'tools/call', { name: 'submit_result', arguments: result });
  } finally {
    helper.kill('SIGKILL');
    await ended;
  }
}

class WorkerStubSession {
  readonly sessionRef: string;
  readonly workspaceDir: string;
  readonly #closing = new AbortController();
  readonly #finishing = new Set<Promise<void>>();
  #closed = false;
  #waiting: DriverEvent[] = [];
  #failure: Error | null = null;
  #wake = (): void => {};
  #closePromise: Promise<void> | null = null;

  constructor(private readonly input: RuntimeOperationStartInput, sessionRef: string = randomUUID()) {
    this.sessionRef = sessionRef;
    this.workspaceDir = input.manifest.cwd ?? input.scratch.runtimeDir;
  }

  emit(event: DriverEvent): void {
    this.#waiting.push(event);
    this.#wake();
  }

  finish(document: unknown, submit = true): Promise<void> {
    if (this.#closed) return Promise.resolve();
    const work = async (): Promise<void> => {
      if (submit && this.input.mcpServers?.byokagentresult !== undefined) {
        await callStubSubmitResult(this.input, document, this.#closing.signal);
      }
      if (this.#closed) return;
      this.emit({ type: 'progress', text: JSON.stringify(document) });
      this.emit({ type: 'turn_end' });
    };
    const finishing = work()
      .catch(error => {
        if (!this.#closed) {
          this.#failure = error instanceof Error ? error : new Error(String(error));
          this.#wake();
        }
      })
      .finally(() => { this.#finishing.delete(finishing); });
    this.#finishing.add(finishing);
    return finishing;
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#wake();
    this.#closing.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.#closePromise = Promise.race([
      Promise.all([...this.#finishing]).then(() => {}),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new RuntimeDisposalFailure({ stage: 'quiescence', reason: 'result helper did not close' })),
          STUB_CLOSE_MS,
        );
      }),
    ]).finally(() => {
      clearTimeout(timer);
      this.#closePromise = null;
    });
    return this.#closePromise;
  }

  async *#read(): AsyncIterable<DriverEvent> {
    while (!this.#closed) {
      if (this.#failure !== null) throw this.#failure;
      const next = this.#waiting.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      await new Promise<void>(resolve => { this.#wake = resolve; });
    }
  }

  asDriverSession(): DriverSession {
    return {
      sessionRef: this.sessionRef,
      events: this.#read(),
      steer: async () => {},
      followUp: async () => {},
      interrupt: async () => {},
      close: () => this.close(),
    };
  }
}

function stubDriverHost(sessionsByTask: Map<string, WorkerStubSession>): Runtime {
  const driverDescriptor = freezeRuntimeAdapterDescriptor(stubRuntimeDescriptor);
  const flat: Descriptor = Object.freeze({
    id: driverDescriptor.id,
    steer: Boolean(driverDescriptor.capabilities.steer),
    resume: Boolean(driverDescriptor.capabilities.resume),
    mcpServers: Boolean(driverDescriptor.capabilities.mcpToolsets),
    toolGate: Boolean(driverDescriptor.capabilities.approvalInteractive),
    providerKey: driverDescriptor.selectionModes.includes('byok'),
    effort: Boolean(driverDescriptor.supportsEffort),
    instructions: true,
    fileScope: Boolean(driverDescriptor.readerResourceFolders),
    readOnly: driverDescriptor.coordinator === 'tools-off',
    provider: driverDescriptor.selectionModes.includes('byok-profile'),
    usagePerRequest: false,
    subscription: driverDescriptor.selectionModes.includes('subscription'),
    images: Boolean(driverDescriptor.capabilities.images),
    skills: Boolean(driverDescriptor.capabilities.skills),
    search: false,
    prepareInput: Boolean(driverDescriptor.capabilities.preparedLane),
    onlyWithoutAsking: Boolean(driverDescriptor.onlyWithoutAsking),
  });
  return {
    descriptor: () => flat,
    probe: async launch => ({ executable: launch.executable ?? '/usr/bin/stub', version: '0.0.0' }),
    start: async () => { throw OpenError.unsupported('direct_start'); },
    driverDescriptor,
    detect: async () => ({ kind: 'available', version: '0.0.0' }),
    runtimeEnvironment: () => buildRuntimeEnvironment({ base: 'allowlist' }),
    async prepare(input) {
      const resumeRef = input.offer.sessionRef;
      return {
        kind: 'prepared',
        operation: {
          async start(startInput) {
            const session = new WorkerStubSession(startInput, resumeRef);
            sessionsByTask.set(startInput.manifest.taskId, session);
            return session.asDriverSession();
          },
        },
      };
    },
  } as Runtime;
}

/** `overrides` are for tests. Without them, the SDK keeps the key of the device in the store of the operating system. */
export function createDeviceSession(config: DeviceEngineOptions, runtime: RuntimeMode, send: (event: DeviceEvent) => void, overrides: DeviceEngineOverrides = {}) {
  const isStub = runtime === 'stub';
  const stubSessions = new Map<string, WorkerStubSession>();
  const runtimes = (isStub ? [stubDriverHost(stubSessions)] : createRuntimes({})).map(entry => reportStarts(entry, send));
  const lifetime = new AbortController();
  const listeners = new Set<(event: DaemonEvent) => void>();
  let opened: OpenedDevice | undefined;
  let unsubDevice: (() => void) | undefined;

  const subscribe = (listener: (event: DaemonEvent) => void): (() => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };

  async function ensureOpened(): Promise<OpenedDevice> {
    if (opened) return opened;
    const storeDir = config.storeDir ?? path.join(process.cwd(), 'sdk');
    opened = await openDevice({
      rootPath: storeDir,
      settings: { productId: config.productId, deviceName: config.deviceName ?? PRODUCT_ID, serverUrl: config.serverUrl },
      runtimes: runtimes.map(entry => ({ runtime: entry })),
      providerSecrets: new InMemoryKeyStore(),
      engine: config,
      engineOverrides: overrides,
    });
    unsubDevice = opened.subscribe(event => {
      for (const listener of listeners) listener(event);
      // The stub tells of its end itself, see `finish`.
      if (isStub) return;
      if (event.kind === 'completed') send({ type: 'finished', taskId: event.taskId });
      if (event.kind === 'failed' || event.kind === 'cancelled') send({ type: 'error', taskId: event.taskId, message: 'runtime task did not complete' });
    });
    return opened;
  }

  async function connect(device: OpenedDevice): Promise<void> {
    await device.start();
    for (const deadline = Date.now() + READY_MS; ;) {
      lifetime.signal.throwIfAborted();
      const lifecycle = device.connection.lifecycle();
      if (lifecycle.phase === 'running' && lifecycle.connection === 'open') return;
      if (lifecycle.phase === 'halted' || lifecycle.phase === 'crashed' || Date.now() > deadline) throw new Error('daemon did not become ready');
      await delay(25, undefined, { signal: lifetime.signal });
    }
  }

  return {
    subscribe,
    /** Pairs with the code and connects. */
    async pair(code: string): Promise<void> {
      const device = await ensureOpened();
      const { installation: deviceId } = await device.pair(code);
      await connect(device);
      send({ type: 'ready', deviceId });
    },
    /** Ends a session of the stub with this result, after it sent the artifact. */
    async finish(taskId: string, document: unknown, artifact?: { readonly name: string; readonly content: string }): Promise<void> {
      if (!isStub) throw new Error('finish is only available with the stub runtime');
      const session = stubSessions.get(taskId);
      if (!session) throw new Error(`no runtime session for ${taskId}`);
      if (artifact !== undefined) {
        await writeFile(path.join(session.workspaceDir, artifact.name), artifact.content);
        session.emit({ type: 'artifact', name: artifact.name, contentType: 'text/plain' });
      }
      await session.finish(document);
      send({ type: 'finished', taskId });
    },
    async stop(): Promise<void> {
      lifetime.abort();
      unsubDevice?.();
      unsubDevice = undefined;
      listeners.clear();
      await opened?.close();
    },
  };
}
