import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME } from '@byok-sdk/kernel/internal';
import { atomicWriteFile } from '@byok-sdk/platform/internal';
import { AgentRefSchema, type AgentRef } from '@byok-sdk/wire';
import {
  AGENT_HOME_DIRECTORY,
  AgentHomeBusyError,
  AgentHomeCollisionError,
  AgentHomeLeaseManager,
  AgentHomeManager,
  AgentHomeResolutionError,
  type AgentHomeExecutionBinding,
} from './agent-home.js';
import {
  AGENT_HOME_READER_RUN_MAX_AGE_MS,
  AGENT_HOME_READER_RUN_MAX_RETAINED,
  AGENT_HOME_READER_RUNS_DIRECTORY,
  isReaderRunName,
} from './agent-home-readers.js';
import { AgentSessionHandoffStore } from './daemon/agent-session-handoff-store.js';
import {
  HostLayoutInputError,
  defaultStoreDir,
  resolveHostLayout,
  serviceLogDir,
  type HostLayout,
  type HostLayoutOptions,
  type HostLayoutPlatform,
} from './daemon/host-layout.js';
import { OwnedProcessLedger, OwnedProcessResidueError } from './daemon/owned-process-ledger.js';
import { isLoopbackProviderUrl } from '@byok-sdk/runtime/internal';
import {
  DaemonOwnerActiveError,
  DaemonOwnerReclaimingError,
  acquireDaemonOwner,
  type DaemonOwnerLease,
} from './util/daemon-owner.js';

export {
  HostLayoutInputError,
  defaultStoreDir,
  resolveHostLayout,
  serviceLogDir,
  type HostLayout,
  type HostLayoutOptions,
  type HostLayoutPlatform,
};

/**
 * Matches Rust `byok_device::http::IN_PROCESS_ORIGIN`. All loopback Hosts on
 * one machine share one tenant bucket so moving a local Host port or running it
 * in-process does not quarantine the user's Agent homes.
 */
const IN_PROCESS_ORIGIN = 'https://byok.internal';
const STATE_DIRECTORY = 'state';
const READERS_DIRECTORY = 'readers';
const SCRATCH_DIRECTORY = 'tmp';
const TENANT_MARK_FILE = 'homes-tenant';
const OTHER_TENANTS_DIRECTORY = 'other-tenants';
const UNKNOWN_TENANT_MARK = 'unknown';
const TENANT_MARK_CHARS = 32;
const TENANT_HOME_DIRS = [AGENT_HOME_DIRECTORY, STATE_DIRECTORY, READERS_DIRECTORY] as const;

/** Windows programs fail below 260 chars once reader run dirs add ~90 chars. */
const WINDOWS_MAX_ROOT_UTF16 = 160;
const INITIAL_RECOVERY_RETRY_MS = 1_000;
const MAX_RECOVERY_RETRY_MS = 60_000;

export type Access = 'writer' | 'memory_commit' | 'projection' | 'retention_cleanup';

export type HomeErrorCode =
  | 'busy'
  | 'collision'
  | 'other_tenant'
  | 'invalid_agent'
  | 'invalid_run'
  | 'no_session'
  | 'unsupported'
  | 'io';

export class HomeError extends Error {
  readonly code: HomeErrorCode;
  readonly access?: Access;

  constructor(
    code: HomeErrorCode,
    message: string,
    options?: ErrorOptions & { readonly access?: Access },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'HomeError';
    this.code = code;
    if (options?.access !== undefined) this.access = options.access;
  }
}

export interface StillRunning {
  readonly message: string;
}

export interface RestartNeeded {
  readonly kind: 'home_lost';
  readonly agentId: string;
}

/**
 * What an execution needs from its Agent home. Matches Rust
 * `byok_device::workspaces::HomeUse`, including `project` (63597647).
 */
export interface HomeUse {
  readonly isReader: boolean;
  readonly resume?: string;
  readonly memory?: 'read' | 'read_write';
  readonly project?: string;
}

export interface DeviceRootOpenOptions {
  readonly role?: 'daemon' | 'doctor' | 'installer';
  /** Optional seam for tests exercising orphan worker recovery retries. */
  readonly processLedger?: Pick<OwnedProcessLedger, 'reconcile'>;
  readonly platform?: NodeJS.Platform;
}

export interface DeviceRootRecoverOptions {
  readonly retryDelayMs?: number;
  readonly maxRetryDelayMs?: number;
  readonly signal?: AbortSignal;
}

/** Computes the Rust-compatible tenant directory key for `(origin, tenantId)`. */
export function tenantKeyFor(origin: string, tenantId: string): string {
  let effectiveOrigin = origin;
  try {
    if (isLoopbackProviderUrl(origin)) effectiveOrigin = IN_PROCESS_ORIGIN;
  } catch {
    // Keep non-URL origins verbatim so distinct origins never collide.
  }
  const encoded = JSON.stringify([effectiveOrigin, tenantId]);
  return createHash('sha256').update(encoded, 'utf8').digest('hex').slice(0, TENANT_MARK_CHARS);
}

interface RootState {
  readonly path: string;
  readonly ownerLease: DaemonOwnerLease;
  readonly ledger: Pick<OwnedProcessLedger, 'reconcile'>;
  readonly homeManager: AgentHomeManager;
  readonly sessionHandoffs: AgentSessionHandoffStore;
  readonly owners: Map<string, string>;
  readonly writers: Set<string>;
  readonly readers: Map<string, Set<string>>;
  pairedTenant: string | undefined;
  activeTenant: string | undefined;
  settled: boolean;
  orphans: StillRunning | undefined;
  readonly orphanListeners: Set<(state: StillRunning | undefined) => void>;
  readonly restartReasons: RestartNeeded[];
  readonly restartListeners: Set<(reasons: readonly RestartNeeded[]) => void>;
  closed: boolean;
  tenantQueue: Promise<void>;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function readTenantMark(rootPath: string): Promise<string | undefined> {
  const markPath = path.join(rootPath, TENANT_MARK_FILE);
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      markPath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new HomeError('io', `the file \`${TENANT_MARK_FILE}\` is not a regular file`);
    }
    const buf = Buffer.alloc(TENANT_MARK_CHARS + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const raw = buf.subarray(0, bytesRead).toString('utf8');
    if (raw === UNKNOWN_TENANT_MARK || /^[0-9a-f]{32}$/u.test(raw)) return raw;
    throw new HomeError(
      'io',
      `the file \`${TENANT_MARK_FILE}\` names no tenant, so nobody knows whose homes these are`,
    );
  } finally {
    await handle.close();
  }
}

async function writeTenantMark(rootPath: string, tenant: string): Promise<void> {
  const markPath = path.join(rootPath, TENANT_MARK_FILE);
  await atomicWriteFile(markPath, tenant, { mode: 0o600, fsync: true });
}

async function moveTenantDirs(fromRoot: string, toRoot: string, tenant: string): Promise<void> {
  for (const name of TENANT_HOME_DIRS) {
    const src = path.join(fromRoot, name);
    if (!(await exists(src))) continue;
    const dst = path.join(toRoot, name);
    if (await exists(dst)) {
      throw new HomeError(
        'io',
        `\`${name}\` and \`${OTHER_TENANTS_DIRECTORY}/${tenant}/${name}\` hold homes of the same tenant. Join them by hand`,
      );
    }
    await fs.mkdir(toRoot, { recursive: true, mode: 0o700 });
    await fs.rename(src, dst);
  }
}

async function keepUnmarkedHomes(rootPath: string, lastTenant: string | undefined): Promise<void> {
  if (await exists(path.join(rootPath, TENANT_MARK_FILE))) return;
  for (const name of TENANT_HOME_DIRS) {
    if (await exists(path.join(rootPath, name))) {
      await writeTenantMark(rootPath, lastTenant ?? UNKNOWN_TENANT_MARK);
      return;
    }
  }
}

async function settleTenantDirs(rootPath: string, tenant: string): Promise<void> {
  const current = await readTenantMark(rootPath);
  if (current === undefined) {
    await writeTenantMark(rootPath, tenant);
  } else if (current !== tenant) {
    const apartRoot = path.join(rootPath, OTHER_TENANTS_DIRECTORY);
    const apartTenant = path.join(apartRoot, current);
    await fs.mkdir(apartTenant, { recursive: true, mode: 0o700 });
    await moveTenantDirs(rootPath, apartTenant, current);
    await writeTenantMark(rootPath, tenant);
  }
  const restoreFrom = path.join(rootPath, OTHER_TENANTS_DIRECTORY, tenant);
  if (await exists(restoreFrom)) {
    await moveTenantDirs(restoreFrom, rootPath, tenant);
  }
}

function validateAgentId(agentId: string): string {
  const parsed = AgentRefSchema.safeParse({ agentId, profileRevision: '0' });
  if (!parsed.success) {
    throw new HomeError('invalid_agent', 'the Agent id is not a portable directory name');
  }
  return parsed.data.agentId;
}

function validateRunName(run: string): string {
  if (!isReaderRunName(run)) {
    throw new HomeError('invalid_run', 'the task id is not a portable directory name');
  }
  return run;
}

function runInTenantQueue<T>(state: RootState, operation: () => Promise<T>): Promise<T> {
  const result = state.tenantQueue.then(operation, operation);
  state.tenantQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function setOrphans(state: RootState, next: StillRunning | undefined): void {
  state.orphans = next;
  for (const listener of state.orphanListeners) {
    try { listener(next); } catch { /* observers cannot break recovery */ }
  }
}

async function settleStateTenant(state: RootState): Promise<void> {
  if (state.activeTenant === undefined) {
    state.activeTenant = state.pairedTenant;
  }
  if (state.activeTenant !== state.pairedTenant) {
    throw new HomeError(
      'other_tenant',
      'the homes belong to another tenant than the one that the device is paired with. Start the device again',
    );
  }
  if (state.activeTenant === undefined) {
    if (await exists(path.join(state.path, TENANT_MARK_FILE))) {
      throw new HomeError(
        'other_tenant',
        'the homes belong to another tenant than the one that the device is paired with. Start the device again',
      );
    }
    return;
  }
  if (!state.settled) {
    const hasReaders = [...state.readers.values()].some((runs) => runs.size > 0);
    if (state.writers.size > 0 || hasReaders) {
      throw new HomeError('busy', 'the device root or Agent home is busy');
    }
    await settleTenantDirs(state.path, state.activeTenant);
    state.settled = true;
  }
}

function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer.unref?.();
  });
}

async function findReaderRun(rootPath: string, agentId: string, session: string): Promise<string | undefined> {
  const sessionsDir = path.join(rootPath, READERS_DIRECTORY, agentId);
  const runsDir = path.join(rootPath, AGENT_HOME_DIRECTORY, agentId, '.byok', AGENT_HOME_READER_RUNS_DIRECTORY);
  let names: string[];
  try {
    names = await fs.readdir(sessionsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  for (const name of names) {
    const sessionFile = path.join(sessionsDir, name);
    let content: string;
    try {
      const stat = await fs.lstat(sessionFile);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      content = await fs.readFile(sessionFile, 'utf8');
    } catch {
      continue;
    }
    if (content !== session) continue;
    try {
      const runStat = await fs.lstat(path.join(runsDir, name));
      if (runStat.isDirectory() && !runStat.isSymbolicLink()) return name;
    } catch {
      continue;
    }
  }
  return undefined;
}

async function pruneOldReaderRuns(state: RootState, agentId: string, activeRuns: ReadonlySet<string>): Promise<void> {
  const runsDir = path.join(state.path, AGENT_HOME_DIRECTORY, agentId, '.byok', AGENT_HOME_READER_RUNS_DIRECTORY);
  let names: string[];
  try {
    names = await fs.readdir(runsDir);
  } catch {
    return;
  }
  const dated: { name: string; mtimeMs: number }[] = [];
  for (const name of names) {
    try {
      const stat = await fs.lstat(path.join(runsDir, name));
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      dated.push({ name, mtimeMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  dated.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  const surplus = Math.max(0, dated.length - AGENT_HOME_READER_RUN_MAX_RETAINED);
  const now = Date.now();
  for (let i = 0; i < dated.length; i += 1) {
    const entry = dated[i]!;
    if (i >= surplus && now - entry.mtimeMs <= AGENT_HOME_READER_RUN_MAX_AGE_MS) continue;
    if (activeRuns.has(entry.name)) continue;
    await fs.rm(path.join(runsDir, entry.name), { recursive: true, force: true }).catch(() => {});
  }
  const sessionsDir = path.join(state.path, READERS_DIRECTORY, agentId);
  let sessionNames: string[];
  try {
    sessionNames = await fs.readdir(sessionsDir);
  } catch {
    return;
  }
  for (const name of sessionNames) {
    try {
      await fs.lstat(path.join(runsDir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        await fs.unlink(path.join(sessionsDir, name)).catch(() => {});
      }
    }
  }
}

async function fileIdentityKey(target: string): Promise<string> {
  const stat = await fs.stat(target, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

function mapHomeError(error: unknown): HomeError {
  if (error instanceof HomeError) return error;
  if (error instanceof DaemonOwnerActiveError || error instanceof DaemonOwnerReclaimingError) {
    return new HomeError('busy', 'the device root or Agent home is busy', { cause: error });
  }
  if (error instanceof AgentHomeCollisionError) {
    return new HomeError('collision', 'the home is already bound to another Agent', { cause: error });
  }
  if (error instanceof AgentHomeBusyError) {
    return new HomeError('busy', 'the device root or Agent home is busy', { cause: error });
  }
  if (error instanceof AgentHomeResolutionError) {
    return new HomeError('io', error.message, { cause: error });
  }
  return new HomeError('io', error instanceof Error ? error.message : String(error), { cause: error });
}

/**
 * The locked storage root of a device. Workers of its previous run may still
 * be alive until {@link DeviceRoot.recover} returns {@link Homes}.
 */
const rootOwnerLeases = new WeakMap<DeviceRoot, DaemonOwnerLease>();

/** Internal seam allowing `openDevice` to share `DeviceRoot`'s owner lease with the engine. */
export function borrowDeviceRootOwnerLease(root: DeviceRoot): DaemonOwnerLease | undefined {
  return rootOwnerLeases.get(root);
}

export class DeviceRoot {
  readonly #state: RootState;
  #recovered = false;

  private constructor(state: RootState) {
    this.#state = state;
  }

  /**
   * Opens or creates the product storage root and acquires the single-writer
   * `daemon-owner.json` + mutex lock without waiting.
   */
  static async open(rootPath: string, options: DeviceRootOpenOptions = {}): Promise<DeviceRoot> {
    if (!path.isAbsolute(rootPath)) {
      throw new HomeError('io', 'DeviceRoot path must be absolute');
    }
    const platform = options.platform ?? process.platform;
    await fs.mkdir(rootPath, { recursive: true, mode: 0o700 });
    const canonicalRoot = await fs.realpath(rootPath);
    if (platform === 'win32' && canonicalRoot.length > WINDOWS_MAX_ROOT_UTF16) {
      throw new HomeError(
        'io',
        `its path has more than ${WINDOWS_MAX_ROOT_UTF16} characters, so programs could not open what agents write below it`,
      );
    }
    let ownerLease: DaemonOwnerLease;
    try {
      ownerLease = await acquireDaemonOwner(canonicalRoot, options.role ?? 'daemon');
    } catch (error) {
      throw mapHomeError(error);
    }
    const ledger = options.processLedger ?? new OwnedProcessLedger(canonicalRoot);
    const homeManager = new AgentHomeManager({
      hostStorageRoot: canonicalRoot,
      leaseManager: new AgentHomeLeaseManager(),
    });
    const root = new DeviceRoot({
      path: canonicalRoot,
      ownerLease,
      ledger,
      homeManager,
      sessionHandoffs: new AgentSessionHandoffStore(),
      owners: new Map(),
      writers: new Set(),
      readers: new Map(),
      pairedTenant: undefined,
      activeTenant: undefined,
      settled: false,
      orphans: undefined,
      orphanListeners: new Set(),
      restartReasons: [],
      restartListeners: new Set(),
      closed: false,
      tenantQueue: Promise.resolve(),
    });
    rootOwnerLeases.set(root, ownerLease);
    return root;
  }

  static resolveLayout(options: HostLayoutOptions): HostLayout {
    return resolveHostLayout(options);
  }

  get path(): string {
    return this.#state.path;
  }

  orphans(): StillRunning | undefined {
    return this.#state.orphans;
  }

  onOrphans(listener: (state: StillRunning | undefined) => void): () => void {
    this.#state.orphanListeners.add(listener);
    return () => { this.#state.orphanListeners.delete(listener); };
  }

  /**
   * Preserves unmarked homes under `lastTenant` before a pairing changes or
   * clears, so the next tenant cannot inherit them.
   */
  async keepHomes(lastTenant: string | undefined): Promise<void> {
    await runInTenantQueue(this.#state, () => keepUnmarkedHomes(this.#state.path, lastTenant));
  }

  /** Records the currently paired tenant key (or `undefined` when unpaired). */
  setTenant(tenant: string | undefined): void {
    this.#state.pairedTenant = tenant;
  }

  /**
   * Ends all orphan worker process groups recorded by the previous start,
   * cleans `<root>/tmp`, and returns the {@link Homes} capability.
   */
  async recover(options: DeviceRootRecoverOptions = {}): Promise<Homes> {
    if (this.#recovered) {
      throw new HomeError('busy', 'DeviceRoot.recover() has already been called');
    }
    if (this.#state.closed) {
      throw new HomeError('io', 'DeviceRoot is already closed');
    }
    this.#recovered = true;
    const retryBase = options.retryDelayMs ?? INITIAL_RECOVERY_RETRY_MS;
    const retryMax = options.maxRetryDelayMs ?? MAX_RECOVERY_RETRY_MS;
    let pause = retryBase;
    for (;;) {
      try {
        await this.#state.ledger.reconcile();
        break;
      } catch (error) {
        const message = error instanceof OwnedProcessResidueError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
        setOrphans(this.#state, { message });
        await sleepAbortable(pause, options.signal);
        pause = Math.min(retryMax, pause * 2);
      }
    }
    setOrphans(this.#state, undefined);
    await fs.rm(path.join(this.#state.path, SCRATCH_DIRECTORY), { recursive: true, force: true }).catch(() => {});
    return Homes.fromState(this.#state);
  }

  /** Releases the root owner lock when not transferred to an active {@link Homes}. */
  async close(): Promise<void> {
    if (this.#state.closed) return;
    this.#state.closed = true;
    await this.#state.ownerLease.release();
  }
}

/**
 * Lease held on an Agent home for a writer or a concurrent reader run.
 */
export class HomeLease {
  readonly #state: RootState;
  readonly #agentId: string;
  readonly #readerRun: string | undefined;
  readonly #homePath: string;
  readonly #runPath: string | undefined;
  readonly #binding: AgentHomeExecutionBinding;
  #released = false;

  /** @internal */
  constructor(
    state: RootState,
    agentId: string,
    homePath: string,
    binding: AgentHomeExecutionBinding,
    readerRun: string | undefined,
    runPath: string | undefined,
  ) {
    this.#state = state;
    this.#agentId = agentId;
    this.#homePath = homePath;
    this.#binding = binding;
    this.#readerRun = readerRun;
    this.#runPath = runPath;
  }

  get agentId(): string {
    return this.#agentId;
  }

  get isReader(): boolean {
    return this.#readerRun !== undefined;
  }

  get path(): string | undefined {
    return this.#released ? undefined : this.#homePath;
  }

  get runPath(): string | undefined {
    return this.#released ? undefined : this.#runPath;
  }

  /** Records `session` -> reader run dir outside the Agent home. No-op for writers. */
  async remember(session: string): Promise<void> {
    if (this.#released || this.#readerRun === undefined) return;
    const sessionsDir = path.join(this.#state.path, READERS_DIRECTORY, this.#agentId);
    await fs.mkdir(sessionsDir, { recursive: true, mode: 0o700 });
    await atomicWriteFile(path.join(sessionsDir, this.#readerRun), session, { mode: 0o600, fsync: true });
  }

  async releaseUnused(): Promise<void> {
    await this.release();
  }

  async release(): Promise<void> {
    if (this.#released) return;
    this.#released = true;
    try {
      await this.#binding.lease.release();
    } finally {
      if (this.#readerRun === undefined) {
        this.#state.writers.delete(this.#agentId);
      } else {
        const active = this.#state.readers.get(this.#agentId);
        active?.delete(this.#readerRun);
        if (active !== undefined && active.size === 0) {
          this.#state.readers.delete(this.#agentId);
        }
      }
    }
  }
}

/**
 * The Agent homes capability returned by {@link DeviceRoot.recover}.
 */
export class Homes {
  readonly #state: RootState;

  private constructor(state: RootState) {
    this.#state = state;
  }

  /** @internal */
  static fromState(state: RootState): Homes {
    return new Homes(state);
  }

  get path(): string {
    return this.#state.path;
  }

  /** Underlying 0.57.1 {@link AgentHomeManager} for daemon composition. */
  get manager(): AgentHomeManager {
    return this.#state.homeManager;
  }

  restartNeeded(): readonly RestartNeeded[] {
    return this.#state.restartReasons;
  }

  onRestartNeeded(listener: (reasons: readonly RestartNeeded[]) => void): () => void {
    this.#state.restartListeners.add(listener);
    return () => { this.#state.restartListeners.delete(listener); };
  }

  /**
   * Preserved for products per #3610: pins the Host's active reader sessions
   * for an Agent so retention does not prune them.
   */
  pinReaderSessions(agentRef: AgentRef, sessionRefs: readonly string[]): void {
    this.#state.sessionHandoffs.pinReaderSessions(agentRef, sessionRefs);
  }

  /**
   * Acquires an Agent home. Matches Rust: only `'writer'` is currently
   * supported directly; the other `Access` variants fail closed with
   * `HomeError('unsupported')`.
   */
  async acquire(agentId: string, access: Access): Promise<HomeLease> {
    if (access !== 'writer') {
      throw new HomeError('unsupported', `unsupported Agent home operation: ${access}`, { access });
    }
    const validAgent = validateAgentId(agentId);
    return runInTenantQueue(this.#state, async () => {
      await settleStateTenant(this.#state);
      if (this.#state.writers.has(validAgent)) {
        throw new HomeError('busy', 'the device root or Agent home is busy');
      }
      let binding: AgentHomeExecutionBinding;
      try {
        // Use acquireExecution so a writer and concurrent readers share the
        // home's single AgentHomeExecutionGroup base lease marker.
        binding = await this.#state.homeManager.acquireExecution(
          { agentId: validAgent, profileRevision: '0' },
          { taskId: `writer-${randomUUID()}`, homeAccess: 'memory-writer' },
        );
      } catch (error) {
        throw mapHomeError(error);
      }
      try {
        const key = await fileIdentityKey(binding.resolution.canonicalHome);
        const owner = this.#state.owners.get(key);
        if (owner !== undefined && owner !== validAgent) {
          throw new HomeError('collision', 'the home is already bound to another Agent');
        }
        this.#state.owners.set(key, validAgent);
        this.#state.writers.add(validAgent);
        return new HomeLease(
          this.#state,
          validAgent,
          binding.resolution.canonicalHome,
          binding,
          undefined,
          undefined,
        );
      } catch (error) {
        await binding.lease.release().catch(() => {});
        throw mapHomeError(error);
      }
    });
  }

  /**
   * Acquires a concurrent reader lease in `<agentHome>/.byok/runs/<run>`.
   * Resuming an earlier reader `session` reuses that reader's directory or
   * fails with `HomeError('no_session')`.
   */
  async read(agentId: string, run: string, session?: string): Promise<HomeLease> {
    const validAgent = validateAgentId(agentId);
    const validRun = validateRunName(run);
    return runInTenantQueue(this.#state, async () => {
      await settleStateTenant(this.#state);
      let effectiveRun = validRun;
      if (session !== undefined) {
        const priorRun = await findReaderRun(this.#state.path, validAgent, session);
        if (priorRun === undefined) {
          throw new HomeError('no_session', 'the session of the reader is not here');
        }
        effectiveRun = priorRun;
      }
      const active = this.#state.readers.get(validAgent);
      if (
        active !== undefined &&
        (active.size >= DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME || active.has(effectiveRun))
      ) {
        throw new HomeError('busy', 'the device root or Agent home is busy');
      }
      let binding: AgentHomeExecutionBinding;
      try {
        binding = await this.#state.homeManager.acquireExecution(
          { agentId: validAgent, profileRevision: '0' },
          {
            taskId: validRun,
            ...(session === undefined ? {} : { sessionRef: session }),
            homeAccess: 'memory-reader',
            readerRunName: effectiveRun,
          },
        );
      } catch (error) {
        throw mapHomeError(error);
      }
      try {
        const key = await fileIdentityKey(binding.resolution.canonicalHome);
        const owner = this.#state.owners.get(key);
        if (owner !== undefined && owner !== validAgent) {
          throw new HomeError('collision', 'the home is already bound to another Agent');
        }
        this.#state.owners.set(key, validAgent);
        await fs.mkdir(binding.lease.cwd, { recursive: true, mode: 0o700 });
        const now = new Date();
        await fs.utimes(binding.lease.cwd, now, now).catch(() => {});
        let set = this.#state.readers.get(validAgent);
        if (set === undefined) {
          set = new Set();
          this.#state.readers.set(validAgent, set);
        }
        set.add(effectiveRun);
        await pruneOldReaderRuns(this.#state, validAgent, set);
        return new HomeLease(
          this.#state,
          validAgent,
          binding.resolution.canonicalHome,
          binding,
          effectiveRun,
          binding.lease.cwd,
        );
      } catch (error) {
        await binding.lease.release().catch(() => {});
        throw mapHomeError(error);
      }
    });
  }

  /** Whether a reader previously recorded `session` for `agentId`. */
  async isOfReader(agentId: string, session: string): Promise<boolean> {
    let validAgent: string;
    try {
      validAgent = validateAgentId(agentId);
    } catch {
      return false;
    }
    try {
      await runInTenantQueue(this.#state, () => settleStateTenant(this.#state));
    } catch {
      return false;
    }
    return (await findReaderRun(this.#state.path, validAgent, session)) !== undefined;
  }

  async close(): Promise<void> {
    if (this.#state.closed) return;
    this.#state.closed = true;
    await this.#state.ownerLease.release();
  }
}
