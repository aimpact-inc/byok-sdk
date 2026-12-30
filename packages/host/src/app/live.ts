/**
 * What an agent does right now, for a product that looks at it.
 *
 * Progress and plain artifacts are stored nowhere. The process that receives one tells it to whoever
 * watches the run there, and keeps the latest ones of the attempt for whoever comes later. After a
 * restart, or in another process, a watch still shows every stored state of the run.
 */
import { type Attempt, type AttemptId, type Run, type RunId, type TenantId, runConclusion } from '@byok-sdk/kernel';
import { runAttemptId, runAttemptIds, serializeRun } from '@byok-sdk/kernel/internal';
import type { AgentMessageDraftCursor, AgentMessageDraftStore, News } from '@byok-sdk/store';
import { agentMessageDraftSuffix } from '@byok-sdk/store/internal';
import type { Envelope } from '@byok-sdk/wire';
import type { WaitingApproval } from '../runs/approvals.js';
import type { Runs } from '../runs/runs.js';

/** What happened to the message that an agent still writes. Only the message that the device sends in the end counts. */
export type AgentMessageDraftEvent =
  | { readonly kind: 'append'; readonly revision: number; readonly offset: number; readonly text: string }
  | { readonly kind: 'overflow'; readonly revision: number; readonly byteCount: number }
  | { readonly kind: 'gap'; readonly revision: number }
  | { readonly kind: 'ended' }
  | { readonly kind: 'discarded' };

/** What one slow reader may keep in memory, as characters of the messages. */
const WAITING_CHARS = 1024 * 1024;
const MAX_KEPT_OUTPUTS = 16;
const MAX_KEPT_CHARS = 64 * 1024;
export const DEFAULT_LIVE_KEEP_CHARS = 16 * 1024 * 1024;
/** How long a draft of another process can stay unseen. */
const DRAFT_REREAD_MS = 250;

/** Output of an agent as its device sent it. The Host cannot open a sealed one. The `task_id` is the attempt. */
export type LiveOutput = Extract<Envelope, { type: 'task.progress' | 'task.artifact' }>;

/** What a watch of a run shows. */
export type Seen =
  /**
   * The stored state: first of all, and after each change. One that lasted only a moment can be left
   * out. The end of the run comes after all of its output, and nothing follows it.
   */
  | { readonly kind: 'run'; readonly run: Run }
  | { readonly kind: 'output'; readonly output: LiveOutput }
  /** The tool approval that the agent waits for: when there is one, and `null` when it waits no more. */
  | { readonly kind: 'approval'; readonly approval: WaitingApproval | null }
  /** So many older outputs were dropped, because the reader is slow or came late. */
  | { readonly kind: 'missed'; readonly count: number };

interface Sized {
  readonly output: LiveOutput;
  readonly size: number;
}

/** The latest outputs of the one active attempt of a run. */
interface Kept {
  readonly attempt: AttemptId;
  readonly outputs: Sized[];
  size: number;
  dropped: number;
}

/** What one reader has not taken yet. */
class Waiting {
  #outputs: Sized[] = [];
  #size = 0;
  #missed = 0;
  #wake: (() => void) | undefined;
  /** The run or its approval can have another state than the one that was read last. */
  isStale = false;

  constructor(kept: Kept | undefined) {
    if (kept === undefined) return;
    this.#outputs = [...kept.outputs];
    this.#size = kept.size;
    this.#missed = kept.dropped;
  }

  add(one: Sized): void {
    this.#outputs.push(one);
    this.#size += one.size;
    while (this.#size > WAITING_CHARS) {
      this.#size -= this.#outputs.shift()!.size;
      this.#missed += 1;
    }
    this.#wake?.();
  }

  stale(): void {
    this.isStale = true;
    this.#wake?.();
  }

  * take(): Generator<Seen> {
    for (;;) {
      if (this.#missed > 0) {
        const count = this.#missed;
        this.#missed = 0;
        yield { kind: 'missed', count };
      }
      const one = this.#outputs.shift();
      if (one === undefined) return;
      this.#size -= one.size;
      yield { kind: 'output', output: one.output };
    }
  }

  async news(): Promise<void> {
    if (this.isStale || this.#missed > 0 || this.#outputs.length > 0) return;
    await new Promise<void>((resolve) => { this.#wake = resolve; });
    this.#wake = undefined;
  }
}

/** The runs and drafts that somebody looks at in this process, and the latest outputs. */
export class Live {
  readonly #watched = new Map<string, Set<Waiting>>();
  readonly #drafts = new Map<string, Set<() => void>>();
  /** The one that got an output last comes last. */
  readonly #kept = new Map<string, Kept>();
  #size = 0;

  /** `keepChars` limits what all runs together keep for a later reader. */
  constructor(private readonly keepChars: number) {}

  output(tenant: TenantId, { run, id: attempt }: Attempt, output: LiveOutput): void {
    if (run === undefined) return;
    const key = keyOf(tenant, run);
    const one = { output, size: JSON.stringify(output).length };
    this.#keep(key, attempt, one);
    for (const waiting of this.#watched.get(key) ?? []) waiting.add(one);
  }

  /** The device reported something of the run, and it is stored. */
  reported(tenant: TenantId, { run, id: attempt }: Attempt, isSettled: boolean): void {
    if (run === undefined) return;
    const key = keyOf(tenant, run);
    const kept = this.#kept.get(key);
    if (isSettled && kept?.attempt === attempt) this.#drop(key, kept);
    for (const waiting of this.#watched.get(key) ?? []) waiting.stale();
  }

  drafted(tenant: TenantId, attempt: AttemptId): void {
    for (const wake of this.#drafts.get(keyOf(tenant, attempt)) ?? []) wake();
  }

  watch(tenant: TenantId, run: Run): { readonly waiting: Waiting; close(): void } {
    const key = keyOf(tenant, run.submission.id);
    this.read(tenant, run);
    const kept = this.#kept.get(key);
    const waiting = new Waiting(kept !== undefined && kept.attempt === runAttemptId(run) ? kept : undefined);
    return { waiting, close: register(this.#watched, key, waiting) };
  }

  onDraft(tenant: TenantId, attempt: AttemptId, wake: () => void): () => void {
    return register(this.#drafts, keyOf(tenant, attempt), wake);
  }

  /** Drops what an attempt left that is over. A read that is late does not know a new attempt yet, and drops nothing of it. */
  read(tenant: TenantId, run: Run): void {
    const key = keyOf(tenant, run.submission.id);
    const kept = this.#kept.get(key);
    if (kept === undefined) return;
    const isOver = runAttemptId(run) !== kept.attempt && runAttemptIds(run).includes(kept.attempt);
    if (runConclusion(run) !== null || isOver) this.#drop(key, kept);
  }

  #keep(key: string, attempt: AttemptId, one: Sized): void {
    let kept = this.#kept.get(key);
    if (kept !== undefined) this.#drop(key, kept);
    if (kept?.attempt !== attempt) kept = { attempt, outputs: [], size: 0, dropped: 0 };
    kept.outputs.push(one);
    kept.size += one.size;
    while (kept.outputs.length > MAX_KEPT_OUTPUTS || kept.size > Math.min(MAX_KEPT_CHARS, this.keepChars)) {
      kept.size -= kept.outputs.shift()!.size;
      kept.dropped += 1;
    }
    // Also without an output, because a later reader has to know that it missed one.
    this.#kept.set(key, kept);
    this.#size += kept.size;
    for (const [oldest, other] of this.#kept) {
      if (this.#size <= this.keepChars) return;
      this.#drop(oldest, other);
    }
  }

  #drop(key: string, kept: Kept): void {
    this.#kept.delete(key);
    this.#size -= kept.size;
  }
}

export interface LiveDeps {
  readonly live: Live;
  readonly runs: Runs;
  readonly drafts: Pick<AgentMessageDraftStore, 'read'>;
  readonly rereadMs: number;
  /** Ends every watch. */
  readonly signal?: AbortSignal;
}

/** See `App.watch`. */
export function watchRun(deps: LiveDeps, tenant: TenantId, run: RunId, signal: AbortSignal | undefined): AsyncIterableIterator<Seen> {
  return stoppable((stop) => seen(deps, tenant, run, stop), deps.signal, signal);
}

/** See `App.messageDraft`. */
export function watchDraft(
  deps: LiveDeps,
  tenant: TenantId,
  attempt: AttemptId,
  after: AgentMessageDraftCursor | undefined,
  signal: AbortSignal | undefined,
): AsyncIterableIterator<AgentMessageDraftEvent> {
  return stoppable((stop) => drafted(deps, tenant, attempt, after, stop), deps.signal, signal);
}

async function* seen({ live, runs, rereadMs }: LiveDeps, tenant: TenantId, id: RunId, stop: AbortSignal): AsyncGenerator<Seen> {
  // Another attempt can be active since the reader got its iterator.
  const current = await runs.store.loadRun(tenant, id);
  if (current === null) return;
  let run = current;
  const { waiting, close } = live.watch(tenant, run);
  const stale = (): void => waiting.stale();
  stop.addEventListener('abort', stale);
  let asked: string | undefined;
  try {
    if (stop.aborted) return;
    yield { kind: 'run', run };
    while (runConclusion(run) === null) {
      waiting.isStale = false;
      if (stop.aborted) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // The order matters: news after the read must end the wait.
      const news: News = await runs.store.listen(tenant, run.submission.installation);
      try {
        void news.arrived.then(stale);
        const next = await runs.store.loadRun(tenant, id);
        if (next === null) return;
        if (serializeRun(next) !== serializeRun(run)) {
          run = next;
          live.read(tenant, run);
          // What came before the read goes before its state.
          for (const one of waiting.take()) {
            yield one;
            if (stop.aborted) return;
          }
          yield { kind: 'run', run };
          continue;
        }
        const attempt = runAttemptId(run);
        const approval = attempt === null ? null : await runs.approval(tenant, attempt);
        const asks = approval === null ? undefined : JSON.stringify([approval.attempt, approval.request.approvalId]);
        if (asks !== asked) {
          asked = asks;
          for (const one of waiting.take()) {
            yield one;
            if (stop.aborted) return;
          }
          yield { kind: 'approval', approval };
        }
        timer = setTimeout(stale, rereadMs);
        while (!waiting.isStale) {
          for (const one of waiting.take()) {
            yield one;
            if (stop.aborted) return;
          }
          await waiting.news();
        }
      } finally {
        clearTimeout(timer);
        news.close();
      }
    }
  } finally {
    stop.removeEventListener('abort', stale);
    close();
  }
}

async function* drafted(
  { live, runs, drafts }: LiveDeps,
  tenant: TenantId,
  id: AttemptId,
  after: AgentMessageDraftCursor | undefined,
  stop: AbortSignal,
): AsyncGenerator<AgentMessageDraftEvent> {
  let cursor = after;
  let told = '';
  while (!stop.aborted) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake = (): void => undefined;
    const changed = new Promise<void>((resolve) => { wake = resolve; });
    // The order matters: a draft after the read must end the wait.
    const close = live.onDraft(tenant, id, wake);
    stop.addEventListener('abort', wake, { once: true });
    try {
      const attempt = await runs.attempt(tenant, id);
      if (attempt === null) return;
      const message = await runs.agentMessage(tenant, id);
      // It is read last, so that a text is never older than the end that follows it.
      const row = await drafts.read(tenant, id);
      if (stop.aborted) return;
      if (message?.disposition?.outcome === 'refused' || (message === null && attempt.phase.phase === 'settled')) {
        yield { kind: 'discarded' };
        return;
      }
      if (row !== undefined) {
        const { revision, byteCount, state } = row;
        const { offset, text } = agentMessageDraftSuffix(row.text, cursor, revision);
        cursor = { revision, offset: byteCount };
        if (text !== '') yield { kind: 'append', revision, offset, text };
        if (stop.aborted) return;
        if (state !== 'open' && message === null && told !== `${state} ${revision}`) {
          told = `${state} ${revision}`;
          yield state === 'overflow' ? { kind: 'overflow', revision, byteCount } : { kind: 'gap', revision };
        }
      }
      if (message !== null) {
        yield { kind: 'ended' };
        return;
      }
      timer = setTimeout(wake, DRAFT_REREAD_MS);
      await changed;
    } finally {
      clearTimeout(timer);
      stop.removeEventListener('abort', wake);
      close();
    }
  }
}

/** An iterator that ends at once when its reader leaves. `return` of a generator would wait for the next news. */
function stoppable<T>(start: (stop: AbortSignal) => AsyncGenerator<T>, ...signals: readonly (AbortSignal | undefined)[]): AsyncIterableIterator<T> {
  const left = new AbortController();
  const stop = AbortSignal.any([left.signal, ...signals.filter((signal) => signal !== undefined)]);
  // A reader that went away may never ask for the next value, and then nothing else ends the generator.
  const end = (): void => { void values.return(undefined); };
  const values = (async function* () {
    stop.addEventListener('abort', end, { once: true });
    try {
      yield* start(stop);
    } finally {
      stop.removeEventListener('abort', end);
    }
  })();
  return {
    next: () => values.next(),
    return: () => {
      left.abort();
      return values.return(undefined);
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

function register<T>(all: Map<string, Set<T>>, key: string, one: T): () => void {
  const some = all.get(key) ?? new Set<T>();
  all.set(key, some.add(one));
  return () => {
    some.delete(one);
    if (some.size === 0 && all.get(key) === some) all.delete(key);
  };
}

function keyOf(tenant: TenantId, id: RunId | AttemptId): string {
  return JSON.stringify([tenant, id]);
}
