/**
 * Monotonic revocation ledger stored outside `<hostStorageRoot>/host/` at
 * `<hostStorageRoot>/remote/revocations.json` so S1 `restoreSnapshot` never rolls
 * back prior revocations (ADR-0079 D3, #3091). Atomic temp-file + fsync + rename
 * with mode `0600`; damaged files fail closed.
 */
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

export const revocationsFile = (hostStorageRoot: string): string =>
  path.join(hostStorageRoot, 'remote', 'revocations.json');

const PHONE_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const P256_UNCOMPRESSED_HEX_PATTERN = /^04[0-9a-f]{128}$/;

export interface RevocationRecord {
  readonly phoneId: string;
  readonly revokedAtMs: number;
  /** Canonical 65-byte uncompressed P-256 signing public key hex so PoP revocation notices still work after S1 restore. */
  readonly phoneSignPublicKeyHex?: string;
}

interface RevocationLedgerJson {
  readonly schemaVersion: 1;
  readonly generation: number;
  readonly revocations: readonly RevocationRecord[];
}

export class RevocationLedgerDamagedError extends Error {
  constructor(file: string, detail: string, cause?: unknown) {
    super(`Remote revocation ledger ${file} is damaged: ${detail}`, { cause });
    this.name = 'RevocationLedgerDamagedError';
  }
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseRevocationLedger(file: string, raw: string): { generation: number; entries: Map<string, RevocationRecord> } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new RevocationLedgerDamagedError(file, 'not valid JSON', error);
  }
  if (!isPlainRecord(parsed)) {
    throw new RevocationLedgerDamagedError(file, 'root must be an object');
  }
  const allowedRootKeys = new Set(['schemaVersion', 'generation', 'revocations']);
  for (const key of Object.keys(parsed)) {
    if (!allowedRootKeys.has(key)) {
      throw new RevocationLedgerDamagedError(file, `unknown root field ${JSON.stringify(key)}`);
    }
  }
  if (parsed.schemaVersion !== 1) {
    throw new RevocationLedgerDamagedError(file, `unsupported schemaVersion ${String(parsed.schemaVersion)}`);
  }
  if (typeof parsed.generation !== 'number' || !Number.isSafeInteger(parsed.generation) || parsed.generation < 0) {
    throw new RevocationLedgerDamagedError(file, 'generation must be a non-negative safe integer');
  }
  if (!Array.isArray(parsed.revocations)) {
    throw new RevocationLedgerDamagedError(file, 'revocations must be an array');
  }

  const allowedEntryKeys = new Set(['phoneId', 'revokedAtMs', 'phoneSignPublicKeyHex']);
  const entries = new Map<string, RevocationRecord>();
  for (const item of parsed.revocations) {
    if (!isPlainRecord(item)) {
      throw new RevocationLedgerDamagedError(file, 'revocation entry must be an object');
    }
    for (const key of Object.keys(item)) {
      if (!allowedEntryKeys.has(key)) {
        throw new RevocationLedgerDamagedError(file, `unknown revocation entry field ${JSON.stringify(key)}`);
      }
    }
    if (typeof item.phoneId !== 'string' || !PHONE_ID_PATTERN.test(item.phoneId)) {
      throw new RevocationLedgerDamagedError(file, 'invalid phoneId in revocation entry');
    }
    if (entries.has(item.phoneId)) {
      throw new RevocationLedgerDamagedError(file, `duplicate revocation entry for ${item.phoneId}`);
    }
    if (typeof item.revokedAtMs !== 'number' || !Number.isSafeInteger(item.revokedAtMs) || item.revokedAtMs < 0) {
      throw new RevocationLedgerDamagedError(file, `invalid revokedAtMs for ${item.phoneId}`);
    }
    if (item.phoneSignPublicKeyHex !== undefined
      && (typeof item.phoneSignPublicKeyHex !== 'string' || !P256_UNCOMPRESSED_HEX_PATTERN.test(item.phoneSignPublicKeyHex))) {
      throw new RevocationLedgerDamagedError(file, `invalid phoneSignPublicKeyHex for ${item.phoneId}`);
    }
    entries.set(item.phoneId, {
      phoneId: item.phoneId,
      revokedAtMs: item.revokedAtMs,
      ...(item.phoneSignPublicKeyHex === undefined ? {} : { phoneSignPublicKeyHex: item.phoneSignPublicKeyHex }),
    });
  }

  return { generation: parsed.generation, entries };
}

async function writePrivateAtomicJson(file: string, value: RevocationLedgerJson): Promise<void> {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      if (process.platform !== 'win32') await handle.chmod(0o600);
      await handle.writeFile(`${JSON.stringify(value)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
    if (process.platform !== 'win32') {
      const dirHandle = await open(dir, 'r').catch(() => null);
      if (dirHandle !== null) {
        try {
          await dirHandle.sync().catch(() => {});
        } finally {
          await dirHandle.close().catch(() => {});
        }
      }
    }
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

export class RevocationLedger {
  readonly #file: string;
  #generation: number;
  readonly #entries: Map<string, RevocationRecord>;
  #writeQueue: Promise<unknown> = Promise.resolve();

  private constructor(file: string, generation: number, entries: Map<string, RevocationRecord>) {
    this.#file = file;
    this.#generation = generation;
    this.#entries = entries;
  }

  static async open(file: string): Promise<RevocationLedger> {
    let stat;
    try {
      stat = await lstat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return new RevocationLedger(file, 0, new Map());
      }
      throw new RevocationLedgerDamagedError(file, (error as Error).message, error);
    }
    if (!stat.isFile()) {
      throw new RevocationLedgerDamagedError(file, 'path is not a regular file');
    }
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      throw new RevocationLedgerDamagedError(file, (error as Error).message, error);
    }
    const { generation, entries } = parseRevocationLedger(file, raw);
    return new RevocationLedger(file, generation, entries);
  }

  get file(): string {
    return this.#file;
  }

  get generation(): number {
    return this.#generation;
  }

  isRevoked(phoneId: string): boolean {
    return this.#entries.has(phoneId);
  }

  get(phoneId: string): RevocationRecord | undefined {
    return this.#entries.get(phoneId);
  }

  revokedPhoneIds(): readonly string[] {
    return [...this.#entries.keys()];
  }

  /**
   * Monotonically persists a revocation entry to disk (atomic temp-file + fsync + rename, 0600).
   * Idempotent for already-revoked phones, filling `phoneSignPublicKeyHex` if newly provided.
   */
  recordRevocation(input: {
    readonly phoneId: string;
    readonly revokedAtMs: number;
    readonly phoneSignPublicKeyHex?: string;
  }): Promise<RevocationRecord> {
    if (!PHONE_ID_PATTERN.test(input.phoneId)) {
      return Promise.reject(new RangeError('Invalid phoneId for revocation ledger'));
    }
    if (!Number.isSafeInteger(input.revokedAtMs) || input.revokedAtMs < 0) {
      return Promise.reject(new RangeError('Invalid revokedAtMs for revocation ledger'));
    }
    if (input.phoneSignPublicKeyHex !== undefined && !P256_UNCOMPRESSED_HEX_PATTERN.test(input.phoneSignPublicKeyHex)) {
      return Promise.reject(new RangeError('Invalid phoneSignPublicKeyHex for revocation ledger'));
    }

    const work = this.#writeQueue.then(async () => {
      const existing = this.#entries.get(input.phoneId);
      if (existing !== undefined) {
        if (existing.phoneSignPublicKeyHex !== undefined || input.phoneSignPublicKeyHex === undefined) {
          return existing;
        }
        const updated: RevocationRecord = {
          phoneId: existing.phoneId,
          revokedAtMs: existing.revokedAtMs,
          phoneSignPublicKeyHex: input.phoneSignPublicKeyHex,
        };
        const nextGen = this.#generation + 1;
        const snapshot = new Map(this.#entries);
        snapshot.set(input.phoneId, updated);
        await this.#persist(nextGen, snapshot);
        this.#generation = nextGen;
        this.#entries.set(input.phoneId, updated);
        return updated;
      }

      const record: RevocationRecord = {
        phoneId: input.phoneId,
        revokedAtMs: input.revokedAtMs,
        ...(input.phoneSignPublicKeyHex === undefined ? {} : { phoneSignPublicKeyHex: input.phoneSignPublicKeyHex }),
      };
      const nextGen = this.#generation + 1;
      const snapshot = new Map(this.#entries);
      snapshot.set(input.phoneId, record);
      await this.#persist(nextGen, snapshot);
      this.#generation = nextGen;
      this.#entries.set(input.phoneId, record);
      return record;
    });
    this.#writeQueue = work.then(() => {}, () => {});
    return work;
  }

  async #persist(generation: number, entries: Map<string, RevocationRecord>): Promise<void> {
    const revocations = [...entries.values()].sort((a, b) => a.phoneId.localeCompare(b.phoneId));
    await writePrivateAtomicJson(this.#file, {
      schemaVersion: 1,
      generation,
      revocations,
    });
  }
}
