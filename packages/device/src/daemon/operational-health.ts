import { randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '@byok-sdk/platform/internal';
import { ensureSecureStoreRoot } from '@byok-sdk/platform/internal';
import { sameContent } from '@byok-sdk/platform/internal';

export type OperationalHealthState = 'healthy' | 'degraded' | 'recovering';
export type OperationalFailureSource = 'reconnect' | 'upload' | 'maintenance' | 'lifecycle';

interface FailureEvent {
  at: string;
  source: OperationalFailureSource;
}

export interface OperationalCrashRecord {
  detectedAt: string;
  previousRunStartedAt: string;
}

interface RunMarker {
  id: string;
  startedAt: string;
  pid: number;
}

type ControlEndpointRefusal = NonNullable<Extract<OperationalHealthFileInspection, { status: 'valid' }>['controlEndpointRefusal']>;
const CONTROL_ENDPOINT_REFUSAL_CODES = [
  'private_dir_symlink', 'private_dir_not_directory', 'private_dir_foreign_owner', 'private_dir_mode', 'socket_path_not_socket', 'socket_mode',
] as const satisfies readonly ControlEndpointRefusal['code'][];
// Compile-time exhaustiveness: a code of the union missing from the list fails here.
type NoMissingCode<Missing extends never> = Missing;
type _AllRefusalCodesListed = NoMissingCode<Exclude<ControlEndpointRefusal['code'], (typeof CONTROL_ENDPOINT_REFUSAL_CODES)[number]>>;

interface ControlEndpointRecord extends ControlEndpointRefusal {
  status: 'refused';
}

interface HealthFileV1 {
  version: 1;
  state: OperationalHealthState;
  failures: FailureEvent[];
  crashes: OperationalCrashRecord[];
  currentRun?: RunMarker;
  /** Present only while the control endpoint is refused; a successful bind deletes the key. */
  controlEndpoint?: ControlEndpointRecord;
}

export const OPERATIONAL_HEALTH_FILENAME = 'operational-health.json';
export const MAX_OPERATIONAL_HEALTH_FILE_BYTES = 1024 * 1024;

export interface OpenOperationalHealthFile {
  handle: Awaited<ReturnType<typeof fs.open>>;
  stat: import('node:fs').BigIntStats;
}

/**
 * Bind the pathname to a regular-file handle before any bytes are read.
 * POSIX additionally gets O_NOFOLLOW/O_NONBLOCK. On Windows those flags are
 * unavailable, so the pre-open lstat plus handle/path identity checks are the
 * fail-closed authority: a static reparse point is rejected before open, and
 * a raced replacement cannot match the already-observed inode/file state.
 */
export async function openOperationalHealthFile(
  storeDir: string,
): Promise<OpenOperationalHealthFile | undefined> {
  const filePath = path.join(storeDir, OPERATIONAL_HEALTH_FILENAME);
  let namedBefore: import('node:fs').BigIntStats;
  try {
    namedBefore = await fs.lstat(filePath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (!namedBefore.isFile() || namedBefore.isSymbolicLink()) {
    throw new Error('operational health state is not a real regular file');
  }

  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const opened = await handle.stat({ bigint: true });
    const namedAfter = await fs.lstat(filePath, { bigint: true });
    if (
      !opened.isFile() ||
      !namedAfter.isFile() ||
      namedAfter.isSymbolicLink() ||
      !sameContent(namedBefore, opened) ||
      !sameContent(opened, namedAfter)
    ) {
      throw new Error('operational health pathname changed before safe open');
    }
    return { handle, stat: opened };
  } catch (err) {
    await handle?.close().catch(() => undefined);
    throw err;
  }
}

export type OperationalHealthFileInspection =
  | { status: 'missing' }
  | {
      status: 'valid';
      sizeBytes: number;
      state: OperationalHealthState;
      failureCount: number;
      crashCount: number;
      currentRunStartedAt?: string;
      lastCrashAt?: string;
      /** The typed codes of `PrivateDirectoryRefusedError`, `PrivateSocketPathError` and `PrivateSocketModeError`; lifecycle passes `err.code`, so the compiler holds them in step. */
      controlEndpointRefusal?: {
        code: 'private_dir_symlink' | 'private_dir_not_directory' | 'private_dir_foreign_owner' | 'private_dir_mode' | 'socket_path_not_socket' | 'socket_mode';
        path: string;
        at: string;
      };
    }
  | { status: 'corrupt'; sizeBytes: number; reason: string }
  | { status: 'unavailable'; sizeBytes?: number; reason: string };

export type OperationalHealthSnapshot =
  | {
      availability: 'available';
      state: OperationalHealthState;
      failureCount: number;
      windowMs: number;
      failureThreshold: number;
      crashCount: number;
      lastCrashAt?: string;
      currentRunStartedAt?: string;
    }
  | { availability: 'unavailable'; reason: string };

export interface OperationalHealthOptions {
  windowMs?: number;
  failureThreshold?: number;
  maxFailures?: number;
  maxCrashes?: number;
  clock?: () => Date;
  runId?: () => string;
  pid?: number;
}

export class OperationalHealthTracker {
  readonly #filePath: string;
  readonly #windowMs: number;
  readonly #failureThreshold: number;
  readonly #maxFailures: number;
  readonly #maxCrashes: number;
  readonly #clock: () => Date;
  readonly #runId: () => string;
  readonly #pid: number;
  #state: HealthFileV1 | undefined;
  #unavailableReason: string | undefined;
  #writeTail: Promise<void> = Promise.resolve();
  #started = false;
  #dirHardened = false;
  #controlEndpoint: ControlEndpointRecord | undefined;

  constructor(storeDir: string, options: OperationalHealthOptions = {}) {
    this.#filePath = path.join(storeDir, OPERATIONAL_HEALTH_FILENAME);
    this.#windowMs = options.windowMs ?? 60_000;
    this.#failureThreshold = options.failureThreshold ?? 3;
    this.#maxFailures = options.maxFailures ?? 128;
    this.#maxCrashes = options.maxCrashes ?? 20;
    this.#clock = options.clock ?? (() => new Date());
    this.#runId = options.runId ?? randomUUID;
    this.#pid = options.pid ?? process.pid;
    if (!Number.isSafeInteger(this.#windowMs) || this.#windowMs <= 0) throw new Error('health windowMs must be positive');
    if (!Number.isSafeInteger(this.#failureThreshold) || this.#failureThreshold <= 0) throw new Error('health failureThreshold must be positive');
    if (!Number.isSafeInteger(this.#maxFailures) || this.#maxFailures <= 0) throw new Error('health maxFailures must be positive');
    if (!Number.isSafeInteger(this.#maxCrashes) || this.#maxCrashes <= 0) throw new Error('health maxCrashes must be positive');
    if (this.#maxFailures < this.#failureThreshold) throw new Error('health maxFailures must cover failureThreshold');
  }

  async startRun(): Promise<OperationalHealthSnapshot> {
    if (this.#started) return this.snapshot();
    this.#started = true;
    const now = this.#clock();
    let loaded: HealthFileV1;
    try {
      loaded = await this.#load();
    } catch (err) {
      this.#unavailableReason = err instanceof Error ? err.message : String(err);
      return this.snapshot();
    }
    this.#state = loaded;
    this.#prune(now);
    // The load boundary enforces the same bounded-history invariant as the
    // writer. A shape-valid file produced by an older/manual writer must not
    // bypass the configured memory/disk bound simply because no new event is
    // appended during this run.
    loaded.failures = loaded.failures.slice(-this.#maxFailures);
    loaded.crashes = loaded.crashes.slice(-this.#maxCrashes);
    if (loaded.failures.length >= this.#failureThreshold) loaded.state = 'degraded';
    if (loaded.currentRun) {
      loaded.crashes.push({ detectedAt: now.toISOString(), previousRunStartedAt: loaded.currentRun.startedAt });
      loaded.crashes = loaded.crashes.slice(-this.#maxCrashes);
    }
    loaded.currentRun = { id: this.#runId(), startedAt: now.toISOString(), pid: this.#pid };
    this.#applyControlEndpoint(loaded);
    await this.#persist();
    return this.snapshot();
  }

  /** Before `startRun` the refusal waits for the run marker write; afterwards a change is persisted at once. */
  async noteControlEndpoint(
    refusal: Omit<NonNullable<Extract<OperationalHealthFileInspection, { status: 'valid' }>['controlEndpointRefusal']>, 'at'> | undefined,
  ): Promise<void> {
    const previous = this.#controlEndpoint;
    if (previous?.code === refusal?.code && previous?.path === refusal?.path) return;
    this.#controlEndpoint = refusal
      ? { status: 'refused', code: refusal.code, path: refusal.path, at: this.#clock().toISOString() }
      : undefined;
    if (!this.#state || this.#unavailableReason) return;
    this.#applyControlEndpoint(this.#state);
    await this.#persist();
  }

  #applyControlEndpoint(state: HealthFileV1): void {
    if (this.#controlEndpoint) state.controlEndpoint = this.#controlEndpoint;
    else delete state.controlEndpoint;
  }

  async recordFailure(source: OperationalFailureSource): Promise<void> {
    if (!this.#state || this.#unavailableReason) return;
    const now = this.#clock();
    this.#prune(now);
    this.#state.failures.push({ at: now.toISOString(), source });
    this.#state.failures = this.#state.failures.slice(-this.#maxFailures);
    if (this.#state.failures.length >= this.#failureThreshold || this.#state.state === 'recovering') {
      this.#state.state = 'degraded';
    }
    await this.#persist();
  }

  async recordSuccess(_source: OperationalFailureSource): Promise<void> {
    if (!this.#state || this.#unavailableReason) return;
    const now = this.#clock();
    this.#prune(now);
    if (this.#state.state === 'healthy') return;
    if (this.#state.state === 'degraded') {
      this.#state.state = 'recovering';
    } else if (this.#state.state === 'recovering' && this.#state.failures.length < this.#failureThreshold) {
      this.#state.state = 'healthy';
    } else {
      return;
    }
    await this.#persist();
  }

  async markCleanStop(): Promise<void> {
    if (!this.#state || this.#unavailableReason || !this.#started) return;
    this.#state.currentRun = undefined;
    await this.#persist();
    this.#started = false;
  }

  snapshot(): OperationalHealthSnapshot {
    if (this.#unavailableReason) return { availability: 'unavailable', reason: this.#unavailableReason };
    if (!this.#state) return { availability: 'unavailable', reason: 'operational health has not been loaded' };
    this.#prune(this.#clock());
    return {
      availability: 'available',
      state: this.#state.state,
      failureCount: this.#state.failures.length,
      windowMs: this.#windowMs,
      failureThreshold: this.#failureThreshold,
      crashCount: this.#state.crashes.length,
      ...(this.#state.crashes.at(-1) ? { lastCrashAt: this.#state.crashes.at(-1)!.detectedAt } : {}),
      ...(this.#state.currentRun ? { currentRunStartedAt: this.#state.currentRun.startedAt } : {}),
    };
  }

  async #load(): Promise<HealthFileV1> {
    let opened: OpenOperationalHealthFile | undefined;
    try {
      opened = await openOperationalHealthFile(path.dirname(this.#filePath));
    } catch (err) {
      throw new Error('operational health state could not be read');
    }
    if (!opened) return { version: 1, state: 'healthy', failures: [], crashes: [] };
    try {
      const inspected = await readOperationalHealthHandle(opened.handle, opened.stat);
      if (inspected.status !== 'read') throw new Error(inspected.reason);
      let parsed: unknown;
      try {
        parsed = JSON.parse(inspected.raw);
      } catch {
        throw new Error('operational health state is corrupt JSON');
      }
      if (!isHealthFile(parsed)) throw new Error('operational health state has an invalid shape');
      return parsed;
    } finally {
      await opened.handle.close();
    }
  }

  #prune(now: Date): void {
    if (!this.#state) return;
    const nowMs = now.getTime();
    const cutoff = nowMs - this.#windowMs;
    // A wall-clock rollback must not turn a bounded 60-second budget into an
    // hour-long degradation. Events dated after the clock we are evaluating
    // are outside this window just as surely as events older than the cutoff;
    // discard them instead of retaining them until wall time catches up.
    this.#state.failures = this.#state.failures.filter((event) => {
      const eventMs = Date.parse(event.at);
      return eventMs >= cutoff && eventMs <= nowMs;
    });
    // Entering `recovering` already required a real successful outcome. Once
    // the failures that caused degradation leave the window, the budget is
    // healthy again even if an otherwise-idle daemon has no second outcome to
    // report. The in-memory transition is persisted by the next state write
    // (including clean stop); a restart also prunes before writing its marker.
    if (this.#state.state === 'recovering' && this.#state.failures.length < this.#failureThreshold) {
      this.#state.state = 'healthy';
    }
  }

  async #persist(): Promise<void> {
    if (!this.#state) return;
    const body = JSON.stringify(this.#state, null, 2);
    this.#writeTail = this.#writeTail.then(async () => {
      // Harden storeDir once per tracker: on win32 each `icacls` re-push of
      // inheritable ACEs rewrites the ctime of every sibling (`device.json`,
      // `control.token`). A failed hardening is not marked; the write fails
      // closed and the tracker becomes unavailable.
      if (!this.#dirHardened) {
        await ensureSecureStoreRoot(path.dirname(this.#filePath));
        this.#dirHardened = true;
      }
      await atomicWriteFile(this.#filePath, body, { mode: 0o600, fsync: true });
    });
    try {
      await this.#writeTail;
    } catch (err) {
      this.#unavailableReason = 'operational health state could not be persisted';
      throw err;
    }
  }
}

/**
 * Read-only S7-b inspection seam. Unlike `OperationalHealthTracker.startRun`,
 * this never writes a run marker, prunes history, or repairs malformed bytes;
 * doctor can therefore report on an offline daemon without changing the very
 * evidence it is inspecting.
 */
async function inspectOperationalHealthHandle(
  handle: Awaited<ReturnType<typeof fs.open>>,
  expected?: import('node:fs').BigIntStats,
): Promise<Exclude<OperationalHealthFileInspection, { status: 'missing' }>> {
  const read = await readOperationalHealthHandle(handle, expected);
  if (read.status !== 'read') return read;
  const { raw, sizeBytes } = read;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'corrupt', sizeBytes, reason: 'operational health state is corrupt JSON' };
  }
  if (!isHealthFile(parsed)) {
    return { status: 'corrupt', sizeBytes, reason: 'operational health state has an invalid shape' };
  }
  return {
    status: 'valid',
    sizeBytes,
    state: parsed.state,
    failureCount: parsed.failures.length,
    crashCount: parsed.crashes.length,
    ...(parsed.currentRun ? { currentRunStartedAt: new Date(Date.parse(parsed.currentRun.startedAt)).toISOString() } : {}),
    ...(parsed.crashes.at(-1)
      ? { lastCrashAt: new Date(Date.parse(parsed.crashes.at(-1)!.detectedAt)).toISOString() }
      : {}),
    ...(parsed.controlEndpoint
      ? { controlEndpointRefusal: { code: parsed.controlEndpoint.code, path: parsed.controlEndpoint.path, at: parsed.controlEndpoint.at } }
      : {}),
  };
}

async function readOperationalHealthHandle(
  handle: Awaited<ReturnType<typeof fs.open>>,
  expected?: import('node:fs').BigIntStats,
): Promise<
  | { status: 'read'; raw: string; sizeBytes: number }
  | Extract<OperationalHealthFileInspection, { status: 'unavailable' }>
> {
  let before: import('node:fs').BigIntStats;
  try {
    before = await handle.stat({ bigint: true });
  } catch {
    return { status: 'unavailable', reason: 'operational health state could not be inspected' };
  }
  const sizeBytes = Number(before.size);
  if (expected && !sameContent(before, expected)) {
    return { status: 'unavailable', sizeBytes, reason: 'operational health handle identity changed before inspection' };
  }
  if (!before.isFile()) {
    return { status: 'unavailable', sizeBytes, reason: 'operational health state is not a regular file' };
  }
  if (sizeBytes > MAX_OPERATIONAL_HEALTH_FILE_BYTES) {
    return {
      status: 'unavailable',
      sizeBytes,
      reason: 'operational health state exceeds the 1 MiB read limit; corruption is unconfirmed',
    };
  }
  try {
    const buffer = Buffer.alloc(sizeBytes);
    const { bytesRead } = await handle.read(buffer, 0, sizeBytes, 0);
    const after = await handle.stat({ bigint: true });
    if (
      bytesRead !== sizeBytes ||
      !sameContent(after, before)
    ) {
      return { status: 'unavailable', sizeBytes: Number(after.size), reason: 'operational health state changed during inspection' };
    }
    return { status: 'read', raw: buffer.toString('utf8'), sizeBytes };
  } catch {
    return { status: 'unavailable', sizeBytes, reason: 'operational health state could not be read' };
  }
}

/**
 * Open a pathname-bound regular-file handle before inspecting. POSIX uses
 * no-follow/non-blocking flags; Windows uses the pre-open and post-open
 * pathname/handle identity checks in openOperationalHealthFile.
 */
export async function inspectOperationalHealthFile(storeDir: string): Promise<OperationalHealthFileInspection> {
  let opened: OpenOperationalHealthFile | undefined;
  try {
    opened = await openOperationalHealthFile(storeDir);
  } catch {
    return { status: 'unavailable', reason: 'operational health state could not be opened safely' };
  }
  if (!opened) return { status: 'missing' };
  try {
    return await inspectOperationalHealthHandle(opened.handle, opened.stat);
  } finally {
    await opened.handle.close();
  }
}

export { inspectOperationalHealthHandle };

function isHealthFile(value: unknown): value is HealthFileV1 {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<HealthFileV1>;
  const keys = Object.keys(candidate);
  if (keys.some((key) => !['version', 'state', 'failures', 'crashes', 'currentRun', 'controlEndpoint'].includes(key))) return false;
  if (candidate.version !== 1 || !['healthy', 'degraded', 'recovering'].includes(String(candidate.state))) return false;
  if (!Array.isArray(candidate.failures) || !candidate.failures.every(isFailureEvent)) return false;
  if (!Array.isArray(candidate.crashes) || !candidate.crashes.every(isCrashRecord)) return false;
  if (candidate.currentRun !== undefined && !isRunMarker(candidate.currentRun)) return false;
  if (candidate.controlEndpoint !== undefined && !isControlEndpointRecord(candidate.controlEndpoint)) return false;
  return true;
}

function isControlEndpointRecord(value: unknown): value is ControlEndpointRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<ControlEndpointRecord>;
  return (
    Object.keys(record).every((key) => ['status', 'code', 'path', 'at'].includes(key)) &&
    record.status === 'refused' &&
    (CONTROL_ENDPOINT_REFUSAL_CODES as readonly unknown[]).includes(record.code) &&
    typeof record.path === 'string' &&
    typeof record.at === 'string' &&
    Number.isFinite(Date.parse(record.at))
  );
}

function isFailureEvent(value: unknown): value is FailureEvent {
  if (typeof value !== 'object' || value === null) return false;
  const event = value as Partial<FailureEvent>;
  return (
    Object.keys(event).every((key) => ['at', 'source'].includes(key)) &&
    typeof event.at === 'string' &&
    Number.isFinite(Date.parse(event.at)) &&
    ['reconnect', 'upload', 'maintenance', 'lifecycle'].includes(String(event.source))
  );
}

function isCrashRecord(value: unknown): value is OperationalCrashRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<OperationalCrashRecord>;
  return (
    Object.keys(record).every((key) => ['detectedAt', 'previousRunStartedAt'].includes(key)) &&
    typeof record.detectedAt === 'string' &&
    Number.isFinite(Date.parse(record.detectedAt)) &&
    typeof record.previousRunStartedAt === 'string' &&
    Number.isFinite(Date.parse(record.previousRunStartedAt))
  );
}

function isRunMarker(value: unknown): value is RunMarker {
  if (typeof value !== 'object' || value === null) return false;
  const marker = value as Partial<RunMarker>;
  return (
    Object.keys(marker).every((key) => ['id', 'startedAt', 'pid'].includes(key)) &&
    typeof marker.id === 'string' &&
    typeof marker.startedAt === 'string' &&
    Number.isFinite(Date.parse(marker.startedAt)) &&
    typeof marker.pid === 'number' &&
    Number.isSafeInteger(marker.pid)
  );
}
