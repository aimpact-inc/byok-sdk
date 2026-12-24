import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, existsSync, promises as fs, type BigIntStats } from 'node:fs';
import path from 'node:path';

import { AGENT_MEMORY_MAX_FILE_BYTES, AGENT_MEMORY_MAX_SNAPSHOT_ENTRIES, AGENT_MEMORY_MAX_SNAPSHOT_BYTES as PROTOCOL_MEMORY_MAX_SNAPSHOT_BYTES, AGENT_MEMORY_MAX_SNAPSHOT_FILES as PROTOCOL_MEMORY_MAX_SNAPSHOT_FILES, RESIDENT_MEMORY_MAX_BYTES } from '@byok-sdk/protocol/constants';
import { AGENT_HOME_INTERNAL_DIRECTORY, type AgentHomeLease, type AgentRef } from '../agent-home.js';
import type { AgentMemoryFileObservation, AgentMemoryFilesystem, AgentMemoryFilesystemFileState, AgentMemoryRestoreCleanup, AgentMemoryRestoreRecord, AgentMemoryWalk, AgentMemoryWalkEntry } from './agent-memory-filesystem.js';
import { AgentMemoryError, AgentMemoryValidationError, validateAgentMemoryPath, type AgentMemoryFile, type AgentMemorySnapshot } from '@byok-sdk/protocol/agent-memory';

export const AGENT_MEMORY_AUDIT_FILENAME = 'agent-memory-audit-v1.jsonl';
export const AGENT_MEMORY_MAX_SNAPSHOT_BYTES = PROTOCOL_MEMORY_MAX_SNAPSHOT_BYTES;
export const AGENT_MEMORY_MAX_SNAPSHOT_FILES = PROTOCOL_MEMORY_MAX_SNAPSHOT_FILES;
/** One atomically replaced internal state file must fit the cross-platform helper contract. */
export const AGENT_MEMORY_MAX_LOCAL_LOG_BYTES = AGENT_MEMORY_MAX_SNAPSHOT_BYTES;

const REVISION = /^sha256:[a-f0-9]{64}$/u;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
// Windows maps a device name, with or without an extension, and a name that
// ends in a dot to another name. Every platform refuses them.
const WINDOWS_ALIAS = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|\.$/iu;
const SECRET_LIKE = /(?:^|[-_.])(secret|token|credential|password|passwd|api[-_]?key|private[-_]?key|cookie)(?:$|[-_.])/iu;
const encoder = new TextEncoder();

/**
 * A complete snapshot cannot fit the bounded export contract. No partial result
 * is returned. `limit` names the bound: the snapshot file count, its total
 * UTF-8 bytes, the directory entries a walk reads, or a start record's manifest.
 */
export class AgentMemorySnapshotLimitError extends AgentMemoryValidationError {
  constructor(readonly limit: 'files' | 'bytes' | 'entries' | 'manifest', message: string) { super(message); this.name = 'AgentMemorySnapshotLimitError'; }
}
/**
 * Filesystem I/O failure: an open, read, write, fsync, rename or unlink did not
 * complete, or a file changed under a read. A retry may succeed, and a failure
 * after a rename says nothing about whether that rename became durable.
 */
export class AgentMemoryIoError extends AgentMemoryError {
  constructor(message: string) { super(message); this.name = 'AgentMemoryIoError'; }
}
export class AgentMemoryRevisionConflictError extends AgentMemoryError {
  constructor(readonly expectedRevision: string, readonly actualRevision: string) {
    super(`Agent memory revision conflict: expected ${expectedRevision}, current ${actualRevision}`);
    this.name = 'AgentMemoryRevisionConflictError';
  }
}

/**
 * The exact leased Agent home the memory primitives act on, and nothing else.
 * A task context is one (it carries these fields); a task-free caller builds one
 * from its own home lease with {@link agentMemoryHomeBinding}.
 */
export interface AgentMemoryHomeBinding {
  readonly canonicalHome: string;
  readonly homeIdentity: AgentHomeLease['homeIdentity'];
  /** Optional external root handle; omission selects the native Linux backend. */
  readonly filesystem?: AgentMemoryFilesystem;
}

export interface AgentMemoryTaskContext {
  readonly taskId: string;
  readonly tenantId: string;
  readonly deviceId: string;
  readonly agentRef: AgentRef;
  readonly sessionRef: string;
  readonly runtimeId: string;
  readonly canonicalHome: string;
  readonly leaseId: string;
  readonly homeIdentity: AgentHomeLease['homeIdentity'];
  /** Optional task-scoped external root handle; omission selects the native Linux backend. */
  readonly filesystem?: AgentMemoryFilesystem;
}
function digestBytes(content: Uint8Array): string { return `sha256:${createHash('sha256').update(content).digest('hex')}`; }
function digest(content: string): string { return digestBytes(encoder.encode(content)); }
function nonEmpty(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && !/[\u0000\r\n]/u.test(value); }
function revision(value: unknown): value is string { return typeof value === 'string' && REVISION.test(value); }
function safeSegment(value: string): boolean { return SAFE_SEGMENT.test(value) && !WINDOWS_ALIAS.test(value); }
const asciiLower = (value: string): string => value.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
function taskContext(value: AgentMemoryTaskContext): AgentMemoryTaskContext {
  if (!value || !nonEmpty(value.taskId) || !nonEmpty(value.tenantId) || !nonEmpty(value.deviceId) || !nonEmpty(value.sessionRef) || !nonEmpty(value.runtimeId) || !nonEmpty(value.leaseId) || !value.agentRef || !nonEmpty(value.agentRef.agentId) || !nonEmpty(value.agentRef.profileRevision) || !path.isAbsolute(value.canonicalHome) || typeof value.homeIdentity?.dev !== 'bigint' || typeof value.homeIdentity.ino !== 'bigint') {
    throw new AgentMemoryValidationError('Agent memory requires an exact active Agent task context');
  }
  return Object.freeze({ ...value, agentRef: Object.freeze({ ...value.agentRef }), homeIdentity: Object.freeze({ ...value.homeIdentity }), canonicalHome: path.resolve(value.canonicalHome) });
}

/**
 * Node exposes no descriptor-relative filesystem API on macOS or Windows.
 * Linux `/proc/self/fd/<dirfd>/child` is an openat-like primitive: each next
 * component is resolved from a directory descriptor already opened with
 * O_NOFOLLOW, so an Agent cannot redirect a later operation by replacing an
 * ancestor after validation. Other platforms deliberately have no fallback.
 */
const SECURE_DIRECTORY_DESCRIPTOR_ROOT = '/proc/self/fd';

/**
 * The sole platform gate for the Agent-memory write authority. Linux retains
 * the native procfs descriptor backend. macOS and Windows x64 require the SDK
 * release helper that passed its native proof and deployment digest check.
 * Other platforms remain unavailable rather than selecting an unproved fallback.
 */
export function isAgentMemorySecureFilesystemAvailable(externalHelperConfigured = false): boolean {
  const nativeLinux = process.platform === 'linux'
    && typeof fsConstants.O_NOFOLLOW === 'number'
    && typeof fsConstants.O_DIRECTORY === 'number'
    && typeof fsConstants.O_NONBLOCK === 'number'
    && existsSync(SECURE_DIRECTORY_DESCRIPTOR_ROOT);
  // The Windows helper proves reparse containment, not OS/power recovery; the
  // memory backend keeps that distinction (`strictLedgerBarrier`).
  return nativeLinux || (externalHelperConfigured
    && (process.platform === 'darwin' || (process.platform === 'win32' && process.arch === 'x64')));
}

function requireSecureDirectoryDescriptors(): string {
  if (!isAgentMemorySecureFilesystemAvailable(false) || process.platform !== 'linux') {
    throw new AgentMemoryValidationError('Agent memory is unavailable because this Node platform lacks safe descriptor-relative filesystem operations');
  }
  return SECURE_DIRECTORY_DESCRIPTOR_ROOT;
}

function noFollowFlags(base: number): number {
  requireSecureDirectoryDescriptors();
  return base | fsConstants.O_NOFOLLOW;
}

function descriptorPath(handle: Awaited<ReturnType<typeof fs.open>>): string {
  return `${requireSecureDirectoryDescriptors()}/${handle.fd}`;
}

async function openPinnedDirectory(target: string | Buffer, expectedIdentity?: AgentMemoryHomeBinding['homeIdentity']): Promise<Awaited<ReturnType<typeof fs.open>>> {
  requireSecureDirectoryDescriptors();
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(target, noFollowFlags(fsConstants.O_RDONLY | fsConstants.O_DIRECTORY));
    const stat = await handle.stat({ bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || (expectedIdentity !== undefined && (stat.dev !== expectedIdentity.dev || stat.ino !== expectedIdentity.ino))) throw new AgentMemoryValidationError('memory directory is not a real directory');
    return handle;
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error instanceof AgentMemoryError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTDIR' || code === 'ELOOP') throw new AgentMemoryValidationError('memory directory is not a real directory');
    throw new AgentMemoryIoError('memory directory is unavailable or unsafe');
  }
}

async function withPinnedDirectory<T>(home: string, parts: readonly string[], operation: (directory: Awaited<ReturnType<typeof fs.open>>) => Promise<T>, expectedHomeIdentity?: AgentMemoryHomeBinding['homeIdentity'], uniqueNames = false): Promise<T> {
  const handles: Array<Awaited<ReturnType<typeof fs.open>>> = [];
  try {
    let directory = await openPinnedDirectory(home, expectedHomeIdentity);
    handles.push(directory);
    for (const [index, part] of parts.entries()) {
      if (uniqueNames && index > 0) await requireUniqueName(directory, part);
      directory = await openPinnedDirectory(`${descriptorPath(directory)}/${part}`);
      handles.push(directory);
    }
    return await operation(directory);
  } finally {
    await Promise.all(handles.reverse().map((handle) => handle.close().catch(() => {})));
  }
}

/**
 * Below notes, two names in one directory may not differ only in ASCII letter
 * case: a case-insensitive volume opens either name as the other one. This is
 * a name rule, not containment; a rename after the listing is not detected.
 */
async function requireUniqueName(directory: Awaited<ReturnType<typeof fs.open>>, name: string): Promise<void> {
  const folded = asciiLower(name);
  if ((await fs.readdir(descriptorPath(directory))).some((entry) => entry !== name && asciiLower(entry) === folded)) throw new AgentMemoryValidationError('memory path differs only in letter case from another name');
}

async function withMemoryParent<T>(context: AgentMemoryHomeBinding, relativePath: string, operation: (directory: Awaited<ReturnType<typeof fs.open>>, fileName: string) => Promise<T>): Promise<T> {
  const parts = relativePath.split('/');
  const fileName = parts.pop();
  if (fileName === undefined || parts.some((part) => !safeSegment(part) && part !== '.byok')) throw new AgentMemoryValidationError('memory path is invalid');
  return withPinnedDirectory(context.canonicalHome, parts, async (directory) => {
    if (parts.length > 0) await requireUniqueName(directory, fileName);
    return operation(directory, fileName);
  }, context.homeIdentity, true);
}

type FileState = AgentMemoryFilesystemFileState;
async function readPinnedFile(directory: Awaited<ReturnType<typeof fs.open>>, fileName: string, maxBytes = AGENT_MEMORY_MAX_FILE_BYTES): Promise<FileState> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    // O_NONBLOCK prevents a leaf swapped to a FIFO/device from wedging before
    // descriptor stat can reject it. It has no effect on regular-file reads.
    handle = await fs.open(
      `${descriptorPath(directory)}/${fileName}`,
      noFollowFlags(fsConstants.O_RDONLY | fsConstants.O_NONBLOCK),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze({ exists: false, content: '', revision: digest(''), byteCount: 0 });
    throw new AgentMemoryIoError('could not open memory file');
  }
  try {
    const before = await handle.stat({ bigint: true });
    // Another hard link can name a file outside the home.
    if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1n || before.size > BigInt(maxBytes)) throw new AgentMemoryValidationError('memory file is not a bounded regular file with one link');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) { const read = await handle.read(bytes, offset, bytes.length - offset, offset); if (read.bytesRead === 0) break; offset += read.bytesRead; }
    const after = await handle.stat({ bigint: true });
    if (offset !== bytes.length || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ino !== before.ino) throw new AgentMemoryIoError('memory file changed during read');
    const content = bytes.toString('utf8');
    // A content revision is defined over bytes, while MCP is UTF-8 text. Do
    // not silently hash a replacement-character projection of arbitrary bytes.
    if (!Buffer.from(content, 'utf8').equals(bytes)) throw new AgentMemoryValidationError('memory file is not valid UTF-8');
    return Object.freeze({ exists: true, content, revision: digestBytes(bytes), byteCount: bytes.length });
  } finally { await handle.close().catch(() => {}); }
}
async function readFile(context: AgentMemoryHomeBinding, relativePath: string, maxBytes = AGENT_MEMORY_MAX_FILE_BYTES): Promise<FileState> {
  if (context.filesystem !== undefined) return context.filesystem.read(relativePath, maxBytes);
  return withMemoryParent(context, relativePath, (directory, fileName) => readPinnedFile(directory, fileName, maxBytes));
}
async function syncDirectory(directory: Awaited<ReturnType<typeof fs.open>>): Promise<void> {
  try { await directory.sync(); }
  catch (error) { if (!['EINVAL', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
}
/**
 * The durable-barrier form: ANY directory fsync error, including the
 * `EINVAL`/`EPERM` a filesystem uses to refuse directory fsync, is a failure,
 * so a successful return proves the rename reached the directory on disk.
 */
async function syncDirectoryStrict(directory: Awaited<ReturnType<typeof fs.open>>): Promise<void> {
  await directory.sync();
}
function syncDirectoryMode(directory: Awaited<ReturnType<typeof fs.open>>, mode: 'tolerant' | 'strict'): Promise<void> {
  return mode === 'strict' ? syncDirectoryStrict(directory) : syncDirectory(directory);
}
async function replaceNative(context: AgentMemoryHomeBinding, relativePath: string, expected: string, content: string, directorySync: 'tolerant' | 'strict'): Promise<FileState> {
  const byteCount = encoder.encode(content).byteLength;
  if (byteCount > AGENT_MEMORY_MAX_FILE_BYTES) throw new AgentMemoryValidationError('memory content exceeds its bounded file size');
  return withMemoryParent(context, relativePath, async (directory, fileName) => {
    const before = await observePinnedFileBytes(directory, fileName);
    if (before.revision !== expected) throw new AgentMemoryRevisionConflictError(expected, before.revision);
    const parent = descriptorPath(directory);
    const temporary = `${parent}/.byok-memory-${randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      const check = await observePinnedFileBytes(directory, fileName);
      if (check.revision !== expected || check.exists !== before.exists) throw new AgentMemoryRevisionConflictError(expected, check.revision);
      handle = await fs.open(temporary, noFollowFlags(fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL), 0o600);
      await handle.writeFile(content, 'utf8'); await handle.sync(); await handle.close(); handle = undefined;
      const finalCheck = await observePinnedFileBytes(directory, fileName);
      if (finalCheck.revision !== expected || finalCheck.exists !== before.exists) throw new AgentMemoryRevisionConflictError(expected, finalCheck.revision);
      await fs.rename(temporary, `${parent}/${fileName}`); await syncDirectoryMode(directory, directorySync);
      return Object.freeze({ exists: true, content, revision: digest(content), byteCount });
    } catch (error) {
      await handle?.close().catch(() => {}); await fs.rm(temporary, { force: true }).catch(() => {});
      if (error instanceof AgentMemoryError) throw error;
      throw new AgentMemoryIoError('could not atomically replace memory file');
    }
  });
}
async function replace(context: AgentMemoryHomeBinding, relativePath: string, expected: string, content: string, directorySync: 'tolerant' | 'strict' = 'tolerant'): Promise<FileState> {
  if (context.filesystem !== undefined) return context.filesystem.replace(relativePath, expected, content, AGENT_MEMORY_MAX_FILE_BYTES);
  return replaceNative(context, relativePath, expected, content, directorySync);
}
async function removeNative(context: AgentMemoryHomeBinding, relativePath: string, expected: string, directorySync: 'tolerant' | 'strict'): Promise<void> {
  if (relativePath === 'MEMORY.md') throw new AgentMemoryValidationError('MEMORY.md may not be deleted');
  await withMemoryParent(context, relativePath, async (directory, fileName) => {
    const before = await observePinnedFileBytes(directory, fileName);
    if (!before.exists || before.revision !== expected) throw new AgentMemoryRevisionConflictError(expected, before.revision);
    const parent = descriptorPath(directory);
    const tombstone = `${parent}/.byok-memory-delete-${randomUUID()}.tmp`;
    try {
      const check = await observePinnedFileBytes(directory, fileName);
      if (!check.exists || check.revision !== expected) throw new AgentMemoryRevisionConflictError(expected, check.revision);
      await fs.rename(`${parent}/${fileName}`, tombstone); await syncDirectoryMode(directory, directorySync);
      await fs.rm(tombstone); await syncDirectoryMode(directory, directorySync);
    } catch (error) {
      if (error instanceof AgentMemoryError) throw error;
      throw new AgentMemoryIoError('could not atomically delete memory file');
    }
  });
}
async function remove(context: AgentMemoryHomeBinding, relativePath: string, expected: string, directorySync: 'tolerant' | 'strict' = 'tolerant'): Promise<void> {
  if (relativePath === 'MEMORY.md') throw new AgentMemoryValidationError('MEMORY.md may not be deleted');
  if (context.filesystem !== undefined) return context.filesystem.delete(relativePath, expected);
  return removeNative(context, relativePath, expected, directorySync);
}

/** Read one SDK-internal bounded state file through the same pinned home authority. */
async function readInternalFile(context: AgentMemoryHomeBinding, fileName: string): Promise<FileState> {
  const relativePath = `${AGENT_HOME_INTERNAL_DIRECTORY}/${fileName}`;
  if (context.filesystem !== undefined) return context.filesystem.read(relativePath, AGENT_MEMORY_MAX_LOCAL_LOG_BYTES);
  return withPinnedDirectory(
    context.canonicalHome,
    [AGENT_HOME_INTERNAL_DIRECTORY],
    (directory) => readPinnedFile(directory, fileName, AGENT_MEMORY_MAX_LOCAL_LOG_BYTES),
    context.homeIdentity,
  );
}

/**
 * Atomically replace one SDK-internal bounded state file. Internal state never
 * uses append as an authority: a successful rename contains the whole next
 * state, and an interrupted write leaves the old state readable.
 */
async function replaceInternalFile(context: AgentMemoryHomeBinding, fileName: string, expectedRevision: string, content: string, directorySync: 'tolerant' | 'strict' = 'tolerant'): Promise<FileState> {
  const byteCount = encoder.encode(content).byteLength;
  if (byteCount > AGENT_MEMORY_MAX_LOCAL_LOG_BYTES) throw new AgentMemoryValidationError('Agent memory internal state exceeds its bounded size');
  const relativePath = `${AGENT_HOME_INTERNAL_DIRECTORY}/${fileName}`;
  if (context.filesystem !== undefined) return context.filesystem.replace(relativePath, expectedRevision, content, AGENT_MEMORY_MAX_LOCAL_LOG_BYTES);
  return withPinnedDirectory(context.canonicalHome, [AGENT_HOME_INTERNAL_DIRECTORY], async (directory) => {
    const before = await readPinnedFile(directory, fileName, AGENT_MEMORY_MAX_LOCAL_LOG_BYTES);
    if (before.revision !== expectedRevision) throw new AgentMemoryRevisionConflictError(expectedRevision, before.revision);
    const parent = descriptorPath(directory);
    const temporary = `${parent}/.byok-agent-memory-${randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      handle = await fs.open(temporary, noFollowFlags(fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL), 0o600);
      await handle.writeFile(content, 'utf8'); await handle.sync(); await handle.close(); handle = undefined;
      const check = await readPinnedFile(directory, fileName, AGENT_MEMORY_MAX_LOCAL_LOG_BYTES);
      if (check.revision !== expectedRevision || check.exists !== before.exists) throw new AgentMemoryRevisionConflictError(expectedRevision, check.revision);
      await fs.rename(temporary, `${parent}/${fileName}`);
      await syncDirectoryMode(directory, directorySync);
      return Object.freeze({ exists: true, content, revision: digest(content), byteCount });
    } catch (error) {
      await handle?.close().catch(() => {}); await fs.rm(temporary, { force: true }).catch(() => {});
      if (error instanceof AgentMemoryError) throw error;
      throw new AgentMemoryIoError('could not atomically replace Agent memory internal state');
    }
  }, context.homeIdentity);
}

function boundedAuditTail(previous: string, entry: string): string {
  if (encoder.encode(entry).byteLength > AGENT_MEMORY_MAX_LOCAL_LOG_BYTES) throw new AgentMemoryValidationError('Agent memory audit entry exceeds its bounded size');
  // Audit is intentionally metadata-only and is not a replay authority. Keep
  // complete newest lines only; a malformed old tail cannot wedge a local save.
  const lines = previous.split('\n').filter((line) => line.length > 0);
  const kept = [entry];
  let byteCount = encoder.encode(entry).byteLength;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const candidate = `${lines[index]}\n`;
    const candidateBytes = encoder.encode(candidate).byteLength;
    if (byteCount + candidateBytes > AGENT_MEMORY_MAX_LOCAL_LOG_BYTES) break;
    kept.unshift(candidate); byteCount += candidateBytes;
  }
  return kept.join('');
}

async function audit(context: AgentMemoryTaskContext, kind: 'recall' | 'save' | 'snapshot', values: Record<string, unknown>): Promise<void> {
  const entry = `${JSON.stringify({ version: 1, kind, taskId: context.taskId, tenantId: context.tenantId, deviceId: context.deviceId, agentRef: context.agentRef, sessionRef: context.sessionRef, runtimeId: context.runtimeId, ...values, recordedAt: new Date().toISOString() })}\n`;
  const current = await readInternalFile(context, AGENT_MEMORY_AUDIT_FILENAME);
  await replaceInternalFile(context, AGENT_MEMORY_AUDIT_FILENAME, current.revision, boundedAuditTail(current.content, entry));
}

export interface AgentMemoryAuditWarning {
  /** Metadata-only signal: the local source operation already succeeded. */
  readonly code: 'agent_memory_audit_unavailable';
}
export interface AgentMemoryRecallResult {
  readonly path: string;
  readonly revision: string;
  readonly content: string;
  readonly auditWarning?: AgentMemoryAuditWarning;
}
export interface AgentMemorySaveResult {
  readonly path: string;
  readonly revision?: string;
  readonly deleted: boolean;
  readonly auditWarning?: AgentMemoryAuditWarning;
}

async function recordAuditWarning(context: AgentMemoryTaskContext, kind: 'recall' | 'save', values: Record<string, unknown>): Promise<AgentMemoryAuditWarning | undefined> {
  try {
    await audit(context, kind, values);
    return undefined;
  } catch {
    // The source read or mutation already succeeded. Never invent a rollback
    // or source failure from a metadata-only observation failure.
    return Object.freeze({ code: 'agent_memory_audit_unavailable' as const });
  }
}

const agentMemoryHomeQueues = new Map<string, Promise<void>>();

async function exclusiveAgentMemoryHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previous = agentMemoryHomeQueues.get(home) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  agentMemoryHomeQueues.set(home, next);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (agentMemoryHomeQueues.get(home) === next) agentMemoryHomeQueues.delete(home);
  }
}

// ---------------------------------------------------------------------------
// Task-free home-binding entry
//
// The caller has no task, session or runtime and holds an exclusive Agent-home
// lease. These entry
// points take only the leased home binding and reuse the exact pinned
// primitives the task path uses. `AgentMemoryTaskContext` is not loosened: the
// task path still builds from it and still requires every task field.
// ---------------------------------------------------------------------------

const EMPTY_FILE_STATE: FileState = Object.freeze({ exists: false, content: '', revision: digest(''), byteCount: 0 });

/** Validate and freeze a task-free home binding built from a live writer lease. */
export function agentMemoryHomeBinding(input: AgentMemoryHomeBinding): AgentMemoryHomeBinding {
  if (!input || typeof input.canonicalHome !== 'string' || !path.isAbsolute(input.canonicalHome) || typeof input.homeIdentity?.dev !== 'bigint' || typeof input.homeIdentity.ino !== 'bigint') {
    throw new AgentMemoryValidationError('Agent memory requires an exact leased Agent home');
  }
  return Object.freeze({
    canonicalHome: path.resolve(input.canonicalHome),
    homeIdentity: Object.freeze({ dev: input.homeIdentity.dev, ino: input.homeIdentity.ino }),
    ...(input.filesystem === undefined ? {} : { filesystem: input.filesystem }),
  });
}

function internalFileName(fileName: string): string {
  if (!SAFE_SEGMENT.test(fileName)) throw new AgentMemoryValidationError('Agent memory internal state name is invalid');
  return fileName;
}

const OBSERVATION_CHUNK_BYTES = 64 * 1024;

/**
 * Observe one allowed memory path (`MEMORY.md` or `notes/**.md`) through the
 * pinned home, for evidence only (never for recall or save).
 *
 * The revision is the same definition every other memory read uses — sha256
 * over the file's exact bytes, the empty-bytes digest when missing — but the
 * bytes are streamed into the hash with no size bound and no UTF-8 decoding, so
 * an oversized or non-UTF-8 file is still observable. A missing leaf or a
 * missing parent directory is an observed absence.
 *
 * Still unobservable (thrown): a home whose pinned identity no longer matches
 * or that is gone; a symlink, non-directory or unopenable parent component; a
 * symlink or non-regular leaf, or a leaf with more than one hard link; a
 * name below notes that differs only in letter case from another; any other
 * open/read/stat I/O error; and a file that changed while it was hashed
 * (transient). The native backend and an external `filesystem` backend give the
 * same observation of the same file.
 */
export async function observeAgentMemoryHomeFile(binding: AgentMemoryHomeBinding, relativePath: string): Promise<AgentMemoryFileObservation> {
  const home = agentMemoryHomeBinding(binding);
  const memoryPath = validateAgentMemoryPath(relativePath);
  if (home.filesystem !== undefined) {
    return home.filesystem.observe(memoryPath);
  }
  const parts = memoryPath.split('/');
  const fileName = parts.pop()!;
  const handles: Array<Awaited<ReturnType<typeof fs.open>>> = [];
  try {
    let directory = await openPinnedDirectory(home.canonicalHome, home.homeIdentity);
    handles.push(directory);
    for (const [index, part] of parts.entries()) {
      if (index > 0) await requireUniqueName(directory, part);
      let next: Awaited<ReturnType<typeof fs.open>>;
      try {
        next = await fs.open(`${descriptorPath(directory)}/${part}`, noFollowFlags(fsConstants.O_RDONLY | fsConstants.O_DIRECTORY));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return Object.freeze({ exists: false, revision: digest('') });
        if (code === 'ENOTDIR' || code === 'ELOOP') throw new AgentMemoryValidationError('memory directory is not a real directory');
        throw new AgentMemoryIoError('memory directory is unavailable or unsafe');
      }
      handles.push(next);
      const stat = await next.stat({ bigint: true });
      if (!stat.isDirectory()) throw new AgentMemoryValidationError('memory directory is not a real directory');
      directory = next;
    }
    if (parts.length > 0) await requireUniqueName(directory, fileName);
    return await observePinnedFileBytes(directory, fileName);
  } finally {
    await Promise.all(handles.reverse().map((handle) => handle.close().catch(() => {})));
  }
}

async function observePinnedFileBytes(directory: Awaited<ReturnType<typeof fs.open>>, fileName: string): Promise<AgentMemoryFileObservation> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(`${descriptorPath(directory)}/${fileName}`, noFollowFlags(fsConstants.O_RDONLY | fsConstants.O_NONBLOCK));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.freeze({ exists: false, revision: digest('') });
    throw new AgentMemoryIoError('could not open memory file');
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink > 1n) throw new AgentMemoryValidationError('memory file is not a regular file with one link');
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(OBSERVATION_CHUNK_BYTES);
    let total = 0n;
    for (;;) {
      const read = await handle.read(chunk, 0, chunk.length, Number(total));
      if (read.bytesRead === 0) break;
      hash.update(chunk.subarray(0, read.bytesRead));
      total += BigInt(read.bytesRead);
    }
    const after = await handle.stat({ bigint: true });
    if (total !== before.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ino !== before.ino) {
      throw new AgentMemoryIoError('memory file changed during read');
    }
    return Object.freeze({ exists: true, revision: `sha256:${hash.digest('hex')}` });
  } catch (error) {
    if (error instanceof AgentMemoryError) throw error;
    throw new AgentMemoryIoError('could not read memory file');
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface AgentMemoryHomeCompareAndSwap {
  readonly operation: 'replace' | 'delete';
  readonly path: string;
  /** The sha256 revision the live file must have; a missing file is the empty-bytes digest. */
  readonly expectedRevision: string;
  /** Exactly for `replace`. */
  readonly content?: string;
}

/**
 * Exactly one sha256 compare-and-swap on one memory file, the same primitive
 * `memory_save` uses. Resolves with the file state after success (a delete
 * resolves with the missing-file state). Throws
 * {@link AgentMemoryRevisionConflictError} when the live revision differs,
 * {@link AgentMemoryValidationError} for a refused input, and
 * {@link AgentMemoryIoError} (or a backend error) otherwise.
 *
 * The live revision is streamed over the file's raw bytes with no size limit
 * and no UTF-8 requirement, so an oversized or non-UTF-8 file can be replaced
 * or deleted with its correct revision. The file must still be a regular file
 * with one link, unchanged while it is hashed. New content stays bounded: 256
 * KiB, and the caller limits `MEMORY.md` to 8 KiB.
 *
 * Native backend: every conflict is thrown before the rename that would
 * install new bytes (replace compares before the temp file, before its write
 * and after it; delete compares twice before its tombstone rename), so a
 * conflict means this call renamed nothing. Its directory fsync is strict, as
 * for the commit record: a success proves the rename reached the directory on
 * disk, and an `EINVAL`/`EPERM` refusal after it throws {@link AgentMemoryIoError}.
 */
export async function compareAndSwapAgentMemoryHomeFile(binding: AgentMemoryHomeBinding, input: AgentMemoryHomeCompareAndSwap): Promise<AgentMemoryFilesystemFileState> {
  const home = agentMemoryHomeBinding(binding);
  const relativePath = validateAgentMemoryPath(input.path);
  if (!revision(input.expectedRevision)) throw new AgentMemoryValidationError('memory compare-and-swap requires a sha256 expectedRevision');
  const expectedRevision = input.expectedRevision;
  if (input.operation === 'delete') {
    if (input.content !== undefined) throw new AgentMemoryValidationError('delete does not accept content');
    return exclusiveAgentMemoryHome(home.canonicalHome, async () => {
      await remove(home, relativePath, expectedRevision, 'strict');
      return EMPTY_FILE_STATE;
    });
  }
  if (input.operation !== 'replace' || typeof input.content !== 'string') throw new AgentMemoryValidationError('replace requires string content');
  const content = input.content;
  return exclusiveAgentMemoryHome(home.canonicalHome, () => replace(home, relativePath, expectedRevision, content, 'strict'));
}

/**
 * Names below `notes` stay in latin1, one character per byte, from the listing
 * to this path: a name that is not UTF-8 survives the round trip. A memory path
 * is ASCII, so it reads the same either way.
 */
function memoryEntryPath(directory: Awaited<ReturnType<typeof fs.open>>, name: string): Buffer {
  return Buffer.from(`${descriptorPath(directory)}/${name}`, 'latin1');
}

/** An entry on another device, such as a volume mounted below the home, is refused. */
async function requireParentVolume(directory: Awaited<ReturnType<typeof fs.open>>, entry: BigIntStats): Promise<void> {
  if ((await directory.stat({ bigint: true })).dev !== entry.dev) throw new AgentMemoryValidationError('memory entry is on another volume');
}

/** One step down: a no-follow descriptor on the volume of its parent. */
async function openMemoryChild(directory: Awaited<ReturnType<typeof fs.open>>, name: string): Promise<Awaited<ReturnType<typeof fs.open>>> {
  const child = await openPinnedDirectory(memoryEntryPath(directory, name));
  try {
    await requireParentVolume(directory, await child.stat({ bigint: true }));
    return child;
  } catch (error) {
    await child.close().catch(() => {});
    throw error;
  }
}

/** Delete one entry without following a link; a directory goes with its contents. */
async function removeMemoryEntry(directory: Awaited<ReturnType<typeof fs.open>>, name: string, stat: BigIntStats): Promise<void> {
  await requireParentVolume(directory, stat);
  const entry = memoryEntryPath(directory, name);
  if (!stat.isDirectory()) { await fs.unlink(entry); return; }
  const child = await openMemoryChild(directory, name);
  try {
    for (const nested of await fs.readdir(descriptorPath(child), { encoding: 'latin1' })) {
      await removeMemoryEntry(child, nested, await fs.lstat(memoryEntryPath(child, nested), { bigint: true }));
    }
  } finally { await child.close().catch(() => {}); }
  await fs.rmdir(entry);
}

interface RestoreRecord {
  readonly kinds: ReadonlyMap<string, AgentMemoryWalkEntry['kind']>;
  readonly files: ReadonlySet<string>;
}

function restoreRecord(input: AgentMemoryRestoreRecord): RestoreRecord {
  const refuse = (): never => { throw new AgentMemoryValidationError('restore record is invalid'); };
  const kinds = new Map<string, AgentMemoryWalkEntry['kind']>();
  for (const { path: entryPath, kind } of input.entries) {
    if (kinds.has(entryPath) || !entryPath.startsWith('notes/')) refuse();
    kinds.set(entryPath, kind);
  }
  const files = new Set<string>();
  for (const candidate of input.files) {
    const memoryPath = validateAgentMemoryPath(candidate);
    if (files.has(memoryPath) || (memoryPath !== 'MEMORY.md' && kinds.get(memoryPath) !== 'file')) refuse();
    files.add(memoryPath);
  }
  if (!files.has('MEMORY.md')) refuse();
  return { kinds, files };
}

/**
 * Whether an entry has the path and the type it had at the start. A memory file
 * must also still be a regular file with one link. The walk refuses a symlink,
 * so no symlink is ever in the record.
 */
function staysAfterRestore(record: RestoreRecord, relativePath: string, stat: BigIntStats): boolean {
  switch (record.kinds.get(relativePath)) {
    case 'directory':
    case 'opaque-directory': return stat.isDirectory();
    case 'other': return !stat.isFile() && !stat.isDirectory() && !stat.isSymbolicLink();
    case 'file': return stat.isFile() && (!record.files.has(relativePath) || stat.nlink === 1n);
    default: return false;
  }
}

async function cleanRestoreDirectory(directory: Awaited<ReturnType<typeof fs.open>>, relativeDirectory: string, record: RestoreRecord): Promise<number> {
  let removedHere = 0;
  let removedBelow = 0;
  for (const name of await fs.readdir(descriptorPath(directory), { encoding: 'latin1' })) {
    const relativePath = `${relativeDirectory}/${name}`;
    const stat = await fs.lstat(memoryEntryPath(directory, name), { bigint: true });
    if (!staysAfterRestore(record, relativePath, stat)) {
      await removeMemoryEntry(directory, name, stat);
      removedHere += 1;
    } else if (record.kinds.get(relativePath) === 'directory') {
      await requireParentVolume(directory, stat);
      const child = await openMemoryChild(directory, name);
      try { removedBelow += await cleanRestoreDirectory(child, relativePath, record); } finally { await child.close().catch(() => {}); }
    }
  }
  if (removedHere > 0) await syncDirectoryStrict(directory);
  return removedHere + removedBelow;
}

async function cleanupNative(context: AgentMemoryHomeBinding, record: RestoreRecord): Promise<AgentMemoryRestoreCleanup> {
  try {
    return await withPinnedDirectory(context.canonicalHome, [], async (root) => {
      let removedHere = 0;
      let removedBelow = 0;
      for (const name of ['MEMORY.md', 'notes']) {
        const stat = await fs.lstat(memoryEntryPath(root, name), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        });
        if (stat === undefined) continue;
        if (name === 'MEMORY.md' ? !(stat.isFile() && stat.nlink === 1n) : !stat.isDirectory()) {
          await removeMemoryEntry(root, name, stat);
          removedHere += 1;
        } else if (name === 'notes') {
          const child = await openMemoryChild(root, name);
          try { removedBelow += await cleanRestoreDirectory(child, name, record); } finally { await child.close().catch(() => {}); }
        }
      }
      if (removedHere > 0) await syncDirectoryStrict(root);
      return Object.freeze({ deleted: removedHere + removedBelow });
    }, context.homeIdentity);
  } catch (error) {
    if (error instanceof AgentMemoryError) throw error;
    throw new AgentMemoryIoError('could not clean the Agent memory home for a restore');
  }
}

/**
 * The cleanup step of a restore after a failed commit-on-success Attempt
 * (#1440). The caller holds the writer lease and the runtime has stopped.
 *
 * It compares paths and types with the start record, and knows no memory-path
 * rule. Below `notes` it walks the directories the start walk entered and
 * deletes, without following a link, every entry outside the record, including
 * one whose path is in it with another type, and a directory with its contents.
 * A path of the start copy that is no longer a regular file with one link goes
 * too; other links to that file do not change. Entries in the record stay. In
 * the home root it takes only the exact names: `MEMORY.md` when it is not a
 * regular file with one link, and `notes` when it is not a directory. The
 * caller writes those back. A case variant in the root stays, because no rule
 * refuses one at the start.
 *
 * There is no compare and no entry limit: the lease is exclusive. A delete
 * refuses to cross onto another volume, so the restore fails and is retried.
 * The helper backend refuses this on Windows, which declares no commit on
 * success. Not a public export.
 */
export async function cleanupAgentMemoryHomeForRestore(binding: AgentMemoryHomeBinding, record: AgentMemoryRestoreRecord): Promise<AgentMemoryRestoreCleanup> {
  const home = agentMemoryHomeBinding(binding);
  const parsed = restoreRecord(record);
  return exclusiveAgentMemoryHome(home.canonicalHome, () => (home.filesystem !== undefined ? home.filesystem.cleanupForRestore(record) : cleanupNative(home, parsed)));
}

/** Read one SDK-internal state file under `.byok` through the pinned home. */
export async function readAgentMemoryHomeInternalFile(binding: AgentMemoryHomeBinding, fileName: string): Promise<AgentMemoryFilesystemFileState> {
  return readInternalFile(agentMemoryHomeBinding(binding), internalFileName(fileName));
}

/**
 * The durable-barrier write for SDK-internal state under `.byok`.
 *
 * A successful return covers the temp write, the temp file fsync, the rename
 * and the directory fsync. Unlike every other internal write, a directory
 * fsync error of ANY code — including the `EINVAL`/`EPERM` a filesystem uses to
 * refuse directory fsync — is a failure. A failure after the rename throws
 * too: the new bytes may be visible, but nothing proves they are durable.
 *
 * With an external `filesystem` the write is that backend's `replace`; its
 * durability is exactly that backend's guarantee.
 */
export async function replaceAgentMemoryHomeInternalFileStrict(binding: AgentMemoryHomeBinding, fileName: string, expectedRevision: string, content: string): Promise<AgentMemoryFilesystemFileState> {
  const home = agentMemoryHomeBinding(binding);
  const name = internalFileName(fileName);
  return exclusiveAgentMemoryHome(home.canonicalHome, () => replaceInternalFile(home, name, expectedRevision, content, 'strict'));
}

/** Removes one SDK-internal state file under `.byok`, with the barrier of {@link replaceAgentMemoryHomeInternalFileStrict}. */
export async function deleteAgentMemoryHomeInternalFileStrict(binding: AgentMemoryHomeBinding, fileName: string, expectedRevision: string): Promise<void> {
  const home = agentMemoryHomeBinding(binding);
  const relativePath = `${AGENT_HOME_INTERNAL_DIRECTORY}/${internalFileName(fileName)}`;
  await exclusiveAgentMemoryHome(home.canonicalHome, () => remove(home, relativePath, expectedRevision, 'strict'));
}

/**
 * Append one metadata-only line to the Agent memory audit tail. Audit is
 * observation, never replay authority; the entry must carry no memory content.
 */
export async function appendAgentMemoryHomeAudit(binding: AgentMemoryHomeBinding, values: Readonly<Record<string, unknown>>): Promise<void> {
  const home = agentMemoryHomeBinding(binding);
  const entry = `${JSON.stringify({ version: 1, ...values, recordedAt: new Date().toISOString() })}\n`;
  await exclusiveAgentMemoryHome(home.canonicalHome, async () => {
    const current = await readInternalFile(home, AGENT_MEMORY_AUDIT_FILENAME);
    await replaceInternalFile(home, AGENT_MEMORY_AUDIT_FILENAME, current.revision, boundedAuditTail(current.content, entry));
  });
}

/**
 * Runtime evidence that the filesystem holding `directory` honors directory
 * fsync. `false` for any refusal (including `EINVAL`/`EPERM`), so a caller can
 * decline to promise a durable barrier the filesystem cannot give.
 */
export async function probeAgentMemoryStrictDirectorySync(directory: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(directory, fsConstants.O_RDONLY | (typeof fsConstants.O_DIRECTORY === 'number' ? fsConstants.O_DIRECTORY : 0));
    const stat = await handle.stat();
    if (!stat.isDirectory()) return false;
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * The one size check of the resident `MEMORY.md` (#1439), shared by
 * `memory_save` and the commit store: new content over `RESIDENT_MEMORY_MAX_BYTES`
 * is refused. Only the new content is checked, so an over-limit file can be
 * replaced by a smaller one. A `notes/` file keeps `AGENT_MEMORY_MAX_FILE_BYTES`.
 */
function assertResidentMemoryWithinLimit(relativePath: string, content: string): void {
  if (relativePath !== 'MEMORY.md') return;
  const byteCount = Buffer.byteLength(content, 'utf8');
  if (byteCount <= RESIDENT_MEMORY_MAX_BYTES) return;
  throw new AgentMemoryValidationError(
    `MEMORY.md takes at most ${RESIDENT_MEMORY_MAX_BYTES} UTF-8 bytes, but this content has ${byteCount}; keep it to resident facts and pointers, and move details into notes/`,
  );
}

const SAVE_LIMIT_GUIDANCE = 'merge notes or delete the ones you no longer need, then save again';

/** A home that cannot be measured refuses the save as it refuses a snapshot, with the same way out. An I/O failure stays one. */
async function measuredForSave<T>(measure: () => Promise<T>): Promise<T> {
  try {
    return await measure();
  } catch (error) {
    if (!(error instanceof AgentMemoryError) || error instanceof AgentMemoryIoError) throw error;
    throw new AgentMemoryValidationError(`memory cannot be measured for this save (${error.message}); ${SAVE_LIMIT_GUIDANCE}`);
  }
}

/**
 * The total check of `memory_save` (#1474), against the limits every snapshot
 * enforces: a replace that would take the home past one is refused. Only growth
 * is, so a home already over can still shrink, and a delete is never checked.
 */
async function assertSaveWithinSnapshotLimits(context: AgentMemoryHomeBinding, relativePath: string, content: string): Promise<void> {
  const paths = new Set(['MEMORY.md', ...await measuredForSave(() => memoryNotePaths(context))]);
  if (!paths.has(relativePath) && paths.size >= AGENT_MEMORY_MAX_SNAPSHOT_FILES) {
    throw new AgentMemorySnapshotLimitError('files', `memory already has ${paths.size} files, and the limit is ${AGENT_MEMORY_MAX_SNAPSHOT_FILES}; ${SAVE_LIMIT_GUIDANCE}`);
  }
  let totalBytes = Buffer.byteLength(content, 'utf8');
  for (const candidate of paths) if (candidate !== relativePath) totalBytes += (await measuredForSave(() => readFile(context, candidate))).byteCount;
  if (totalBytes <= AGENT_MEMORY_MAX_SNAPSHOT_BYTES) return;
  if (Buffer.byteLength(content, 'utf8') <= (await measuredForSave(() => readFile(context, relativePath))).byteCount) return;
  throw new AgentMemorySnapshotLimitError('bytes', `this save would bring memory to ${totalBytes} UTF-8 bytes, and the limit is ${AGENT_MEMORY_MAX_SNAPSHOT_BYTES}; ${SAVE_LIMIT_GUIDANCE}`);
}

export class AgentMemoryService {
  constructor(private readonly input: AgentMemoryTaskContext) {}
  async recall(input: { readonly path: unknown; readonly ifRevision?: unknown }): Promise<Readonly<AgentMemoryRecallResult>> {
    const context = taskContext(this.input); const relativePath = validateAgentMemoryPath(input.path);
    if (input.ifRevision !== undefined && !revision(input.ifRevision)) throw new AgentMemoryValidationError('ifRevision must be a sha256 content revision');
    const current = await readFile(context, relativePath);
    if (!current.exists) throw new AgentMemoryValidationError('memory file does not exist');
    if (input.ifRevision !== undefined && current.revision !== input.ifRevision) throw new AgentMemoryRevisionConflictError(input.ifRevision, current.revision);
    const auditWarning = await exclusiveAgentMemoryHome(context.canonicalHome, () => recordAuditWarning(context, 'recall', {
      path: relativePath,
      revision: current.revision,
      byteCount: current.byteCount,
    }));
    return Object.freeze({
      path: relativePath,
      revision: current.revision,
      content: current.content,
      ...(auditWarning === undefined ? {} : { auditWarning }),
    });
  }
  async save(input: { readonly op: unknown; readonly path: unknown; readonly expectedRevision: unknown; readonly content?: unknown }): Promise<Readonly<AgentMemorySaveResult>> {
    const context = taskContext(this.input); const relativePath = validateAgentMemoryPath(input.path);
    if ((input.op !== 'replace' && input.op !== 'delete') || !revision(input.expectedRevision)) throw new AgentMemoryValidationError('memory save requires op and sha256 expectedRevision');
    if (input.op === 'replace' && typeof input.content !== 'string') throw new AgentMemoryValidationError('replace requires string content');
    if (input.op === 'delete' && input.content !== undefined) throw new AgentMemoryValidationError('delete does not accept content');
    if (typeof input.content === 'string') assertResidentMemoryWithinLimit(relativePath, input.content);
    const expectedRevision = input.expectedRevision;
    const content = input.content;
    return exclusiveAgentMemoryHome(context.canonicalHome, async () => {
      if (input.op === 'delete') {
        await remove(context, relativePath, expectedRevision);
        const auditWarning = await recordAuditWarning(context, 'save', { path: relativePath, operation: 'delete' });
        return Object.freeze({ path: relativePath, deleted: true, ...(auditWarning === undefined ? {} : { auditWarning }) });
      }
      if (typeof content !== 'string') throw new AgentMemoryValidationError('replace requires string content');
      await assertSaveWithinSnapshotLimits(context, relativePath, content);
      const current = await replace(context, relativePath, expectedRevision, content);
      const auditWarning = await recordAuditWarning(context, 'save', { path: relativePath, operation: 'replace', revision: current.revision, byteCount: current.byteCount });
      return Object.freeze({ path: relativePath, revision: current.revision, deleted: false, ...(auditWarning === undefined ? {} : { auditWarning }) });
    });
  }
}

/**
 * A directory component has the same safe-name policy as a leaf. An unsafe
 * directory is opaque local state and is never traversed.
 */
function walkEntersDirectory(name: string): boolean {
  return safeSegment(name) && !SECRET_LIKE.test(name) && name !== '.byok';
}

async function walkNotesNative(context: AgentMemoryHomeBinding): Promise<AgentMemoryWalk> {
  const paths: string[] = [];
  const entries: AgentMemoryWalkEntry[] = [];
  let entriesSeen = 0;
  async function walk(directory: Awaited<ReturnType<typeof fs.open>>, relativeDirectory: string): Promise<void> {
    const names = await fs.readdir(descriptorPath(directory), { encoding: 'latin1' });
    const folded = names.map((name) => asciiLower(name));
    for (const name of names) {
      entriesSeen += 1;
      if (entriesSeen > AGENT_MEMORY_MAX_SNAPSHOT_ENTRIES) throw new AgentMemorySnapshotLimitError('entries', 'memory snapshot exceeds bounded directory entries');
      const candidate = `${relativeDirectory}/${name}`;
      const stat = await fs.lstat(memoryEntryPath(directory, name), { bigint: true });
      if (stat.isSymbolicLink()) throw new AgentMemoryError('memory notes contains a symlink');
      // Direct operations refuse both names of a case pair, so walk leaves them out.
      const listed = folded.indexOf(asciiLower(name)) === folded.lastIndexOf(asciiLower(name));
      if (stat.isDirectory()) {
        if (!listed || !walkEntersDirectory(name)) { entries.push(Object.freeze({ path: candidate, kind: 'opaque-directory' })); continue; }
        entries.push(Object.freeze({ path: candidate, kind: 'directory' }));
        await requireParentVolume(directory, stat);
        const nested = await openMemoryChild(directory, name);
        try { await walk(nested, candidate); } finally { await nested.close().catch(() => {}); }
        continue;
      }
      if (!stat.isFile()) { entries.push(Object.freeze({ path: candidate, kind: 'other' })); continue; }
      entries.push(Object.freeze({ path: candidate, kind: 'file' }));
      if (!listed || stat.nlink > 1n) continue;
      await requireParentVolume(directory, stat);
      paths.push(candidate);
    }
  }
  await withPinnedDirectory(context.canonicalHome, [], async (root) => {
    const notes = await openMemoryChild(root, 'notes');
    try { await walk(notes, 'notes'); } finally { await notes.close().catch(() => {}); }
  }, context.homeIdentity);
  return Object.freeze({ paths: Object.freeze(paths), entries: Object.freeze(entries) });
}

function walkMemoryNotes(context: AgentMemoryHomeBinding): Promise<AgentMemoryWalk> {
  return context.filesystem !== undefined ? context.filesystem.walk('notes', AGENT_MEMORY_MAX_SNAPSHOT_ENTRIES) : walkNotesNative(context);
}

async function memoryNotePaths(context: AgentMemoryHomeBinding): Promise<readonly string[]> {
  const candidates: string[] = [];
  for (const candidate of (await walkMemoryNotes(context)).paths) {
    try { candidates.push(validateAgentMemoryPath(candidate)); } catch { /* opaque non-memory file */ }
  }
  return Object.freeze(candidates);
}

/**
 * The start record of a commit-on-success Attempt (#1440): each entry the walk
 * saw in `notes`, with its type. The caller must hold the exclusive home lease.
 */
export async function recordAgentMemoryHomeEntries(input: AgentMemoryHomeBinding): Promise<readonly AgentMemoryWalkEntry[]> {
  return (await walkMemoryNotes(agentMemoryHomeBinding(input))).entries;
}

/** Internal bounded capture; the caller must hold the exclusive home lease throughout. */
export async function captureAgentMemoryHomeSnapshot(input: AgentMemoryHomeBinding, signal?: AbortSignal): Promise<AgentMemorySnapshot> {
  signal?.throwIfAborted();
  const context = agentMemoryHomeBinding(input);
  const candidates = ['MEMORY.md', ...await memoryNotePaths(context)];
  // Validated paths are ASCII. Code-unit order is byte order, independent of locale.
  const paths = [...new Set(candidates)].sort();
  if (paths.length > AGENT_MEMORY_MAX_SNAPSHOT_FILES) throw new AgentMemorySnapshotLimitError('files', 'memory snapshot exceeds bounded file count');
  const files: AgentMemoryFile[] = []; let totalBytes = 0;
  for (const relativePath of paths) {
    signal?.throwIfAborted();
    const current = await readFile(context, relativePath);
    if (!current.exists) { if (relativePath === 'MEMORY.md') throw new AgentMemoryError('MEMORY.md disappeared before snapshot'); continue; }
    totalBytes += current.byteCount;
    if (totalBytes > AGENT_MEMORY_MAX_SNAPSHOT_BYTES) throw new AgentMemorySnapshotLimitError('bytes', 'memory snapshot exceeds bounded total size');
    files.push(Object.freeze({ path: relativePath, revision: current.revision, byteCount: current.byteCount, content: current.content }));
  }
  signal?.throwIfAborted();
  return Object.freeze({ files: Object.freeze(files), totalBytes });
}

/** Bounded stable snapshot, called after Session.close() while the Agent lease still exists. */
export async function captureAgentMemorySnapshot(input: AgentMemoryTaskContext): Promise<AgentMemorySnapshot> {
  const context = taskContext(input);
  const snapshot = await captureAgentMemoryHomeSnapshot(context);
  await exclusiveAgentMemoryHome(context.canonicalHome, () => audit(context, 'snapshot', {
    files: snapshot.files.map((file) => ({ path: file.path, revision: file.revision, byteCount: file.byteCount })),
  }));
  return snapshot;
}
