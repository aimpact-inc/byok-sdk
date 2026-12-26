import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  AgentHomeBusyError,
  AgentHomeError,
  AgentHomeExecutionBinding,
  AgentHomeExecutionLease,
  AgentHomeLease,
  AgentHomeLeaseManager,
  AgentHomeReaderRunMissingError,
  AgentHomeResolution,
  AgentHomeResolutionError,
} from './agent-home.js';
import { ensureDirectoryNoSymlinkWith } from './agent-home-fs.js';
import type { AgentHomeAccessMode } from './agent-home-readers.js';

export interface AgentHomeExecutionEntry {
  readonly leaseId: string;
  readonly homeAccess: AgentHomeAccessMode;
  readonly cwd: string;
  writerOverlapped: boolean;
}

export interface AgentHomeExecutionGroup {
  readonly manager: AgentHomeLeaseManager;
  readonly baseLease: AgentHomeLease;
  readonly agentId: string;
  readonly leasesByKey: Map<string, AgentHomeExecutionEntry>;
}

export interface AgentHomeExecutionErrors {
  readonly AgentHomeError: new (message: string) => AgentHomeError;
  readonly AgentHomeResolutionError: new (message: string) => AgentHomeResolutionError;
  readonly AgentHomeBusyError: new (message: string) => AgentHomeBusyError;
  readonly AgentHomeReaderRunMissingError: new (message: string) => AgentHomeReaderRunMissingError;
}

export function executionKey(
  input: { readonly taskId: string; readonly sessionRef?: string },
  ResolutionError: AgentHomeExecutionErrors['AgentHomeResolutionError'],
): string {
  const value = input.sessionRef === undefined ? input.taskId : input.sessionRef;
  const label = input.sessionRef === undefined ? 'taskId' : 'sessionRef';
  if (typeof value !== 'string' || value.length === 0 || /[\u0000\r\n]/u.test(value)) {
    throw new ResolutionError(`Agent execution ${label} must be a non-empty single-line string`);
  }
  return `${input.sessionRef === undefined ? 'task' : 'session'}\0${value}`;
}

export interface AcquireExecutionLeaseInput {
  readonly groups: Map<string, AgentHomeExecutionGroup>;
  readonly executionClaims: WeakSet<AgentHomeResolution>;
  readonly manager: AgentHomeLeaseManager;
  readonly resolution: AgentHomeResolution;
  readonly input: {
    readonly taskId: string;
    readonly sessionRef?: string;
    readonly homeAccess?: AgentHomeAccessMode;
    readonly readerRunName?: string;
  };
  readonly readerRunDirectory: (canonicalHome: string, name: string) => string;
  readonly exclusive: <T>(canonicalHome: string, operation: () => Promise<T>) => Promise<T>;
  readonly errors: AgentHomeExecutionErrors;
}

export async function acquireExecutionLeaseInGroup(args: AcquireExecutionLeaseInput): Promise<AgentHomeExecutionLease> {
  const { groups, executionClaims, manager, resolution, input, readerRunDirectory, exclusive, errors } = args;
  const initialKey = executionKey(input, errors.AgentHomeResolutionError);
  const homeAccess = input.homeAccess ?? 'memory-writer';
  if (input.readerRunName !== undefined) {
    if (homeAccess !== 'memory-reader') {
      throw new errors.AgentHomeResolutionError('readerRunName is only valid for a memory-reader execution');
    }
    if (input.sessionRef === undefined && input.readerRunName !== input.taskId) {
      throw new errors.AgentHomeResolutionError('a fresh reader execution must derive its run directory from taskId');
    }
  }
  const cwd = homeAccess === 'memory-writer'
    ? resolution.canonicalHome
    : readerRunDirectory(resolution.canonicalHome, input.readerRunName ?? input.taskId);
  return exclusive(resolution.canonicalHome, async () => {
    let group = groups.get(resolution.canonicalHome);
    if (group === undefined) {
      // Set, read and cleared in one synchronous step: `acquire()` reads the
      // mark before its first await, and the finally clears it even if an
      // overridden `acquire()` throws synchronously.
      executionClaims.add(resolution);
      let claiming: Promise<AgentHomeLease>;
      try {
        claiming = manager.acquire(resolution);
      } finally {
        executionClaims.delete(resolution);
      }
      const baseLease = await claiming;
      group = {
        manager,
        baseLease,
        agentId: resolution.agentRef.agentId,
        leasesByKey: new Map(),
      };
      groups.set(resolution.canonicalHome, group);
    } else if (group.manager !== manager || group.agentId !== resolution.agentRef.agentId) {
      throw new errors.AgentHomeBusyError(`Agent home ${resolution.canonicalHome} is active under another execution owner`);
    }
    if (group.leasesByKey.has(initialKey)) {
      throw new errors.AgentHomeBusyError(`Agent session already has an active execution lease in ${resolution.canonicalHome}`);
    }

    const leaseId = randomUUID();
    const others = [...group.leasesByKey.values()];
    if (homeAccess === 'memory-writer') {
      for (const other of others) if (other.homeAccess === 'memory-reader') other.writerOverlapped = true;
    }
    const entry: AgentHomeExecutionEntry = {
      leaseId,
      homeAccess,
      cwd,
      writerOverlapped: homeAccess === 'memory-reader' && others.some((other) => other.homeAccess === 'memory-writer'),
    };
    group.leasesByKey.set(initialKey, entry);
    let currentKey = initialKey;
    let sessionBound = input.sessionRef !== undefined;
    let released = false;
    return Object.freeze({
      leaseId,
      agentRef: resolution.agentRef,
      canonicalHome: resolution.canonicalHome,
      cwd,
      homeAccess,
      homeIdentity: group.baseLease.homeIdentity,
      writerOverlapped: (): boolean => entry.writerOverlapped,
      bindSession: async (sessionRef: string): Promise<void> => {
        const nextKey = executionKey({ taskId: input.taskId, sessionRef }, errors.AgentHomeResolutionError);
        await exclusive(resolution.canonicalHome, async () => {
          if (released) throw new errors.AgentHomeBusyError(`Agent execution lease ${leaseId} is already released`);
          const currentGroup = groups.get(resolution.canonicalHome);
          if (currentGroup !== group || currentGroup.leasesByKey.get(currentKey) !== entry) {
            throw new errors.AgentHomeBusyError(`Agent execution lease ${leaseId} is no longer owned by this process`);
          }
          if (nextKey === currentKey) return;
          if (sessionBound) {
            throw new errors.AgentHomeBusyError(
              `Agent session execution lease ${leaseId} cannot rebind to a different runtime session`,
            );
          }
          if (currentGroup.leasesByKey.has(nextKey)) {
            throw new errors.AgentHomeBusyError(`Agent session already has an active execution lease in ${resolution.canonicalHome}`);
          }
          currentGroup.leasesByKey.set(nextKey, entry);
          currentGroup.leasesByKey.delete(currentKey);
          currentKey = nextKey;
          sessionBound = true;
        });
      },
      release: async (): Promise<void> => {
        await exclusive(resolution.canonicalHome, async () => {
          if (released) return;
          const currentGroup = groups.get(resolution.canonicalHome);
          if (currentGroup !== group || currentGroup.leasesByKey.get(currentKey) !== entry) {
            released = true;
            throw new errors.AgentHomeBusyError(`Agent execution lease ${leaseId} is no longer owned by this process`);
          }
          currentGroup.leasesByKey.delete(currentKey);
          released = true;
          if (currentGroup.leasesByKey.size === 0) {
            // The group stays until its base lease release settles, so
            // `activeHomes` counts the home while it is released (#2349).
            try {
              await currentGroup.baseLease.release();
            } finally {
              groups.delete(resolution.canonicalHome);
            }
          }
        });
      },
    });
  });
}

export async function prepareReaderRunDirectory(
  binding: AgentHomeExecutionBinding,
  input: { readonly fresh: boolean },
  mutateExecution: <T>(binding: AgentHomeExecutionBinding, operation: () => Promise<T>) => Promise<T>,
  assertReusableReaderRun: (binding: AgentHomeExecutionBinding) => Promise<void>,
  errors: AgentHomeExecutionErrors,
): Promise<void> {
  const { resolution, lease } = binding;
  if (lease.homeAccess !== 'memory-reader') throw new errors.AgentHomeError('only a reader execution lease has a run directory');
  return mutateExecution(binding, async () => {
    if (!input.fresh) {
      const stat = await fs.lstat(lease.cwd).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
        throw error;
      });
      if (stat === undefined) throw new errors.AgentHomeReaderRunMissingError('the reader run directory of this session no longer exists');
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new errors.AgentHomeResolutionError('the reader run directory is not a real directory');
      }
      if (await fs.realpath(lease.cwd) !== lease.cwd) {
        throw new errors.AgentHomeResolutionError('the reader run directory resolves through a symlink');
      }
      return;
    }
    await ensureDirectoryNoSymlinkWith(resolution.canonicalHome, path.dirname(lease.cwd), errors.AgentHomeResolutionError);
    const created = await fs.mkdir(lease.cwd, { mode: 0o700 }).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') return false;
      throw error;
    });
    if (!created) await assertReusableReaderRun(binding);
    if (await fs.realpath(lease.cwd) !== lease.cwd) {
      throw new errors.AgentHomeResolutionError('the reader run directory changed through a symlink while it was created');
    }
    return;
  });
}

/** A fresh reader may reuse only a real, empty run directory that no other active reader holds. */
export async function assertReusableReaderRunDirectory(
  binding: AgentHomeExecutionBinding,
  activeHolders: number,
  BusyError: AgentHomeExecutionErrors['AgentHomeBusyError'],
): Promise<void> {
  const { lease } = binding;
  const stat = await fs.lstat(lease.cwd);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(lease.cwd) !== lease.cwd) {
    throw new BusyError('the reader run directory of this task exists and is not a real directory');
  }
  if (activeHolders > 1) {
    throw new BusyError('another active reader holds the run directory of this task');
  }
  if ((await fs.readdir(lease.cwd)).length > 0) {
    throw new BusyError('the reader run directory of this task exists and is not empty');
  }
}
