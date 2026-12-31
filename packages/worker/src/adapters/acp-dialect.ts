import type { AgentEvent, RuntimeFailureClass } from '@byok-sdk/runtime';
import type { ExecutionScratch } from '@byok-sdk/platform';
import type { McpEventIdentities, McpEventIdentity } from '@byok-sdk/runtime/internal';
import { takeVerifiedDetection } from '@byok-sdk/runtime/internal';
import { RuntimeStartupDisposalFailure } from '@byok-sdk/runtime';
import {
  RuntimeExecutionFailure,
  isRuntimeExecutionFailure,
  runtimeFailureClassOf,
} from '@byok-sdk/runtime/internal';
import { isRuntimeDisposalFailure } from '@byok-sdk/platform/internal';
import type { AcpRecord, RawAcpSession } from './acp-types.js';
import type {
  MessageDraftDelta,
  RuntimeAdapterPrepareResult,
  RuntimeInputImage,
} from '@byok-sdk/runtime';
import type { DriverDetectResult, DriverSession } from './runtime-session.js';
import { AsyncQueue } from '../util/async-queue.js';
import { AcpChildTurns, AcpTurnBuffer } from './acp-turn-buffer.js';
import { requireImageInput } from './input-images.js';
import { oarCancelSettled, raceDeadline, RetryableOnce, SettleWaiters } from './session-kit.js';
import { objectRecord as record } from './shared-rules.js';

export type AcpTurnOutcome =
  | { readonly kind: 'completed' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'failed'; readonly failure: RuntimeFailureClass; readonly reason: string; readonly fromText?: true; readonly resetsAt?: string };

export interface AcpDialectProjectionOptions {
  readonly runtime: string;
  readonly identities?: McpEventIdentities;
  readonly input?: (tool: string, raw: Record<string, unknown>) => Record<string, unknown>;
  readonly normalizeToolCall?: (tool: string, raw: Record<string, unknown> | undefined) => { readonly mcp?: McpIdentity; readonly input?: Record<string, unknown> } | undefined;
  readonly draft?: boolean;
  readonly trackOutput?: boolean;
  readonly childMode?: 'acp-subagent' | 'opencode-child';
  readonly onRootEnd?: 'flush-children' | 'none';
}

type McpIdentity = McpEventIdentity;

export function toAcpTurnOutcome(turn: Record<string, unknown>, runtime: string): AcpTurnOutcome {
  if (turn.kind === 'failed') {
    return {
      kind: 'failed',
      reason: typeof turn.reason === 'string' ? turn.reason : `${runtime} turn failed`,
      failure: runtimeFailureClassOf(turn.failure),
      ...(turn.fromText === true ? { fromText: true as const } : {}),
      ...(typeof turn.resetsAt === 'string' ? { resetsAt: turn.resetsAt } : {}),
    };
  }
  return { kind: turn.kind === 'aborted' ? 'aborted' : 'completed' };
}

/** Shared ACP projection across Agy, OpenCode, and child-turn routing. */
export class AcpProjection<E extends AgentEvent | MessageDraftDelta = AgentEvent> {
  private readonly root = new AcpTurnBuffer();
  private readonly children: AcpChildTurns;
  output = false;

  constructor(rootSessionId: string, private readonly dialect: AcpDialectProjectionOptions) {
    this.children = new AcpChildTurns(rootSessionId);
  }

  consume(input: AcpRecord, emit: (event: E) => void, outcome: (turn: AcpTurnOutcome) => void): void {
    if (input.kind !== 'frame') return;
    const body = record(input.body);
    if (!Array.isArray(body?.events)) return;
    const events = body.events;
    const opencodeChild = this.dialect.childMode === 'opencode-child';
    const path = this.children.route(input.sessionId, input.agentPath, events, body?.byokRoot)
      ?? (opencodeChild ? [input.sessionId] : undefined);
    if (path === undefined) return;
    const root = path.length === 0;
    const buffer = root ? this.root : this.children.buffer(input.sessionId, path);
    if (this.dialect.trackOutput && events.some(e => {
      const kind = record(e)?.kind;
      return kind === 'reasoning' || kind === 'tool_call_started' || kind === 'tool_call_ended';
    })) {
      this.output = true;
    }
    const wrappedEmit = (event: AgentEvent): void => {
      if (this.dialect.trackOutput && (event.type === 'progress' || event.type === 'tool_use' || event.type === 'tool_result')) {
        this.output = true;
      }
      emit(event as E);
    };
    const turn = buffer.consume(events, record(record(body.native)?.update), wrappedEmit, {
      ...(this.dialect.input === undefined ? {} : { input: this.dialect.input }),
      ...(this.dialect.identities === undefined ? {} : { mcp: tool => this.dialect.identities!.get(tool) }),
      ...(this.dialect.normalizeToolCall === undefined ? {} : { normalizeToolCall: this.dialect.normalizeToolCall }),
      ...(opencodeChild ? {
        qualifyId: (id: string) => root ? id : `${input.sessionId}:${id}`,
        streamText: true,
        rawNonMcpResult: true,
        byokChildPath: (childId: string) => this.children.childPath(childId),
      } : {}),
      ...(root && this.dialect.draft ? { draft: text => emit({ type: 'message_draft_delta', text, startsMessage: false } as E) } : {}),
    });
    if (turn !== undefined) {
      buffer.end(wrappedEmit, turn.kind === 'aborted');
      buffer.flushUsage(wrappedEmit);
    }
    if (!opencodeChild) this.children.lifecycle(input.sessionId, path, events, wrappedEmit);
    if (!root || turn === undefined) return;
    if (!opencodeChild && this.dialect.onRootEnd !== 'none') this.children.flush(wrappedEmit);
    outcome(toAcpTurnOutcome(turn, this.dialect.runtime));
  }

  takePendingUsage(): Extract<AgentEvent, { type: 'usage' }> | undefined {
    return this.root.takePendingUsage();
  }

  flushChildren(emit: (event: AgentEvent) => void): void {
    this.children.flush(emit);
  }
}

export type VerifiedAdapterProbe<T> =
  | { readonly ok: true; readonly value: T; readonly detected: Extract<DriverDetectResult, { kind: 'available' }> }
  | { readonly ok: false; readonly rejection: Extract<RuntimeAdapterPrepareResult, { kind: 'reject' }> };

/** Reuse an admission observation made by `adapter`, else run `probe`, failing closed on unverified detection. */
export async function verifyAdapterDetection<T>(
  adapter: object,
  provided: DriverDetectResult | undefined,
  probe: () => Promise<DriverDetectResult>,
  runtime: string,
  refusalDetail: 'reason' | 'kind' = 'reason',
): Promise<VerifiedAdapterProbe<T>> {
  let detected = provided;
  let value = takeVerifiedDetection<T>(adapter, detected);
  if (value === undefined) {
    detected = await probe();
    if (detected.kind !== 'available') {
      const detail = refusalDetail === 'reason' && detected.kind === 'refused' ? detected.reason : detected.kind;
      return { ok: false, rejection: { kind: 'reject', reason: `${runtime} installation refused: ${detail}`, retryable: false } };
    }
    value = takeVerifiedDetection<T>(adapter, detected);
    if (value === undefined) {
      return { ok: false, rejection: { kind: 'reject', reason: `${runtime} installation refused: unverified detection`, retryable: false } };
    }
  }
  if (detected?.kind !== 'available') {
    return { ok: false, rejection: { kind: 'reject', reason: `${runtime} installation refused: unverified detection`, retryable: false } };
  }
  return { ok: true, value, detected };
}

/** Run session startup and guarantee idempotent cleanup with `RuntimeStartupDisposalFailure` propagation. */
export async function startSessionWithCleanup<S extends { close(): Promise<void> }>(
  session: S,
  work: () => Promise<void>,
  mapError: (error: unknown) => never,
): Promise<S> {
  try {
    await work();
    return session;
  } catch (thrown) {
    try { await session.close(); }
    catch (disposal) { throw new RuntimeStartupDisposalFailure(() => session.close(), { cause: disposal }); }
    mapError(thrown);
  }
}

export interface OwnedSessionChild {
  dispose(): Promise<void>;
  kill(): void;
  observeDescendants?(): void;
  readonly exitedOnItsOwn: boolean;
}

export interface OwnedRawRuntime {
  dispose(): Promise<void>;
  abort(): ReturnType<RawAcpSession['abort']>;
  readonly capabilities?: { readonly images?: boolean };
}

/** Shared ACP/OAR session base handling owned process disposal, event draining, interrupts, and scratch cleanup. */
export abstract class AcpBaseSession<E extends AgentEvent | MessageDraftDelta = AgentEvent, R extends OwnedRawRuntime = RawAcpSession> implements DriverSession {
  sessionRef = '';
  protected raw?: R;
  protected child?: OwnedSessionChild;
  protected exitedNaturally = false;
  protected readonly queue = new AsyncQueue<E>();
  protected failure?: RuntimeExecutionFailure;
  protected active = false;
  protected stopping = false;
  protected stopAttempt?: Promise<void>;
  protected readonly turnWaiters = new SettleWaiters();
  protected readonly closeOnce = new RetryableOnce();
  halted?: RuntimeExecutionFailure;

  constructor(
    protected readonly runtimeName: string,
    protected readonly scratch: ExecutionScratch,
    protected readonly interruptMs: number,
  ) {}

  own(child: OwnedSessionChild): void { this.child = child; }
  bind(raw: R): void { this.raw = raw; }
  get exitedOnItsOwn(): boolean { return this.child?.exitedOnItsOwn ?? this.exitedNaturally; }
  get capabilities() { return { images: this.raw?.capabilities?.images === true }; }

  protected runError(reason: string, failure?: Extract<RuntimeExecutionFailure, unknown>['failure']): RuntimeExecutionFailure {
    return new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason, ...(failure === undefined ? {} : { failure }) });
  }

  protected beforeQueueEnd(): void {}
  protected async afterChildDispose(): Promise<void> {}
  protected onCloseReset(): void {}

  fail(error: unknown): void {
    this.failure ??= isRuntimeExecutionFailure(error)
      ? error
      : this.runError(error instanceof Error ? error.message : `${this.runtimeName} runtime failed`);
    this.beforeQueueEnd();
    this.queue.end();
    void this.close().catch(() => {});
  }

  exited(label = `${this.runtimeName} acp exited`): void {
    if (!this.stopping) this.fail(this.runError(label, { class: this.exitedOnItsOwn ? 'runtime_exited' : 'unknown' }));
  }

  get events(): AsyncIterable<E> {
    const self = this;
    return (async function* () {
      try {
        for await (const event of self.queue) yield event;
      } catch (error) {
        self.fail(error);
        throw self.failure;
      }
      if (self.failure) throw self.failure;
    })();
  }

  protected stopRuntime(): Promise<void> {
    this.stopping = true;
    this.stopAttempt ??= Promise.resolve().then(async () => {
      try {
        try { this.child?.observeDescendants?.(); }
        finally { await this.raw?.dispose(); }
      } catch (error) {
        if (!this.failure || isRuntimeDisposalFailure(error)) throw error;
      } finally {
        try { await this.child?.dispose(); }
        finally { await this.afterChildDispose(); }
      }
    }).catch((error: unknown) => {
      this.stopAttempt = undefined;
      throw error;
    });
    return this.stopAttempt;
  }

  protected async interruptActive(ended?: Promise<void>): Promise<void> {
    if (!this.raw || !this.active) return;
    const waiter = this.turnWaiters.wait();
    try {
      const work = ended ?? oarCancelSettled(this.raw.abort(), waiter.settled, this.runtimeName);
      await raceDeadline(work, this.interruptMs, () => this.runError(`${this.runtimeName} interrupt timed out`));
    } catch (error) {
      this.fail(error);
      throw error;
    } finally {
      waiter.release();
    }
  }

  protected requireImages(images?: readonly RuntimeInputImage[]): void {
    requireImageInput(images, this.capabilities.images);
  }

  async close(): Promise<void> {
    this.stopping = true;
    await this.closeOnce.run(async () => {
      try {
        try { await this.stopRuntime(); }
        finally { await this.scratch.release(); }
      } finally {
        this.beforeQueueEnd();
        this.queue.end();
      }
      this.exitedNaturally = this.exitedOnItsOwn;
      this.raw = undefined;
      this.child = undefined;
      this.onCloseReset();
    });
  }

  abstract followUp(task: unknown): Promise<void>;
  abstract steer(text: string, options?: unknown): Promise<void>;
  abstract interrupt(): Promise<void>;
}
