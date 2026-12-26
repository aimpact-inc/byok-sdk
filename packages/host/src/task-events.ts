import type { TenantId } from '@byok-sdk/kernel';
import { ByokCloudError, type TaskEventsWake } from '@byok-sdk/store';
import { TASK_STATES, type TaskState } from '@byok-sdk/kernel';
import type {
  LiveProgressPosition,
  LiveProgressReadResult,
  LiveProgressSnapshot,
} from './live-progress.js';
import type { TaskEventRelay } from './relay.js';
import { TaskEventsUnavailableError, type ServerTaskEvent, type SteerRefusal, type TaskEventEntry } from './types.js';

const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>(['Complete', 'Failed', 'Cancelled']);
const TRUNCATED: ServerTaskEvent = { kind: 'error', reason: 'events_truncated' };
const CURSOR_PREFIX = 'te2.';
/** Steer refusals read per page within one window. */
const STEER_REFUSAL_PAGE = 100;

/** One task's current facts, from the same reads `tasks.get` answers with. */
export interface TaskEventFacts {
  readonly state: TaskState;
  readonly at: string;
  /** The unresolved approval, with its request as an `await_approval` event when it is a plaintext one. */
  readonly approval?: { readonly revision: number; readonly request?: ServerTaskEvent };
}

/** The durable + live sources a task event read projects. */
export interface TaskEventSources {
  /** Undefined when the task's attempt does not exist. */
  readFacts(taskId: string): Promise<TaskEventFacts | undefined>;
  /** Bounded in-memory live progress ring buffer (ADR-0018), after `after` when given. */
  readLiveProgress(taskId: string, after?: LiveProgressPosition): Promise<LiveProgressReadResult> | LiveProgressReadResult;
  /** Process-local live progress generation for initial state cursors before any ring exists (ADR-0018). */
  readonly liveGeneration?: () => string;
  /** The task's steer refusals with `revision > afterRevision`, ascending, at most `limit`. */
  readSteerRefusals(taskId: string, afterRevision: number, limit: number): Promise<readonly SteerRefusal[]>;
}

export interface TaskEventDeps {
  readonly relay: TaskEventRelay;
  readonly tenant: TenantId;
  readonly sources: TaskEventSources;
  /**
   * The stores' own commit hints (#1113 A4) plus live progress writes (ADR-0018).
   * Every writer of a task's state, head approval, steer refusals, or live
   * progress signals it; a reader no hint reaches re-reads within its fallback.
   */
  readonly wake: TaskEventsWake;
  /** Ends every read when the server closes. */
  readonly shutdown: AbortSignal;
}

/** Where a task event read starts, and what stops it; see `ByokServer.tasks.events`. */
export interface TaskEventReadOptions {
  readonly after?: string;
  readonly from?: 'state';
  readonly signal?: AbortSignal;
}

/**
 * What a reader has consumed of each source. `log` names the last live
 * progress revision read in full and `offset` how many events of the next
 * revision were already yielded, so a reader stopped inside a batch resumes
 * inside it. `approval` is the revision of the last approval request yielded,
 * `steer` the revision of the last steer refusal yielded and `state` the last
 * state yielded. Each entry's cursor advances only the source that entry came
 * from.
 */
interface Position {
  readonly log?: LiveProgressPosition;
  readonly offset: number;
  readonly approval: number;
  readonly steer: number;
  readonly state?: TaskState;
}

const START: Position = { offset: 0, approval: 0, steer: 0 };
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function encodeBase64UrlUtf8(text: string): string {
  const bytes = utf8Encoder.encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64UrlUtf8(encoded: string): string {
  if (!/^[A-Za-z0-9_-]*$/.test(encoded) || encoded.length % 4 === 1) throw new Error('invalid base64url');
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return utf8Decoder.decode(bytes);
}

function encodeCursor(taskId: string, position: Position): string {
  const body = [taskId, position.log?.generation ?? null, position.log?.revision ?? 0, position.offset, position.approval, position.steer, position.state ?? null];
  return CURSOR_PREFIX + encodeBase64UrlUtf8(JSON.stringify(body));
}

/** The position `cursor` names for `taskId`, or `cursor_unknown` for anything this server did not hand out for that task. */
function decodeCursor(taskId: string, cursor: string): Position {
  const unknown = () => new TaskEventsUnavailableError(taskId, 'cursor_unknown');
  if (!cursor.startsWith(CURSOR_PREFIX)) throw unknown();
  let body: unknown;
  try {
    body = JSON.parse(decodeBase64UrlUtf8(cursor.slice(CURSOR_PREFIX.length)));
  } catch {
    throw unknown();
  }
  if (!Array.isArray(body) || body.length !== 7) throw unknown();
  const [task, generation, revision, offset, approval, steer, state] = body as unknown[];
  const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  if (task !== taskId || !count(revision) || !count(offset) || !count(approval) || !count(steer)) throw unknown();
  if (generation === null ? revision !== 0 || offset !== 0 : typeof generation !== 'string' || generation.length === 0) throw unknown();
  if (state !== null && !TASK_STATES.includes(state as TaskState)) throw unknown();
  return {
    ...(generation === null ? {} : { log: { generation: generation as string, revision } }),
    offset, approval, steer, ...(state === null ? {} : { state: state as TaskState }),
  };
}

/**
 * One task's event feed, shared by `ByokServer.tasks.events` and
 * `TaskHandle.events()`. Every refusal is thrown by the first `next()`, before
 * any entry. `return()` also releases a pending `next()`: an async generator
 * would queue it behind the outstanding `next()`, so a reader stopping an idle
 * feed would hang. `project` shapes each entry.
 */
export function readTaskEvents<T = TaskEventEntry>(
  deps: TaskEventDeps,
  taskId: string,
  options: TaskEventReadOptions = {},
  project: (entry: TaskEventEntry) => T = (entry) => entry as T,
): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<T> {
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, deps.shutdown, ...(options.signal === undefined ? [] : [options.signal])]);
      const entries = followTaskEvents(deps, taskId, options, signal);
      return {
        async next(): Promise<IteratorResult<T>> {
          const next = await entries.next();
          return next.done ? next : { value: project(next.value), done: false };
        },
        return(): Promise<IteratorResult<T>> {
          stop.abort();
          return entries.return() as Promise<IteratorReturnResult<void>>;
        },
      };
    },
  };
}

/**
 * The read-time projection of four authorities (#1113, #2009, ADR-0018, ADR-0019):
 * canonical task state and the head approval, read the way `tasks.get` reads
 * them, durable steer refusals, and the bounded in-memory live progress ring
 * buffer. Each read window yields, in this order: the pending approval request
 * when it is new, the steer refusals past the last one yielded, the state when
 * it changed, then live progress/artifact entries in revision order. A terminal
 * state comes after the refusals and live entries were read once more past it,
 * and ends the feed.
 */
async function* followTaskEvents(
  deps: TaskEventDeps,
  taskId: string,
  { after, from }: TaskEventReadOptions,
  signal: AbortSignal,
): AsyncGenerator<TaskEventEntry, void, undefined> {
  if (after !== undefined && from !== undefined) throw new TypeError('tasks.events takes after or from, not both');
  const { relay, sources } = deps;
  if (relay.stopped || signal.aborted) return;
  let position = after === undefined ? undefined : decodeCursor(taskId, after);
  // Subscribed before the first read, so a commit during any read is kept.
  const changes = deps.wake.subscribe(deps.tenant, taskId, signal);
  const entry = (event: ServerTaskEvent): TaskEventEntry => ({ cursor: encodeCursor(taskId, position!), event });
  try {
    for (let window = 0; ; window += 1) {
      const facts = await sources.readFacts(taskId);
      if (signal.aborted || relay.stopped) return;
      if (facts === undefined) {
        if (window === 0) throw new ByokCloudError('task_not_found', `Task ${taskId} was not found for this tenant.`);
        return;
      }
      position ??= from === 'state' ? await logHead(sources, taskId) : initialPosition(sources);
      const terminal = TERMINAL_STATES.has(facts.state);
      if (!terminal) {
        if (facts.approval !== undefined && facts.approval.revision > position.approval) {
          position = { ...position, approval: facts.approval.revision };
          if (facts.approval.request !== undefined) yield entry(facts.approval.request);
        }
      }
      for (;;) {
        const refusals = await sources.readSteerRefusals(taskId, position.steer, STEER_REFUSAL_PAGE);
        if (signal.aborted) return;
        for (const refusal of refusals) {
          position = { ...position, steer: refusal.revision };
          yield entry({ kind: 'steer_refused', messageId: refusal.messageId, reason: refusal.reason, at: refusal.at });
        }
        if (refusals.length < STEER_REFUSAL_PAGE) break;
      }
      if (!terminal) {
        if (facts.state !== position.state) {
          position = { ...position, state: facts.state };
          yield entry({ kind: 'state', state: facts.state, at: facts.at });
        }
      }
      // Only a read that started with no position may skip an evicted prefix it never saw.
      const log = readLog(sources, taskId, position, window === 0, window === 0 && after === undefined && from === undefined);
      try {
        for (let item = await log.next(); ; item = await log.next()) {
          if (signal.aborted) return;
          if (item.done) {
            position = item.value;
            break;
          }
          position = item.value.position;
          yield entry(item.value.event);
        }
      } finally {
        await log.return(position);
      }
      if (terminal) {
        if (facts.state !== position.state) {
          position = { ...position, state: facts.state };
          yield entry({ kind: 'state', state: facts.state, at: facts.at });
        }
        return;
      }
      await changes.next(Number.MAX_SAFE_INTEGER);
      if (signal.aborted) return;
    }
  } finally {
    changes.close();
  }
}

function initialLog(sources: TaskEventSources): LiveProgressPosition | undefined {
  const generation = sources.liveGeneration?.();
  return generation === undefined ? undefined : { generation, revision: 0 };
}

function initialPosition(sources: TaskEventSources): Position {
  const log = initialLog(sources);
  return log === undefined ? START : { ...START, log };
}

/** `from: 'state'`: nothing of the live progress already buffered. */
async function logHead(sources: TaskEventSources, taskId: string): Promise<Position> {
  const result = await sources.readLiveProgress(taskId);
  if (result.status !== 'ok') return initialPosition(sources);
  return { ...START, log: { generation: result.snapshot.generation, revision: result.snapshot.revision } };
}

/**
 * The live progress entries after `position`, each with the position just past
 * it, then the position past everything read. A position whose history is gone
 * (evicted below the retained floor, dropped across restart, another
 * generation) yields one `events_truncated` marker, whose cursor stands at the
 * start of what is retained, then the retained entries.
 */
async function* readLog(
  sources: TaskEventSources,
  taskId: string,
  start: Position,
  firstRead: boolean,
  fresh: boolean,
): AsyncGenerator<{ readonly event: ServerTaskEvent; readonly position: Position }, Position, undefined> {
  let position = start;
  const result = await sources.readLiveProgress(taskId, fresh ? undefined : position.log);
  let snapshot: LiveProgressSnapshot | undefined;
  switch (result.status) {
    case 'empty':
      return position;
    case 'cursor_invalid':
      if (firstRead) throw new TaskEventsUnavailableError(taskId, 'cursor_unknown');
      return position;
    case 'gap':
      snapshot = result.snapshot;
      position = withLog(
        position,
        snapshot === undefined ? initialLog(sources) : { generation: snapshot.generation, revision: snapshot.floor },
      );
      yield { event: TRUNCATED, position };
      break;
    case 'ok':
      snapshot = result.snapshot;
      break;
  }
  if (snapshot === undefined) return position;
  const generation = snapshot.generation;
  if (position.log === undefined && !fresh && snapshot.floor > 0) {
    position = withLog(position, { generation, revision: snapshot.floor });
    yield { event: TRUNCATED, position };
  }
  // A fresh read starts at what is retained; an evicted prefix it never saw is not a gap.
  let revision = fresh ? snapshot.floor : (position.log?.revision ?? snapshot.floor);
  let read = false;
  for (const logged of snapshot.entries) {
    switch (logged.kind) {
      case 'progress': {
        const skip = logged.revision === revision + 1 ? position.offset : 0;
        for (let index = skip; index < logged.events.length; index += 1) {
          const last = index + 1 === logged.events.length;
          position = withLog(position, { generation, revision: last ? logged.revision : logged.revision - 1 }, last ? 0 : index + 1);
          yield { event: { kind: 'agent', event: logged.events[index]! }, position };
        }
        break;
      }
      case 'artifact':
        position = withLog(position, { generation, revision: logged.revision });
        yield { event: { kind: 'artifact', artifact: logged.artifact }, position };
        break;
    }
    revision = logged.revision;
    read = true;
  }
  // An entry that yields nothing (an empty batch) still advances the read.
  return read || fresh || position.log === undefined || position.log.generation !== generation
    ? withLog(position, { generation, revision })
    : position;
}

function withLog(position: Position, log: LiveProgressPosition | undefined, offset = 0): Position {
  const { log: _previous, ...rest } = position;
  return log === undefined ? { ...rest, offset } : { ...rest, log, offset };
}
