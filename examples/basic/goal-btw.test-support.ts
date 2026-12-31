// Test-only stub implements the exported client contract. No internal SDK imports.
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DaemonTaskInfo, OpenedDevice } from '@byok-sdk/device';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import {
  type Control,
  type Descriptor,
  type Event,
  type Found,
  type Launch,
  OpenError,
  type Runtime,
  type Session,
  type UserInput,
} from '@byok-sdk/runtime';
import { expect, onTestFinished, vi } from 'vitest';

/** Embedded tests exercise redelivery on loopback without the deployed client's reconnect backoff. */
export const TEST_LOOPBACK_LONG_POLL = { retryDelayMs: 20, idleDelayMs: 10 };

const STUB_DESCRIPTOR: Descriptor = Object.freeze({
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

async function submitResult(launch: Launch, outcome: unknown, signal: AbortSignal): Promise<unknown> {
  const server = launch.mcpServers.find(entry => entry.name === 'byokagentresult');
  if (!server) throw new Error('result-document fixture did not receive byokagentresult');
  signal.throwIfAborted();
  const baseHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const init = await fetch(server.url, {
    method: 'POST',
    headers: baseHeaders,
    signal,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'bot-stub', version: '0.0.0' } },
    }),
  });
  if (!init.ok) throw new Error(`submit_result initialize failed: HTTP ${init.status}`);
  const sessionId = init.headers.get('mcp-session-id');
  const response = await fetch(server.url, {
    method: 'POST',
    headers: {
      ...baseHeaders,
      'mcp-protocol-version': '2025-11-25',
      ...(sessionId === null ? {} : { 'mcp-session-id': sessionId }),
    },
    signal,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'submit_result', arguments: outcome } }),
  });
  if (!response.ok) throw new Error(`submit_result failed: HTTP ${response.status}`);
  return response.json();
}

export class BotStubSession implements Session {
  readonly control: Control;
  constructor(private readonly launch: Launch, readonly sessionRef: string = randomUUID()) {
    this.control = {
      sessionRef: () => this.sessionRef,
      prompt: async (_input: UserInput) => {},
      steer: async (_input: UserInput) => { this.steered += 1; },
      followUp: async (_input: UserInput) => { this.followedUp += 1; },
      interrupt: async () => { this.interrupted = true; },
      close: () => this.close(),
    };
  }

  /** The task's run directory, where the device reads an artifact the session names. */
  get workspaceDir(): string { return this.launch.cwd; }
  interrupted = false; closed = false; steered = 0; followedUp = 0;
  private readonly resultAbort = new AbortController();
  private readonly finishing = new Set<Promise<void>>();
  private closing: Promise<void> | undefined;
  private pending: Event[] = [];
  private failure: Error | undefined;
  private wake: (() => void) | undefined;
  readonly events: AsyncIterable<Event> = {
    [Symbol.asyncIterator]: async function* (this: BotStubSession) {
      while (!this.closed) {
        if (this.failure) throw this.failure;
        const next = this.pending.shift();
        if (next) { yield next; continue; }
        await new Promise<void>(resolve => { this.wake = resolve; });
      }
    }.bind(this),
  };
  emit(event: Event): void { this.pending.push(event); this.wake?.(); this.wake = undefined; }
  /** Resolves after fixture result submission and event injection; failures still travel through events. */
  finish(document: unknown, submit = true): Promise<void> {
    if (this.closed) return Promise.resolve();
    const finishing = (async () => {
      if (submit && this.launch.mcpServers.some(entry => entry.name === 'byokagentresult')) {
        await submitResult(this.launch, document, this.resultAbort.signal);
      }
      if (this.closed) return;
      this.emit({ kind: 'text', delta: JSON.stringify(document) });
      this.emit({ kind: 'turn_ended', end: { kind: 'completed' } });
    })().catch(error => {
      if (!this.closed) { this.failure = error; this.wake?.(); this.wake = undefined; }
    }).finally(() => { this.finishing.delete(finishing); });
    this.finishing.add(finishing);
    return finishing;
  }
  fail(): void { this.failure = new Error('stub failed'); this.wake?.(); this.wake = undefined; }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true; this.wake?.(); this.wake = undefined;
    this.resultAbort.abort();
    // Test-only disposal bound, separate from every business observation window.
    let timer: ReturnType<typeof setTimeout> | undefined;
    this.closing = Promise.race([
      Promise.all([...this.finishing]).then(() => {}),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new RuntimeDisposalFailure({ stage: 'quiescence', reason: 'result helper did not close' })), 1000);
      }),
    ]).finally(() => { clearTimeout(timer); this.closing = undefined; });
    return this.closing;
  }
}

export class BotStubAdapter implements Runtime {
  private readonly desc = STUB_DESCRIPTOR;
  readonly sessions = new Map<string, BotStubSession>();
  readonly sessionList: BotStubSession[] = [];
  readonly starts: Launch[] = [];
  readonly #started = new EventEmitter();
  rejectNext = false;

  descriptor(): Descriptor { return this.desc; }

  async probe(launch: Launch): Promise<Found> {
    return { executable: launch.executable ?? '/usr/bin/stub', version: '0.0.0' };
  }

  async start(launch: Launch): Promise<Session> {
    if (this.rejectNext) {
      this.rejectNext = false;
      throw OpenError.unavailable('timed_out', 'stub declined');
    }
    const key = path.basename(launch.cwd);
    const session = new BotStubSession(launch, launch.resume);
    this.starts.push(launch);
    this.sessionList.push(session);
    this.sessions.set(this.sessions.has(key) ? session.sessionRef : key, session);
    this.#started.emit(key);
    return session;
  }

  async whenStarted(taskId: string): Promise<BotStubSession> {
    const existing = this.sessions.get(taskId);
    if (existing) return existing;
    const lifetime = new AbortController();
    onTestFinished(() => lifetime.abort());
    await once(this.#started, taskId, { signal: lifetime.signal });
    return this.sessions.get(taskId)!;
  }
}

/**
 * Wait for the client's own ready fact: the server accepted this run's
 * `conn.hello` (`lifecycle` `{ phase: 'running', connection: 'open' }`).
 */
export async function waitForReady(device: Pick<OpenedDevice, 'connection'>, timeoutMs = 5_000): Promise<void> {
  await vi.waitFor(() => {
    expect(device.connection.lifecycle()).toEqual({ phase: 'running', connection: 'open' });
  }, { timeout: timeoutMs, interval: 25 });
}

/**
 * Wait for session disposal and task cleanup after the turn completes.
 */
export async function waitForTaskCleanup(device: Pick<OpenedDevice, 'tasks'>, session: Pick<BotStubSession, 'closed'>): Promise<void> {
  await vi.waitFor(() => {
    expect(session.closed).toBe(true);
    const tasks = device.tasks.list() as readonly DaemonTaskInfo[];
    expect(tasks.filter(t => t.state !== 'Complete' && t.state !== 'Failed' && t.state !== 'Cancelled')).toHaveLength(0);
  }, { timeout: 5000 });
}
