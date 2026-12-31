import { inspectServiceLogs } from '@byok-sdk/platform/internal';
import { serviceLogDir } from '@byok-sdk/device/internal';
import { createDaemonScratch } from '@byok-sdk/platform/internal';
import {
  AgentHomeResolutionError,
  ensureDirectoryNoSymlink,
  stableAgentHomeOwnerId,
} from '@byok-sdk/device/internal';
import { type AgentHomeLeaseScan, scanAgentHomeLeaseMarkers } from '@byok-sdk/device/internal';
import type { DiagnosticCheck, DiagnosticsSnapshot } from './types.js';
import { RUNTIME_DETECTION_FAILURE_KINDS } from '@byok-sdk/runtime';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { DeviceEngineOptions } from '@byok-sdk/device';
import type { Runtime } from '@byok-sdk/runtime';
import {
  parseEnvironmentRecord,
  readLastEnvironmentRecord,
  readLastLifecycleRecord,
} from '@byok-sdk/device/internal';
import { type RuntimeObservation } from '@byok-sdk/runtime';
import { parseControlStatusRuntimes } from '@byok-sdk/runtime/internal';
import { connectControlClient } from '@byok-sdk/device/internal/cli-control';
import { formatLifecycle, formatLifecycleRemedy } from './format.js';
import { parseDaemonLifecycle } from '@byok-sdk/device/internal';
import { probeRuntimes } from './runtime-probe.js';
import { buildRuntimes, resolvePiByokLauncher } from '@byok-sdk/worker/internal';
import {
  type ControlRuntimeEnvironment,
  type ControlRuntimesEnvironmentResult,
  type ControlStatusResult,
  RUNTIMES_ENVIRONMENT_METHOD,
  isRecord,
} from '@byok-sdk/device/internal/cli-control';
import {
  SERVICE_ENVIRONMENT_UNAVAILABLE_CODES,
  type ServiceEnvironmentUnavailableCode,
} from '@byok-sdk/runtime';
import type {
  RuntimeEnvironmentLaneReport,
  RuntimeEnvironmentRemovalRule,
  RuntimeEnvironmentSource,
} from '@byok-sdk/runtime';
import { JOURNAL_DB_FILENAME, JOURNAL_QUARANTINE_DIRNAME } from '@byok-sdk/device/internal';
import { isSqliteAvailable, openSqliteCopyReadOnly } from '@byok-sdk/store/sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { type OperationalHealthFileInspection } from '@byok-sdk/device';
import {
  MAX_OPERATIONAL_HEALTH_FILE_BYTES,
  OPERATIONAL_HEALTH_FILENAME,
  inspectOperationalHealthFile,
  inspectOperationalHealthHandle,
  openOperationalHealthFile,
} from '@byok-sdk/device/internal';
import { acquireDaemonOwner } from '@byok-sdk/device/internal/cli-control';
import { ensureSecureDir } from '@byok-sdk/platform';
import { isModeNot0700 } from '@byok-sdk/platform/internal';
import { sameContent, sameFile } from '@byok-sdk/platform/internal';

/**
 * The server rejects a device proof whose `issuedAt` is further than its skew
 * window from server time. The cloud default is 60 s (`DEFAULT_DEVICE_PROOF_CLOCK_SKEW_MS`
 * in `@byok-sdk/cloud`, which the client cannot import); a Host may widen it up
 * to 5 min, so a warning here means "outside the default window".
 */
export const DEVICE_CLOCK_SKEW_WARN_MS = 60_000;

export const MAX_QUARANTINE_ENTRIES = 100;
// Inventory validation is synchronous while the checked quarantine directory
// inode is cwd-pinned. Two entries are needed for each health evidence pair;
// bounding the scan to 2x the public 100-entry output cap keeps worst-case
// digest work near 100 MiB instead of the former ~10.38 GiB.
export const MAX_QUARANTINE_SCAN_ENTRIES = MAX_QUARANTINE_ENTRIES * 2;
export const MAX_QUARANTINE_READ_BYTES = 128 * 1024 * 1024;
export const MAX_DEVICE_RECORD_BYTES = 64 * 1024;
export const MAX_JOURNAL_COPY_BYTES = 512 * 1024 * 1024;
const MAX_QUARANTINE_MANIFEST_BYTES = 64 * 1024;

export type { DiagnosticStatus, DiagnosticCheck, DiagnosticsSnapshot } from './types.js';

export interface CollectDiagnosticsOptions {
  clock?: () => Date;
  runtimes?: Runtime[];
  connectControl?: typeof connectControlClient;
  runtimeProbeTimeoutMs?: number;
}

import type { OperationalHealthFixResult } from './types.js';
export type { OperationalHealthFixResult } from './types.js';

function safeProtocol(serverUrl: string): DiagnosticsSnapshot['config']['serverProtocol'] {
  try {
    const protocol = new URL(serverUrl).protocol.replace(/:$/, '');
    return protocol === 'http' || protocol === 'https' || protocol === 'ws' || protocol === 'wss' ? protocol : 'unsupported';
  } catch {
    return 'invalid';
  }
}

async function fileSize(filePath: string): Promise<number | undefined> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() ? stat.size : undefined;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

interface DeviceInspection {
  device: DiagnosticsSnapshot['device'];
  /** Why the device is `unavailable`; feeds the check summary only, never the snapshot. */
  reason?: string;
}

function deviceUnavailable(reason: string, err?: unknown): DeviceInspection {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return { device: { status: 'unavailable' }, reason: typeof code === 'string' ? `${reason} (${code})` : reason };
}

async function inspectDevice(storeDir: string): Promise<DeviceInspection> {
  const filePath = path.join(storeDir, 'device.json');
  let pathStat: import('node:fs').BigIntStats;
  try {
    pathStat = await fs.lstat(filePath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { device: { status: 'unpaired' } };
    return deviceUnavailable('device identity could not be inspected safely', err);
  }
  if (!pathStat.isFile()) return deviceUnavailable('device identity is not a real regular file');
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      filePath,
      fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { device: { status: 'unpaired' } };
    return deviceUnavailable('device identity could not be opened safely', err);
  }
  try {
    const stat = await handle.stat({ bigint: true });
    const namedAfterOpen = await fs.lstat(filePath, { bigint: true });
    if (
      !stat.isFile() ||
      !namedAfterOpen.isFile() ||
      namedAfterOpen.isSymbolicLink() ||
      !sameContent(stat, pathStat) ||
      !sameContent(stat, namedAfterOpen)
    ) return deviceUnavailable('device identity pathname changed before safe open');
    if (stat.size <= 0n || stat.size > BigInt(MAX_DEVICE_RECORD_BYTES)) {
      return deviceUnavailable('device identity exceeds the bounded read limit');
    }
    const bytes = Buffer.alloc(Number(stat.size));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const after = await handle.stat({ bigint: true });
    const namedAfterRead = await fs.lstat(filePath, { bigint: true });
    if (
      bytesRead !== bytes.length ||
      !sameContent(after, stat) ||
      !sameContent(namedAfterRead, stat)
    ) {
      return deviceUnavailable('device identity changed during bounded read');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      return deviceUnavailable('device identity is not valid JSON');
    }
    const deviceId = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).deviceId : undefined;
    return typeof deviceId === 'string' && deviceId.length > 0
      ? { device: { status: 'paired', deviceIdHash: stableIdentifierHash(deviceId) } }
      : deviceUnavailable('device identity has no valid deviceId');
  } catch (err) {
    return deviceUnavailable('device identity could not be inspected safely', err);
  } finally {
    await handle.close();
  }
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}

async function regularFileIdentity(filePath: string): Promise<FileIdentity | undefined> {
  try {
    const stat = await fs.lstat(filePath, { bigint: true });
    if (!stat.isFile()) throw new Error('journal component is not a regular file');
    return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

function sameIdentity(left: FileIdentity | undefined, right: FileIdentity | undefined): boolean {
  if (!left || !right) return left === right;
  return sameContent(left, right);
}

function identityFromBigIntStat(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
}): FileIdentity {
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs };
}

async function copyOpenFileBounded(
  source: Awaited<ReturnType<typeof fs.open>>,
  expected: FileIdentity,
  destinationPath: string,
): Promise<boolean> {
  const destination = await fs.open(destinationPath, 'wx', 0o600);
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const expectedBytes = Number(expected.size);
    let position = 0;
    while (position < expectedBytes) {
      const length = Math.min(buffer.length, expectedBytes - position);
      const { bytesRead } = await source.read(buffer, 0, length, position);
      if (bytesRead === 0) return false;
      let written = 0;
      while (written < bytesRead) {
        const result = await destination.write(buffer, written, bytesRead - written, position + written);
        if (result.bytesWritten === 0) throw new Error('diagnostics snapshot destination stopped accepting bytes');
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await destination.sync();
    return sameIdentity(expected, identityFromBigIntStat(await source.stat({ bigint: true })));
  } finally {
    await destination.close();
  }
}

async function inspectJournal(storeDir: string): Promise<DiagnosticsSnapshot['journal']> {
  const journalPath = path.join(storeDir, JOURNAL_DB_FILENAME);
  try {
    const mainIdentity = await regularFileIdentity(journalPath);
    if (mainIdentity === undefined) return { status: 'missing' };
    const walIdentity = await regularFileIdentity(path.join(storeDir, `${JOURNAL_DB_FILENAME}-wal`));
    let sizeBytes = Number(mainIdentity.size);
    let walBytes = walIdentity === undefined ? undefined : Number(walIdentity.size);
    if (!isSqliteAvailable()) {
      return { status: 'present', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), integrity: 'not-checked' };
    }
    const componentNames = [JOURNAL_DB_FILENAME, `${JOURNAL_DB_FILENAME}-wal`, `${JOURNAL_DB_FILENAME}-shm`] as const;
    const initial = new Map<string, FileIdentity | undefined>();
    for (const name of componentNames) initial.set(name, await regularFileIdentity(path.join(storeDir, name)));
    const snapshotMain = initial.get(JOURNAL_DB_FILENAME);
    if (!snapshotMain) return { status: 'unavailable', reason: 'journal changed during diagnostics snapshot' };
    sizeBytes = Number(snapshotMain.size);
    walBytes = initial.get(`${JOURNAL_DB_FILENAME}-wal`) === undefined
      ? undefined
      : Number(initial.get(`${JOURNAL_DB_FILENAME}-wal`)!.size);
    const opened = new Map<string, { handle: Awaited<ReturnType<typeof fs.open>>; identity: FileIdentity }>();
    let totalBytes = 0n;
    try {
      for (const name of componentNames) {
        let handle: Awaited<ReturnType<typeof fs.open>>;
        try {
          handle = await fs.open(
            path.join(storeDir, name),
            fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0),
          );
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT' && name !== JOURNAL_DB_FILENAME) continue;
          throw err;
        }
        const stat = await handle.stat({ bigint: true });
        if (!stat.isFile()) {
          await handle.close();
          throw new Error('journal component is not a regular file');
        }
        const identity = identityFromBigIntStat(stat);
        if (!sameIdentity(initial.get(name), identity)) {
          await handle.close();
          return { status: 'unavailable', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), reason: 'journal changed during diagnostics snapshot' };
        }
        totalBytes += identity.size;
        opened.set(name, { handle, identity });
      }
      if (totalBytes > BigInt(MAX_JOURNAL_COPY_BYTES)) {
        return {
          status: 'present',
          sizeBytes,
          ...(walBytes === undefined ? {} : { walBytes }),
          integrity: 'not-checked',
          reason: 'journal exceeds the bounded diagnostics copy limit',
        };
      }
      const tempDir = await createDaemonScratch(storeDir, 'diag');
      let db: DatabaseSync | undefined;
      try {
        for (const name of componentNames) {
          const component = opened.get(name);
          if (component && !(await copyOpenFileBounded(component.handle, component.identity, path.join(tempDir, name)))) {
            return { status: 'unavailable', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), reason: 'journal changed during diagnostics snapshot' };
          }
        }
        for (const [name, component] of opened) {
          if (
            !sameIdentity(component.identity, identityFromBigIntStat(await component.handle.stat({ bigint: true }))) ||
            !sameIdentity(component.identity, await regularFileIdentity(path.join(storeDir, name)))
          ) {
            return { status: 'unavailable', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), reason: 'journal changed during diagnostics snapshot' };
          }
        }
        for (const name of componentNames) {
          if (!opened.has(name) && (await regularFileIdentity(path.join(storeDir, name))) !== undefined) {
            return { status: 'unavailable', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), reason: 'journal changed during diagnostics snapshot' };
          }
        }
        const header = Buffer.alloc(16);
        const copiedHandle = await fs.open(path.join(tempDir, JOURNAL_DB_FILENAME), 'r');
        try {
          const { bytesRead } = await copiedHandle.read(header, 0, header.length, 0);
          if (bytesRead !== 16 || header.toString('binary') !== 'SQLite format 3\u0000') {
            return { status: 'corrupt', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), reason: 'journal has an invalid SQLite header' };
          }
        } finally {
          await copiedHandle.close();
        }
        db = openSqliteCopyReadOnly(path.join(tempDir, JOURNAL_DB_FILENAME));
        const result = db.prepare('PRAGMA quick_check(1)').get() as { quick_check?: unknown } | undefined;
        if (result?.quick_check !== 'ok') {
          return { status: 'corrupt', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), reason: 'journal quick_check failed' };
        }
        const failed = db.prepare("SELECT COUNT(*) AS count FROM journal_terminal WHERE truth_state = 'failed'").get() as { count: number };
        return { status: 'present', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), integrity: 'ok', failedTerminalCount: failed.count };
      } catch {
        return { status: 'unavailable', sizeBytes, ...(walBytes === undefined ? {} : { walBytes }), reason: 'journal snapshot could not be checked' };
      } finally {
        db?.close();
        await fs.rm(tempDir, { recursive: true, force: true });
      }
    } finally {
      await Promise.all([...opened.values()].map(({ handle }) => handle.close().catch(() => undefined)));
    }
  } catch {
    return { status: 'unavailable', reason: 'journal files could not be inspected' };
  }
}

interface PinnedQuarantineFile {
  sizeBytes: number;
  modifiedAt: string;
  bytes?: Buffer;
}

interface QuarantineReadBudget {
  remainingBytes: number;
}

function readPinnedQuarantineFile(
  name: string,
  maxBytes: number,
  includeBytes: boolean,
  budget: QuarantineReadBudget,
): PinnedQuarantineFile {
  if (path.basename(name) !== name || name === '.' || name === '..') {
    throw new Error('quarantine manifest contains an invalid evidence name');
  }
  const namedBefore = lstatSync(name, { bigint: true });
  if (!namedBefore.isFile() || namedBefore.isSymbolicLink()) {
    throw new Error('quarantine entry is not a real regular file');
  }
  const fd = openSync(name, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(opened, namedBefore) || opened.size < 0 || opened.size > BigInt(maxBytes)) {
      throw new Error('quarantine entry could not be opened as a bounded regular file');
    }
    let bytes: Buffer | undefined;
    if (includeBytes) {
      const sizeBytes = Number(opened.size);
      if (sizeBytes > budget.remainingBytes) {
        throw new Error('quarantine validation exceeds the 128 MiB cumulative read limit');
      }
      budget.remainingBytes -= sizeBytes;
      bytes = Buffer.alloc(sizeBytes);
      let position = 0;
      while (position < bytes.length) {
        const bytesRead = readSync(fd, bytes, position, bytes.length - position, position);
        if (bytesRead === 0) throw new Error('quarantine entry ended during bounded read');
        position += bytesRead;
      }
    }
    const openedAfter = fstatSync(fd, { bigint: true });
    const namedAfter = lstatSync(name, { bigint: true });
    if (!sameContent(openedAfter, opened) || !sameContent(namedAfter, opened)) {
      throw new Error('quarantine entry changed during inspection');
    }
    return {
      sizeBytes: Number(opened.size),
      modifiedAt: new Date(Number(opened.mtimeMs)).toISOString(),
      ...(bytes === undefined ? {} : { bytes }),
    };
  } finally {
    closeSync(fd);
  }
}

function isHealthQuarantineManifest(value: unknown): value is {
  version: 1;
  quarantinedAt: string;
  reason: string;
  sourcePath: string;
  evidenceFile: string;
  sha256: string;
  sizeBytes: number;
} {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.version === 1 &&
    typeof candidate.quarantinedAt === 'string' &&
    Number.isFinite(Date.parse(candidate.quarantinedAt)) &&
    typeof candidate.reason === 'string' &&
    typeof candidate.sourcePath === 'string' &&
    typeof candidate.evidenceFile === 'string' &&
    typeof candidate.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(candidate.sha256) &&
    Number.isSafeInteger(candidate.sizeBytes) &&
    (candidate.sizeBytes as number) >= 0 &&
    (candidate.sizeBytes as number) <= MAX_OPERATIONAL_HEALTH_FILE_BYTES
  );
}

function isJournalQuarantineManifest(value: unknown): value is {
  quarantinedAt: string;
  reason: string;
  originalPath: string;
  files: string[];
} {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.quarantinedAt === 'string' &&
    Number.isFinite(Date.parse(candidate.quarantinedAt)) &&
    typeof candidate.reason === 'string' &&
    typeof candidate.originalPath === 'string' &&
    Array.isArray(candidate.files) &&
    candidate.files.length > 0 &&
    candidate.files.length <= 3 &&
    candidate.files.every((file) => typeof file === 'string')
  );
}

function inspectQuarantinePinned(
  dir: string,
  expectedDirectory: import('node:fs').BigIntStats,
): DiagnosticsSnapshot['quarantine'] {
  const previousCwd = process.cwd();
  try {
    process.chdir(dir);
    const pinned = lstatSync('.', { bigint: true });
    if (!pinned.isDirectory() || !sameFile(pinned, expectedDirectory)) {
      throw new Error('quarantine directory changed during inspection');
    }
    const selected: import('node:fs').Dirent[] = [];
    let scanTruncated = false;
    const directory = opendirSync('.');
    try {
      for (;;) {
        const entry = directory.readSync();
        if (!entry) break;
        if (selected.length === MAX_QUARANTINE_SCAN_ENTRIES) {
          scanTruncated = true;
          break;
        }
        selected.push(entry);
      }
    } finally {
      directory.closeSync();
    }
    const evidence = new Map<string, PinnedQuarantineFile>();
    const processedManifests = new Set<string>();
    const readBudget: QuarantineReadBudget = { remainingBytes: MAX_QUARANTINE_READ_BYTES };

    const processManifest = (manifestName: string): void => {
      if (processedManifests.has(manifestName)) return;
      processedManifests.add(manifestName);
      const manifestFile = readPinnedQuarantineFile(manifestName, MAX_QUARANTINE_MANIFEST_BYTES, true, readBudget);
      let parsed: unknown;
      try {
        parsed = JSON.parse(manifestFile.bytes?.toString('utf8') ?? '');
      } catch {
        throw new Error('quarantine manifest is invalid JSON');
      }
      if (isHealthQuarantineManifest(parsed)) {
        if (`${parsed.evidenceFile}.manifest.json` !== manifestName) {
          throw new Error('health quarantine manifest is not bound to its evidence name');
        }
        const file = readPinnedQuarantineFile(parsed.evidenceFile, MAX_OPERATIONAL_HEALTH_FILE_BYTES, true, readBudget);
        if (
          file.sizeBytes !== parsed.sizeBytes ||
          createHash('sha256').update(file.bytes ?? Buffer.alloc(0)).digest('hex') !== parsed.sha256
        ) {
          throw new Error('health quarantine evidence does not match its manifest');
        }
        if (evidence.has(parsed.evidenceFile)) throw new Error('quarantine evidence is referenced more than once');
        evidence.set(parsed.evidenceFile, file);
        return;
      }
      if (isJournalQuarantineManifest(parsed)) {
        const manifestBase = manifestName.slice(0, -'.manifest.json'.length);
        const boundNames = parsed.files.map((file) => {
          if (path.dirname(path.resolve(file)) !== path.resolve('.')) {
            throw new Error('journal quarantine manifest points outside quarantine');
          }
          return path.basename(file);
        });
        if (!boundNames.includes(manifestBase)) {
          throw new Error('journal quarantine manifest is not bound to its primary database evidence');
        }
        for (const name of boundNames) {
          if (evidence.has(name)) throw new Error('quarantine evidence is referenced more than once');
          evidence.set(name, readPinnedQuarantineFile(name, MAX_JOURNAL_COPY_BYTES, false, readBudget));
        }
        return;
      }
      throw new Error('quarantine manifest shape is invalid');
    };

    for (const entry of selected) {
      if (entry.name.endsWith('.manifest.json')) processManifest(entry.name);
    }

    for (const entry of selected) {
      if (!entry.name.endsWith('.manifest.json') && !evidence.has(entry.name)) {
        const primaryName = entry.name.endsWith('-wal') || entry.name.endsWith('-shm')
          ? entry.name.slice(0, -4)
          : entry.name;
        try {
          processManifest(`${primaryName}.manifest.json`);
        } catch {
          throw new Error('quarantine evidence has no valid manifest binding');
        }
        if (!evidence.has(entry.name)) throw new Error('quarantine evidence has no valid manifest binding');
      }
    }

    const entries = [...evidence.entries()]
      .slice(0, MAX_QUARANTINE_ENTRIES)
      .map(([name, file]) => ({ nameHash: stableIdentifierHash(name), sizeBytes: file.sizeBytes, modifiedAt: file.modifiedAt }))
      .sort((a, b) => a.nameHash.localeCompare(b.nameHash));
    return {
      status: 'available',
      count: evidence.size,
      scannedCount: selected.length,
      truncated: scanTruncated || evidence.size > entries.length,
      entries,
    };
  } finally {
    process.chdir(previousCwd);
  }
}

async function inspectQuarantine(storeDir: string): Promise<DiagnosticsSnapshot['quarantine']> {
  const dir = path.join(storeDir, JOURNAL_QUARANTINE_DIRNAME);
  let directory: import('node:fs').BigIntStats;
  try {
    directory = await fs.lstat(dir, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'missing', count: 0, scannedCount: 0, truncated: false, entries: [] };
    }
    return {
      status: 'unavailable',
      count: 0,
      scannedCount: 0,
      truncated: false,
      entries: [],
      reason: 'quarantine directory could not be inspected',
    };
  }
  if (!directory.isDirectory() || directory.isSymbolicLink()) {
    return { status: 'unavailable', count: 0, scannedCount: 0, truncated: false, entries: [], reason: 'quarantine path is not a real directory' };
  }
  try {
    return inspectQuarantinePinned(dir, directory);
  } catch {
    return { status: 'unavailable', count: 0, scannedCount: 0, truncated: false, entries: [], reason: 'quarantine manifest or evidence binding is invalid' };
  }
}

/** Audit-log records that exist but could not be read: "no record" and "unreadable" must not look alike. */
interface UnreadableRecords { lifecycle: boolean; environment: boolean }

function checksFor(
  snapshot: Omit<DiagnosticsSnapshot, 'checks'>,
  deviceReason: string | undefined,
  storeDirMode: string | undefined,
  unreadable: UnreadableRecords,
): DiagnosticCheck[] {
  return [
    {
      id: 'config',
      status: snapshot.config.serverProtocol === 'invalid' ? 'fail' : 'pass',
      summary: `server protocol=${snapshot.config.serverProtocol}`,
    },
    {
      id: 'device',
      status: snapshot.device.status === 'unavailable' ? 'fail' : snapshot.device.status === 'unpaired' ? 'warn' : 'pass',
      summary: deviceReason === undefined ? snapshot.device.status : `${snapshot.device.status}: ${deviceReason}`,
    },
    {
      id: 'runtimes',
      status: snapshot.runtimes.some((runtime) => runtime.present) ? 'pass' : 'warn',
      summary: `${snapshot.runtimeSource}: ${snapshot.runtimes.filter((runtime) => runtime.present).length}/${snapshot.runtimes.length} present; `
        + RUNTIME_DETECTION_FAILURE_KINDS
           .filter(kind => kind !== 'refused' || snapshot.runtimes.some(runtime => runtime.outcome === 'refused'))
          .map((kind) => `${kind}=${snapshot.runtimes.filter((runtime) => runtime.outcome === kind).length}`).concat(
            [...new Set(snapshot.runtimes.flatMap(runtime => runtime.outcome === 'refused' && runtime.reason !== undefined ? [runtime.reason] : []))].sort()
              .map(reason => `refused:${reason}=${snapshot.runtimes.filter(runtime => runtime.outcome === 'refused' && runtime.reason === reason).length}`),
          ).join(' '),
    },
    {
      id: 'environment',
      status: unreadable.environment ? 'fail' : snapshot.environment.status === 'unknown' || snapshot.environment.status.source === 'unavailable' ? 'warn' : 'pass',
      summary: unreadable.environment ? 'unknown (audit log unreadable)' : snapshot.environment.status === 'unknown' ? 'unknown' : snapshot.environment.status.source,
    },
    {
      id: 'control',
      status: snapshot.control.status === 'online' ? 'pass' : 'warn',
      summary: snapshot.control.status === 'online'
        ? 'online'
        : storeDirMode === undefined ? controlOfflineSummary(snapshot.health) : `${controlOfflineSummary(snapshot.health)}; ${storeDirMode}`,
    },
    unreadable.lifecycle
      ? { id: 'lifecycle', status: 'fail', summary: 'unknown (audit log unreadable)' }
      : lifecycleCheck(snapshot.lifecycle),
    clockSkewCheck(snapshot.clockSkew),
    {
      id: 'health',
      status:
        snapshot.health.status === 'corrupt' || snapshot.health.status === 'unavailable'
          ? 'fail'
          : snapshot.health.status === 'missing'
            ? 'warn'
            : 'pass',
      summary: snapshot.health.status,
    },
    {
      id: 'journal',
      status:
        snapshot.journal.status === 'unavailable' || snapshot.journal.status === 'corrupt'
          ? 'fail'
          : snapshot.journal.status === 'missing'
            ? 'warn'
            : 'pass',
      summary: snapshot.journal.status,
    },
    {
      id: 'quarantine',
      status: snapshot.quarantine.status === 'unavailable' ? 'fail' : snapshot.quarantine.count > 0 ? 'warn' : 'pass',
      summary: `${snapshot.quarantine.count} evidence file(s)`,
    },
  ];
}

/** Issue #394: a halted or crashed daemon fails this check, and the summary says what fixes it. */
function lifecycleCheck(lifecycle: DiagnosticsSnapshot['lifecycle']): DiagnosticCheck {
  if (lifecycle.status === 'unknown') return { id: 'lifecycle', status: 'warn', summary: 'unknown (no lifecycle event yet)' };
  const summary = `${lifecycle.source} ${formatLifecycle(lifecycle.lifecycle)}`;
  const remedy = formatLifecycleRemedy(lifecycle.lifecycle);
  if (remedy !== undefined) return { id: 'lifecycle', status: 'fail', summary: `${summary}; ${remedy}` };
  return { id: 'lifecycle', status: 'pass', summary };
}

function clockSkewCheck(clockSkew: DiagnosticsSnapshot['clockSkew']): DiagnosticCheck {
  if (clockSkew.status === 'unknown') {
    return {
      id: 'clock-skew',
      status: 'warn',
      summary: clockSkew.reason === 'daemon-offline' ? 'unknown (daemon offline)' : 'unknown (no server Date observed since start)',
    };
  }
  const direction = clockSkew.deviceAheadMs >= 0 ? 'ahead of' : 'behind';
  const summary = `device clock ${formatSkewDuration(Math.abs(clockSkew.deviceAheadMs))} ${direction} server (\u00b1${formatSkewDuration(clockSkew.uncertaintyMs)})`;
  if (Math.abs(clockSkew.deviceAheadMs) <= DEVICE_CLOCK_SKEW_WARN_MS) return { id: 'clock-skew', status: 'pass', summary };
  return {
    id: 'clock-skew',
    status: 'warn',
    summary: `${summary}; device proofs fail outside the Host's skew window (default 60 s, up to 5 min)`,
  };
}

function formatSkewDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)} min`;
  return `${(ms / 3_600_000).toFixed(1)} h`;
}

/** A control peer's `clockSkew` is untrusted input: anything but the exact measured shape is "not observed". */
function parseClockSkew(value: unknown): Extract<DiagnosticsSnapshot['clockSkew'], { status: 'measured' }> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { deviceAheadMs, uncertaintyMs, observedAt } = value as Record<string, unknown>;
  if (typeof deviceAheadMs !== 'number' || !Number.isFinite(deviceAheadMs)) return undefined;
  if (typeof uncertaintyMs !== 'number' || !Number.isFinite(uncertaintyMs)) return undefined;
  if (typeof observedAt !== 'string') return undefined;
  return { status: 'measured', deviceAheadMs, uncertaintyMs, observedAt };
}

const RUNTIME_ENVIRONMENT_SOURCES = new Set<string>(['login-shell', 'windows-session', 'allowlist', 'pass', 'sdk'] satisfies RuntimeEnvironmentSource[]);
const RUNTIME_ENVIRONMENT_REMOVAL_RULES = new Set<string>(['deny', 'conflict'] satisfies RuntimeEnvironmentRemovalRule[]);
const UNAVAILABLE_ENVIRONMENT_CODES = new Set<string>(SERVICE_ENVIRONMENT_UNAVAILABLE_CODES);

function isEnvironmentName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[=\0]/u.test(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** A control peer's `runtimes.environment` result is untrusted input: anything but the exact shape is `undefined`. */
function parseRuntimesEnvironmentResult(value: unknown): ControlRuntimesEnvironmentResult | undefined {
  if (!isRecord(value) || !hasOnlyKeys(value, ['runtimes']) || !Array.isArray(value.runtimes)) return undefined;
  const runtimes: ControlRuntimeEnvironment[] = [];
  for (const entry of value.runtimes) {
    if (!isRecord(entry) || typeof entry.runtimeId !== 'string' || entry.runtimeId.length === 0) return undefined;
    const { runtimeId } = entry;
    if (entry.status === 'failed' && hasOnlyKeys(entry, ['runtimeId', 'status'])) {
      runtimes.push({ runtimeId, status: 'failed' });
    } else if (entry.status === 'unavailable' && hasOnlyKeys(entry, ['runtimeId', 'status', 'code']) && typeof entry.code === 'string' && UNAVAILABLE_ENVIRONMENT_CODES.has(entry.code)) {
      runtimes.push({ runtimeId, status: 'unavailable', code: entry.code as ServiceEnvironmentUnavailableCode });
    } else if (entry.status === 'built' && hasOnlyKeys(entry, ['runtimeId', 'status', 'names', 'removed', 'lanes']) && Array.isArray(entry.names) && Array.isArray(entry.removed)) {
      const names: { name: string; source: RuntimeEnvironmentSource }[] = [];
      for (const item of entry.names) {
        if (!isRecord(item) || !hasOnlyKeys(item, ['name', 'source']) || !isEnvironmentName(item.name) || typeof item.source !== 'string' || !RUNTIME_ENVIRONMENT_SOURCES.has(item.source)) return undefined;
        names.push({ name: item.name, source: item.source as RuntimeEnvironmentSource });
      }
      const removed: { name: string; rule: RuntimeEnvironmentRemovalRule }[] = [];
      for (const item of entry.removed) {
        if (!isRecord(item) || !hasOnlyKeys(item, ['name', 'rule']) || !isEnvironmentName(item.name) || typeof item.rule !== 'string' || !RUNTIME_ENVIRONMENT_REMOVAL_RULES.has(item.rule)) return undefined;
        removed.push({ name: item.name, rule: item.rule as RuntimeEnvironmentRemovalRule });
      }
      const lanes = entry.lanes === undefined ? undefined : parseRuntimeEnvironmentLanes(entry.lanes);
      if (lanes === null) return undefined;
      runtimes.push({ runtimeId, status: 'built', names, removed, ...(lanes === undefined ? {} : { lanes }) });
    } else {
      return undefined;
    }
  }
  return { runtimes };
}

function parseRuntimeEnvironmentLanes(value: unknown): RuntimeEnvironmentLaneReport[] | null {
  if (!Array.isArray(value)) return null;
  const lanes: RuntimeEnvironmentLaneReport[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    if (item.lane === 'pi-keys-profile' && item.narrowedBy === 'keys-launcher' && hasOnlyKeys(item, ['lane', 'narrowedBy'])) {
      lanes.push({ lane: 'pi-keys-profile', narrowedBy: 'keys-launcher' });
    } else if (
      item.lane === 'pi-prepared' && item.narrowedBy === 'sdk' && hasOnlyKeys(item, ['lane', 'narrowedBy', 'removed'])
      && Array.isArray(item.removed) && item.removed.every(isEnvironmentName)
    ) {
      lanes.push({ lane: item.lane, narrowedBy: 'sdk', removed: [...item.removed] });
    } else {
      return null;
    }
  }
  return lanes;
}

export async function collectDiagnostics(
  config: Omit<DeviceEngineOptions, 'resolveOfferOptions'>,
  storeDir: string,
  options: CollectDiagnosticsOptions = {},
): Promise<DiagnosticsSnapshot> {
  return (await collectDoctorDiagnostics(config, storeDir, options)).snapshot;
}

/** The running daemon's runtime environments with their names: `doctor`'s view of `DiagnosticsSnapshot.runtimeEnvironment`. */
export type DoctorRuntimeEnvironment =
  | Extract<DiagnosticsSnapshot['runtimeEnvironment'], { status: 'unknown' }>
  | ({ status: 'known' } & ControlRuntimesEnvironmentResult);

/** {@link collectDiagnostics} plus the runtime environment names it counts, read on the same control connection. */
export interface DoctorDiagnostics {
  snapshot: DiagnosticsSnapshot;
  runtimeEnvironment: DoctorRuntimeEnvironment;
  /** The markers `snapshot.agentHomeLeases` counts, with their paths; `undefined` when not measured. */
  agentHomeLeases?: AgentHomeLeaseScan;
}

/**
 * `byok-agent doctor`'s read: the snapshot and, from the same daemon, the
 * names it counts.
 *
 * @internal
 */
export async function collectDoctorDiagnostics(
  config: Omit<DeviceEngineOptions, 'resolveOfferOptions'>,
  storeDir: string,
  options: CollectDiagnosticsOptions = {},
): Promise<DoctorDiagnostics> {
  const resolvedStoreDir = path.resolve(storeDir);
  const connectControl = options.connectControl ?? connectControlClient;
  const [deviceInspection, health, journal, quarantine, controlConnection, lastAudited, lastEnvironment, serviceLogs, leaseScan] = await Promise.all([
    inspectDevice(resolvedStoreDir),
    inspectOperationalHealthFile(resolvedStoreDir),
    inspectJournal(resolvedStoreDir),
    inspectQuarantine(resolvedStoreDir),
    connectControl({ storeDir: resolvedStoreDir, productId: config.productId }),
    readLastLifecycleRecord(resolvedStoreDir).catch(() => 'unreadable' as const),
    readLastEnvironmentRecord(resolvedStoreDir).catch(() => 'unreadable' as const),
    inspectServiceLogs(serviceLogDir(resolvedStoreDir)),
    config.agentHome === undefined
      ? undefined
      : scanAgentHomeLeaseMarkers(config.agentHome.hostStorageRoot, stableAgentHomeOwnerId(resolvedStoreDir, config.productId)).catch(() => 'unavailable' as const),
  ]);

  let control: DiagnosticsSnapshot['control'];
  let runtimeSource: DiagnosticsSnapshot['runtimeSource'] = 'unknown';
  let observations: RuntimeObservation[] = [];
  let environment: DiagnosticsSnapshot['environment'] = { status: 'unknown' };
  let liveLifecycle: ReturnType<typeof parseDaemonLifecycle>;
  let clockSkew: DiagnosticsSnapshot['clockSkew'] = { status: 'unknown', reason: 'daemon-offline' };
  let liveRuntimeEnvironment: ControlRuntimesEnvironmentResult | undefined;
  let runtimeEnvironmentUnknown: 'daemon-offline' | 'request-failed' = 'daemon-offline';
  if (!controlConnection.ok) {
    control = { status: 'offline', reason: 'daemon control socket unavailable' };
  } else {
    try {
      const live = await controlConnection.client.request<ControlStatusResult>('status');
      const observed = parseControlStatusRuntimes(live);
      if (observed !== undefined) {
        observations = observed;
        runtimeSource = 'daemon';
      }
      if (live.environment !== undefined && live.environmentResolvedAt !== undefined) {
        environment = parseEnvironmentRecord({ kind: 'environment-resolved', ts: live.environmentResolvedAt, ...live.environment }) ?? { status: 'unknown' };
      }
      if (live.storage === undefined || !Array.isArray(live.storage.classes) || !Object.hasOwn(live.storage, 'lastSweep')) throw new Error('daemon status omitted required retention storage');
      liveLifecycle = parseDaemonLifecycle(live.lifecycle);
      control = {
        status: 'online',
        pid: live.pid,
        uptimeMs: live.uptimeMs,
        activeTaskCount: live.activeTasks.length,
        pendingApprovalCount: live.approvalsPending,
        operationalHealth: live.operationalHealth,
        ...(live.outbound === undefined ? {} : { outbound: live.outbound }),
        storage: live.storage,
      };
      clockSkew = parseClockSkew(live.clockSkew) ?? { status: 'unknown', reason: 'not-observed' };
      liveRuntimeEnvironment = await controlConnection.client.request<unknown>(RUNTIMES_ENVIRONMENT_METHOD)
        .then(parseRuntimesEnvironmentResult, () => undefined);
      if (liveRuntimeEnvironment === undefined) runtimeEnvironmentUnknown = 'request-failed';
    } catch {
      control = { status: 'offline', reason: 'daemon status request failed' };
    } finally {
      controlConnection.client.close();
    }
  }

  if (control.status === 'offline') {
    liveRuntimeEnvironment = undefined;
    runtimeEnvironmentUnknown = 'daemon-offline';
    observations = await probeRuntimes(options.runtimes ?? buildRuntimes(config, resolvePiByokLauncher(config)), { timeoutMs: options.runtimeProbeTimeoutMs });
    runtimeSource = 'local-shell';
    environment = lastEnvironment === 'unreadable' || lastEnvironment === undefined ? { status: 'unknown' } : lastEnvironment;
  }
  const runtimes: DiagnosticsSnapshot['runtimes'] = observations.map(runtime => ({
    idHash: stableIdentifierHash(runtime.id),
    present: runtime.present,
    outcome: runtime.outcome,
    ...(runtime.outcome === 'refused' ? { reason: runtime.reason } : {}),
    versionPresent: runtime.version !== undefined || runtime.unsupportedVersion?.installedVersion !== undefined,
    ...(runtime.unsupportedVersion === undefined ? {} : { unsupportedVersion: runtime.unsupportedVersion }),
    ...(runtime.upgrade === undefined ? {} : { upgrade: { ...runtime.upgrade } }),
    ...(runtime.versionVerdict === undefined ? {} : { versionVerdict: { ...runtime.versionVerdict } }),
    ...(runtime.versionChange === undefined ? {} : { versionChange: { ...runtime.versionChange } }),
    ...(runtime.executablePath === undefined ? {} : { executablePath: runtime.executablePath }),
    ...(runtime.executableSource === undefined ? {} : { executableSource: runtime.executableSource }),
    ...(runtime.authPresent === undefined ? {} : { authPresent: runtime.authPresent }),
    steer: runtime.steer,
    resume: runtime.resume,
  }));

  // A daemon that could not set an owned store root to 0700 records nothing (its health file lives there), and an earlier run's lifecycle record says nothing about this start, so the current mode is the evidence.
  const storeDirMode = control.status === 'offline'
    && await isModeNot0700(resolvedStoreDir, 'store-root').catch(() => false)
    ? `secure_dir_mode ${resolvedStoreDir}: the daemon requires the store directory to be 0700 and refuses to start when the filesystem or a sandbox/MAC policy will not allow setting it; move storeDir to a filesystem that honours chmod, or allow chmod / set it to 0700`
    : undefined;

  const lifecycle: DiagnosticsSnapshot['lifecycle'] = liveLifecycle !== undefined
    ? { status: 'known', source: 'live', lifecycle: liveLifecycle }
    : lastAudited !== undefined && lastAudited !== 'unreadable'
      ? { status: 'known', source: 'audit', lifecycle: lastAudited.lifecycle }
      : { status: 'unknown' };

  const withoutChecks: Omit<DiagnosticsSnapshot, 'checks'> = {
    version: 1,
    generatedAt: (options.clock ?? (() => new Date()))().toISOString(),
    product: { nameHash: stableIdentifierHash(config.productName), idHash: stableIdentifierHash(config.productId) },
    system: { node: process.versions.node, platform: process.platform, arch: process.arch, sqliteAvailable: isSqliteAvailable() },
    config: {
      serverProtocol: safeProtocol(config.serverUrl),
      customStoreDir: config.storeDir !== undefined,
      ...(config.runtimeAllowlist ? { runtimeAllowlistCount: config.runtimeAllowlist.length } : {}),
    },
    device: deviceInspection.device,
    runtimes,
    runtimeSource,
    environment,
    control,
    lifecycle,
    clockSkew,
    runtimeEnvironment: liveRuntimeEnvironment === undefined
      ? { status: 'unknown', reason: runtimeEnvironmentUnknown }
      : {
          status: 'known',
          runtimes: liveRuntimeEnvironment.runtimes.map((runtime) => {
            const idHash = stableIdentifierHash(runtime.runtimeId);
            if (runtime.status === 'built') return { idHash, status: 'built', names: runtime.names.length, removed: runtime.removed.length };
            if (runtime.status === 'unavailable') return { idHash, status: 'unavailable', code: runtime.code };
            return { idHash, status: 'failed' };
          }),
        },
    health,
    journal,
    quarantine,
    // #1097: sizes only. The location is `serviceLogDir(storeDir)`; file
    // names can carry the service id, so the snapshot keeps the kind.
    logs: {
      status: serviceLogs.status,
      totalBytes: serviceLogs.totalBytes,
      files: serviceLogs.files.map(({ kind, sizeBytes }) => ({ kind, sizeBytes })),
      truncated: serviceLogs.truncated,
    },
    agentHomeLeases: leaseScan === undefined || leaseScan === 'unavailable' ? { status: leaseScan === undefined ? 'unconfigured' : 'unavailable' } : {
      status: 'measured',
      own: leaseScan.markers.filter((marker) => marker.own).length,
      ownReclaimable: leaseScan.markers.filter((marker) => marker.own && marker.state === 'reclaimable').length,
      foreignOwner: leaseScan.markers.filter((marker) => !marker.own && marker.state !== 'corrupt').length,
      corrupt: leaseScan.markers.filter((marker) => marker.state === 'corrupt').length,
      truncated: leaseScan.truncated,
    },
  };
  return {
    snapshot: { ...withoutChecks, checks: checksFor(withoutChecks, deviceInspection.reason, storeDirMode, {
      lifecycle: liveLifecycle === undefined && lastAudited === 'unreadable',
      environment: control.status === 'offline' && lastEnvironment === 'unreadable',
    }) },
    runtimeEnvironment: liveRuntimeEnvironment === undefined
      ? { status: 'unknown', reason: runtimeEnvironmentUnknown }
      : { status: 'known', runtimes: liveRuntimeEnvironment.runtimes },
    ...(leaseScan === undefined || leaseScan === 'unavailable' ? {} : { agentHomeLeases: leaseScan }),
  };
}

export function stableIdentifierHash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Run the destructive publication against a cwd-pinned directory inode. Node
 * does not expose openat/linkat; a checked `process.chdir()` plus a fully
 * synchronous callback is the only cross-platform way to prevent the known
 * `quarantine/` pathname from being swapped to a symlink between validation
 * and link creation. No event-loop callback can observe the temporary cwd.
 */
function publishQuarantineEvidencePinned(
  quarantineDir: string,
  expectedDirectory: import('node:fs').BigIntStats,
  sourcePath: string,
  sourceFd: number,
  sourceStat: import('node:fs').BigIntStats,
  evidenceName: string,
  manifestName: string,
  quarantinedAt: string,
  reason: string,
): { sha256: string; sizeBytes: number } {
  const previousCwd = process.cwd();
  let entered = false;
  let evidenceCreated = false;
  let manifestCreated = false;
  let sourceRemoved = false;
  let evidenceTemp: string | undefined;
  let manifestTemp: string | undefined;
  try {
    process.chdir(quarantineDir);
    entered = true;
    const pinned = lstatSync('.', { bigint: true });
    if (!pinned.isDirectory() || !sameFile(pinned, expectedDirectory)) {
      throw new Error('quarantine path changed before publication; refusing quarantine');
    }
    const openSource = fstatSync(sourceFd, { bigint: true });
    const namedSource = lstatSync(sourcePath, { bigint: true });
    if (!sameContent(openSource, sourceStat) || !sameContent(namedSource, sourceStat)) {
      throw new Error('operational health source identity changed before quarantine');
    }
    const sizeBytes = Number(sourceStat.size);
    if (sizeBytes > MAX_OPERATIONAL_HEALTH_FILE_BYTES) {
      throw new Error('operational health state exceeds the bounded quarantine read limit');
    }
    const bytes = Buffer.alloc(sizeBytes);
    let position = 0;
    while (position < sizeBytes) {
      const bytesRead = readSync(sourceFd, bytes, position, sizeBytes - position, position);
      if (bytesRead === 0) throw new Error('operational health state ended during bounded copy');
      position += bytesRead;
    }
    const afterRead = fstatSync(sourceFd, { bigint: true });
    if (!sameContent(afterRead, sourceStat)) {
      throw new Error('operational health state changed during bounded copy');
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    evidenceTemp = `.${evidenceName}.${randomUUID()}.tmp`;
    const evidenceFd = openSync(evidenceTemp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    try {
      writeFileSync(evidenceFd, bytes);
      fchmodSync(evidenceFd, 0o600);
      fsyncSync(evidenceFd);
    } finally {
      closeSync(evidenceFd);
    }
    linkSync(evidenceTemp, evidenceName);
    evidenceCreated = true;
    const evidence = lstatSync(evidenceName, { bigint: true });
    const tempEvidence = lstatSync(evidenceTemp, { bigint: true });
    if (!evidence.isFile() || !sameFile(evidence, tempEvidence) || evidence.size !== sourceStat.size) {
      throw new Error('quarantined operational health evidence does not match the bounded copy');
    }
    unlinkSync(evidenceTemp);
    evidenceTemp = undefined;
    const finalOpenSource = fstatSync(sourceFd, { bigint: true });
    const finalNamedSource = lstatSync(sourcePath, { bigint: true });
    if (!sameContent(finalOpenSource, sourceStat) || !sameContent(finalNamedSource, sourceStat)) {
      throw new Error('operational health source changed before removal');
    }
    const manifestBody = `${JSON.stringify(
      {
        version: 1,
        quarantinedAt,
        reason,
        sourcePath,
        evidenceFile: evidenceName,
        sha256,
        sizeBytes,
      },
      null,
      2,
    )}\n`;
    manifestTemp = `.${manifestName}.${randomUUID()}.tmp`;
    const manifestFd = openSync(manifestTemp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    try {
      writeFileSync(manifestFd, manifestBody, 'utf8');
      fchmodSync(manifestFd, 0o600);
      fsyncSync(manifestFd);
    } finally {
      closeSync(manifestFd);
    }
    linkSync(manifestTemp, manifestName);
    manifestCreated = true;
    unlinkSync(manifestTemp);
    manifestTemp = undefined;
    // The copied bytes were fsynced before publication. On POSIX, also make
    // both evidence directory entries durable before removing the only source
    // pathname; otherwise a power loss could persist the unlink while losing
    // the newly-linked names. Node/libuv exposes no Windows directory fsync,
    // so Windows retains the strongest platform-native file flush + link order.
    if (process.platform !== 'win32') {
      const quarantineDirectoryFd = openSync('.', fsConstants.O_RDONLY);
      try {
        fsyncSync(quarantineDirectoryFd);
      } finally {
        closeSync(quarantineDirectoryFd);
      }
    }
    const removalOpenSource = fstatSync(sourceFd, { bigint: true });
    const removalNamedSource = lstatSync(sourcePath, { bigint: true });
    if (!sameContent(removalOpenSource, sourceStat) || !sameContent(removalNamedSource, sourceStat)) {
      throw new Error('operational health source changed before removal');
    }
    unlinkSync(sourcePath);
    sourceRemoved = true;
    if (process.platform !== 'win32') {
      const directoryFd = openSync(path.dirname(sourcePath), fsConstants.O_RDONLY);
      try {
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
    }
    return { sha256, sizeBytes };
  } catch (err) {
    if (evidenceTemp) {
      try { unlinkSync(evidenceTemp); } catch { /* best-effort removal of unpublished temp */ }
    }
    if (manifestTemp) {
      try { unlinkSync(manifestTemp); } catch { /* best-effort removal of unpublished temp */ }
    }
    if (manifestCreated && !sourceRemoved) {
      try { unlinkSync(manifestName); } catch { /* preserve the original error */ }
    }
    if (evidenceCreated && !sourceRemoved) {
      try { unlinkSync(evidenceName); } catch { /* preserve the original error */ }
    }
    throw err;
  } finally {
    if (entered) process.chdir(previousCwd);
  }
}

/**
 * The only S7-b repair: preserve a confirmed-corrupt health file in the
 * never-auto-delete quarantine. Callers must separately enforce the CLI's
 * `--fix --yes` and offline-daemon preconditions. storeDir must come from
 * DeviceStore.resolveDir.
 */
export async function quarantineCorruptOperationalHealth(
  storeDir: string,
  options: { clock?: () => Date } = {},
): Promise<OperationalHealthFixResult> {
  const resolvedStoreDir = path.resolve(storeDir);
  const owner = await acquireDaemonOwner(resolvedStoreDir, 'doctor', options.clock);
  try {
    const sourcePath = path.join(resolvedStoreDir, OPERATIONAL_HEALTH_FILENAME);
    let opened: Awaited<ReturnType<typeof openOperationalHealthFile>>;
    try {
      opened = await openOperationalHealthFile(resolvedStoreDir);
    } catch (err) {
      throw new Error('operational health state could not be opened safely; refusing quarantine', { cause: err });
    }
    if (!opened) return { status: 'not-needed', reason: 'missing' };
    const source = opened.handle;
    try {
      const inspection = await inspectOperationalHealthHandle(source, opened.stat);
      if (inspection.status === 'valid') return { status: 'not-needed', reason: 'valid' };
      if (inspection.status === 'unavailable') {
        throw new Error(`${inspection.reason}; refusing to quarantine unconfirmed corruption`);
      }

      const sourceStat = await source.stat({ bigint: true });
      if (!sourceStat.isFile()) throw new Error('operational health state is not a regular file; refusing quarantine');

      const quarantineDir = path.join(resolvedStoreDir, JOURNAL_QUARANTINE_DIRNAME);
      try {
        await ensureDirectoryNoSymlink(resolvedStoreDir, quarantineDir);
      } catch (error) {
        if (error instanceof AgentHomeResolutionError) {
          throw new Error('quarantine path is not a real directory; refusing quarantine');
        }
        throw error;
      }
      await ensureSecureDir(quarantineDir);
      const securedQuarantine = await fs.lstat(quarantineDir, { bigint: true });
      if (!securedQuarantine.isDirectory() || securedQuarantine.isSymbolicLink()) {
        throw new Error('quarantine path changed during validation; refusing quarantine');
      }
      const stamp = (options.clock ?? (() => new Date()))().toISOString().replace(/[:.]/g, '-');
      const evidenceName = `${stamp}-${randomUUID()}-${OPERATIONAL_HEALTH_FILENAME}`;
      const manifestName = `${evidenceName}.manifest.json`;
      const hashed = publishQuarantineEvidencePinned(
        quarantineDir,
        securedQuarantine,
        sourcePath,
        source.fd,
        sourceStat,
        evidenceName,
        manifestName,
        (options.clock ?? (() => new Date()))().toISOString(),
        inspection.reason,
      );
      return { status: 'quarantined', evidenceName, manifestName, sha256: hashed.sha256, sizeBytes: hashed.sizeBytes };
    } finally {
      await source.close();
    }
  } finally {
    await owner.release();
  }
}

export { OPERATIONAL_HEALTH_FILENAME };

function controlOfflineSummary(health: OperationalHealthFileInspection): string {
  const refusal = health.status === 'valid' ? health.controlEndpointRefusal : undefined;
  if (!refusal) return 'daemon offline';
  const head = `control endpoint refused: ${refusal.code} ${refusal.path} (recorded ${refusal.at}); `;
  if (refusal.code === 'socket_mode') {
    return `${head}the filesystem or a sandbox/MAC policy refused setting the mode to 0600; move storeDir to a filesystem that honours chmod or allow chmod`;
  }
  // The refused directory is the socket's fallback directory, never storeDir, so moving storeDir does not help.
  if (refusal.code === 'private_dir_mode') {
    return `${head}the filesystem or a sandbox/MAC policy refused setting the mode to 0700; shorten storeDir so the socket needs no fallback directory, or allow chmod on ${refusal.path}`;
  }
  return `${head}remove ${refusal.path} if no byok process uses it`
    + (refusal.code === 'socket_path_not_socket' ? '' : ', or shorten storeDir');
}
