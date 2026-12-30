/**
 * Conformance checks and scripted runtime double aligned with
 * `byok-rust` `crates/byok-runtime/src/testing.rs` (63597647).
 */
import {
  ControlError,
  type Control,
  type Descriptor,
  type Event,
  type Found,
  type Launch,
  type Runtime,
  type Session,
  type ToolCall,
  type ToolGate,
  type TurnEnd,
  type UserInput,
  boundToolText,
  open,
} from '../runtime.js';

/** Prompts that make a driver behave as {@link checkRuntime} requires. */
export interface Prompts {
  /** Ends on its own. */
  readonly short: string;
  /** Runs until it is interrupted. */
  readonly endless: string;
}

/** Builds a minimal {@link Launch} for contract tests. */
export function scriptedLaunch(overrides: Partial<Launch> = {}): Launch {
  return {
    cwd: '/workspace',
    scratch: '/scratch',
    state: '/state',
    env: { PATH: '/usr/bin' },
    subscription: false,
    mcpServers: [],
    readOnly: false,
    withoutAsking: false,
    images: false,
    skills: [],
    ...overrides,
  };
}

class Queue {
  private readonly buffer: Event[] = [];
  private readonly waiters: Array<(result: IteratorResult<Event>) => void> = [];
  private closed = false;

  push(event: Event): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter({ value: event, done: false });
    else this.buffer.push(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ value: undefined, done: true });
    }
  }

  async next(timeoutMs = 120_000): Promise<IteratorResult<Event>> {
    const item = this.buffer.shift();
    if (item !== undefined) return { value: item, done: false };
    if (this.closed) return { value: undefined, done: true };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the runtime went silent')), timeoutMs);
      this.waiters.push((result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<Event> {
    return {
      next: () => this.next(),
    };
  }
}

async function waitTurnEnd(iterator: AsyncIterator<Event>): Promise<TurnEnd> {
  while (true) {
    const next = await iterator.next();
    if (next.done) throw new Error('the events ended inside a turn');
    if (next.value.kind === 'turn_ended') return next.value.end;
  }
}

/**
 * Runs the checks that every runtime driver must pass, matching
 * `byok_runtime::testing::check_runtime`. Throws on the first violation.
 */
export async function checkRuntime(runtime: Runtime, launch: Launch, prompts: Prompts): Promise<void> {
  const { control, events } = await open(runtime, launch);
  const iterator = events[Symbol.asyncIterator]();

  for (let i = 0; i < 2; i += 1) {
    await control.prompt({ text: prompts.short, images: [] });
    const end = await waitTurnEnd(iterator);
    if (end.kind !== 'completed') {
      throw new Error(`expected completed turn end, got ${end.kind}`);
    }
  }

  await control.prompt({ text: prompts.endless, images: [] });
  let busyError: unknown;
  try {
    await control.prompt({ text: prompts.short, images: [] });
  } catch (error) {
    busyError = error;
  }
  if (!(busyError instanceof ControlError) || busyError.code !== 'busy') {
    throw new Error(`a second prompt must fail with ControlError(busy), got ${String(busyError)}`);
  }

  await control.interrupt();
  const interrupted = await waitTurnEnd(iterator);
  if (interrupted.kind !== 'interrupted') {
    throw new Error(`expected interrupted turn end, got ${interrupted.kind}`);
  }

  let notRunningError: unknown;
  try {
    await control.interrupt();
  } catch (error) {
    notRunningError = error;
  }
  if (!(notRunningError instanceof ControlError) || notRunningError.code !== 'not_running') {
    throw new Error(`interrupt while idle must fail with ControlError(not_running), got ${String(notRunningError)}`);
  }

  await control.close();
  await control.close();

  let closedError: unknown;
  try {
    await control.prompt({ text: prompts.short, images: [] });
  } catch (error) {
    closedError = error;
  }
  if (!(closedError instanceof ControlError) || closedError.code !== 'closed') {
    throw new Error(`prompt after close must fail with ControlError(closed), got ${String(closedError)}`);
  }

  while (true) {
    const next = await iterator.next();
    if (next.done) break;
    if (next.value.kind === 'turn_ended') {
      throw new Error('a turn ended more than once');
    }
  }
}

/** In-memory scripted runtime double matching `byok_runtime::testing::ScriptedRuntime`. */
export class ScriptedRuntime implements Runtime {
  readonly #descriptor: Descriptor;

  constructor(descriptor: Descriptor) {
    this.#descriptor = Object.freeze({ ...descriptor });
  }

  /** A runtime without any optional capability. */
  static plain(): ScriptedRuntime {
    return new ScriptedRuntime({
      id: 'scripted',
      steer: false,
      resume: false,
      mcpServers: false,
      toolGate: false,
      providerKey: false,
      effort: false,
      instructions: false,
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
  }

  descriptor(): Descriptor {
    return this.#descriptor;
  }

  async probe(launch: Launch): Promise<Found> {
    return { executable: launch.executable ?? '/usr/bin/scripted', version: '0.0.0' };
  }

  async start(launch: Launch): Promise<Session> {
    const descriptor = this.#descriptor;
    const queue = new Queue();
    const toolGate: ToolGate | undefined = launch.toolGate;
    let state: 'idle' | 'running' | 'closed' = 'idle';
    let abortTurn: (() => void) | undefined;

    const finishTurn = (end: TurnEnd): void => {
      if (state !== 'running') return;
      state = 'idle';
      abortTurn = undefined;
      queue.push({ kind: 'turn_ended', end });
    };

    const runPrompt = async (input: UserInput): Promise<void> => {
      if (input.text === 'endless') {
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        abortTurn = () => {
          stopped = true;
          if (timer !== undefined) clearTimeout(timer);
          finishTurn({ kind: 'interrupted' });
        };
        let counter = 0;
        const tick = (): void => {
          if (stopped || state !== 'running') return;
          queue.push({ kind: 'text', delta: String(counter) });
          counter += 1;
          timer = setTimeout(tick, 5);
        };
        tick();
        return;
      }
      if (input.text === 'tool') {
        const call: ToolCall = { name: 'write', arguments: '{}' };
        queue.push({ kind: 'tool_started', call: '1', name: call.name, input: boundToolText(call.arguments) });
        const verdict = toolGate === undefined ? { kind: 'allow' as const } : await toolGate.authorize(call);
        queue.push({
          kind: 'tool_ended',
          call: '1',
          failed: verdict.kind === 'deny',
          ...(verdict.kind === 'deny' ? { output: boundToolText(verdict.reason) } : {}),
        });
        finishTurn({ kind: 'completed' });
        return;
      }
      queue.push({ kind: 'text', delta: input.text });
      finishTurn({ kind: 'completed' });
    };

    const control: Control = {
      sessionRef: () => launch.resume ?? 'scripted-session',
      async prompt(input: UserInput): Promise<void> {
        if (state === 'closed') throw new ControlError('closed');
        if (state === 'running') throw new ControlError('busy');
        state = 'running';
        void runPrompt(input);
      },
      async steer(input: UserInput): Promise<void> {
        if (state === 'closed') throw new ControlError('closed');
        if (!descriptor.steer) throw new ControlError('unsupported');
        if (state !== 'running') throw new ControlError('not_running');
        queue.push({ kind: 'text', delta: input.text });
      },
      async followUp(input: UserInput): Promise<void> {
        await control.prompt(input);
      },
      async interrupt(): Promise<void> {
        if (state === 'closed') throw new ControlError('closed');
        if (state !== 'running') throw new ControlError('not_running');
        abortTurn?.();
      },
      async close(): Promise<void> {
        if (state === 'running') abortTurn?.();
        state = 'closed';
        queue.close();
      },
    };

    return { control, events: queue };
  }
}
