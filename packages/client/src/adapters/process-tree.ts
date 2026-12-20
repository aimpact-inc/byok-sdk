import { execFileSync, spawn, spawnSync, type ChildProcess, type SpawnOptions, type SpawnSyncOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { RuntimeDisposalFailure } from '../runtime-failure.js';
import { resolveSystemTool } from '@byok-sdk/core/system-tool';
import { walkTaskkillPidSet } from './taskkill-pid-set.js';
import { closePipesAfterExit, PIPE_CLOSE_MS } from '../runtime/pipe-close.js';
import { descendantsOf, killEntries, observeProcessTable, parseProcessPs, type ProcessEntry, type ProcessTable, type ProcessTableRead, type ProcessTableSource } from '../runtime/process-table.js';
import { killProcessGroupsUntilGone, processSignalState } from '../util/process-signal-state.js';

const DEFAULT_TERM_GRACE_MS = 750;
const DEFAULT_KILL_GRACE_MS = 2_000;
const ZOMBIE_REAP_GRACE_MS = 250;
const POLL_MS = 20;
/**
 * Time limit of each synchronous `ps` and `sysctl` run here; past it the
 * command is SIGKILLed and the read fails as exit unconfirmed (#2105).
 * The best-effort zombie reap caps ps at the remaining reap grace. The
 * host-exit sweep shares one read across all trees, and the owned-root
 * observer shares one read per {@link OWNED_TREE_OBSERVE_MS}.
 * Residual: a `ps` stuck in uninterruptible kernel sleep outlives SIGKILL,
 * and `spawnSync` still waits for it.
 */
const PROCESS_COMMAND_TIMEOUT_MS = 2_000;
/** POSIX: how often a running owned root's descendants are read. A process started and orphaned inside one period is not seen. */
export const OWNED_TREE_OBSERVE_MS = 1_000;

export type KillFn = (pid: number, signal: NodeJS.Signals | number) => void;

interface OwnedTerminationState {
  /** True only once a termination request actually reached the OS. A request that could not be spawned leaves this false so disposal re-issues it and surfaces the typed failure. */
  requested: boolean;
  /** POSIX only: when the first group SIGTERM was sent. A resend waits at least one poll after it, so it does not fall into the same fork window. */
  requestedAt?: number;
  /** win32 only: the process ids `taskkill /T /F` reported walking. This set — not taskkill's exit status — is what disposal measures for quiescence. */
  acceptedPids: Set<number>;
  /** win32 only: kernel creation FILETIME captured per accepted PID to detect PID reuse. */
  win32CreationTimes?: Map<number, bigint>;
  boundOutputPipes?: true;
  /** POSIX only: descendants seen while the root ran or held its pipes, until their identities are confirmed gone. */
  descendants: readonly ProcessEntry[];
}

const terminationState = new WeakMap<ChildProcess, OwnedTerminationState>();

function stateFor(child: ChildProcess): OwnedTerminationState {
  const existing = terminationState.get(child);
  if (existing) return existing;
  const created: OwnedTerminationState = { requested: false, acceptedPids: new Set<number>(), descendants: [] };
  terminationState.set(child, created);
  return created;
}

export interface OwnedProcessTreeOptions {
  child: ChildProcess;
  waitClosed: () => Promise<void>;
  isClosed: () => boolean;
  label: string;
  termGraceMs?: number;
  killGraceMs?: number;
  /** DI seam — defaults to `process.platform`. Lets the win32 branch be exercised from POSIX CI, mirroring `util/secure-dir.ts`'s identical convention. */
  platform?: NodeJS.Platform;
  /** DI seam for the win32 `taskkill` sweep — defaults to `spawn` of the tool from `%SystemRoot%\System32`. */
  spawnFn?: typeof spawn;
  /** DI seam for liveness probing — defaults to `process.kill`. */
  killFn?: KillFn;
  /** DI seam for POSIX table reads that only return readable processes. */
  readProcessTableFn?: (timeoutMs?: number) => ProcessTable;
  /** DI seam for POSIX observations, including temporarily unreadable identities. */
  observeProcessTableFn?: (timeoutMs?: number) => OwnedProcessTableRead;
  /** Optional native asset root forwarded to win32 kernel32 bindings when present. */
  nativeAssetRoot?: string;
  /** DI seam for win32 kernel process creation-time lookup (`GetProcessTimes`), used to ignore recycled PIDs. */
  readWin32CreationTimeFn?: (pid: number) => Promise<bigint | undefined>;
}

type OwnedProcessTableRead = Pick<ProcessTableRead, 'table' | 'unreadable'>;

function defaultKill(pid: number, signal: NodeJS.Signals | number): void {
  process.kill(pid, signal);
}

// The real win32 sweeps start `taskkill` from its trusted location, never from
// `PATH` (#1304). A tool with none throws before anything starts.
const spawnSystemTool = ((command: string, args: readonly string[], options: SpawnOptions) =>
  spawn(resolveSystemTool(command), args, options)) as typeof spawn;
const spawnSyncSystemTool = ((command: string, args: readonly string[], options: SpawnSyncOptions) =>
  spawnSync(resolveSystemTool(command), args, options)) as typeof spawnSync;

/**
 * Every bundled runtime root is an owned process-group leader on POSIX. Pipes
 * remain referenced, so `detached` changes ownership topology without making
 * the runtime outlive the daemon. Windows uses taskkill's `/T` tree authority.
 */
export function withOwnedProcessTree<T extends SpawnOptions>(options: T): T {
  return {
    ...options,
    ...(process.platform === 'win32' ? { windowsHide: true } : { detached: true }),
  };
}

/**
 * POSIX: the running owned roots whose descendants are observed, by child.
 * A runtime may start a tool in a session of its own (dsh, Claude and Pi do).
 * Once the root dies from an outside SIGKILL, that tool is re-parented and no
 * read from the root finds it, so its entry has to be taken while the root
 * runs. One table read per period serves every root.
 */
const observedRoots = new Map<ChildProcess, number>();
let observer: NodeJS.Timeout | undefined;

function observeOwnedRoots(): void {
  let observation: OwnedProcessTableRead;
  try {
    observation = observeOwnedProcessTable();
  } catch {
    // A timer has no caller to fail. The previous observation stands, and
    // disposal reads the table again before it signals anything.
    return;
  }
  for (const [child, pid] of observedRoots) rememberDescendants(child, pid, () => observation);
}

function observeOwnedRoot(child: ChildProcess, pid: number): void {
  observedRoots.set(child, pid);
  observer ??= setInterval(observeOwnedRoots, OWNED_TREE_OBSERVE_MS).unref();
  const stop = (): void => {
    observedRoots.delete(child);
    if (observedRoots.size > 0 || observer === undefined) return;
    clearInterval(observer);
    observer = undefined;
  };
  child.once('close', stop);
  child.once('exit', stop);
}

/** One live owned tree the host-exit backstop is responsible for, frozen at adoption time. */
interface HostExitTarget {
  pid: number;
  label: string;
  platform: NodeJS.Platform;
  kill: KillFn;
  spawnSyncFn: typeof spawnSync;
}

/**
 * Every owned tree that has been adopted and has not yet closed.
 *
 * Module level, not per-client: the backstop is a property of THIS process,
 * and one `exit` listener sweeping one registry is the only shape that can
 * stay synchronous. Keyed by the child so `close`/`exit` deregistration is
 * exact and a recycled pid can never resurrect a dead entry.
 */
const hostExitTargets = new Map<ChildProcess, HostExitTarget>();
let hostExitHandlerInstalled = false;

/**
 * The `exit` listener itself. Three constraints, all load-bearing:
 * it never awaits (Node runs nothing asynchronous after `exit` begins), it
 * never throws (a throw here would replace the host's own exit reason), and
 * each target is swept in its own try/catch so one unreachable tree cannot
 * strand the rest. POSIX kills an unreaped root's owned process GROUP —
 * `withOwnedProcessTree` made the root a group leader precisely so this one
 * signal reaches the whole group — and the descendants that left the group
 * and their groups, from one synchronous process-table read shared by every
 * target, a failed read included. win32 has no
 * process groups to signal, so it pays for a synchronous `taskkill /T /F` per
 * target.
 */
function terminateOwnedTreesForHostExit(): void {
  sweepOwnedTrees(readOwnedProcessTable);
}

function sweepOwnedTrees(readTable: () => ProcessTable): void {
  // One read of the process table serves every target (OAR 0.37.0
  // `ownership.ts`), a failed one too: the sweep blocks for at most one
  // {@link PROCESS_COMMAND_TIMEOUT_MS} however many trees it ends.
  let table: ProcessTable | null | undefined;
  const read = (): ProcessTable | null => {
    if (table === undefined) {
      try {
        table = readTable();
      } catch {
        table = null;
      }
    }
    return table;
  };
  for (const [child, target] of hostExitTargets) {
    try {
      if (target.platform === 'win32') {
        target.spawnSyncFn('taskkill', ['/PID', String(target.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else if (isRunning(child)) {
        // Unreaped, so its pid and group are still ours: the group goes even
        // when the table is unreadable, which loses only the descendants that
        // left it. A reaped root's group may already be someone else's.
        const current = read();
        if (current !== null) killEntries(descendantsOf(current, target.pid), current);
        target.kill(-target.pid, 'SIGKILL');
      }
    } catch {
      // Host exit cannot await, report, or retry one target; continue with the rest.
    }
  }
  hostExitTargets.clear();
}

function ensureHostExitHandler(): void {
  if (hostExitHandlerInstalled) return;
  hostExitHandlerInstalled = true;
  // `prependListener`: a host `exit` listener installed by embedding code may
  // itself be slow or throwing, and the trees must be gone either way.
  process.prependListener('exit', terminateOwnedTreesForHostExit);
}

/**
 * Test-only view of the host-exit backstop. Not part of any package entry
 * point (`process-tree.ts` is internal to `@byok-sdk/client`); it exists so
 * the registry contract can be asserted without a second production seam.
 */
export const __hostExitBackstopForTests = {
  /** The sweep Node runs on `exit`; `readTable` replaces its process-table read. */
  run(readTable: () => ProcessTable = readOwnedProcessTable): void {
    sweepOwnedTrees(readTable);
  },
  registeredPids(): number[] {
    return [...hostExitTargets.values()].map((target) => target.pid);
  },
  listenerCount(): number {
    return process.listeners('exit').filter((listener) => listener === terminateOwnedTreesForHostExit).length;
  },
};

/**
 * POSIX only: what a daemon must remember about one adopted tree to end it
 * after the daemon itself was SIGKILLed or OOM-killed. Deliberately nothing
 * that names a command line or a path:
 *
 * - `pgid` and `rootStart`: the owned group and its root's start time from the
 *   process table, which tells the root from a later process given its pid;
 * - `bootId`: the boot the record was written in ({@link readBootId}). Start times are only
 *   comparable within one boot (Linux reports clock ticks since boot), and a
 *   record from an earlier boot names processes that are all gone;
 * - `writerPid` and `writerStart`: the process that adopted the tree. While
 *   that process still runs the tree is its live one, not a crash residue.
 */
export interface OwnedProcessGroupRecord {
  readonly pgid: number;
  readonly rootStart: string;
  readonly bootId: string;
  readonly writerPid: number;
  readonly writerStart: string;
}

/**
 * The durable side of {@link OwnedProcessGroupRecord}: `adopted` once a tree is
 * owned, `disposed` once {@link disposeOwnedProcessTree} has proved its group
 * gone. Implementations own their persistence errors; a rejection here would
 * fail the adoption or the disposal it reports.
 */
export interface OwnedProcessGroupLedger {
  adopted(record: OwnedProcessGroupRecord): Promise<void>;
  disposed(record: OwnedProcessGroupRecord): Promise<void>;
}

let cachedBootId: string | undefined;

/**
 * Read one boot's identity. Linux: `boot_id`. Other POSIX (darwin): the
 * per-boot `kern.bootsessionuuid` — not `kern.boottime`, which XNU shifts when
 * the calendar clock is stepped, and which would then pass a live orphan's
 * record off as an earlier boot's. Unreadable, empty or oversized throws:
 * a record nothing can date is never written, and nothing is declared ended
 * on a guess. Exported with its read seams for tests only.
 */
export function readBootId(
  platform: NodeJS.Platform,
  deps: { readFile: (file: string) => string; sysctl: (key: string) => string } = {
    readFile: (file) => readFileSync(file, 'utf8'),
    sysctl: (key) => execFileSync('/usr/sbin/sysctl', ['-n', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PROCESS_COMMAND_TIMEOUT_MS, killSignal: 'SIGKILL' }),
  },
): string {
  let id: string;
  try {
    id = (platform === 'linux' ? deps.readFile('/proc/sys/kernel/random/boot_id') : deps.sysctl('kern.bootsessionuuid')).trim();
  } catch (cause) {
    throw new Error('the boot identity could not be read', { cause });
  }
  if (id.length === 0 || id.length > 64) throw new Error('the boot identity could not be read');
  return id;
}

/** This boot's identity ({@link readBootId}), read once per process. */
export function currentBootId(): string {
  cachedBootId ??= readBootId(process.platform);
  return cachedBootId;
}

/** Module level for the same reason as {@link hostExitTargets}: what a daemon death orphans is every tree THIS process adopted. */
const ownedGroupLedgers = new Set<OwnedProcessGroupLedger>();
const ownedGroupRecords = new WeakMap<ChildProcess, OwnedProcessGroupRecord>();

/** Report every POSIX tree adopted from now on to `ledger`, until the returned detach runs. */
export function attachOwnedProcessGroupLedger(ledger: OwnedProcessGroupLedger): () => void {
  ownedGroupLedgers.add(ledger);
  return () => {
    ownedGroupLedgers.delete(ledger);
  };
}

export interface AdoptOwnedProcessTreeOptions {
  nativeAssetRoot?: string;
  /** OAR transports bound the wait for output pipes after the root exits. */
  boundOutputPipes?: true;
  child: ChildProcess;
  label: string;
  /** DI seam — defaults to `process.platform`, mirroring {@link OwnedProcessTreeOptions}. */
  platform?: NodeJS.Platform;
  /** DI seam for the win32 job-object backstop — defaults to the lazily imported `./win32-job-object`. `release()` ends the tree's job; {@link disposeOwnedProcessTree} calls it once the tree is proved gone. */
  jobObject?: { assign(pid: number): Promise<{ release(): void }> };
  /** DI seam for the POSIX host-exit sweep — defaults to `process.kill`. */
  killFn?: KillFn;
  /** DI seam for the win32 host-exit sweep — defaults to `spawnSync` of the tool from `%SystemRoot%\System32`. */
  spawnSyncFn?: typeof spawnSync;
  /** DI seam for the POSIX ledger record's process-table read — defaults to {@link readOwnedProcessTable}. */
  readProcessTableFn?: () => ProcessTable;
}

/**
 * The default win32 backstop. The dynamic import is the mechanism that keeps
 * `koffi` — and any native addon — out of every non-win32 process: this
 * module is reached only from the win32 branch below, and it imports `koffi`
 * only when its bindings are actually resolved.
 */
const defaultJobObject = {
  async assign(pid: number, nativeAssetRoot?: string): Promise<{ release(): void }> {
    const { assignOwnedProcessToJob } = await import('./win32-job-object.js');
    return assignOwnedProcessToJob(pid, { nativeAssetRoot });
  },
};

/**
 * win32 only: each adopted tree's own kill-on-close job, held until
 * {@link disposeOwnedProcessTree} proves that tree gone. Keyed by the child,
 * like {@link ownedGroupRecords}, so every client's disposal of its own child
 * is what releases its job. A job never released here stays open until the
 * daemon exits, and the kernel then kills whatever is left in it.
 */
const treeJobs = new WeakMap<ChildProcess, { release(): void }>();
/** Children whose disposal already proved the tree gone, for an assignment that settles after that proof. */
const provenGone = new WeakSet<ChildProcess>();

function releaseTreeJob(child: ChildProcess): void {
  provenGone.add(child);
  const job = treeJobs.get(child);
  if (job === undefined) return;
  treeJobs.delete(child);
  job.release();
}

/**
 * Take ownership of a just-spawned runtime tree, beyond what disposal covers.
 *
 * Two backstops with different coverage, both kernel- or runtime-owned rather
 * than sweep-based:
 *
 * 1. Every platform: the tree joins a registry a once-installed, synchronous
 *    `process` `exit` listener sweeps. This covers an ordinary daemon exit —
 *    the case where disposal simply never ran.
 * 2. win32 only: the root is assigned to a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
 *    job of its own (see `./win32-job-object.ts`), held until disposal proves
 *    the tree gone. That one is the kernel's, so it also covers the daemon
 *    deaths no listener can observe: they close every job handle at once.
 *
 * Fail closed: a rejected assignment propagates, and the caller must terminate
 * the child and refuse to publish a run handle rather than run a tree nothing
 * owns. The registration happens FIRST so a child that fails assignment is
 * still swept if the daemon exits during the caller's cleanup.
 *
 * Residual boundary, stated rather than hidden: assignment happens after
 * `spawn` returns, so a grandchild forked inside that window is outside the
 * job; and neither backstop can run when the daemon itself is SIGKILLed or
 * OOM-killed on POSIX, where only the job object's kernel guarantee — which
 * POSIX does not have — would help. For that case POSIX adoption also hands
 * the attached ledgers an {@link OwnedProcessGroupRecord}, which the next
 * daemon start ends with {@link reapOwnedProcessGroups}. A root that already
 * exited leaves no record; a record that cannot be written fails adoption.
 */
export async function adoptOwnedProcessTree(options: AdoptOwnedProcessTreeOptions): Promise<void> {
  const pid = positivePid(options.child, options.label);
  // No pid means `spawn` itself failed; there is no tree to own and the
  // caller's own `error`/`close` path is already the authority.
  if (pid === undefined) return;
  const platform = options.platform ?? process.platform;

  ensureHostExitHandler();
  hostExitTargets.set(options.child, {
    pid,
    label: options.label,
    platform,
    kill: options.killFn ?? defaultKill,
    spawnSyncFn: options.spawnSyncFn ?? spawnSyncSystemTool,
  });
  const forget = (): void => {
    hostExitTargets.delete(options.child);
  };
  // Both events: `close` is the stdio-flush receipt every client waits on, but
  // a child with no piped stdio may only ever emit `exit`.
  options.child.once('close', forget);
  options.child.once('exit', forget);

  if (platform !== 'win32') {
    const { child } = options;
    if (options.boundOutputPipes) {
      const state = stateFor(child);
      state.boundOutputPipes = true;
      child.once('exit', () => {
        void closePipesAfterExit(child, readOwnedProcessTable, holders => {
          state.descendants = [...state.descendants, ...holders];
        });
      });
    }
    observeOwnedRoot(child, pid);
    await recordOwnedGroup(options.child, options.label, options.readProcessTableFn ?? readOwnedProcessTable);
    return;
  }
  const job = await (options.jobObject ? options.jobObject.assign(pid) : defaultJobObject.assign(pid, options.nativeAssetRoot));
  // A disposal that finished while the assignment was in flight already
  // proved this tree gone, so its job holds nothing that may still live.
  if (provenGone.has(options.child)) job.release();
  else treeJobs.set(options.child, job);
}

/**
 * POSIX: the record of the process group `child` leads, read from the
 * process table now. `undefined` once `child` exited: our own child stays in
 * the table until Node reaps it, and Node sets the exit status in the same
 * step, so absent and not exited cannot both hold. Fails closed: an
 * unreadable table, or a child missing while running or not leading its own
 * group, throws, and nothing it owns is left unrecorded.
 */
export function ownedProcessGroupRecord(child: ChildProcess, label: string, read: () => ProcessTable = readOwnedProcessTable, platform: NodeJS.Platform = process.platform): OwnedProcessGroupRecord | undefined {
  const pid = child.pid!;
  if (platform === 'win32') {
    // win32 has no group: the root alone, named by its pid and start time.
    const start = win32ProcessStart(pid);
    return start === undefined ? undefined : { pgid: pid, rootStart: start, bootId: '', writerPid: process.pid, writerStart: '' };
  }
  const table = read();
  const writer = table.get(process.pid);
  if (writer === undefined) throw new Error(`${label} process group could not be recorded: the process table is unreadable`);
  const root = table.get(pid);
  if (root === undefined) {
    if (!isRunning(child)) return undefined;
    throw new Error(`${label} process group could not be recorded: its root is missing from the process table`);
  }
  if (root.pgid !== pid) throw new Error(`${label} root is not its own process-group leader`);
  return { pgid: pid, rootStart: root.start, bootId: currentBootId(), writerPid: process.pid, writerStart: writer.start };
}

async function recordOwnedGroup(child: ChildProcess, label: string, read: () => ProcessTable): Promise<void> {
  if (ownedGroupLedgers.size === 0) return;
  // Fail closed: an owned tree whose record could not be written is refused,
  // like a win32 tree whose job assignment failed.
  const record = ownedProcessGroupRecord(child, `${label} runtime`, read);
  if (record === undefined) return;
  ownedGroupRecords.set(child, record);
  await Promise.all([...ownedGroupLedgers].map((ledger) => ledger.adopted(record)));
}

/** The disposal receipt for the durable record: called only once the owned group is proved gone. */
async function forgetOwnedGroup(child: ChildProcess): Promise<void> {
  const record = ownedGroupRecords.get(child);
  if (record === undefined) return;
  ownedGroupRecords.delete(child);
  await Promise.all([...ownedGroupLedgers].map((ledger) => ledger.disposed(record)));
}

export interface OwnedProcessGroupReap {
  /** Recorded groups that still held a process from the run that recorded them. */
  found: number;
  /** Of `found`, those gone after the SIGKILL. */
  terminated: number;
  /** Of `found`, those still holding a process at the deadline. */
  survived: number;
  /** Records whose writer process still runs: its live trees, left alone. */
  liveWriter: number;
  /** The records confirmed ended — already gone, or terminated here. Only these may be dropped. */
  ended: OwnedProcessGroupRecord[];
  /** The records counted in `survived`. */
  survivors: OwnedProcessGroupRecord[];
}

/** Same boot only: Linux start times are clock ticks, elsewhere `ps` `lstart` to the second. Unparseable is never "after". */
function startedAtOrAfter(start: string, rootStart: string): boolean {
  if (/^\d+$/u.test(start) && /^\d+$/u.test(rootStart)) return BigInt(start) >= BigInt(rootStart);
  const at = Date.parse(start);
  const root = Date.parse(rootStart);
  return Number.isFinite(at) && Number.isFinite(root) && at >= root;
}

/**
 * Whether a recorded migrate group may still run (#2011); anything that
 * cannot be read counts as running. POSIX: a group recorded in an earlier
 * boot has ended; otherwise `kill(-pgid, 0)` decides and only ESRCH means
 * ended. A pgid the system has handed to a new group since then also counts
 * as running: recover() refuses until that group ends or the machine
 * restarts. win32: the root alone, by pid and start time; what it started
 * is the Host's.
 */
export function ownedProcessGroupRuns(group: OwnedProcessGroupRecord, platform: NodeJS.Platform, kill: (pid: number, signal: number) => void = process.kill): boolean {
  try {
    if (platform === 'win32') return win32ProcessStart(group.pgid) === group.rootStart;
    if (group.bootId !== currentBootId()) return false;
    kill(-group.pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** win32: when process `pid` started (UTC ticks), or `undefined` when no process has that pid. An unreadable answer throws. */
export function win32ProcessStart(pid: number, run: typeof spawnSync = spawnSyncSystemTool): string | undefined {
  const result = run('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().Ticks } else { 'none' }`], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  const out = String(result.stdout ?? '').trim();
  if (result.status === 0 && out === 'none') return undefined;
  if (result.status !== 0 || !/^\d+$/u.test(out)) throw new Error(`the start time of process ${pid} could not be read`);
  return out;
}

/**
 * POSIX: end the owned groups a previous daemon process recorded and could no
 * longer dispose (it was SIGKILLed or OOM-killed). One read of the process
 * table decides each record:
 *
 * - written in an earlier boot: everything it named is gone — ended, nothing
 *   signalled;
 * - its writer process still runs (same pid and start time): that process's
 *   live tree — left alone and kept;
 * - its leader pid is held by a process with a different start time: the pid
 *   was reused, so the recorded group is already empty (a pid is never handed
 *   out while a group of that id exists) — ended, nothing signalled;
 * - its leader is the recorded root: SIGKILL the group, and the root's
 *   descendants that left it, with their groups;
 * - its leader is gone and processes still carry its pgid: they are the
 *   root's only if every one started no earlier than the root (the root led a
 *   session of its own, so nothing older can have joined its group). A group
 *   holding an older process is someone else's — ended, nothing signalled.
 *   Otherwise SIGKILL them.
 *
 * Every signal goes through OAR `killEntries`, which re-checks each pid's
 * start time and never signals this process or its group. Each round reads
 * the table again and re-signals the members it still identifies, until no
 * killed process and no member of a found group remains, or `killGraceMs`
 * passes. win32 records nothing and reaps nothing. An
 * unreadable table or boot identity fails closed: nothing can be proved gone.
 *
 * Residual, stated: a recorded group that emptied, whose pgid then went to a
 * new process that made a group of it and left only younger members behind
 * (a double-fork daemon), is indistinguishable from the root's orphans.
 */
export async function reapOwnedProcessGroups(
  groups: readonly OwnedProcessGroupRecord[],
  options: { platform?: NodeJS.Platform; killGraceMs?: number } = {},
): Promise<OwnedProcessGroupReap> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' || groups.length === 0) return { found: 0, terminated: 0, survived: 0, liveWriter: 0, ended: [], survivors: [] };
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const readable = (table: ProcessTable): boolean => table.has(process.pid);
  const table = readOwnedProcessTable();
  if (!readable(table)) {
    throw new RuntimeDisposalFailure({
      stage: 'quiescence',
      reason: 'the process table could not be read to end the previous daemon run\u2019s owned runtime process groups',
    });
  }
  const bootId = currentBootId();
  const ended: OwnedProcessGroupRecord[] = [];
  let liveWriter = 0;
  type Found = { record: OwnedProcessGroupRecord; entries: ProcessEntry[] };
  const found: Found[] = [];
  for (const group of groups) {
    if (group.bootId !== bootId) {
      ended.push(group);
      continue;
    }
    if (table.get(group.writerPid)?.start === group.writerStart) {
      liveWriter += 1;
      continue;
    }
    const leader = table.get(group.pgid);
    if (leader !== undefined && leader.start !== group.rootStart) {
      ended.push(group);
      continue;
    }
    const members = [...table.values()].filter((entry) => entry.pgid === group.pgid);
    if (leader === undefined && members.some((entry) => !startedAtOrAfter(entry.start, group.rootStart))) {
      ended.push(group);
      continue;
    }
    const entries = new Map<number, ProcessEntry>(members.map((entry) => [entry.pid, entry]));
    if (leader !== undefined) {
      entries.set(leader.pid, leader);
      for (const descendant of descendantsOf(table, leader.pid)) entries.set(descendant.pid, descendant);
    }
    if (entries.size === 0) ended.push(group);
    else found.push({ record: group, entries: [...entries.values()] });
  }
  for (const group of found) killEntries(group.entries, table);
  const held = (group: Found, current: ProcessTable): boolean =>
    group.entries.some((entry) => current.get(entry.pid)?.start === entry.start) ||
    [...current.values()].some((entry) => entry.pgid === group.record.pgid && startedAtOrAfter(entry.start, group.record.rootStart));
  let live = found;
  let current = table;
  await killProcessGroupsUntilGone(
    () => {
      if (!readable(current)) return;
      for (const group of live) {
        const members = [...current.values()].filter((entry) => entry.pgid === group.record.pgid && startedAtOrAfter(entry.start, group.record.rootStart));
        killEntries([...group.entries, ...members], current);
      }
    },
    () => {
      if (live.length === 0) return true;
      current = readOwnedProcessTable();
      if (readable(current)) live = live.filter((group) => held(group, current));
      return live.length === 0;
    },
    Date.now() + killGraceMs, POLL_MS,
  );
  for (const group of found) if (!live.includes(group)) ended.push(group.record);
  return {
    found: found.length, terminated: found.length - live.length, survived: live.length, liveWriter, ended,
    survivors: live.map((group) => group.record),
  };
}

function positivePid(child: ChildProcess, label: string): number | undefined {
  const pid = child.pid;
  if (pid === undefined) return undefined;
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) {
    throw new RuntimeDisposalFailure({
      stage: 'signal',
      reason: `${label} runtime process has an unsafe owned pid`,
    });
  }
  return pid;
}

/** The root has not exited, so its pid still names it and the table below it is its own tree. */
function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * POSIX, at each observation and just before the SIGTERM: remember the root's
 * descendants, those that left its process group included (OAR 0.37.0
 * `spawnLineProcess().kill()`, 6d1589d). Read while the root runs: once it is
 * gone, what left its group is re-parented and no longer found below it. An
 * entry seen before stays while the same identity is live or cannot be read.
 */
function rememberDescendants(child: ChildProcess, pid: number, read: () => OwnedProcessTableRead): void {
  if (!isRunning(child)) return;
  const { table, unreadable } = read();
  const state = stateFor(child);
  const remembered = new Map<number, ProcessEntry>();
  for (const entry of state.descendants) {
    const current = table.get(entry.pid);
    if (unreadable?.has(entry.pid) || (current?.start === entry.start && current.zombie !== true)) remembered.set(entry.pid, entry);
  }
  for (const entry of descendantsOf(table, pid)) {
    if (entry.zombie !== true) remembered.set(entry.pid, entry);
  }
  state.descendants = [...remembered.values()];
}

/**
 * POSIX: remember a running owned root's descendants now, for its disposal.
 * Call it just before an act that can orphan some of them: an ACP native
 * cancel ends a tool's parent, and a tool that left the root's group is then
 * below the root in no later read. Disposal kills what was remembered while
 * the same process (same start time) holds the pid. A root that is not
 * observed (win32, or it exited) has nothing to remember. Throws when the
 * process table cannot be read.
 */
export function rememberOwnedDescendants(child: ChildProcess): void {
  const pid = observedRoots.get(child);
  if (pid !== undefined) rememberDescendants(child, pid, observeOwnedProcessTable);
}

export function readOwnedProcessTable(source?: ProcessTableSource, command?: string): ProcessTable {
  return observeOwnedProcessTable(source, command).table;
}

/**
 * The process table now, synchronously, including unreadable identities.
 * Give SDK-owned `ps` a SIGKILL deadline no longer than
 * {@link PROCESS_COMMAND_TIMEOUT_MS}. A timeout throws. Procfs and Windows
 * use the process table module's observation. `command` is a test seam.
 */
export function observeOwnedProcessTable(
  source: ProcessTableSource = process.platform === 'linux' ? 'procfs' : (process.platform === 'win32' ? 'windows' : 'ps'),
  command = '/bin/ps',
  timeoutMs = PROCESS_COMMAND_TIMEOUT_MS,
): OwnedProcessTableRead {
  if (source !== 'ps') {
    const result = observeProcessTable(source);
    if (result.ok) return result;
    throw new Error(`Process table ${result.source}: ${result.reason}${result.code === undefined ? '' : ` (${result.code})`} after ${result.elapsedMs.toFixed(0)} ms`, { cause: result });
  }
  const timeout = Math.max(1, Math.min(PROCESS_COMMAND_TIMEOUT_MS, Math.floor(timeoutMs)));
  let output: string;
  try {
    // By absolute path, as the process table module does: the host's PATH may not name /bin.
    output = execFileSync(command, ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (cause) {
    // Node's error embeds the output and the command line; only its code leaves.
    const code = (cause as NodeJS.ErrnoException).code;
    throw new Error(code === 'ETIMEDOUT'
      ? `Process table ps: timed out after ${timeout} ms, exit unconfirmed`
      : `Process table ps: read failed (${code ?? 'exit status'})`);
  }
  const result = parseProcessPs(output);
  if (!result.table.has(process.pid)) throw new Error('Process table ps: missing_host');
  return result;
}

/** Disposal's process-table read fails typed without signalling on a guess. */
function readDisposalTable(options: OwnedProcessTreeOptions, stage: 'signal' | 'quiescence' = 'signal', timeoutMs?: number): OwnedProcessTableRead {
  try {
    if (options.observeProcessTableFn !== undefined) return options.observeProcessTableFn(timeoutMs);
    if (options.readProcessTableFn !== undefined) return { table: options.readProcessTableFn(timeoutMs) };
    return observeOwnedProcessTable(undefined, undefined, timeoutMs);
  } catch (cause) {
    throw new RuntimeDisposalFailure({
      stage,
      reason: `${options.label} runtime process table could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
    }, { cause });
  }
}

/** Retain unreadable and live identities. Collect zombies for the reap wait. */
function killDescendants(child: ChildProcess, read: () => OwnedProcessTableRead, zombies: Map<number, ProcessEntry>, more: readonly ProcessEntry[] = []): void {
  const state = stateFor(child);
  const entries = [...state.descendants, ...more];
  if (entries.length === 0) return;
  // Remember the extra identities even if reading or signalling fails.
  state.descendants = entries;
  const { table, unreadable } = read();
  const pending = new Map<number, ProcessEntry>();
  const running: ProcessEntry[] = [];
  for (const entry of entries) {
    if (entry.pid === process.pid || pending.has(entry.pid)) continue;
    if (unreadable?.has(entry.pid)) {
      pending.set(entry.pid, entry);
      continue;
    }
    const current = table.get(entry.pid);
    if (current?.start !== entry.start) continue;
    if (current.zombie === true) {
      zombies.set(entry.pid, current);
      continue;
    }
    pending.set(entry.pid, current);
    running.push(current);
  }
  killEntries(running, table);
  state.descendants = [...pending.values()];
}

function groupExists(pid: number, label: string, kill: KillFn): boolean {
  try {
    kill(-pid, 0);
    return true;
  } catch (cause) {
    const state = processSignalState(cause, pid);
    if (state === 'gone') return false;
    if (state === 'live') return true;
    throw new RuntimeDisposalFailure({
      stage: 'quiescence',
      reason: `${label} runtime process-group state could not be verified`,
    }, { cause });
  }
}

/** win32 counterpart of {@link groupExists} for one walked pid; EPERM carries the identical "taken by a live process" reading. */
function processExists(pid: number, label: string, kill: KillFn): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (cause) {
    const state = processSignalState(cause);
    if (state === 'gone') return false;
    if (state === 'live') return true;
    throw new RuntimeDisposalFailure({
      stage: 'quiescence',
      reason: `${label} runtime process ${pid} state could not be verified`,
    }, { cause });
  }
}

async function signalGroup(child: ChildProcess, pid: number, signal: NodeJS.Signals, label: string, kill: KillFn, retry = false): Promise<boolean> {
  try {
    kill(-pid, signal);
    return true;
  } catch (cause) {
    const state = processSignalState(cause);
    if (state === 'gone') return false;
    if (state === 'live') {
      if (!isRunning(child)) return false;
      if (retry) return true;
      if (await waitUntil(() => isRunning(child) && processSignalState(cause, pid) !== 'gone', DEFAULT_KILL_GRACE_MS)) return false;
    }
    const code = (cause as NodeJS.ErrnoException).code;
    throw new RuntimeDisposalFailure({
      stage: 'signal',
      reason: `${label} runtime process group ${pid} could not receive ${signal} (${code ?? 'unknown'})`,
    }, { cause });
  }
}

/**
 * Runs `taskkill /PID <pid> /T /F` and returns its combined output.
 *
 * The exit status is deliberately never read: taskkill reports non-zero for a
 * root that already exited, which is quiescence rather than a failed request.
 * Only a taskkill that could not be SPAWNED — or has no trusted location to
 * spawn from — is a `stage:'signal'` failure; everything else is decided by
 * measuring the walked pid set afterwards.
 *
 * Output is captured as raw bytes and decoded latin1; see
 * `./taskkill-pid-set.ts` for why that is the byte-safe choice under every
 * console OEM codepage.
 */
async function runTaskkill(pid: number, options: OwnedProcessTreeOptions): Promise<string> {
  const spawnFn = options.spawnFn ?? spawnSystemTool;
  return new Promise<string>((resolve, reject) => {
    const signalFailure = (cause: unknown): void => {
      reject(new RuntimeDisposalFailure({
        stage: 'signal',
        reason: `${options.label} runtime process tree termination could not be requested`,
      }, { cause }));
    };
    let taskkill: ChildProcess;
    try {
      taskkill = spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (cause) {
      signalFailure(cause);
      return;
    }
    const chunks: Buffer[] = [];
    taskkill.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    taskkill.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk));
    // A failed spawn emits `error` before `close`, so the first settle is the
    // failure; a spawned taskkill settles on `close`, after every byte arrived.
    taskkill.once('error', signalFailure);
    taskkill.once('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
  });
}

/** win32: the subset of the walked pid set that is still holding a live process. */
function liveAcceptedPids(accepted: Iterable<number>, label: string, kill: KillFn): number[] {
  const live: number[] = [];
  for (const pid of accepted) {
    if (processExists(pid, label, kill)) live.push(pid);
  }
  return live;
}

function win32CreationTimeReader(
  options: OwnedProcessTreeOptions,
): ((pid: number) => Promise<bigint | undefined>) | undefined {
  if (options.readWin32CreationTimeFn !== undefined) return options.readWin32CreationTimeFn;
  if (process.platform !== 'win32' || options.killFn !== undefined) return undefined;
  return async (pid: number) => {
    try {
      const { readWin32ProcessCreationTime } = await import('./win32-job-object.js');
      return await readWin32ProcessCreationTime(pid, { nativeAssetRoot: options.nativeAssetRoot });
    } catch {
      return undefined;
    }
  };
}

async function recordWin32CreationTimes(
  state: OwnedTerminationState,
  pids: Iterable<number>,
  readCreationTime: ((pid: number) => Promise<bigint | undefined>) | undefined,
): Promise<void> {
  if (readCreationTime === undefined) return;
  const map = (state.win32CreationTimes ??= new Map<number, bigint>());
  for (const pid of pids) {
    if (map.has(pid)) continue;
    const created = await readCreationTime(pid);
    if (created !== undefined) map.set(pid, created);
  }
}

async function filterNonRecycledWin32Pids(
  live: number[],
  accepted: Set<number>,
  state: OwnedTerminationState | undefined,
  readCreationTime: ((pid: number) => Promise<bigint | undefined>) | undefined,
): Promise<number[]> {
  if (readCreationTime === undefined || state?.win32CreationTimes === undefined || live.length === 0) return live;
  const remaining: number[] = [];
  for (const pid of live) {
    const expected = state.win32CreationTimes.get(pid);
    if (expected === undefined) { remaining.push(pid); continue; }
    const current = await readCreationTime(pid);
    if (current !== undefined && current !== expected) {
      accepted.delete(pid);
      state.win32CreationTimes.delete(pid);
      continue;
    }
    remaining.push(pid);
  }
  return remaining;
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (predicate()) {
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, POLL_MS);
    });
  }
  return true;
}

async function waitWithDeadline(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, timeoutMs);
    void promise.then(
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      },
    );
  });
}

/**
 * Immediate termination request used by interrupt paths; close remains the
 * receipt. On win32 the request also RECORDS the pid set taskkill walked,
 * which is what {@link disposeOwnedProcessTree} later measures — so an
 * interrupt that is fired and forgotten still leaves disposal a measurable
 * tree. A request that could not be spawned records nothing, which makes
 * disposal re-issue it and surface `stage:'signal'` itself.
 */
export async function requestOwnedProcessTreeTermination(options: OwnedProcessTreeOptions): Promise<void> {
  const platform = options.platform ?? process.platform;
  // win32 deliberately has NO `isClosed()` short-circuit: a root that exited on
  // its own leaves descendants Windows never re-parents, so skipping the walk
  // here would let disposal claim quiescence it never measured. A dead root
  // simply makes taskkill report nothing beyond itself — a cheap sweep for a
  // measured receipt. POSIX keeps the short-circuit: its group signal is
  // already the whole-tree operation.
  if (platform !== 'win32' && options.isClosed()) return;
  const pid = positivePid(options.child, options.label);
  if (pid === undefined) return;
  if (platform === 'win32') {
    const state = stateFor(options.child);
    const readCreationTime = win32CreationTimeReader(options);
    await recordWin32CreationTimes(state, [pid], readCreationTime);
    const output = await runTaskkill(pid, options);
    // The root's own line names THIS process as its parent; accepting that pid
    // would make quiescence unreachable by construction.
    const walkedPids = walkTaskkillPidSet(output, pid, [process.pid]);
    for (const walked of walkedPids) state.acceptedPids.add(walked);
    await recordWin32CreationTimes(state, walkedPids, readCreationTime);
    state.requested = true;
    return;
  }
  rememberDescendants(options.child, pid, () => readDisposalTable(options));
  await signalGroup(options.child, pid, 'SIGTERM', options.label, options.killFn ?? defaultKill);
  const state = stateFor(options.child);
  state.requested = true;
  state.requestedAt = Date.now();
}

/**
 * Resolve only after the adapter-owned root and descendants are quiescent.
 *
 * POSIX measures the owned process GROUP, then SIGKILLs the descendants that
 * left the group (observed every {@link OWNED_TREE_OBSERVE_MS} while the root
 * ran, read before the SIGTERM and again before the SIGKILL, each pid checked
 * by start time) and waits for them to exit. After quiescence, disposal gives
 * the OS a short grace to reap any observed zombies. That holds however the root
 * ended, an outside SIGKILL included (#1269): the group signal never reaches a
 * tool in a group of its own, and once the root is gone only the remembered
 * entry leads to it.
 *
 * POSIX residual: the tree walk finds a process only while its parent chain
 * still leads to the root. A process that is re-parented, or whose root dies,
 * before any observation or read saw it is not reached: within one observation
 * period, a root SIGKILLed right after starting a tool, or `cmd &` from a
 * shell that exits at once (real Claude and Pi run each shell command in a
 * session of its own).
 *
 * win32 measures the pid set taskkill
 * reported walking (`stage:'quiescence'` names how many of those were still
 * alive at the deadline). Neither platform reads a terminator's exit status:
 * on win32 `stage:'signal'` now means only that taskkill could not be spawned.
 * `close` stays the final receipt on both — it is the stdio-flush guarantee,
 * not the liveness proof.
 *
 * Grace budget: each phase carries its own full grace on both platforms. On
 * win32 the quiescence poll gets `killGraceMs` and the close wait that follows
 * gets a fresh `killGraceMs`; POSIX likewise gives the SIGTERM wait
 * `termGraceMs`, the SIGKILL and live descendant waits `killGraceMs` each,
 * and the close wait its own grace. The final best-effort zombie reap uses
 * the smaller of `killGraceMs` and {@link ZOMBIE_REAP_GRACE_MS}.
 *
 * Residual boundary, stated honestly. Three cases this mechanism cannot cover:
 * a descendant whose intermediate parent died before any sweep observed it is
 * unreachable, because Windows does not re-parent orphans — nothing in the
 * surviving tree links back to it and `taskkill /T` cannot find it. The same
 * window means a recycled pid could read as alive. And if taskkill's output is
 * empty or unparseable, the walked set collapses to `{root}`: disposal then
 * measures the root alone and reports quiescence on that basis, which is a
 * narrower claim than the tree, not a false one.
 *
 * Orphans left behind by a DAEMON death are no longer out of scope, but they
 * are not THIS function's job either — nothing here runs when the daemon is
 * gone. {@link adoptOwnedProcessTree} owns that case with two backstops
 * installed at spawn time: a synchronous host-`exit` sweep on every platform,
 * and on win32 a kernel-owned kill-on-close Job Object. Their own residuals
 * remain: the tiny window between `spawn` returning and the job assignment,
 * and a daemon SIGKILL/OOM on POSIX, where no in-process listener can run and
 * there is no job object to fall back on — that case is ended by the next
 * daemon start from the record adoption wrote ({@link reapOwnedProcessGroups}),
 * not earlier. Success here is that record's disposal receipt, and on win32
 * the release of the tree's own kill-on-close job; a failure keeps that job
 * open until the daemon exits.
 */
export async function disposeOwnedProcessTree(options: OwnedProcessTreeOptions): Promise<void> {
  const pid = positivePid(options.child, options.label);
  const termGraceMs = options.termGraceMs ?? DEFAULT_TERM_GRACE_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const platform = options.platform ?? process.platform;
  const kill = options.killFn ?? defaultKill;

  if (pid === undefined) {
    if (await waitWithDeadline(options.waitClosed(), killGraceMs)) return;
    throw new RuntimeDisposalFailure({
      stage: 'quiescence',
      reason: `${options.label} runtime process did not settle after spawn failure`,
    });
  }

  if (platform === 'win32') {
    // No `isClosed()` guard: at least one taskkill walk must precede any
    // quiescence claim, or a root that exited on its own would let unmeasured
    // descendants pass as quiescent.
    if (!terminationState.get(options.child)?.requested) {
      await requestOwnedProcessTreeTermination(options);
    }
    const state = terminationState.get(options.child);
    const accepted = state?.acceptedPids ?? new Set<number>();
    const readCreationTime = win32CreationTimeReader(options);
    const deadline = Date.now() + killGraceMs;
    const resweepAt = Date.now() + Math.floor(killGraceMs / 2);
    let reswept = false;
    let live = await filterNonRecycledWin32Pids(liveAcceptedPids(accepted, options.label, kill), accepted, state, readCreationTime);
    while (live.length > 0) {
      if (Date.now() >= deadline) {
        throw new RuntimeDisposalFailure({
          stage: 'quiescence',
          reason: `${options.label} runtime process tree did not quiesce: ${live.length} of ${accepted.size} walked process ids were still alive at the disposal deadline`,
        });
      }
      if (!reswept && Date.now() >= resweepAt) {
        reswept = true;
        // Re-issue against what is still live rather than the original root:
        // an intermediate that has since exited would hide its own subtree.
        for (const livePid of live) {
          const walkedPids = walkTaskkillPidSet(await runTaskkill(livePid, options), livePid, [process.pid]);
          for (const walked of walkedPids) accepted.add(walked);
          if (state !== undefined) await recordWin32CreationTimes(state, walkedPids, readCreationTime);
        }
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, POLL_MS);
      });
      live = await filterNonRecycledWin32Pids(liveAcceptedPids(accepted, options.label, kill), accepted, state, readCreationTime);
    }
    if (!(await waitWithDeadline(options.waitClosed(), killGraceMs))) {
      throw new RuntimeDisposalFailure({
        stage: 'quiescence',
        reason: `${options.label} runtime root did not emit close after its process tree quiesced`,
      });
    }
    // Proved gone: closing the tree's job can no longer end anything live.
    // Every failure above leaves it open for the daemon-exit backstop.
    releaseTreeJob(options.child);
    return;
  }

  const readTable = (): OwnedProcessTableRead => readDisposalTable(options);
  const zombies = new Map<number, ProcessEntry>();
  let groupReachable = groupExists(pid, options.label, kill);
  if (groupReachable && !terminationState.get(options.child)?.requested) {
    rememberDescendants(options.child, pid, readTable);
    groupReachable = await signalGroup(options.child, pid, 'SIGTERM', options.label, kill);
    const state = stateFor(options.child);
    state.requested = true;
    state.requestedAt = Date.now();
  }
  const termDeadline = Date.now() + termGraceMs;
  const groupGoneBy = (until: number): Promise<boolean> =>
    waitUntil(() => groupExists(pid, options.label, kill), Math.max(0, until - Date.now()));
  let termQuiesced = !groupReachable;
  if (groupReachable) {
    await waitUntil(() => isRunning(options.child) && groupExists(pid, options.label, kill), termGraceMs);
    termQuiesced = !groupExists(pid, options.label, kill);
    if (!termQuiesced && termGraceMs > 0 && !isRunning(options.child) && Date.now() < termDeadline) {
      // The root exited but its group outlived the SIGTERM. Darwin's killpg
      // can miss a member that is mid-fork when the signal is sent, so that
      // member never saw a SIGTERM. Its spawner already took the first one, so
      // one resend reaches every such member, once it is at least a poll past
      // the first SIGTERM and out of that fork window. Members that keep
      // living still face the SIGKILL below at the same termGraceMs deadline.
      const requestedAt = stateFor(options.child).requestedAt ?? 0;
      termQuiesced = await groupGoneBy(Math.min(requestedAt + POLL_MS, termDeadline));
      if (!termQuiesced && Date.now() < termDeadline) {
        groupReachable = await signalGroup(options.child, pid, 'SIGTERM', options.label, kill);
        termQuiesced = !groupReachable || await groupGoneBy(termDeadline);
      }
    }
  }
  if (groupReachable && !termQuiesced) {
    // Read again first: the root may have started more since the SIGTERM.
    const observation = readTable();
    const more = isRunning(options.child) ? descendantsOf(observation.table, pid) : [];
    groupReachable = await signalGroup(options.child, pid, 'SIGKILL', options.label, kill);
    killDescendants(options.child, () => observation, zombies, more);
    if (!(await killProcessGroupsUntilGone(
      async () => { groupReachable = await signalGroup(options.child, pid, 'SIGKILL', options.label, kill, true); },
      () => !groupReachable || !groupExists(pid, options.label, kill),
      Date.now() + killGraceMs,
    ))) {
      throw new RuntimeDisposalFailure({
        stage: 'quiescence',
        reason: `${options.label} runtime process group remained live after SIGKILL`,
      });
    }
  }
  killDescendants(options.child, readTable, zombies);
  // The group is gone or foreign. Stdio close includes any holders OAR
  // discovered, so revalidate their identities before settling disposal.
  const closeGrace = stateFor(options.child).boundOutputPipes ? PIPE_CLOSE_MS + killGraceMs : killGraceMs;
  if (!(await waitWithDeadline(options.waitClosed(), closeGrace))) {
    throw new RuntimeDisposalFailure({
      stage: 'quiescence',
      reason: `${options.label} runtime root did not emit close after its process group exited`,
    });
  }
  const state = stateFor(options.child);
  if (!(await waitUntil(() => {
    killDescendants(options.child, () => readDisposalTable(options, 'quiescence'), zombies);
    return state.descendants.length > 0;
  }, killGraceMs))) {
    throw new RuntimeDisposalFailure({
      stage: 'quiescence',
      reason: `${options.label} runtime descendants outside its process group were not confirmed exited after SIGKILL`,
    });
  }
  const reapGraceMs = Math.min(killGraceMs, ZOMBIE_REAP_GRACE_MS);
  if (zombies.size > 0 && reapGraceMs > 0) {
    // Exited descendants can still answer PID probes until the OS reaps them.
    // Their already-confirmed exit stands if this optional observation fails.
    const deadline = Date.now() + reapGraceMs;
    for (;;) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      try {
        const { table } = readDisposalTable(options, 'quiescence', remainingMs);
        if (![...zombies.values()].some(entry => table.get(entry.pid)?.start === entry.start)) break;
      } catch {
        break;
      }
      const sleepMs = Math.min(POLL_MS, deadline - Date.now());
      if (sleepMs <= 0) break;
      await new Promise<void>(resolve => setTimeout(resolve, sleepMs));
    }
  }
  await forgetOwnedGroup(options.child);
}
