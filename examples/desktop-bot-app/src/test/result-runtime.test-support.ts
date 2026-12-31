/** Runtimes that start no agent: the test says what the agent does. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import {
  type Control,
  type Descriptor,
  type Event,
  type Found,
  type Launch,
  type Runtime,
  type RuntimeAdapterPrepareInput,
  type RuntimeAdapterPrepareResult,
  type RuntimeEnvironment,
  type RuntimeOperationStartInput,
  type Session,
  type UserInput,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import { stubRuntimeDescriptor } from '@byok-sdk/runtime/testing';
import { buildRuntimeEnvironment } from '@byok-sdk/worker';

type DriverSession = Awaited<ReturnType<Extract<RuntimeAdapterPrepareResult, { kind: 'prepared' }>['operation']['start']>>;
type DriverEvent = DriverSession['events'] extends AsyncIterable<infer E> ? E : never;

function toDriverDescriptor(desc: typeof stubRuntimeDescriptor) {
  return freezeRuntimeAdapterDescriptor(desc);
}

function toRustDescriptor(desc: ReturnType<typeof toDriverDescriptor>): Descriptor {
  return Object.freeze({
    id: desc.id,
    steer: Boolean(desc.capabilities.steer),
    resume: Boolean(desc.capabilities.resume),
    mcpServers: Boolean(desc.capabilities.mcpToolsets),
    toolGate: Boolean(desc.capabilities.approvalInteractive),
    providerKey: desc.selectionModes.includes('byok'),
    effort: Boolean(desc.supportsEffort),
    instructions: true,
    fileScope: Boolean(desc.readerResourceFolders),
    readOnly: desc.coordinator === 'tools-off',
    provider: desc.selectionModes.includes('byok-profile'),
    usagePerRequest: false,
    subscription: desc.selectionModes.includes('subscription'),
    images: Boolean(desc.capabilities.images),
    skills: Boolean(desc.capabilities.skills),
    search: false,
    prepareInput: Boolean(desc.capabilities.preparedLane),
    onlyWithoutAsking: Boolean(desc.onlyWithoutAsking),
  });
}

/** How long a session can take to close its helper before it says that it could not. */
const CLOSE_MS = 1_000;

/** Calls the tool `submit_result` of the run, as an agent does. */
async function submitResult({ mcpServers }: RuntimeOperationStartInput, result: unknown, signal: AbortSignal): Promise<void> {
  const server = mcpServers?.byokagentresult;
  if (server === undefined || 'url' in server) throw new Error('The run has no local tool for its result');
  signal.throwIfAborted();
  const helper = spawn(server.command, [...(server.args ?? [])], { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'ignore'] });
  // `close` comes also when the helper could not start, and only after its output has ended.
  const ended = new Promise<void>(resolve => { helper.once('close', () => resolve()); });
  const failed = new Promise<never>((_resolve, reject) => {
    helper.once('error', reject);
    helper.once('exit', () => reject(new Error('The tool for the result ended before it answered')));
    signal.addEventListener('abort', () => reject(new Error('The session was closed')), { once: true });
  });
  // The answers come first when all goes well, and then nobody waits for this one.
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
    await ask(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'desktop-stub', version: '1' } });
    helper.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    await ask(2, 'tools/call', { name: 'submit_result', arguments: result });
  } finally {
    helper.kill('SIGKILL');
    await ended;
  }
}

/** One run. It goes on until the test calls {@link finish} or {@link fail}. */
export class ResultStubSession implements Session {
  readonly sessionRef: string;
  readonly control: Control;
  interrupted = false;
  closed = false;
  steered = 0;
  followedUp = 0;
  readonly events: AsyncIterable<Event> = { [Symbol.asyncIterator]: () => this.#read() };
  readonly driverEvents: AsyncIterable<DriverEvent> = { [Symbol.asyncIterator]: () => this.#readDriver() };
  readonly #closing = new AbortController();
  readonly #finishing = new Set<Promise<void>>();
  #waiting: DriverEvent[] = [];
  #failure: Error | null = null;
  #wake = (): void => {};
  #closed: Promise<void> | null = null;

  constructor(private readonly input: RuntimeOperationStartInput, sessionRef: string = randomUUID()) {
    this.sessionRef = sessionRef;
    this.control = {
      sessionRef: () => this.sessionRef,
      prompt: async (_input: UserInput) => {},
      steer: async () => { this.steered += 1; },
      followUp: async () => { this.followedUp += 1; },
      interrupt: async () => { this.interrupted = true; },
      close: () => this.close(),
    };
  }

  emit(event: DriverEvent): void {
    this.#waiting.push(event);
    this.#wake();
  }

  /**
   * The agent gives its result, says `text` and ends the turn. An error goes to the reader of the events. Without `submit`
   * it gives no result.
   */
  finish(result: unknown, submit = true, text = JSON.stringify(result)): Promise<void> {
    if (this.closed) return Promise.resolve();
    const work = async (): Promise<void> => {
      if (submit && this.input.mcpServers?.byokagentresult !== undefined) await submitResult(this.input, result, this.#closing.signal);
      if (this.closed) return;
      this.emit({ type: 'progress', text });
      this.emit({ type: 'turn_end' });
    };
    const finishing = work()
      .catch((error: unknown) => { if (!this.closed) this.#fail(error instanceof Error ? error : new Error(String(error))); })
      .finally(() => this.#finishing.delete(finishing));
    this.#finishing.add(finishing);
    return finishing;
  }

  fail(): void {
    this.#fail(new Error('stub failed'));
  }

  async steer(): Promise<void> {
    this.steered += 1;
  }

  async followUp(): Promise<void> {
    this.followedUp += 1;
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
  }

  evidence() {
    return { decodeDropped: 0, unmappedFrames: 0, syntheticToolResults: 0 };
  }

  asDriverSession(): DriverSession {
    return {
      sessionRef: this.sessionRef,
      events: this.driverEvents,
      steer: () => this.steer(),
      followUp: () => this.followUp(),
      interrupt: () => this.interrupt(),
      evidence: () => this.evidence(),
      close: () => this.close(),
    };
  }

  close(): Promise<void> {
    return this.#closed ??= this.#close();
  }

  async #close(): Promise<void> {
    this.closed = true;
    this.#closing.abort();
    this.#wake();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new RuntimeDisposalFailure({ stage: 'quiescence', reason: 'the tool for the result did not close' })), CLOSE_MS);
    });
    await Promise.race([Promise.all(this.#finishing), late]).finally(() => clearTimeout(timer));
  }

  #fail(error: Error): void {
    this.#failure = error;
    this.#wake();
  }

  async *#readDriver(): AsyncGenerator<DriverEvent, void> {
    while (!this.closed) {
      if (this.#failure !== null) throw this.#failure;
      const next = this.#waiting.shift();
      if (next !== undefined) yield next;
      else await new Promise<void>(resolve => { this.#wake = resolve; });
    }
  }

  async *#read(): AsyncGenerator<Event, void> {
    for await (const event of this.#readDriver()) {
      if (event.type === 'progress') yield { kind: 'text', delta: event.text };
      else if (event.type === 'turn_end') yield { kind: 'turn_ended', end: { kind: 'completed' } };
    }
  }
}

/** A runtime with the smallest set of abilities. `sessions` has the run of each task. */
export class ResultStubAdapter implements Runtime {
  readonly driverDescriptor = toDriverDescriptor({ ...stubRuntimeDescriptor, coordinator: 'tools-off' });
  readonly #rustDescriptor = toRustDescriptor(this.driverDescriptor);
  readonly sessions = new Map<string, ResultStubSession>();
  readonly starts: RuntimeOperationStartInput[] = [];
  /** The next run is refused. */
  rejectNext = false;

  descriptor(): Descriptor {
    return this.#rustDescriptor;
  }

  async probe(launch: Launch): Promise<Found> {
    return { executable: launch.executable ?? '/usr/bin/stub', version: '0.0.0' };
  }

  async start(launch: Launch): Promise<Session> {
    const taskId = launch.cwd.split(/[\\/]/).at(-1) ?? launch.cwd;
    const session = new ResultStubSession({ manifest: { taskId, sessionRef: launch.resume } } as unknown as RuntimeOperationStartInput, launch.resume);
    this.sessions.set(taskId, session);
    return session;
  }

  /** It reads no login shell, because nothing is started. */
  runtimeEnvironment(): Promise<RuntimeEnvironment> {
    return buildRuntimeEnvironment({ base: 'allowlist' });
  }

  async detect() {
    return { kind: 'available' as const, version: '0.0.0' };
  }

  async prepare(_input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult> {
    if (this.rejectNext) {
      this.rejectNext = false;
      return { kind: 'reject', reason: 'stub declined', retryable: true };
    }
    return {
      kind: 'prepared',
      operation: {
        start: async input => {
          const { taskId, sessionRef } = input.manifest;
          const session = new ResultStubSession(input, sessionRef);
          this.starts.push(input);
          this.sessions.set(taskId, session);
          return session.asDriverSession();
        },
      },
    };
  }
}

export const desktopStubDescriptor = toDriverDescriptor({
  ...stubRuntimeDescriptor,
  mcpLoopbackGateway: true,
  // These tests supply tool observations themselves or never invoke the placeholder servers.
  requiresMcpToolsetToolObservation: false,
  capabilities: { ...stubRuntimeDescriptor.capabilities, skills: true },
});

/** A runtime with the abilities that the desktop uses. */
export class DesktopResultRuntime extends ResultStubAdapter {
  override readonly driverDescriptor: typeof desktopStubDescriptor;
  readonly #desktopRustDescriptor: Descriptor;

  constructor(id = desktopStubDescriptor.id, skills = true) {
    super();
    this.driverDescriptor = toDriverDescriptor({
      ...desktopStubDescriptor, id, capabilities: { ...desktopStubDescriptor.capabilities, skills },
    });
    this.#desktopRustDescriptor = toRustDescriptor(this.driverDescriptor);
  }

  override descriptor(): Descriptor {
    return this.#desktopRustDescriptor;
  }
}
