/**
 * Bounded in-memory live progress ring buffer (ADR-0018).
 *
 * `task.progress` and plaintext `task.artifact` frames are never persisted to
 * SQLite or Postgres. Each active attempt keeps a bounded ring of recent
 * batches in process memory, capped per task and process-wide by LRU eviction.
 * A server restart starts empty; readers holding cursors from an earlier
 * generation receive a single `events_truncated` marker and continue from
 * durable state.
 */
import type { AgentEventOrUnknown, TaskArtifactPayload } from '@byok-sdk/protocol';

export const LIVE_PROGRESS_MAX_ATTEMPT_ENTRIES = 16;
export const LIVE_PROGRESS_MAX_ATTEMPT_BYTES = 64 * 1024;
export const LIVE_PROGRESS_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
export const LIVE_PROGRESS_MAX_TASKS = 4096;

export type PlaintextTaskArtifact = Extract<TaskArtifactPayload, { sealed?: undefined }>;

export type LiveProgressEntry =
  | {
      readonly revision: number;
      readonly kind: 'progress';
      readonly events: readonly AgentEventOrUnknown[];
    }
  | {
      readonly revision: number;
      readonly kind: 'artifact';
      readonly artifact: PlaintextTaskArtifact;
    };

export interface LiveProgressPosition {
  readonly generation: string;
  readonly revision: number;
}

export interface LiveProgressSnapshot {
  readonly generation: string;
  readonly floor: number;
  readonly revision: number;
  readonly entries: readonly LiveProgressEntry[];
}

export type LiveProgressReadResult =
  | { readonly status: 'empty' }
  | { readonly status: 'ok'; readonly snapshot: LiveProgressSnapshot }
  | { readonly status: 'gap'; readonly snapshot?: LiveProgressSnapshot }
  | { readonly status: 'cursor_invalid' };

export interface LiveProgressBufferOptions {
  readonly maxEntriesPerTask?: number;
  readonly maxBytesPerTask?: number;
  readonly maxTotalBytes?: number;
  readonly maxTasks?: number;
}

interface StoredEntry {
  readonly entry: LiveProgressEntry;
  readonly bytes: number;
}

interface TaskRing {
  readonly generation: string;
  floor: number;
  revision: number;
  bytes: number;
  closed: boolean;
  readonly entries: StoredEntry[];
}

const utf8 = new TextEncoder();

function measureBytes(value: unknown): number {
  return utf8.encode(JSON.stringify(value)).byteLength;
}

/**
 * In-memory bounded ring buffer for per-task live progress and plaintext
 * artifacts. Purely ephemeral: `read()` never allocates, `clear()` releases
 * every slot on shutdown, and LRU eviction keeps total memory bounded.
 */
export class LiveProgressBuffer {
  readonly #maxEntriesPerTask: number;
  readonly #maxBytesPerTask: number;
  readonly #maxTotalBytes: number;
  readonly #maxTasks: number;
  readonly #tasks = new Map<string, TaskRing>();
  #baseId = globalThis.crypto.randomUUID();
  #epoch = 0;
  #minExactEpoch = 0;
  readonly #evictedAt = new Map<string, number>();
  #totalBytes = 0;

  constructor(options: LiveProgressBufferOptions = {}) {
    this.#maxEntriesPerTask = options.maxEntriesPerTask ?? LIVE_PROGRESS_MAX_ATTEMPT_ENTRIES;
    this.#maxTotalBytes = options.maxTotalBytes ?? LIVE_PROGRESS_MAX_TOTAL_BYTES;
    this.#maxBytesPerTask = Math.min(
      options.maxBytesPerTask ?? LIVE_PROGRESS_MAX_ATTEMPT_BYTES,
      this.#maxTotalBytes,
    );
    this.#maxTasks = Math.max(1, options.maxTasks ?? LIVE_PROGRESS_MAX_TASKS);
  }

  get generation(): string {
    return `${this.#baseId}:${this.#epoch}`;
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  pushProgress(taskId: string, events: readonly AgentEventOrUnknown[]): void {
    const cloned = structuredClone(events);
    this.#append(taskId, (revision) => ({ revision, kind: 'progress', events: cloned }));
  }

  pushArtifact(taskId: string, artifact: PlaintextTaskArtifact): void {
    const cloned = structuredClone(artifact);
    this.#append(taskId, (revision) => ({ revision, kind: 'artifact', artifact: cloned }));
  }

  /** Marks a terminal or cancelled task eligible for priority LRU eviction. */
  markClosed(taskId: string): void {
    const ring = this.#tasks.get(taskId);
    if (ring !== undefined) ring.closed = true;
  }

  /** Drops one task's live buffer immediately (e.g. archival/eviction). */
  delete(taskId: string): void {
    const ring = this.#tasks.get(taskId);
    if (ring === undefined) return;
    this.#totalBytes -= ring.bytes;
    this.#tasks.delete(taskId);
    this.#recordEviction(taskId);
  }

  /** Releases all retained live buffers on shutdown. */
  clear(): void {
    this.#tasks.clear();
    this.#evictedAt.clear();
    this.#totalBytes = 0;
    this.#baseId = globalThis.crypto.randomUUID();
    this.#epoch = 0;
    this.#minExactEpoch = 0;
  }

  read(taskId: string, after?: LiveProgressPosition): LiveProgressReadResult {
    const ring = this.#tasks.get(taskId);
    if (after === undefined) {
      if (ring === undefined) return { status: 'empty' };
      return { status: 'ok', snapshot: this.#snapshot(ring) };
    }
    const instanceEpoch = this.#parseInstanceGeneration(after.generation);
    if (instanceEpoch !== undefined) {
      if (after.revision > 0 || instanceEpoch > this.#epoch) return { status: 'cursor_invalid' };
      const evictedEpoch = this.#evictedAt.get(taskId);
      if (instanceEpoch < this.#minExactEpoch || (evictedEpoch !== undefined && evictedEpoch > instanceEpoch)) {
        return ring === undefined ? { status: 'gap' } : { status: 'gap', snapshot: this.#snapshot(ring) };
      }
      if (ring === undefined) return { status: 'empty' };
      if (ring.floor > 0) return { status: 'gap', snapshot: this.#snapshot(ring) };
      return { status: 'ok', snapshot: this.#snapshot(ring) };
    }
    if (ring === undefined) {
      return { status: 'gap' };
    }
    if (after.generation !== ring.generation) {
      return { status: 'gap', snapshot: this.#snapshot(ring) };
    }
    if (after.revision > ring.revision) {
      return { status: 'cursor_invalid' };
    }
    if (after.revision < ring.floor) {
      return { status: 'gap', snapshot: this.#snapshot(ring) };
    }
    const entries = ring.entries
      .filter((item) => item.entry.revision > after.revision)
      .map((item) => item.entry);
    return {
      status: 'ok',
      snapshot: {
        generation: ring.generation,
        floor: ring.floor,
        revision: ring.revision,
        entries,
      },
    };
  }

  #snapshot(ring: TaskRing): LiveProgressSnapshot {
    return {
      generation: ring.generation,
      floor: ring.floor,
      revision: ring.revision,
      entries: ring.entries.map((item) => item.entry),
    };
  }

  #append(taskId: string, build: (revision: number) => LiveProgressEntry): void {
    let ring = this.#tasks.get(taskId);
    if (ring === undefined) {
      ring = {
        generation: globalThis.crypto.randomUUID(),
        floor: 0,
        revision: 0,
        bytes: 0,
        closed: false,
        entries: [],
      };
    } else {
      // Refresh LRU order on write.
      this.#tasks.delete(taskId);
    }
    this.#tasks.set(taskId, ring);

    const revision = ring.revision + 1;
    const entry = build(revision);
    const bytes = measureBytes(entry);
    ring.revision = revision;

    if (bytes > this.#maxBytesPerTask || bytes > this.#maxTotalBytes || this.#maxEntriesPerTask <= 0) {
      // A single entry larger than the per-task budget evicts the ring and
      // advances the floor so readers observe `events_truncated`, while still
      // enforcing global task-count bounds so empty rings cannot accumulate.
      this.#totalBytes -= ring.bytes;
      ring.bytes = 0;
      ring.entries.length = 0;
      ring.floor = revision;
      this.#enforceGlobalCap(taskId);
      return;
    }

    ring.entries.push({ entry, bytes });
    ring.bytes += bytes;
    this.#totalBytes += bytes;

    while (
      ring.entries.length > this.#maxEntriesPerTask ||
      ring.bytes > this.#maxBytesPerTask
    ) {
      const evicted = ring.entries.shift();
      if (evicted === undefined) break;
      ring.bytes -= evicted.bytes;
      this.#totalBytes -= evicted.bytes;
      ring.floor = evicted.entry.revision;
    }

    this.#enforceGlobalCap(taskId);
  }

  #enforceGlobalCap(protectedTaskId: string): void {
    while (this.#totalBytes > this.#maxTotalBytes || this.#tasks.size > this.#maxTasks) {
      let victimKey: string | undefined;
      for (const [key, candidate] of this.#tasks) {
        if (key === protectedTaskId) continue;
        if (candidate.closed) {
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) {
        for (const key of this.#tasks.keys()) {
          if (key === protectedTaskId) continue;
          victimKey = key;
          break;
        }
      }
      if (victimKey === undefined) break;
      this.delete(victimKey);
    }
  }

  #parseInstanceGeneration(generation: string): number | undefined {
    const prefix = `${this.#baseId}:`;
    if (!generation.startsWith(prefix)) return undefined;
    const raw = generation.slice(prefix.length);
    if (!/^\d+$/.test(raw)) return undefined;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }

  #recordEviction(taskId: string): void {
    this.#epoch += 1;
    // Refresh insertion order so oldest evicted task falls out first under cap.
    this.#evictedAt.delete(taskId);
    this.#evictedAt.set(taskId, this.#epoch);
    const maxTracked = Math.max(this.#maxTasks * 4, 64);
    while (this.#evictedAt.size > maxTracked) {
      const oldest = this.#evictedAt.entries().next().value;
      if (oldest === undefined) break;
      this.#evictedAt.delete(oldest[0]);
      if (oldest[1] > this.#minExactEpoch) this.#minExactEpoch = oldest[1];
    }
  }
}
