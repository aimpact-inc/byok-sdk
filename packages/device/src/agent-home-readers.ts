import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { type TerminalAgentHomeMemoryChange } from '@byok-sdk/wire';
import {
  AGENT_HOME_MEMORY_DIGEST_MAX_BYTES,
  AGENT_HOME_MEMORY_DIGEST_MAX_FILES,
  AGENT_HOME_MEMORY_PATH_MAX_LENGTH,
} from '@byok-sdk/wire/internal';
import { DIGEST_OPEN_FLAGS } from './resident-memory.js';

/**
 * How one Agent Attempt uses its home. The wire carries only
 * `homeAccess: 'memory-reader'`; an absent value is the writer.
 */
export type AgentHomeAccessMode = 'memory-writer' | 'memory-reader';

/** SDK-owned parent of reader run directories, under the home's `.byok/`. */
export const AGENT_HOME_READER_RUNS_DIRECTORY = 'runs';
/** Retention keeps at most this many reader run directories per home. */
export const AGENT_HOME_READER_RUN_MAX_RETAINED = 32;
/** Retention removes an unprotected reader run directory older than this. */
export const AGENT_HOME_READER_RUN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const READER_RUN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * Whether a taskId can name a reader run directory. A taskId is any
 * non-empty wire string, so the SDK accepts only one plain portable path
 * segment (matching byok-rust, including rejecting trailing `.` on Windows).
 */
export function isReaderRunName(taskId: string): boolean {
  return READER_RUN_NAME.test(taskId) && !taskId.endsWith('.');
}

/** Relative path (with `/` separators) -> content fingerprint of one memory file. */
export type AgentHomeMemoryDigest = ReadonlyMap<string, string>;

/**
 * Fingerprints `MEMORY.md` and every entry under `notes/`, bounded by
 * {@link AGENT_HOME_MEMORY_DIGEST_MAX_FILES} entries (directories count) and
 * {@link AGENT_HOME_MEMORY_DIGEST_MAX_BYTES} bytes. It never follows a
 * symbolic link: a link is fingerprinted by its target text. A file is opened
 * without following a link and without blocking, must be a regular file, and
 * is read only up to the remaining byte budget. Returns `undefined` when a
 * bound is exceeded, an entry is not a directory, regular file or link, or a
 * read fails; the caller then reports `unmeasured`.
 */
export async function digestAgentHomeMemory(home: string): Promise<AgentHomeMemoryDigest | undefined> {
  const digest = new Map<string, string>();
  let bytes = 0;
  let entries = 0;
  const visit = async (relative: string): Promise<boolean> => {
    if (relative.length > AGENT_HOME_MEMORY_PATH_MAX_LENGTH) return false;
    if (relative !== 'notes' && ++entries > AGENT_HOME_MEMORY_DIGEST_MAX_FILES) return false;
    const absolute = path.join(home, ...relative.split('/'));
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    if (stat.isDirectory()) {
      const directory = await fs.opendir(absolute);
      try {
        for await (const entry of directory) {
          if (!(await visit(`${relative}/${entry.name}`))) return false;
        }
      } finally {
        await directory.close().catch(() => {});
      }
      return true;
    }
    if (stat.isSymbolicLink()) {
      digest.set(relative, `link:${await fs.readlink(absolute)}`);
      return true;
    }
    if (!stat.isFile()) return false;
    const fingerprint = await fingerprintRegularFile(absolute, AGENT_HOME_MEMORY_DIGEST_MAX_BYTES - bytes);
    if (fingerprint === undefined) return false;
    bytes += fingerprint.bytes;
    digest.set(relative, fingerprint.hash);
    return true;
  };
  try {
    if (!(await visit('MEMORY.md'))) return undefined;
    if (!(await visit('notes'))) return undefined;
  } catch {
    return undefined;
  }
  return digest;
}

const DIGEST_READ_CHUNK_BYTES = 64 * 1024;

/**
 * Hashes one regular file through a handle opened without following a link,
 * so a path swapped after `lstat` cannot point the read at a device or FIFO.
 * Returns `undefined` when the handle is not a regular file or the file is
 * larger than `budget` bytes.
 */
async function fingerprintRegularFile(
  absolute: string,
  budget: number,
): Promise<{ readonly hash: string; readonly bytes: number } | undefined> {
  const handle = await fs.open(absolute, DIGEST_OPEN_FLAGS);
  try {
    if (!(await handle.stat()).isFile()) return undefined;
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(DIGEST_READ_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, budget - total + 1), null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > budget) return undefined;
      hash.update(chunk.subarray(0, bytesRead));
    }
    return { hash: `sha256:${hash.digest('hex')}`, bytes: total };
  } finally {
    await handle.close();
  }
}

/**
 * Compares the reader's start and terminal digests. `writerOverlapped` is
 * true when a writer Attempt of the same home was active at any time
 * during the reader.
 */
export function compareAgentHomeMemory(
  before: AgentHomeMemoryDigest | undefined,
  after: AgentHomeMemoryDigest | undefined,
  writerOverlapped: boolean,
): TerminalAgentHomeMemoryChange {
  if (before === undefined || after === undefined) return { outcome: 'unmeasured' };
  const changed = new Set<string>();
  for (const [relative, fingerprint] of before) {
    if (after.get(relative) !== fingerprint) changed.add(relative);
  }
  for (const relative of after.keys()) {
    if (!before.has(relative)) changed.add(relative);
  }
  if (changed.size === 0) return { outcome: 'unchanged' };
  // Each digest holds at most AGENT_HOME_MEMORY_DIGEST_MAX_FILES entries, so
  // the union fits the wire bound of twice that number.
  const paths = [...changed].sort();
  return writerOverlapped ? { outcome: 'unattributed', paths } : { outcome: 'reader-attributed', paths };
}
