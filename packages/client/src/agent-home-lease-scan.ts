import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  AGENT_HOME_DIRECTORY,
  AGENT_HOME_INTERNAL_DIRECTORY,
  AgentHomeBusyError,
  AgentHomeLeaseCorruptError,
  AgentHomeLeaseHeldError,
  AgentHomeLeaseMarkerMismatchError,
  AgentHomeResolutionError,
  validateAgentRef,
  type AgentHomeLeaseMarkerName,
} from './agent-home.js';
import { assertRealDirectoryIfPresent, canonicalPath } from './agent-home-fs.js';
import {
  agentHomeRootBusy,
  LEASE_TEMP,
  LEASE_TEMP_MAX_BYTES,
  leaseHeld,
  leaseTempWriter,
  parseLeaseMarker,
  type StoredLeaseMarker,
} from './agent-home-lease-markers.js';
import {
  judgeAgentHomeLeaseWriter,
  type AgentHomeLeaseWriter,
  type AgentHomeLeaseWriterBlock,
} from './agent-home-writer.js';
import {
  acquirePathMutationGate,
  PathMutationGateBusyError,
  type PathMutationGate,
} from './util/path-mutation-gate.js';

/** How many Agent homes a `doctor` scan reads; the rest is reported as truncated. A release reads every home. */
const LEASE_SCAN_LIMIT = 10_000;

/** A lease marker judged for one owner (#2333): its writer is proved gone, why it is not, or the marker cannot be read. */
export type AgentHomeLeaseMarkerState = 'reclaimable' | AgentHomeLeaseWriterBlock | 'corrupt';

/** One lease marker under `<hostStorageRoot>/agents`. Local only: it names paths. */
export interface AgentHomeLeaseMarker {
  readonly markerPath: string;
  /** `null` when the marker is corrupt, so no owner can be read from it. */
  readonly ownerId: string | null;
  readonly own: boolean;
  readonly state: AgentHomeLeaseMarkerState;
  /** The recorded writer's pid, when the marker names one. */
  readonly writerPid?: number;
}

export interface AgentHomeLeaseScan {
  readonly markers: readonly AgentHomeLeaseMarker[];
  readonly truncated: boolean;
}

export interface AgentHomeLeaseRelease {
  /** This owner's markers removed because their writer is proved gone. */
  readonly released: number;
  readonly namedRemoved: boolean;
  readonly removedTemps: number;
  /** The markers left in place. Local only: they name paths. */
  readonly kept: readonly AgentHomeLeaseMarker[];
}

interface ReadMarker {
  readonly marker: AgentHomeLeaseMarker;
  readonly writer?: AgentHomeLeaseWriter | null;
  /** The bytes judged: a removal goes ahead only while the file still holds them. */
  readonly contents: string;
}

async function readLeaseMarker(markerPath: string, homeName: string, ownerId: string): Promise<ReadMarker | undefined> {
  const stat = await fs.lstat(markerPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (stat === undefined) return undefined;
  const corrupt = (contents: string): ReadMarker => ({ marker: { markerPath, ownerId: null, own: false, state: 'corrupt' }, contents });
  if (!stat.isFile() || stat.size > LEASE_TEMP_MAX_BYTES) return corrupt('');
  const contents = await fs.readFile(markerPath, 'utf8');
  let prior: StoredLeaseMarker;
  try {
    prior = parseLeaseMarker(contents, markerPath, { AgentHomeLeaseCorruptError, validateAgentRef });
  } catch (error) {
    if (error instanceof AgentHomeLeaseCorruptError) return corrupt(contents);
    throw error;
  }
  const home = path.dirname(path.dirname(markerPath));
  if (prior.canonicalHome !== home || prior.agentRef.agentId !== homeName) return corrupt(contents);
  const verdict = await judgeAgentHomeLeaseWriter(prior.writer);
  return {
    marker: {
      markerPath,
      ownerId: prior.ownerId,
      own: prior.ownerId === ownerId,
      state: verdict.gone ? 'reclaimable' : verdict.blockedBy,
      ...(prior.writer ? { writerPid: prior.writer.pid } : {}),
    },
    writer: prior.writer,
    contents,
  };
}

/** Every `<agents>/<name>/.byok` that is a real directory, of at most `limit` homes. */
async function leaseDirectories(hostStorageRoot: string, limit = Infinity): Promise<{ agentsRoot: string; dirs: Array<{ name: string; internal: string }>; truncated: boolean }> {
  // Canonical, as the homes a marker records are.
  const agentsRoot = path.join(await canonicalPath(path.resolve(hostStorageRoot), AgentHomeResolutionError), AGENT_HOME_DIRECTORY);
  await assertRealDirectoryIfPresent(agentsRoot, AgentHomeResolutionError);
  const names = await fs.readdir(agentsRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  const dirs: Array<{ name: string; internal: string }> = [];
  for (const name of names.sort().slice(0, limit)) {
    const internal = path.join(agentsRoot, name, AGENT_HOME_INTERNAL_DIRECTORY);
    const stat = await fs.lstat(internal).catch(() => undefined);
    if (stat?.isDirectory()) dirs.push({ name, internal });
  }
  return { agentsRoot, dirs, truncated: names.length > limit };
}

/** Read-only: every lease marker under `hostStorageRoot`, judged for `ownerId` (#2333). */
export async function scanAgentHomeLeaseMarkers(hostStorageRoot: string, ownerId: string): Promise<AgentHomeLeaseScan> {
  const { dirs, truncated } = await leaseDirectories(hostStorageRoot, LEASE_SCAN_LIMIT);
  const markers: AgentHomeLeaseMarker[] = [];
  for (const { name, internal } of dirs) {
    const read = await readLeaseMarker(path.join(internal, 'agent-home.lease'), name, ownerId);
    if (read !== undefined) markers.push(read.marker);
  }
  return { markers, truncated };
}

/**
 * Remove `ownerId`'s lease markers whose writer is proved gone, the `named`
 * marker, and lease temp files no writer can still use (#2333). Everything is
 * judged before anything is removed, so a refusal removes nothing.
 */
export async function releaseAgentHomeLeaseMarkers(
  hostStorageRoot: string, ownerId: string, named?: AgentHomeLeaseMarkerName,
): Promise<AgentHomeLeaseRelease> {
  // Every home, unlike the doctor scan: a marker left unread would stay unreported.
  const { agentsRoot, dirs } = await leaseDirectories(hostStorageRoot);
  const read: ReadMarker[] = [];
  for (const { name, internal } of dirs) {
    const marker = await readLeaseMarker(path.join(internal, 'agent-home.lease'), name, ownerId);
    if (marker !== undefined) read.push(marker);
  }
  const namedPath = named === undefined ? undefined : path.resolve(named.markerPath);
  if (named !== undefined) {
    const target = read.find(({ marker }) => marker.markerPath === namedPath);
    if (target === undefined || target.marker.ownerId !== named.ownerId) throw new AgentHomeLeaseMarkerMismatchError(named.markerPath);
  }
  // Refuse before anything is removed: a writer proved alive is never overridden.
  for (const { marker, writer } of read) {
    if (marker.state === 'writer-running' && (marker.own || marker.markerPath === namedPath)) {
      throw leaseHeld(path.dirname(path.dirname(marker.markerPath)), marker.markerPath, 'writer-running', AgentHomeLeaseHeldError, writer);
    }
  }
  const remove = read.filter(({ marker }) => marker.markerPath === namedPath
    || (marker.own && marker.state === 'reclaimable'));
  let released = 0;
  let namedRemoved = false;
  const removed = new Set<string>();
  if (remove.length > 0) {
    let gate: PathMutationGate | undefined;
    try {
      gate = await acquirePathMutationGate({ scope: 'agent-home-root', targetPath: agentsRoot }, { waitMs: 1_000 });
      for (const { marker, contents } of remove) {
        const now = await fs.readFile(marker.markerPath, 'utf8').catch(() => undefined);
        if (now !== contents) continue;
        await fs.rm(marker.markerPath);
        removed.add(marker.markerPath);
        if (marker.markerPath === namedPath) namedRemoved = true;
        else released += 1;
      }
    } catch (error) {
      if (error instanceof PathMutationGateBusyError) throw agentHomeRootBusy(error, AgentHomeBusyError);
      throw error;
    } finally {
      await gate?.release();
    }
  }
  let removedTemps = 0;
  for (const { internal } of dirs) {
    for (const entry of await fs.readdir(internal)) {
      if (!LEASE_TEMP.test(entry)) continue;
      const file = path.join(internal, entry);
      const writer = await leaseTempWriter(file);
      if (writer === undefined || !(await judgeAgentHomeLeaseWriter(writer)).gone) continue;
      if (await fs.unlink(file).then(() => true, () => false)) removedTemps += 1;
    }
  }
  return { released, namedRemoved, removedTemps, kept: read.map(({ marker }) => marker).filter((marker) => !removed.has(marker.markerPath)) };
}
