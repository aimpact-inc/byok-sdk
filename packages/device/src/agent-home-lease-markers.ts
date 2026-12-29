import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AgentRef } from '@byok-sdk/wire';
import type {
  AgentHomeBusyError,
  AgentHomeError,
  AgentHomeForeignLeaseError,
  AgentHomeLease,
  AgentHomeLeaseBlock,
  AgentHomeLeaseCorruptError,
  AgentHomeLeaseHeldError,
  AgentHomeResolution,
  AgentHomeResolutionError,
} from './agent-home.js';
import {
  assertRealDirectoryIfPresent,
  createDirectoryNoSymlink,
  linkExclusive,
  realDirectoryIdentity,
  syncDirectoryParents,
} from './agent-home-fs.js';
import {
  currentAgentHomeLeaseWriter,
  judgeAgentHomeLeaseWriter,
  parseAgentHomeLeaseWriter,
  type AgentHomeLeaseWriter,
} from './agent-home-writer.js';
import { type PathMutationGate, PathMutationGateBusyError, acquirePathMutationGate } from '@byok-sdk/platform';
import { withGateReleaseFailures } from '@byok-sdk/platform/internal';
import { releaseAfterFailure } from '@byok-sdk/platform/internal';

export const LEASE_TEMP = /^agent-home\.lease\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/u;
export const LEASE_TEMP_MAX_BYTES = 64 * 1024;

/**
 * How long an execution claim waits, once, for a standalone holder of the same
 * home to release. A task-free home projection or memory export takes the lease
 * outside every task, so a task the Host dispatches at once can meet it at
 * acquire time; under fsync stress such a hold reached 1088 ms. 5 s covers it
 * with margin and stays far below a 60 s task deadline.
 */
export const STANDALONE_HOLDER_WAIT_MS = 5_000;

/**
 * The crash points of a lease acquire:
 * - `acquire:temp-synced`: the complete marker temp file is written and
 *   synced; the Agent-home root gate is not yet taken and no marker exists.
 * - `acquire:linked`: the marker is linked under the gate; the temp file is
 *   still beside it.
 */
export type AgentHomeLeaseFaultStep = 'acquire:temp-synced' | 'acquire:linked';

/** Same shape as the journal's `JournalFaultSeam`. */
export interface AgentHomeLeaseFaultSeam {
  /** Throw (or reject) to stop the acquire at exactly this step. Return (or resolve) to proceed. */
  onStep?(step: AgentHomeLeaseFaultStep): void | Promise<void>;
}

// Only tests set it. Not exported from the package entry.
let leaseFaults: AgentHomeLeaseFaultSeam | undefined;

/** Internal test seam: `undefined` removes it. */
export function setAgentHomeLeaseFaultsForTests(faults: AgentHomeLeaseFaultSeam | undefined): void {
  leaseFaults = faults;
}

export interface StoredLeaseMarker {
  readonly version: 1;
  readonly ownerId: string;
  readonly leaseId: string;
  readonly agentRef: AgentRef;
  readonly canonicalHome: string;
  /** `null` when its writer could not identify itself. */
  readonly writer: AgentHomeLeaseWriter | null;
}

/**
 * The process registry of base writer leases, one per canonical home. The
 * holder kind is written in the same synchronous step as the claim, so a task's
 * lease reads `execution` from its first instant, before its execution group
 * exists. `released` resolves when the entry leaves the registry.
 */
export interface HeldBaseLease {
  readonly leaseId: string;
  readonly holder: 'execution' | 'standalone';
  readonly released: Promise<void>;
  readonly settle: () => void;
}

export interface AgentHomeLeaseErrors {
  readonly AgentHomeError: new (message: string) => AgentHomeError;
  readonly AgentHomeResolutionError: new (message: string) => AgentHomeResolutionError;
  readonly AgentHomeBusyError: new (message: string) => AgentHomeBusyError;
  readonly AgentHomeLeaseHeldError: new (message: string, blockedBy: AgentHomeLeaseBlock, markerPath: string) => AgentHomeLeaseHeldError;
  readonly AgentHomeForeignLeaseError: new (ownerId: string, markerPath: string, canonicalHome: string) => AgentHomeForeignLeaseError;
  readonly AgentHomeLeaseCorruptError: new (message: string) => AgentHomeLeaseCorruptError;
  readonly validateAgentRef: (value: unknown) => AgentRef;
}

/** What an operator does about a lease marker that blocks an acquire. Names no path, so it may leave the device. */
export function agentHomeLeaseGuidance(blockedBy: AgentHomeLeaseBlock): string {
  const remove = 'confirm that no process uses this Agent home, then delete its lease marker';
  switch (blockedBy) {
    case 'unverifiable': return `Its writer could not be verified (its identity, or this process's, could not be read); retry, and if this persists, ${remove}.`;
    case 'other-host': return 'It was written on another machine or container that uses this store, or this machine\'s identity cannot be read; delete it only once that writer no longer uses this store.';
    case 'other-pid-namespace': return 'It was written in another PID namespace (container) of this machine; delete it only once that container no longer uses this store.';
    case 'writer-running': return 'Its writer process is still running; retry once it has released the Agent home.';
    case 'owner-reclaim-required': return 'It was left by an ended run of this store; start this store\'s daemon once, which ends that run\'s processes and reclaims the marker, then retry. If this store is retired, its service uninstall releases the marker instead.';
  }
}

export function leaseHeld(
  canonicalHome: string,
  markerPath: string,
  blockedBy: AgentHomeLeaseBlock,
  LeaseHeldError: AgentHomeLeaseErrors['AgentHomeLeaseHeldError'],
  writer?: AgentHomeLeaseWriter | null,
): AgentHomeLeaseHeldError {
  const by = blockedBy === 'writer-running' && writer ? ` of process ${writer.pid}` : '';
  return new LeaseHeldError(`Agent home ${canonicalHome} is held by lease marker ${markerPath}${by}. ${agentHomeLeaseGuidance(blockedBy)}`, blockedBy, markerPath);
}

export function withHomeReleaseFailures<T>(
  error: T,
  releaseFailures: readonly unknown[],
  errors: Pick<AgentHomeLeaseErrors, 'AgentHomeError' | 'AgentHomeLeaseHeldError'>,
): T | Error {
  if (releaseFailures.length === 0) return error;
  if (error instanceof errors.AgentHomeError) {
    const originalClass = error.constructor as new (message: string) => AgentHomeError;
    const rebuilt = error instanceof errors.AgentHomeLeaseHeldError
      ? new errors.AgentHomeLeaseHeldError(error.message, error.blockedBy, error.markerPath)
      : new originalClass(error.message);
    rebuilt.cause = new AggregateError([error, ...releaseFailures]);
    return rebuilt;
  }
  return withGateReleaseFailures(error, releaseFailures) as Error;
}

/**
 * The gate does not record its holder, so the refusal names every operation
 * that takes it and keeps the gate error as its cause.
 */
export function agentHomeRootBusy(
  error: PathMutationGateBusyError,
  BusyError: AgentHomeLeaseErrors['AgentHomeBusyError'],
): AgentHomeBusyError {
  const busy = new BusyError(
    `Agent-home root ${error.targetPath} is held by another Agent-home operation (an admission, maintenance or a local-state relocation)`,
  );
  busy.cause = error;
  return busy;
}

// Fail closed: the SDK cannot tell a crash leftover from a live writer.
function corruptLeaseMarker(
  lockPath: string,
  problem: string,
  CorruptError: AgentHomeLeaseErrors['AgentHomeLeaseCorruptError'],
): AgentHomeLeaseCorruptError {
  return new CorruptError(
    `Agent home lease marker ${lockPath} ${problem}. Confirm that no process uses this Agent home, then delete this lease marker file and retry.`,
  );
}

export function parseLeaseMarker(
  value: string,
  lockPath: string,
  errors: Pick<AgentHomeLeaseErrors, 'AgentHomeLeaseCorruptError' | 'validateAgentRef'>,
): StoredLeaseMarker {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw corruptLeaseMarker(lockPath, 'is corrupt', errors.AgentHomeLeaseCorruptError);
  }
  if (
    typeof parsed !== 'object' || parsed === null ||
    (parsed as { version?: unknown }).version !== 1 ||
    typeof (parsed as { ownerId?: unknown }).ownerId !== 'string' ||
    typeof (parsed as { leaseId?: unknown }).leaseId !== 'string' ||
    typeof (parsed as { canonicalHome?: unknown }).canonicalHome !== 'string' ||
    !path.isAbsolute((parsed as { canonicalHome: string }).canonicalHome)
  ) {
    throw corruptLeaseMarker(lockPath, 'has an invalid shape', errors.AgentHomeLeaseCorruptError);
  }
  let agentRef: AgentRef;
  try {
    agentRef = errors.validateAgentRef((parsed as { agentRef?: unknown }).agentRef);
  } catch {
    throw corruptLeaseMarker(lockPath, 'has an invalid AgentRef', errors.AgentHomeLeaseCorruptError);
  }
  const marker = parsed as Omit<StoredLeaseMarker, 'agentRef' | 'writer'> & { writer?: unknown };
  const { writer: recorded, ...fields } = marker;
  const base = { ...fields, agentRef, canonicalHome: path.resolve(marker.canonicalHome) };
  if (recorded === null) return { ...base, writer: null };
  const writer = parseAgentHomeLeaseWriter(recorded);
  if (writer === undefined) throw corruptLeaseMarker(lockPath, 'has an invalid writer', errors.AgentHomeLeaseCorruptError);
  return { ...base, writer };
}

/**
 * A complete, synced copy of the marker beside the lease path. The name is
 * random, so no two acquires, in one process or in several, pick the same
 * file. An open that fails created nothing, so nothing is removed for it.
 */
async function writeLeaseTemp(lockPath: string, body: string): Promise<string> {
  const temp = `${lockPath}.${randomUUID()}.tmp`;
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(body, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  return temp;
}

/** The writer a lease temp file records, or `undefined` when it records none or cannot be read whole. */
export async function leaseTempWriter(file: string): Promise<AgentHomeLeaseWriter | undefined> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > LEASE_TEMP_MAX_BYTES) return undefined;
    return parseAgentHomeLeaseWriter((JSON.parse(await fs.readFile(file, 'utf8')) as { writer?: unknown }).writer);
  } catch {
    return undefined;
  }
}

/**
 * Lease temp files whose writer is proved gone. Runs outside the Agent-home
 * root gate, beside other acquires' temp files, so temp files still being
 * written or whose writer may run stay.
 */
async function removeLeaseTemps(internalDir: string): Promise<void> {
  for (const entry of await fs.readdir(internalDir)) {
    if (!LEASE_TEMP.test(entry)) continue;
    const file = path.join(internalDir, entry);
    const writer = await leaseTempWriter(file);
    if (writer === undefined || !(await judgeAgentHomeLeaseWriter(writer)).gone) continue;
    await fs.unlink(file).catch(() => {});
  }
}

/** Resolves when `released` does or after `ms`, whichever is first; leaves no timer behind. */
async function boundedWait(released: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([released, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function claimBaseLeaseIn(
  held: Map<string, HeldBaseLease>,
  canonicalHome: string,
  leaseId: string,
  holder: HeldBaseLease['holder'],
): void {
  let settle!: () => void;
  const released = new Promise<void>((resolve) => { settle = resolve; });
  held.set(canonicalHome, { leaseId, holder, released, settle });
}

export function dropBaseLeaseIn(
  held: Map<string, HeldBaseLease>,
  canonicalHome: string,
  leaseId: string,
): void {
  const entry = held.get(canonicalHome);
  if (entry?.leaseId !== leaseId) return;
  held.delete(canonicalHome);
  entry.settle();
}

export async function judgeMarkerRefusal(
  prior: StoredLeaseMarker,
  markerPath: string,
  canonicalHome: string,
  agentId: string,
  ownerId: string,
  reclaimsResidue: () => boolean,
  errors: AgentHomeLeaseErrors,
): Promise<AgentHomeBusyError | undefined> {
  if (prior.ownerId !== ownerId) return new errors.AgentHomeForeignLeaseError(prior.ownerId, markerPath, canonicalHome);
  if (prior.canonicalHome !== canonicalHome || prior.agentRef.agentId !== agentId) {
    return new errors.AgentHomeBusyError(`Agent home lease marker ${markerPath} does not match its canonical Agent identity`);
  }
  const verdict = await judgeAgentHomeLeaseWriter(prior.writer);
  if (!verdict.gone) return leaseHeld(canonicalHome, markerPath, verdict.blockedBy, errors.AgentHomeLeaseHeldError, prior.writer);
  if (!reclaimsResidue()) return leaseHeld(canonicalHome, markerPath, 'owner-reclaim-required', errors.AgentHomeLeaseHeldError);
  return undefined;
}

export async function findReplaceableMarker(
  lockPath: string,
  canonicalHome: string,
  agentId: string,
  markerRefusal: (prior: StoredLeaseMarker, markerPath: string, canonicalHome: string, agentId: string) => Promise<AgentHomeBusyError | undefined>,
  errors: AgentHomeLeaseErrors,
): Promise<string | undefined> {
  let contents: string;
  try {
    contents = await fs.readFile(lockPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const prior = parseLeaseMarker(contents, lockPath, errors);
  const refusal = await markerRefusal(prior, lockPath, canonicalHome, agentId);
  if (refusal !== undefined) throw refusal;
  return prior.leaseId;
}

export async function linkLeaseMarkerExclusive(
  temp: string,
  lockPath: string,
  canonicalHome: string,
  replaceable: string | undefined,
  ownerId: string,
  errors: AgentHomeLeaseErrors,
): Promise<void> {
  if (await linkExclusive(temp, lockPath, errors.AgentHomeError)) return;
  const prior = parseLeaseMarker(await fs.readFile(lockPath, 'utf8'), lockPath, errors);
  if (prior.ownerId !== ownerId) throw new errors.AgentHomeForeignLeaseError(prior.ownerId, lockPath, canonicalHome);
  if (replaceable === undefined || prior.leaseId !== replaceable) {
    throw new errors.AgentHomeBusyError(`Agent home ${canonicalHome} already has a mutable writer lease`);
  }
  await fs.rm(lockPath);
  if (!await linkExclusive(temp, lockPath, errors.AgentHomeError)) {
    throw new errors.AgentHomeBusyError(`Agent home lease ${lockPath} was concurrently reclaimed`);
  }
}

export interface AcquireBaseLeaseInput {
  readonly held: Map<string, HeldBaseLease>;
  readonly holder: HeldBaseLease['holder'];
  readonly resolution: AgentHomeResolution;
  readonly ownerId: string;
  readonly internalDirectory: string;
  readonly replaceableMarker: (lockPath: string, canonicalHome: string, agentId: string) => Promise<string | undefined>;
  readonly linkLeaseMarker: (temp: string, lockPath: string, canonicalHome: string, replaceable: string | undefined) => Promise<void>;
  readonly settleLeftoverCommitCopy: (canonicalHome: string, homeIdentity: AgentHomeLease['homeIdentity']) => Promise<void>;
  readonly errors: AgentHomeLeaseErrors;
}

export async function acquireBaseLeaseMarker(input: AcquireBaseLeaseInput): Promise<AgentHomeLease> {
  const { held, holder, resolution, ownerId, internalDirectory, errors } = input;
  const { canonicalHome, agentRef } = resolution;
  const leaseId = randomUUID();
  const current = held.get(canonicalHome);
  if (current !== undefined && holder === 'execution' && current.holder === 'standalone') {
    await boundedWait(current.released, STANDALONE_HOLDER_WAIT_MS);
  }
  // Check and reserve in one synchronous step, before any later await.
  if (held.has(canonicalHome)) {
    throw new errors.AgentHomeBusyError(`Agent home ${canonicalHome} already has a mutable writer lease`);
  }
  claimBaseLeaseIn(held, canonicalHome, leaseId, holder);
  let lockPath: string | undefined;
  let rootGate: PathMutationGate | undefined;
  let ownsMarker = false;
  let temp: string | undefined;
  let homeIdentity: Readonly<{ dev: bigint; ino: bigint }> | undefined;
  try {
    homeIdentity = await realDirectoryIdentity(canonicalHome, errors.AgentHomeResolutionError);
    const internal = await createDirectoryNoSymlink(
      canonicalHome,
      path.join(canonicalHome, internalDirectory),
      errors.AgentHomeResolutionError,
    );
    await syncDirectoryParents(internal.unsynced);
    lockPath = path.join(internal.path, 'agent-home.lease');
    const marker: StoredLeaseMarker = {
      version: 1,
      ownerId,
      leaseId,
      agentRef,
      canonicalHome,
      writer: await currentAgentHomeLeaseWriter(),
    };
    await removeLeaseTemps(internal.path);
    temp = await writeLeaseTemp(lockPath, JSON.stringify(marker));
    await leaseFaults?.onStep?.('acquire:temp-synced');
    // Judged before the gate: telling whether a writer runs may start a process.
    const replaceable = await input.replaceableMarker(lockPath, canonicalHome, agentRef.agentId);
    // The gate is the local-state relocation fence: covers the identity check and the link, no fsync.
    rootGate = await acquirePathMutationGate({
      scope: 'agent-home-root',
      targetPath: resolution.agentsRoot,
    }, { waitMs: 1_000 });
    const latest = await realDirectoryIdentity(canonicalHome, errors.AgentHomeResolutionError);
    if (latest.dev !== homeIdentity.dev || latest.ino !== homeIdentity.ino) {
      throw new errors.AgentHomeError(`Agent home ${canonicalHome} was replaced while its lease was being acquired`);
    }
    await input.linkLeaseMarker(temp, lockPath, canonicalHome, replaceable);
    ownsMarker = true;
    await leaseFaults?.onStep?.('acquire:linked');
    await rootGate.release();
    rootGate = undefined;
  } catch (error) {
    const releaseFailures: unknown[] = [];
    if (ownsMarker && lockPath !== undefined) {
      try { await fs.rm(lockPath, { force: true }); } catch (removeError) { releaseFailures.push(removeError); }
    }
    try { await rootGate?.release(); } catch (releaseError) { releaseFailures.push(releaseError); }
    dropBaseLeaseIn(held, canonicalHome, leaseId);
    if (error instanceof PathMutationGateBusyError) throw agentHomeRootBusy(error, errors.AgentHomeBusyError);
    const primary = error instanceof errors.AgentHomeError ? error : new errors.AgentHomeError(`could not acquire Agent home lease: ${error instanceof Error ? error.message : String(error)}`);
    if (primary !== error && releaseFailures.length) {
      primary.cause = new AggregateError([error, ...releaseFailures]);
      throw primary;
    }
    throw withHomeReleaseFailures(primary, releaseFailures, errors);
  } finally {
    if (temp !== undefined) await fs.rm(temp, { force: true }).catch(() => {});
  }
  const acquiredLockPath = lockPath;
  if (acquiredLockPath === undefined) throw new errors.AgentHomeError('Agent home lease marker path was not established');
  if (homeIdentity === undefined) throw new errors.AgentHomeError('Agent home lease identity was not established');
  let released = false;
  let releaseAttempt: Promise<void> | undefined;
  const lease: AgentHomeLease = {
    leaseId,
    agentRef,
    canonicalHome,
    cwd: canonicalHome,
    homeIdentity,
    release: () => {
      if (released) return Promise.resolve();
      if (releaseAttempt !== undefined) return releaseAttempt;
      const attempt = (async () => {
        if (held.get(canonicalHome)?.leaseId !== leaseId) {
          throw new errors.AgentHomeBusyError(`Agent home lease ${leaseId} is no longer owned by this process`);
        }
        let contents: string;
        try {
          contents = await fs.readFile(acquiredLockPath, 'utf8');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            dropBaseLeaseIn(held, canonicalHome, leaseId);
            released = true;
            return;
          }
          throw error;
        }
        const parsed = parseLeaseMarker(contents, acquiredLockPath, errors);
        if (parsed.leaseId !== leaseId || parsed.ownerId !== ownerId) {
          throw new errors.AgentHomeBusyError(`Agent home lease marker ${acquiredLockPath} belongs to another writer`);
        }
        await fs.rm(acquiredLockPath);
        dropBaseLeaseIn(held, canonicalHome, leaseId);
        released = true;
      })();
      releaseAttempt = attempt.catch((error: unknown) => {
        releaseAttempt = undefined;
        // Keep an unknown/other on-disk marker intact, but never let the
        // process registry outlive the failed relinquish.
        dropBaseLeaseIn(held, canonicalHome, leaseId);
        released = true;
        throw error;
      });
      return releaseAttempt;
    },
  };
  try {
    await input.settleLeftoverCommitCopy(canonicalHome, homeIdentity);
  } catch (error) {
    return releaseAfterFailure(error, () => lease.release(), (err, failures) => withHomeReleaseFailures(err, failures, errors));
  }
  return lease;
}

export interface AcquireMaintenanceLeaseInput {
  readonly held: Map<string, HeldBaseLease>;
  readonly agentsRoot: string;
  readonly canonicalHome: string;
  readonly internalDirectory: string;
  readonly markerRefusal: (prior: StoredLeaseMarker, markerPath: string, canonicalHome: string, agentId: string) => Promise<AgentHomeBusyError | undefined>;
  readonly settleLeftoverCommitCopy: (canonicalHome: string, homeIdentity: AgentHomeLease['homeIdentity']) => Promise<void>;
  readonly errors: AgentHomeLeaseErrors;
}

export async function acquireMaintenanceLeaseMarker(input: AcquireMaintenanceLeaseInput): Promise<{ release(): Promise<void> }> {
  const { held, agentsRoot, canonicalHome, internalDirectory, errors } = input;
  if (held.has(canonicalHome)) throw new errors.AgentHomeBusyError('Agent home has an active base lease');
  const leaseId = randomUUID();
  claimBaseLeaseIn(held, canonicalHome, leaseId, 'standalone');
  let gate: PathMutationGate | undefined;
  try {
    gate = await acquirePathMutationGate({ scope: 'agent-home-root', targetPath: agentsRoot });
    await assertRealDirectoryIfPresent(agentsRoot, errors.AgentHomeResolutionError);
    await assertRealDirectoryIfPresent(canonicalHome, errors.AgentHomeResolutionError);
    const stat = await fs.lstat(canonicalHome, { bigint: true });
    if (!stat.isDirectory() || await fs.realpath(canonicalHome) !== canonicalHome || path.dirname(canonicalHome) !== agentsRoot) throw new errors.AgentHomeResolutionError('invalid maintenance home');
    await assertRealDirectoryIfPresent(path.join(canonicalHome, internalDirectory), errors.AgentHomeResolutionError);
    const marker = path.join(canonicalHome, internalDirectory, 'agent-home.lease');
    const markerStat = await fs.lstat(marker).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw error; });
    if (markerStat !== undefined) {
      if (!markerStat.isFile() || markerStat.isSymbolicLink()) throw new errors.AgentHomeLeaseCorruptError('invalid maintenance lease marker');
      const prior = parseLeaseMarker(await fs.readFile(marker, 'utf8'), marker, errors);
      const refusal = await input.markerRefusal(prior, marker, canonicalHome, path.basename(canonicalHome));
      if (refusal !== undefined) throw refusal;
      // Residue this caller may reclaim is retained; the next acquire reclaims it.
    }
    await input.settleLeftoverCommitCopy(canonicalHome, { dev: stat.dev, ino: stat.ino });
  } catch (error) {
    const releaseFailures: unknown[] = [];
    try { await gate?.release(); } catch (releaseError) { releaseFailures.push(releaseError); }
    finally { dropBaseLeaseIn(held, canonicalHome, leaseId); }
    if (error instanceof PathMutationGateBusyError) throw agentHomeRootBusy(error, errors.AgentHomeBusyError);
    throw withHomeReleaseFailures(error, releaseFailures, errors);
  }
  const heldGate = gate;
  let released = false;
  let releaseAttempt: Promise<void> | undefined;
  return { release: () => {
    if (released) return Promise.resolve();
    releaseAttempt ??= (async () => {
      try { await heldGate.release(); } finally { dropBaseLeaseIn(held, canonicalHome, leaseId); released = true; }
    })();
    return releaseAttempt;
  } };
}
