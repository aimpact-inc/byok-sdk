import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  type AgentHomeProjectionOutcome,
  type AgentHomeProjectionPayload,
  AgentHomeProjectionPayloadSchema,
  type AgentRef,
} from '@byok-sdk/wire';
import { AgentHomeProjectionHostRevisionSchema } from '@byok-sdk/wire/internal';
import type {
  AgentHomeBinding,
  AgentHomeCollisionError,
  AgentHomeError,
  AgentHomeLeaseBlock,
  AgentHomeLeaseHeldError,
  AgentHomeProjection,
  AgentHomeResolution,
  AgentHomeResolutionError,
} from './agent-home.js';
import { initializeAgentHome } from './agent-home-fs.js';
import { withHomeReleaseFailures } from './agent-home-lease-markers.js';
import { atomicWriteFile } from '@byok-sdk/platform/internal';
import { withRelease } from '@byok-sdk/platform/internal';

export interface StoredAgentHomeProjectionState {
  readonly version: 1;
  readonly agentRef: AgentRef;
  readonly requestId: string;
  readonly projectionHash: string;
  /** Written only when the applied payload carried it; absent means 0. */
  readonly hostRevision?: number;
}

export type ProjectionOrderKey = Pick<StoredAgentHomeProjectionState, 'agentRef' | 'requestId' | 'projectionHash' | 'hostRevision'>;

export interface AgentHomeProjectionErrors {
  readonly AgentHomeError: new (message: string) => AgentHomeError;
  readonly AgentHomeResolutionError: new (message: string) => AgentHomeResolutionError;
  readonly AgentHomeCollisionError: new (message: string) => AgentHomeCollisionError;
  readonly AgentHomeLeaseHeldError: new (message: string, blockedBy: AgentHomeLeaseBlock, markerPath: string) => AgentHomeLeaseHeldError;
  readonly validateAgentRef: (value: unknown) => AgentRef;
}

function projectionStatePath(resolution: AgentHomeResolution, internalDirectory: string, stateFile: string): string {
  return path.join(resolution.canonicalHome, internalDirectory, stateFile);
}

export async function readProjectionState(
  resolution: AgentHomeResolution,
  internalDirectory: string,
  stateFile: string,
  errors: AgentHomeProjectionErrors,
): Promise<StoredAgentHomeProjectionState | undefined> {
  const filePath = projectionStatePath(resolution, internalDirectory, stateFile);
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new errors.AgentHomeResolutionError(`Agent projection state is not a regular file: ${filePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    throw new errors.AgentHomeResolutionError(
      `Agent projection state is corrupt: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { version?: unknown }).version !== 1 ||
    typeof (parsed as { requestId?: unknown }).requestId !== 'string' ||
    typeof (parsed as { projectionHash?: unknown }).projectionHash !== 'string'
  ) {
    throw new errors.AgentHomeResolutionError('Agent projection state has an invalid shape');
  }
  const candidate = parsed as Omit<StoredAgentHomeProjectionState, 'agentRef' | 'hostRevision'> & {
    agentRef?: unknown;
    hostRevision?: unknown;
  };
  if (candidate.hostRevision !== undefined && !AgentHomeProjectionHostRevisionSchema.safeParse(candidate.hostRevision).success) {
    throw new errors.AgentHomeResolutionError('Agent projection state has an invalid shape');
  }
  const agentRef = errors.validateAgentRef(candidate.agentRef);
  if (agentRef.agentId !== resolution.agentRef.agentId) {
    throw new errors.AgentHomeCollisionError('Agent projection state belongs to a different Agent home');
  }
  return Object.freeze({
    version: 1,
    agentRef,
    requestId: candidate.requestId,
    projectionHash: candidate.projectionHash,
    ...(candidate.hostRevision === undefined ? {} : { hostRevision: candidate.hostRevision as number }),
  });
}

async function writeProjectionState(
  resolution: AgentHomeResolution,
  payload: ProjectionOrderKey,
  internalDirectory: string,
  stateFile: string,
  ResolutionError: AgentHomeProjectionErrors['AgentHomeResolutionError'],
): Promise<void> {
  const filePath = projectionStatePath(resolution, internalDirectory, stateFile);
  const existing = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing !== undefined && (!existing.isFile() || existing.isSymbolicLink())) {
    throw new ResolutionError(`Agent projection state is not a regular file: ${filePath}`);
  }
  const state: StoredAgentHomeProjectionState = {
    version: 1,
    agentRef: payload.agentRef,
    requestId: payload.requestId,
    projectionHash: payload.projectionHash,
    ...(payload.hostRevision === undefined ? {} : { hostRevision: payload.hostRevision }),
  };
  await atomicWriteFile(filePath, `${JSON.stringify(state)}\n`, { mode: 0o600, fsync: true });
}

/**
 * One portable file name at the home root, with the same segment rules as an
 * Agent id. A temp file name of atomicWriteFile is refused too, because
 * removeDeadTempFiles can remove a file with such a name.
 */
function isHomeFileName(name: unknown, sdkHomeEntries: ReadonlySet<string>): name is string {
  return typeof name === 'string' && /^[^\u0000-\u001f\u007f\\/:<>"|?*]+$/u.test(name) && !/[. ]$/u.test(name)
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu.test(name) && !/\.\d+-\d+\.tmp$/iu.test(name)
    && !sdkHomeEntries.has(name.toLowerCase());
}

/** Signal 0 only checks the process. EPERM still means that it exists. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/**
 * Remove the `<name>.<pid>-<n>.tmp` files that atomicWriteFile left for
 * `name` when its process ended before the rename.
 */
async function removeDeadTempFiles(canonicalHome: string, name: string): Promise<void> {
  for (const entry of await fs.readdir(canonicalHome)) {
    const pid = entry.startsWith(`${name}.`) ? /^(\d+)-\d+\.tmp$/u.exec(entry.slice(name.length + 1))?.[1] : undefined;
    if (pid === undefined || processAlive(Number(pid))) continue;
    const file = path.join(canonicalHome, entry);
    if ((await fs.lstat(file).catch(() => undefined))?.isFile()) await fs.unlink(file).catch(() => {});
  }
}

/**
 * The `writeHomeFile` of one projection hook call. `close()` refuses new
 * calls and waits for the started ones, so that no write lands after the
 * projection record or outside the writer lease.
 */
function homeFileWriter(
  canonicalHome: string,
  sdkHomeEntries: ReadonlySet<string>,
  HomeError: AgentHomeProjectionErrors['AgentHomeError'],
) {
  const writes: Promise<void>[] = [];
  let open = true;
  return {
    write(name: string, body: string | Uint8Array): Promise<void> {
      let write: Promise<void>;
      if (!open) write = Promise.reject(new HomeError('writeHomeFile is valid only while the projection hook runs'));
      else if (!isHomeFileName(name, sdkHomeEntries)) write = Promise.reject(new HomeError(`invalid Agent home file name: ${JSON.stringify(name)}`));
      else writes.push(write = removeDeadTempFiles(canonicalHome, name).catch(() => {})
        .then(() => atomicWriteFile(path.join(canonicalHome, name), body, { mode: 0o600, fsync: true })));
      write.catch(() => {});
      return write;
    },
    async close(): Promise<void> {
      open = false;
      for (const result of await Promise.allSettled(writes)) if (result.status === 'rejected') throw result.reason;
    },
  };
}

/** Orders projections by `(profileRevision, hostRevision)`; an absent `hostRevision` is 0. */
function compareProjectionOrder(left: ProjectionOrderKey, right: ProjectionOrderKey): -1 | 0 | 1 {
  const leftRevision = BigInt(left.agentRef.profileRevision);
  const rightRevision = BigInt(right.agentRef.profileRevision);
  if (leftRevision !== rightRevision) return leftRevision < rightRevision ? -1 : 1;
  const leftHost = left.hostRevision ?? 0;
  const rightHost = right.hostRevision ?? 0;
  return leftHost < rightHost ? -1 : leftHost > rightHost ? 1 : 0;
}

export async function runAgentHomeProjection(
  input: AgentHomeProjectionPayload,
  acquire: (agentRef: AgentRef) => Promise<AgentHomeBinding>,
  projection: AgentHomeProjection | undefined,
  internalDirectory: string,
  stateFile: string,
  errors: AgentHomeProjectionErrors,
): Promise<AgentHomeProjectionOutcome> {
  const sdkHomeEntries = new Set([internalDirectory, 'memory.md', 'notes']);
  const payload = AgentHomeProjectionPayloadSchema.parse(input);
  const binding = await acquire(payload.agentRef);
  return withRelease(async () => {
    const { resolution, lease } = binding;
    await initializeAgentHome(resolution, errors.AgentHomeResolutionError);
    const applyProjection = async (): Promise<void> => {
      const apply = projection?.apply;
      if (apply === undefined) {
        throw new errors.AgentHomeError('task-free Agent-home projection is not configured');
      }
      const writer = homeFileWriter(resolution.canonicalHome, sdkHomeEntries, errors.AgentHomeError);
      try {
        await apply({
          ...resolution,
          cwd: lease.cwd,
          requestId: payload.requestId,
          projectionHash: payload.projectionHash,
          projection: payload.projection,
          writeHomeFile: writer.write,
        });
      } catch (error) {
        // Report the hook's own failure, after its started writes settle.
        await writer.close().catch(() => {});
        throw error;
      }
      await writer.close();
      if (await fs.realpath(resolution.homeDir) !== resolution.canonicalHome) {
        throw new errors.AgentHomeResolutionError('Agent projection changed the canonical home path');
      }
      await initializeAgentHome(resolution, errors.AgentHomeResolutionError);
    };
    const current = await readProjectionState(resolution, internalDirectory, stateFile, errors);
    if (current !== undefined) {
      const order = compareProjectionOrder(payload, current);
      if (order <= 0) {
        const outcome = order < 0 ? 'stale'
          : payload.projectionHash !== current.projectionHash ? 'conflict' : 'idempotent';
        if (outcome === 'idempotent') await applyProjection();
        // A readable rename may have survived a failed fsync. Re-establish
        // the ordering barrier before acknowledging any decision based on
        // it, preserving the original request identity rather than replay's.
        await writeProjectionState(resolution, current, internalDirectory, stateFile, errors.AgentHomeResolutionError);
        return outcome;
      }
    }

    await applyProjection();
    await writeProjectionState(resolution, payload, internalDirectory, stateFile, errors.AgentHomeResolutionError);
    return 'applied';
  // Release failure is ack-critical: do not acknowledge while ownership is uncertain.
  }, () => binding.lease.release(), (err, failures) => withHomeReleaseFailures(err, failures, errors));
}
