import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  type AgentHomeProjectionOutcome,
  type AgentHomeProjectionPayload,
  type AgentRef,
  AgentRefSchema,
  type TerminalAgentHomeProjection,
} from '@byok-sdk/wire';
import { type AgentHomeLeaseWriterBlock } from './agent-home-writer.js';
import { ConfiguredPathLinkError } from '@byok-sdk/platform';
import { foldNameAliases } from '@byok-sdk/platform/internal';
import {
  AGENT_HOME_READER_RUNS_DIRECTORY,
  isReaderRunName,
  type AgentHomeAccessMode,
} from './agent-home-readers.js';
import { releaseAfterFailure, withRelease } from '@byok-sdk/platform/internal';
import {
  type PathMutationGate,
  PathMutationGateBusyError,
  acquirePathMutationGate,
} from '@byok-sdk/platform';
import {
  assertAbsolutePath,
  assertRealDirectoryIfPresent,
  canonicalPath,
  createDirectoryNoSymlink,
  ensureDirectoryNoSymlinkWith,
  initializeAgentHome,
  isWithin,
  materializeDirectory,
  preflightAgentHomeRoot,
  syncDirectoryParents,
} from './agent-home-fs.js';
import {
  acquireBaseLeaseMarker,
  acquireMaintenanceLeaseMarker,
  agentHomeRootBusy,
  findReplaceableMarker,
  judgeMarkerRefusal,
  linkLeaseMarkerExclusive,
  withHomeReleaseFailures,
  type AgentHomeLeaseErrors,
  type HeldBaseLease,
  type StoredLeaseMarker,
} from './agent-home-lease-markers.js';
import {
  acquireExecutionLeaseInGroup,
  assertReusableReaderRunDirectory,
  prepareReaderRunDirectory,
  type AgentHomeExecutionErrors,
  type AgentHomeExecutionGroup,
} from './agent-home-execution.js';
import {
  readProjectionState,
  runAgentHomeProjection,
  type AgentHomeProjectionErrors,
} from './agent-home-projection.js';

export type { AgentRef } from '@byok-sdk/wire';

export const AGENT_HOME_DIRECTORY = 'agents';
export const AGENT_HOME_INTERNAL_DIRECTORY = '.byok';
/**
 * Up to 0.57 the name was `agent-home-projection.json`. A Host of that time counts its revisions from 1, and a newer one
 * takes the time, so with one file a user who goes back to 0.57 could change no agent any more. Nothing reads the old file.
 */
export const AGENT_HOME_PROJECTION_STATE_FILE = 'applied-projection.json';

export class AgentHomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeError';
  }
}

export class AgentRefValidationError extends AgentHomeError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentRefValidationError';
  }
}

export class AgentHomeResolutionError extends AgentHomeError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeResolutionError';
  }
}

export class AgentHomeCollisionError extends AgentHomeResolutionError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeCollisionError';
  }
}

export class AgentHomeBusyError extends AgentHomeError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeBusyError';
  }
}

/**
 * Why an Agent-home lease marker of this owner refuses an acquire (#2348):
 * its writer is not proved gone ({@link AgentHomeLeaseWriterBlock}), or it
 * is and this caller may not reclaim it (`owner-reclaim-required`).
 */
export type AgentHomeLeaseBlock = AgentHomeLeaseWriterBlock | 'owner-reclaim-required';

/** A lease marker of this owner refuses the acquire; `blockedBy` says why and the message says what clears it. */
export class AgentHomeLeaseHeldError extends AgentHomeBusyError {
  readonly blockedBy: AgentHomeLeaseBlock;
  readonly markerPath: string;

  constructor(message: string, blockedBy: AgentHomeLeaseBlock, markerPath: string) {
    super(message);
    this.name = 'AgentHomeLeaseHeldError';
    this.blockedBy = blockedBy;
    this.markerPath = markerPath;
  }
}

/**
 * Another owner's lease marker holds the home (#2333). `ownerId` is the
 * marker's opaque owner id, never a path; that owner reclaims the marker on
 * its next start, or an operator releases it once that owner is retired.
 */
export class AgentHomeForeignLeaseError extends AgentHomeBusyError {
  constructor(readonly ownerId: string, readonly markerPath: string, readonly canonicalHome: string) {
    super(`Agent home ${canonicalHome} is held by lease marker ${markerPath} of owner ${ownerId}; that owner's service uninstall releases it. Delete the marker only once you have confirmed that the machine or container that wrote it no longer writes to this store.`);
    this.name = 'AgentHomeForeignLeaseError';
  }
}

/**
 * A resumed reader session's run directory is gone, for example after
 * retention removed it. The SDK does not create a new directory for an old
 * session, so the offer is declined without retry.
 */
export class AgentHomeReaderRunMissingError extends AgentHomeError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeReaderRunMissingError';
  }
}

/** A leftover memory commit copy could not be settled. The next acquire tries again. */
export class AgentHomeCommitCopyError extends AgentHomeError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeCommitCopyError';
  }
}

/** A malformed persisted lease is integrity failure, never retryable contention. */
export class AgentHomeLeaseCorruptError extends AgentHomeResolutionError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeLeaseCorruptError';
  }
}

export interface AgentHomeResolution {
  readonly agentRef: AgentRef;
  /** Absolute branded storage root supplied by the host, after realpath. */
  readonly hostStorageRoot: string;
  /** SDK-owned `<hostStorageRoot>/agents` authority, after realpath. */
  readonly agentsRoot: string;
  /**
   * Canonical absolute Agent home. It is the runtime cwd of a writer Attempt;
   * a memory-reader Attempt runs in its run directory under this home.
   */
  readonly homeDir: string;
  readonly canonicalHome: string;
}

export interface AgentHomeProjectionInput extends AgentHomeResolution {
  /** Runtime cwd: the home for a writer, the run directory for a memory-reader. */
  readonly cwd: string;
}

export interface AgentHomeProjectionApplyInput extends AgentHomeProjectionInput {
  readonly requestId: string;
  readonly projectionHash: string;
  readonly projection: unknown;
  /** Atomically replace one file at the root of the canonical Agent home with `body`. */
  readonly writeHomeFile: (name: string, body: string | Uint8Array) => Promise<void>;
}

/**
 * Optional downstream projection hook. The SDK supplies the canonical home;
 * the host supplies opaque, redacted product content and never joins
 * `agents/<agentId>` itself. The SDK does not parse the projected content.
 */
export interface AgentHomeProjection {
  prepare?(input: AgentHomeProjectionInput): void | Promise<void>;
  apply?(input: AgentHomeProjectionApplyInput): void | Promise<void>;
}

export type AgentHomeProjectionApplyFunction = (input: AgentHomeProjectionApplyInput) => void | Promise<void>;

export interface AgentHomeLease {
  readonly leaseId: string;
  readonly agentRef: AgentRef;
  readonly canonicalHome: string;
  readonly cwd: string;
  /** Filesystem identity captured under the writer lease; task-scoped memory rechecks it before pinning a descriptor. */
  readonly homeIdentity: Readonly<{ dev: bigint; ino: bigint }>;
  release(): Promise<void>;
}

export interface AgentHomeBinding {
  readonly resolution: AgentHomeResolution;
  readonly lease: AgentHomeLease;
}

export interface AgentHomeExecutionLease extends AgentHomeLease {
  /**
   * `memory-writer` runs in the canonical home. `memory-reader` runs in its
   * own run directory, `<home>/.byok/runs/<name>`, which is then `cwd`.
   */
  readonly homeAccess: AgentHomeAccessMode;
  /** Fresh tasks are task-keyed until the runtime returns its durable session id. */
  bindSession(sessionRef: string): Promise<void>;
  /**
   * Whether a writer Attempt of the same home was active at any time while
   * this lease was held. Meaningful for a reader lease only.
   */
  writerOverlapped(): boolean;
}

export interface AgentHomeExecutionBinding {
  readonly resolution: AgentHomeResolution;
  readonly lease: AgentHomeExecutionLease;
}

export function validateAgentRef(value: unknown): AgentRef {
  let candidate: AgentRef;
  try {
    candidate = AgentRefSchema.parse(value);
  } catch (error) {
    throw new AgentRefValidationError(
      `AgentRef does not match the protocol contract: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return Object.freeze({ agentId: candidate.agentId, profileRevision: candidate.profileRevision });
}

/** A marker named for removal: its path and the owner it must record, `null` for a corrupt marker. */
export interface AgentHomeLeaseMarkerName {
  readonly markerPath: string;
  readonly ownerId: string | null;
}

/** A named marker that is absent, or records another owner than named; nothing was removed. */
export class AgentHomeLeaseMarkerMismatchError extends AgentHomeError {
  constructor(readonly markerPath: string) {
    super(`No lease marker at ${markerPath} records the named owner; nothing was removed`);
    this.name = 'AgentHomeLeaseMarkerMismatchError';
  }
}

export async function ensureDirectoryNoSymlink(root: string, target: string): Promise<string> {
  return ensureDirectoryNoSymlinkWith(root, target, AgentHomeResolutionError);
}

const LEASE_ERRORS: AgentHomeLeaseErrors = {
  AgentHomeError,
  AgentHomeResolutionError,
  AgentHomeBusyError,
  AgentHomeLeaseHeldError,
  AgentHomeForeignLeaseError,
  AgentHomeLeaseCorruptError,
  validateAgentRef,
};

const EXECUTION_ERRORS: AgentHomeExecutionErrors = {
  AgentHomeError,
  AgentHomeResolutionError,
  AgentHomeBusyError,
  AgentHomeReaderRunMissingError,
};

const PROJECTION_ERRORS: AgentHomeProjectionErrors = {
  AgentHomeError,
  AgentHomeResolutionError,
  AgentHomeCollisionError,
  AgentHomeLeaseHeldError,
  validateAgentRef,
};

const releaseFailureMapper = <T>(error: T, failures: readonly unknown[]): T | Error =>
  withHomeReleaseFailures(error, failures, LEASE_ERRORS);

/**
 * SDK-owned deterministic Agent-home layout. The downstream supplies exactly
 * one absolute branded storage root; there is deliberately no host path
 * resolver and no second workspace authority.
 */
export class AgentHomeLayout {
  private readonly hostStorageRootInput: string;
  private readonly agentIdByCanonicalHome = new Map<string, string>();
  private canonicalRoot?: string;

  constructor(hostStorageRoot: string) {
    assertAbsolutePath(hostStorageRoot, 'agentHome.hostStorageRoot', AgentHomeResolutionError);
    try {
      this.hostStorageRootInput = foldNameAliases(hostStorageRoot);
    } catch (error) {
      if (error instanceof ConfiguredPathLinkError) {
        throw new AgentHomeResolutionError(`agentHome.hostStorageRoot: ${error.message}`);
      }
      throw error;
    }
  }

  /** Configured root, for read-only maintenance discovery; does not materialize a home. */
  hostRootInput(): string { return this.canonicalRoot ?? this.hostStorageRootInput; }

  async resolve(agentRefInput: AgentRef): Promise<AgentHomeResolution> {
    const gate = await this.acquireRootMutationGate();
    // The gate covers only namespace changes. The parent barriers they owe
    // run after its release and before this returns.
    const { resolution, unsynced } = await withRelease(async () => {
      const agentRef = validateAgentRef(agentRefInput);
      const hostStorageRoot = await this.resolveRoot();
      const agents = await createDirectoryNoSymlink(
        hostStorageRoot,
        path.join(hostStorageRoot, AGENT_HOME_DIRECTORY),
        AgentHomeResolutionError,
      );
      const agentsRoot = agents.path;
      const lexicalHome = path.join(agentsRoot, agentRef.agentId);
      const home = await createDirectoryNoSymlink(agentsRoot, lexicalHome, AgentHomeResolutionError);
      const canonicalHome = home.path;
      const priorAgentId = this.agentIdByCanonicalHome.get(canonicalHome);
      if (priorAgentId !== undefined && priorAgentId !== agentRef.agentId) {
        throw new AgentHomeCollisionError(
          `canonical Agent home ${canonicalHome} is already bound to Agent ${priorAgentId}`,
        );
      }
      this.agentIdByCanonicalHome.set(canonicalHome, agentRef.agentId);
      return {
        resolution: Object.freeze({
          agentRef,
          hostStorageRoot,
          agentsRoot,
          homeDir: canonicalHome,
          canonicalHome,
        }),
        unsynced: [...agents.unsynced, ...home.unsynced],
      };
    }, () => gate.release(), releaseFailureMapper);
    await syncDirectoryParents(unsynced);
    return resolution;
  }

  /**
   * Pure canonical-home derivation for read-only callers, such as the
   * pre-admission single-writer count. Creates no directory and takes no gate.
   */
  async canonicalHomePath(agentRefInput: AgentRef): Promise<string> {
    const agentRef = validateAgentRef(agentRefInput);
    const hostStorageRoot = this.canonicalRoot ?? await canonicalPath(this.hostStorageRootInput, AgentHomeResolutionError);
    const agentsRoot = path.join(hostStorageRoot, AGENT_HOME_DIRECTORY);
    await assertRealDirectoryIfPresent(agentsRoot, AgentHomeResolutionError);
    const lexicalHome = path.join(agentsRoot, agentRef.agentId);
    await assertRealDirectoryIfPresent(lexicalHome, AgentHomeResolutionError);
    const canonicalHome = await canonicalPath(lexicalHome, AgentHomeResolutionError);
    if (canonicalHome === agentsRoot || !isWithin(agentsRoot, canonicalHome)) {
      throw new AgentHomeResolutionError(`Agent home resolves outside the Agent home root: ${canonicalHome}`);
    }
    return canonicalHome;
  }

  /** Prove the canonical root is materializable and writable before capability publication. */
  async preflight(): Promise<void> {
    const gate = await this.acquireRootMutationGate();
    await withRelease(
      () => preflightAgentHomeRoot(() => this.resolveRoot(), AGENT_HOME_DIRECTORY, AgentHomeResolutionError),
      () => gate.release(),
      releaseFailureMapper,
    );
  }

  /** Construction-time validation is deliberately non-mutating. */
  preflightSync(): void {
    assertAbsolutePath(this.hostStorageRootInput, 'agentHome.hostStorageRoot', AgentHomeResolutionError);
  }

  private async resolveRoot(): Promise<string> {
    if (this.canonicalRoot !== undefined) return this.canonicalRoot;
    try {
      this.canonicalRoot = await materializeDirectory(this.hostStorageRootInput, AgentHomeResolutionError);
    } catch (error) {
      throw new AgentHomeResolutionError(
        `agentHome.hostStorageRoot is not accessible: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return this.canonicalRoot;
  }

  private async acquireRootMutationGate(): Promise<PathMutationGate> {
    try {
      return await acquirePathMutationGate({
        scope: 'agent-home-root',
        targetPath: path.join(this.hostStorageRootInput, AGENT_HOME_DIRECTORY),
      }, { waitMs: 1_000 });
    } catch (error) {
      if (error instanceof PathMutationGateBusyError) throw agentHomeRootBusy(error, AgentHomeBusyError);
      throw error;
    }
  }
}

export interface AgentHomeLeaseManagerOptions {
  ownerId?: string;
  reclaimsResidue?: () => boolean;
  settleAgentMemoryCommit?: (home: Pick<AgentHomeLease, 'canonicalHome' | 'homeIdentity'>) => Promise<void>;
}

/** `storeDir` must come from `DeviceStore.resolveDir`, so every alias of a store yields one owner. */
export function stableAgentHomeOwnerId(storeDir: string, productId: string): string {
  const identity = `${path.resolve(storeDir)}\0${productId}`;
  return `store-product:${createHash('sha256').update(identity).digest('hex')}`;
}

/**
 * Resolutions passed to `AgentHomeLeaseManager.acquire()` by
 * `AgentHomeExecutionLeaseManager`: their claim is an `execution` holder.
 */
const executionClaims = new WeakSet<AgentHomeResolution>();

/** One-writer lease backed by both a process registry and an exclusive marker. */
export class AgentHomeLeaseManager {
  private static readonly held = new Map<string, HeldBaseLease>();
  private readonly ownerId: string;
  private readonly settleAgentMemoryCommit: AgentHomeLeaseManagerOptions['settleAgentMemoryCommit'];
  private readonly reclaimsResidue: () => boolean;

  constructor(options: AgentHomeLeaseManagerOptions = {}) {
    this.ownerId = options.ownerId ?? `process:${randomUUID()}`;
    this.settleAgentMemoryCommit = options.settleAgentMemoryCommit;
    this.reclaimsResidue = options.reclaimsResidue ?? (() => false);
  }

  private async settleLeftoverCommitCopy(canonicalHome: string, homeIdentity: AgentHomeLease['homeIdentity']): Promise<void> {
    try {
      await this.settleAgentMemoryCommit?.({ canonicalHome, homeIdentity });
    } catch (error) {
      throw new AgentHomeCommitCopyError(`Agent home ${canonicalHome} has a memory commit copy that could not be settled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async acquire(resolution: AgentHomeResolution): Promise<AgentHomeLease> {
    const holder: HeldBaseLease['holder'] = executionClaims.has(resolution) ? 'execution' : 'standalone';
    return acquireBaseLeaseMarker({
      held: AgentHomeLeaseManager.held,
      holder,
      resolution,
      ownerId: this.ownerId,
      internalDirectory: AGENT_HOME_INTERNAL_DIRECTORY,
      replaceableMarker: (lockPath, canonicalHome, agentId) => this.replaceableMarker(lockPath, canonicalHome, agentId),
      linkLeaseMarker: (temp, lockPath, canonicalHome, replaceable) => this.linkLeaseMarker(temp, lockPath, canonicalHome, replaceable),
      settleLeftoverCommitCopy: (canonicalHome, homeIdentity) => this.settleLeftoverCommitCopy(canonicalHome, homeIdentity),
      errors: LEASE_ERRORS,
    });
  }

  /** No AgentRef is minted: this lease owns filesystem mutation, not a product profile. */
  async acquireMaintenance(agentsRoot: string, canonicalHome: string): Promise<{ release(): Promise<void> }> {
    return acquireMaintenanceLeaseMarker({
      held: AgentHomeLeaseManager.held,
      agentsRoot,
      canonicalHome,
      internalDirectory: AGENT_HOME_INTERNAL_DIRECTORY,
      markerRefusal: (prior, markerPath, home, agentId) => this.markerRefusal(prior, markerPath, home, agentId),
      settleLeftoverCommitCopy: (home, homeIdentity) => this.settleLeftoverCommitCopy(home, homeIdentity),
      errors: LEASE_ERRORS,
    });
  }

  private async markerRefusal(prior: StoredLeaseMarker, markerPath: string, canonicalHome: string, agentId: string): Promise<AgentHomeBusyError | undefined> {
    return judgeMarkerRefusal(prior, markerPath, canonicalHome, agentId, this.ownerId, this.reclaimsResidue, LEASE_ERRORS);
  }

  private async replaceableMarker(lockPath: string, canonicalHome: string, agentId: string): Promise<string | undefined> {
    return findReplaceableMarker(lockPath, canonicalHome, agentId, (prior, markerPath, home, id) => this.markerRefusal(prior, markerPath, home, id), LEASE_ERRORS);
  }

  private async linkLeaseMarker(temp: string, lockPath: string, canonicalHome: string, replaceable: string | undefined): Promise<void> {
    return linkLeaseMarkerExclusive(temp, lockPath, canonicalHome, replaceable, this.ownerId, LEASE_ERRORS);
  }
}

/** Counts-only readback of the per-canonical-Agent-home Attempt cap and what one daemon currently holds against it. */
export interface AgentHomeExecutionStatus {
  /** Effective `DaemonConfig.maxConcurrentReaderAttemptsPerAgentHome`. A home always has at most one writer. */
  maxConcurrentReaderAttemptsPerAgentHome: number;
  activeHomes: number;
  activeAttempts: number;
  activeReaderAttempts: number;
}

/** The run directory of one reader Attempt: a direct child of `<home>/.byok/runs/`. */
export function agentHomeReaderRunDirectory(canonicalHome: string, name: string): string {
  if (!isReaderRunName(name)) {
    throw new AgentHomeResolutionError('reader run directory name must be one plain path segment');
  }
  return path.join(canonicalHome, AGENT_HOME_INTERNAL_DIRECTORY, AGENT_HOME_READER_RUNS_DIRECTORY, name);
}

/**
 * Session-scoped execution leases share one process-owned home marker.
 * Counts active Attempts per canonical home without enforcing caps.
 */
export class AgentHomeExecutionLeaseManager {
  private static readonly groups = new Map<string, AgentHomeExecutionGroup>();
  private static readonly queues = new Map<string, Promise<void>>();

  constructor(private readonly manager: AgentHomeLeaseManager) {}

  async acquire(
    resolution: AgentHomeResolution,
    input: {
      readonly taskId: string;
      readonly sessionRef?: string;
      readonly homeAccess?: AgentHomeAccessMode;
      /** Validated run name for a resumed reader session; defaults to `taskId`. */
      readonly readerRunName?: string;
    },
  ): Promise<AgentHomeExecutionLease> {
    return acquireExecutionLeaseInGroup({
      groups: AgentHomeExecutionLeaseManager.groups,
      executionClaims,
      manager: this.manager,
      resolution,
      input,
      readerRunDirectory: agentHomeReaderRunDirectory,
      exclusive: (canonicalHome, operation) => this.exclusive(canonicalHome, operation),
      errors: EXECUTION_ERRORS,
    });
  }

  activeAttemptCount(canonicalHome: string, homeAccess: AgentHomeAccessMode): number {
    let count = 0;
    for (const entry of AgentHomeExecutionLeaseManager.groups.get(canonicalHome)?.leasesByKey.values() ?? []) {
      if (entry.homeAccess === homeAccess) count += 1;
    }
    return count;
  }

  /** How many active reader leases of this home use `cwd` as their run directory. */
  activeReaderRunHolders(canonicalHome: string, cwd: string): number {
    let holders = 0;
    for (const entry of AgentHomeExecutionLeaseManager.groups.get(canonicalHome)?.leasesByKey.values() ?? []) {
      if (entry.homeAccess === 'memory-reader' && entry.cwd === cwd) holders += 1;
    }
    return holders;
  }

  /** Run directories that active reader Attempts of this home use; retention never removes them. */
  activeReaderRunDirectories(canonicalHome: string): ReadonlySet<string> {
    const directories = new Set<string>();
    for (const entry of AgentHomeExecutionLeaseManager.groups.get(canonicalHome)?.leasesByKey.values() ?? []) {
      if (entry.homeAccess === 'memory-reader') directories.add(entry.cwd);
    }
    return directories;
  }

  /** Counts-only readback for daemon/control status, scoped to this manager's own leases. */
  activeAttemptSummary(): { readonly homes: number; readonly attempts: number; readonly readerAttempts: number } {
    let homes = 0;
    let attempts = 0;
    let readerAttempts = 0;
    for (const group of AgentHomeExecutionLeaseManager.groups.values()) {
      if (group.manager !== this.manager) continue;
      homes += 1;
      attempts += group.leasesByKey.size;
      for (const entry of group.leasesByKey.values()) if (entry.homeAccess === 'memory-reader') readerAttempts += 1;
    }
    return { homes, attempts, readerAttempts };
  }

  async mutate<T>(binding: AgentHomeExecutionBinding, operation: () => Promise<T>): Promise<T> {
    return this.exclusive(binding.resolution.canonicalHome, async () => {
      const group = AgentHomeExecutionLeaseManager.groups.get(binding.resolution.canonicalHome);
      if (group === undefined || group.manager !== this.manager
        || ![...group.leasesByKey.values()].some((entry) => entry.leaseId === binding.lease.leaseId)) {
        throw new AgentHomeBusyError('Agent execution lease does not own this home mutation');
      }
      return operation();
    });
  }

  private async exclusive<T>(canonicalHome: string, operation: () => Promise<T>): Promise<T> {
    const prior = AgentHomeExecutionLeaseManager.queues.get(canonicalHome) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    AgentHomeExecutionLeaseManager.queues.set(canonicalHome, tail);
    await prior;
    try {
      return await operation();
    } finally {
      release();
      if (AgentHomeExecutionLeaseManager.queues.get(canonicalHome) === tail) {
        AgentHomeExecutionLeaseManager.queues.delete(canonicalHome);
      }
    }
  }
}

/** Coordinates SDK-owned initialization, optional projection, and the lease. */
export class AgentHomeManager {
  readonly layout: AgentHomeLayout;
  readonly projection?: AgentHomeProjection;
  readonly leaseManager: AgentHomeLeaseManager;
  readonly executionLeaseManager: AgentHomeExecutionLeaseManager;

  constructor(options: {
    hostStorageRoot: string;
    projection?: AgentHomeProjection;
    leaseManager?: AgentHomeLeaseManager;
  }) {
    this.layout = new AgentHomeLayout(options.hostStorageRoot);
    this.projection = options.projection;
    this.leaseManager = options.leaseManager ?? new AgentHomeLeaseManager();
    this.executionLeaseManager = new AgentHomeExecutionLeaseManager(this.leaseManager);
  }

  async prepare(agentRef: AgentRef): Promise<AgentHomeBinding> {
    const binding = await this.acquire(agentRef);
    try { await this.initialize(binding); return binding; }
    catch (error) {
      return releaseAfterFailure(error, () => binding.lease.release(), releaseFailureMapper);
    }
  }

  /** Validate the configured root before capability publication. */
  async preflight(): Promise<void> {
    await this.layout.preflight();
  }

  /** Synchronous construction-time preflight for strict Agent-only admission. */
  preflightSync(): void {
    this.layout.preflightSync();
  }

  /** Maintenance uses the base writer registry and holds its root gate until work settles. */
  async withIdleHomeLease(agentId: string, work: (home: string) => Promise<void>): Promise<boolean> {
    if (path.basename(agentId) !== agentId || agentId === '.' || agentId === '..') throw new AgentHomeResolutionError('invalid maintenance Agent segment');
    const agentsRoot = path.join(this.layout.hostRootInput(), AGENT_HOME_DIRECTORY);
    const home = path.join(agentsRoot, agentId);
    let lease: { release(): Promise<void> };
    try { lease = await this.leaseManager.acquireMaintenance(agentsRoot, home); }
    catch (error) { if (error instanceof AgentHomeBusyError || error instanceof AgentHomeCommitCopyError) return false; throw error; }
    return withRelease(async () => { await work(home); return true; }, () => lease.release(), releaseFailureMapper);
  }

  /** Resolve and lease without applying downstream projection side effects. */
  async acquire(agentRef: AgentRef): Promise<AgentHomeBinding> {
    const resolution = await this.layout.resolve(agentRef);
    const lease = await this.leaseManager.acquire(resolution);
    return Object.freeze({ resolution, lease });
  }

  async acquireExecution(
    agentRef: AgentRef,
    input: {
      readonly taskId: string;
      readonly sessionRef?: string;
      readonly homeAccess?: AgentHomeAccessMode;
      readonly readerRunName?: string;
    },
  ): Promise<AgentHomeExecutionBinding> {
    const resolution = await this.layout.resolve(agentRef);
    const homeAccess = input.homeAccess ?? 'memory-writer';
    const lease = await this.executionLeaseManager.acquire(resolution, {
      taskId: input.taskId,
      ...(input.sessionRef === undefined ? {} : { sessionRef: input.sessionRef }),
      homeAccess,
      ...(input.readerRunName === undefined ? {} : { readerRunName: input.readerRunName }),
    });
    return Object.freeze({ resolution, lease });
  }

  async prepareReaderRun(
    binding: AgentHomeExecutionBinding,
    input: { readonly fresh: boolean },
  ): Promise<void> {
    return prepareReaderRunDirectory(
      binding,
      input,
      (target, op) => this.mutateExecution(target, op),
      (target) => this.assertReusableReaderRun(target),
      EXECUTION_ERRORS,
    );
  }

  private async assertReusableReaderRun(binding: AgentHomeExecutionBinding): Promise<void> {
    return assertReusableReaderRunDirectory(
      binding,
      this.executionLeaseManager.activeReaderRunHolders(binding.resolution.canonicalHome, binding.lease.cwd),
      AgentHomeBusyError,
    );
  }

  /** Initialize only after any requested session exact-match has succeeded. */
  async initialize(binding: AgentHomeBinding): Promise<void> {
    await this.initializeResolved(binding.resolution, binding.lease.cwd);
  }

  async initializeTaskFree(binding: AgentHomeBinding): Promise<void> {
    await initializeAgentHome(binding.resolution, AgentHomeResolutionError);
  }

  async initializeExecution(binding: AgentHomeExecutionBinding): Promise<void> {
    await this.mutateExecution(binding, () =>
      this.initializeResolved(binding.resolution, binding.lease.cwd));
  }

  async readAppliedProjection(binding: AgentHomeBinding): Promise<TerminalAgentHomeProjection | undefined> {
    const state = await readProjectionState(binding.resolution, AGENT_HOME_INTERNAL_DIRECTORY, AGENT_HOME_PROJECTION_STATE_FILE, PROJECTION_ERRORS);
    return state === undefined
      ? undefined
      : { profileRevision: state.agentRef.profileRevision, projectionHash: state.projectionHash };
  }

  async mutateExecution<T>(binding: AgentHomeExecutionBinding, operation: () => Promise<T>): Promise<T> {
    return this.executionLeaseManager.mutate(binding, operation);
  }

  private async initializeResolved(resolution: AgentHomeResolution, cwd: string): Promise<void> {
    await initializeAgentHome(resolution, AgentHomeResolutionError);
    const prepare = this.projection?.prepare;
    if (prepare !== undefined) await prepare({ ...resolution, cwd });
    if (await fs.realpath(resolution.homeDir) !== resolution.canonicalHome) {
      throw new AgentHomeResolutionError('Agent projection changed the canonical home path');
    }
    await initializeAgentHome(resolution, AgentHomeResolutionError);
  }

  supportsTaskFreeProjection(): boolean {
    return this.projection?.apply !== undefined;
  }

  async project(input: AgentHomeProjectionPayload): Promise<AgentHomeProjectionOutcome> {
    return runAgentHomeProjection(
      input,
      (agentRef) => this.acquire(agentRef),
      this.projection,
      AGENT_HOME_INTERNAL_DIRECTORY,
      AGENT_HOME_PROJECTION_STATE_FILE,
      PROJECTION_ERRORS,
    );
  }
}

/**
 * Create the task-free atomic/idempotent opaque desired-state consumer.
 * Exact revision/hash delivery may invoke it again before an idempotent receipt;
 * no task-time fallback is inferred.
 */
export function createAgentHomeProjectionConsumer(apply: AgentHomeProjectionApplyFunction): AgentHomeProjection {
  return Object.freeze({ apply });
}
