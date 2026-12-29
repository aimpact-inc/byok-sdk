/**
 * Plugin-owned SQLite store (`watch.sqlite`) for `@byok-sdk/watch-worker/host`.
 *
 * Keeps all price-watch state strictly outside `@byok-sdk/bot-collaboration` and
 * core Host tables (`#3525`, `#3524` storage boundary):
 *
 * - `watch_settings`: authoritative watch configs per `(watch_id, version)`
 * - `watch_checks`: dry-run proposals and confirmation-card write payloads
 * - `watch_cursors`: per-binding `(generation, highest_seq)` high-water mark
 * - `watch_hits`: persisted hits with frozen `(turn_key, turn_request)` and
 *   `turn_committed` flag supporting the crash-safe hit-confirm-once protocol
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { secureSqliteFiles, sqliteOpenPath } from '@byok-sdk/store/sqlite';

function loadSqlite(): typeof import('node:sqlite') {
  const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined;
  if (!sqlite) throw new Error('node:sqlite is not available in this runtime');
  return sqlite;
}
import type { WatchAction, WatchCatalog, WatchConfig, WatchInboxHit } from '../contract.js';
import {
  watchHitId,
  watchRequest,
  watchTurnKey,
  type Watch,
  type WatchCardPreview,
  type WatchCardWrite,
  type WatchCheck,
  type WatchCheckStatus,
  type WatchHit,
  type WatchHitDisposition,
  type WatchPendingWrite,
  type WatchState,
} from './rules.js';

export const WATCH_STORE_SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS watch_settings (
  watch_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  config_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'paused', 'removed')),
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_watch_settings_bot_state
  ON watch_settings (bot_id, state);

CREATE TABLE IF NOT EXISTS watch_checks (
  check_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('watch_create', 'watch_update', 'watch_pause', 'watch_resume', 'watch_remove')),
  watch_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  config_json TEXT NOT NULL,
  target_state TEXT NOT NULL CHECK (target_state IN ('active', 'paused', 'removed')),
  preview_json TEXT,
  status TEXT NOT NULL CHECK (status IN ('checking', 'ready', 'failed', 'applied', 'cancelled')),
  error_code TEXT,
  card_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_watch_checks_card
  ON watch_checks (card_id);

CREATE INDEX IF NOT EXISTS idx_watch_checks_bot_status
  ON watch_checks (bot_id, status);

CREATE TABLE IF NOT EXISTS watch_cursors (
  binding_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  highest_seq INTEGER NOT NULL CHECK (highest_seq >= 0),
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS watch_pending_writes (
  watch_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('watch_create', 'watch_update', 'watch_pause', 'watch_resume', 'watch_remove')),
  version INTEGER NOT NULL CHECK (version >= 1),
  config_json TEXT NOT NULL,
  target_state TEXT NOT NULL CHECK (target_state IN ('active', 'paused', 'removed')),
  binding_id TEXT,
  generation INTEGER CHECK (generation IS NULL OR generation >= 1),
  card_id TEXT,
  created_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS watch_hits (
  hit_id TEXT PRIMARY KEY,
  binding_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  seq INTEGER NOT NULL CHECK (seq >= 1),
  watch_id TEXT NOT NULL,
  bot_id TEXT,
  version INTEGER NOT NULL CHECK (version >= 1),
  checked_at INTEGER NOT NULL,
  as_of INTEGER NOT NULL,
  value REAL NOT NULL,
  previous REAL,
  disposition TEXT NOT NULL CHECK (disposition IN ('pending', 'awaiting_write', 'turn', 'superseded', 'removed', 'paused', 'unknown_watch', 'bot_inactive')),
  turn_key TEXT,
  turn_request TEXT,
  turn_id TEXT,
  turn_attempt_started INTEGER NOT NULL DEFAULT 0 CHECK (turn_attempt_started IN (0, 1)),
  turn_committed INTEGER NOT NULL DEFAULT 0 CHECK (turn_committed IN (0, 1)),
  turn_committed_seq INTEGER,
  acked_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (binding_id, generation, seq)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_watch_hits_uncommitted
  ON watch_hits (disposition, turn_committed, generation, seq);

CREATE INDEX IF NOT EXISTS idx_watch_hits_watch
  ON watch_hits (watch_id, turn_committed);

CREATE INDEX IF NOT EXISTS idx_watch_hits_binding_commit
  ON watch_hits (binding_id, generation, turn_committed, seq);

CREATE INDEX IF NOT EXISTS idx_watch_hits_unacked
  ON watch_hits (binding_id, generation, turn_committed, acked_at);
`;

export interface WatchCursor {
  readonly bindingId: string;
  readonly generation: number;
  readonly highestSeq: number;
  readonly updatedAt: number;
}

/** One uncommitted hit group whose `(turnKey, turnRequest)` is already frozen on disk. */
export interface PendingWatchTurnGroup {
  readonly turnKey: string;
  readonly bindingId?: string;
  readonly generation?: number;
  readonly watchId: string;
  readonly botId: string;
  readonly version: number;
  readonly attemptStarted: boolean;
  readonly turnRequest: string;
  readonly hitIds: readonly string[];
}

export interface RecordInboxPageInput {
  readonly catalog: WatchCatalog;
  readonly isBotActive: (botId: string) => boolean;
  readonly now: number;
}

export interface RecordInboxPageResult {
  readonly added: number;
  readonly pendingGroups: readonly PendingWatchTurnGroup[];
}

interface RawWatchRow {
  watch_id: string;
  bot_id: string;
  version: number;
  config_json: string;
  state: WatchState;
  created_at: number;
}

interface RawCheckRow {
  check_id: string;
  bot_id: string;
  action: WatchAction;
  watch_id: string;
  version: number;
  config_json: string;
  target_state: WatchState;
  preview_json: string | null;
  status: WatchCheckStatus;
  error_code: string | null;
  card_id: string | null;
  created_at: number;
  updated_at: number;
}

interface RawPendingWriteRow {
  watch_id: string;
  bot_id: string;
  action: WatchAction;
  version: number;
  config_json: string;
  target_state: WatchState;
  binding_id: string | null;
  generation: number | null;
  card_id: string | null;
  created_at: number;
}

interface RawHitRow {
  hit_id: string;
  binding_id: string;
  generation: number;
  seq: number;
  watch_id: string;
  bot_id: string | null;
  version: number;
  checked_at: number;
  as_of: number;
  value: number;
  previous: number | null;
  disposition: WatchHitDisposition;
  turn_key: string | null;
  turn_request: string | null;
  turn_id: string | null;
  turn_attempt_started: number;
  turn_committed: number;
  turn_committed_seq: number | null;
  acked_at: number | null;
  created_at: number;
}

function toPendingWrite(row: RawPendingWriteRow): WatchPendingWrite {
  return {
    watchId: row.watch_id,
    botId: row.bot_id,
    action: row.action,
    version: row.version,
    config: JSON.parse(row.config_json) as WatchConfig,
    targetState: row.target_state,
    ...(row.binding_id === null ? {} : { bindingId: row.binding_id }),
    ...(row.generation === null ? {} : { generation: row.generation }),
    ...(row.card_id === null ? {} : { cardId: row.card_id }),
    createdAt: row.created_at,
  };
}

function toWatch(row: RawWatchRow): Watch {
  return {
    id: row.watch_id,
    botId: row.bot_id,
    version: row.version,
    config: JSON.parse(row.config_json) as WatchConfig,
    state: row.state,
    createdAt: row.created_at,
  };
}

function toCheck(row: RawCheckRow): WatchCheck {
  return {
    checkId: row.check_id,
    botId: row.bot_id,
    action: row.action,
    watchId: row.watch_id,
    version: row.version,
    config: JSON.parse(row.config_json) as WatchConfig,
    targetState: row.target_state,
    ...(row.preview_json === null ? {} : { preview: JSON.parse(row.preview_json) as WatchCardPreview }),
    status: row.status,
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
    ...(row.card_id === null ? {} : { cardId: row.card_id }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toHit(row: RawHitRow): WatchHit {
  return {
    id: row.hit_id,
    bindingId: row.binding_id,
    generation: row.generation,
    seq: row.seq,
    watchId: row.watch_id,
    ...(row.bot_id === null ? {} : { botId: row.bot_id }),
    version: row.version,
    checkedAt: row.checked_at,
    asOf: row.as_of,
    value: row.value,
    ...(row.previous === null ? {} : { previous: row.previous }),
    disposition: row.disposition,
    ...(row.turn_key === null ? {} : { turnKey: row.turn_key }),
    ...(row.turn_request === null ? {} : { turnRequest: row.turn_request }),
    ...(row.turn_id === null ? {} : { turnId: row.turn_id }),
    turnCommitted: row.turn_committed === 1,
    ...(row.acked_at === null ? {} : { ackedAt: row.acked_at }),
    createdAt: row.created_at,
  };
}

/**
 * Isolated SQLite persistence for the price-watch plugin (`<hostStorageRoot>/host/watch.sqlite`).
 */
export class WatchPluginStore {
  readonly #db: DatabaseSync;
  readonly #path: string;
  #closed = false;

  constructor(dbPath: string) {
    this.#path = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    const { DatabaseSync: SqliteDatabaseSync } = loadSqlite();
    const db = new SqliteDatabaseSync(sqliteOpenPath(dbPath));
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      const current = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      if (current === 0) {
        const existing = db.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'",
        ).all() as { name: string }[];
        if (existing.length > 0) {
          throw new Error(`Watch store ${dbPath} has unversioned tables (${existing.map(r => r.name).join(', ')})`);
        }
        db.exec(`BEGIN IMMEDIATE;\n${SCHEMA_SQL}\nPRAGMA user_version = ${WATCH_STORE_SCHEMA_VERSION};\nCOMMIT;`);
      } else if (current !== WATCH_STORE_SCHEMA_VERSION) {
        throw new Error(`Unsupported watch store schema version ${current} in ${dbPath} (expected ${WATCH_STORE_SCHEMA_VERSION})`);
      }
      secureSqliteFiles(dbPath);
    } catch (error) {
      db.close();
      throw error;
    }
    this.#db = db;
  }

  get filePath(): string {
    return this.#path;
  }

  #tx<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.#db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // watch_settings
  // -------------------------------------------------------------------------

  watch(watchId: string): Watch | undefined {
    const row = this.#db.prepare(
      'SELECT watch_id, bot_id, version, config_json, state, created_at FROM watch_settings WHERE watch_id = ?',
    ).get(watchId) as RawWatchRow | undefined;
    return row ? toWatch(row) : undefined;
  }

  watchRows(botId?: string): Watch[] {
    const rows = (botId === undefined
      ? this.#db.prepare('SELECT watch_id, bot_id, version, config_json, state, created_at FROM watch_settings ORDER BY created_at ASC, watch_id ASC').all()
      : this.#db.prepare('SELECT watch_id, bot_id, version, config_json, state, created_at FROM watch_settings WHERE bot_id = ? ORDER BY created_at ASC, watch_id ASC').all(botId)) as unknown as RawWatchRow[];
    return rows.map(toWatch);
  }

  liveWatches(botId?: string): Watch[] {
    return this.watchRows(botId).filter(row => row.state !== 'removed');
  }

  /**
   * Single authority write into `watch_settings`: creates a watch or advances its
   * version/state. Ignores stale versions and writes to already-removed watches.
   */
  applyWatchWrite(
    botId: string,
    write: Pick<WatchCardWrite, 'watchId' | 'version' | 'config' | 'state'>,
    now: number,
  ): Watch | undefined {
    return this.#tx(() => this.#applyWatchWriteRaw(botId, write, now));
  }

  // -------------------------------------------------------------------------
  // watch_checks
  // -------------------------------------------------------------------------

  putWatchCheck(check: WatchCheck): void {
    this.#tx(() => {
      this.#db.prepare(`
        INSERT OR REPLACE INTO watch_checks
          (check_id, bot_id, action, watch_id, version, config_json, target_state, preview_json, status, error_code, card_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        check.checkId,
        check.botId,
        check.action,
        check.watchId,
        check.version,
        JSON.stringify(check.config),
        check.targetState,
        check.preview === undefined ? null : JSON.stringify(check.preview),
        check.status,
        check.errorCode ?? null,
        check.cardId ?? null,
        check.createdAt,
        check.updatedAt,
      );
    });
  }

  watchCheck(checkId: string): WatchCheck | undefined {
    const row = this.#db.prepare(
      'SELECT * FROM watch_checks WHERE check_id = ?',
    ).get(checkId) as RawCheckRow | undefined;
    return row ? toCheck(row) : undefined;
  }

  watchCheckByCard(cardId: string): WatchCheck | undefined {
    const row = this.#db.prepare(
      'SELECT * FROM watch_checks WHERE card_id = ?',
    ).get(cardId) as RawCheckRow | undefined;
    return row ? toCheck(row) : undefined;
  }

  watchChecks(status?: WatchCheckStatus): WatchCheck[] {
    const rows = (status === undefined
      ? this.#db.prepare('SELECT * FROM watch_checks ORDER BY created_at ASC, check_id ASC').all()
      : this.#db.prepare('SELECT * FROM watch_checks WHERE status = ? ORDER BY created_at ASC, check_id ASC').all(status)) as unknown as RawCheckRow[];
    return rows.map(toCheck);
  }

  updateWatchCheck(
    checkId: string,
    patch: {
      readonly status?: WatchCheckStatus;
      readonly preview?: WatchCardPreview;
      readonly errorCode?: string | null;
      readonly cardId?: string | null;
      readonly updatedAt: number;
    },
  ): WatchCheck | undefined {
    return this.#tx(() => {
      const current = this.watchCheck(checkId);
      if (!current) return undefined;
      const next: WatchCheck = {
        ...current,
        status: patch.status ?? current.status,
        ...(patch.preview !== undefined ? { preview: patch.preview } : current.preview !== undefined ? { preview: current.preview } : {}),
        ...(patch.errorCode === null ? {} : patch.errorCode !== undefined ? { errorCode: patch.errorCode } : current.errorCode !== undefined ? { errorCode: current.errorCode } : {}),
        ...(patch.cardId === null ? {} : patch.cardId !== undefined ? { cardId: patch.cardId } : current.cardId !== undefined ? { cardId: current.cardId } : {}),
        updatedAt: patch.updatedAt,
      };
      this.#db.prepare(`
        UPDATE watch_checks
           SET status = ?, preview_json = ?, error_code = ?, card_id = ?, updated_at = ?
         WHERE check_id = ?
      `).run(
        next.status,
        next.preview === undefined ? null : JSON.stringify(next.preview),
        next.errorCode ?? null,
        next.cardId ?? null,
        next.updatedAt,
        checkId,
      );
      return next;
    });
  }

  deleteWatchCheck(checkId: string): boolean {
    return this.#tx(() => {
      const res = this.#db.prepare('DELETE FROM watch_checks WHERE check_id = ?').run(checkId);
      return Number(res.changes) > 0;
    });
  }

  // -------------------------------------------------------------------------
  // watch_pending_writes (Durable in-flight/uncertain config write tracking)
  // -------------------------------------------------------------------------

  putPendingWrite(write: WatchPendingWrite): void {
    this.#tx(() => {
      this.#db.prepare(`
        INSERT OR REPLACE INTO watch_pending_writes
          (watch_id, bot_id, action, version, config_json, target_state, binding_id, generation, card_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        write.watchId,
        write.botId,
        write.action,
        write.version,
        JSON.stringify(write.config),
        write.targetState,
        write.bindingId ?? null,
        write.generation ?? null,
        write.cardId ?? null,
        write.createdAt,
      );
    });
  }

  pendingWrite(watchId: string, bindingId?: string, generation?: number): WatchPendingWrite | undefined {
    const row = this.#db.prepare('SELECT * FROM watch_pending_writes WHERE watch_id = ?').get(watchId) as RawPendingWriteRow | undefined;
    if (!row) return undefined;
    if (bindingId !== undefined && row.binding_id !== null && row.binding_id !== bindingId) return undefined;
    if (generation !== undefined && row.generation !== null && row.generation !== generation) return undefined;
    return toPendingWrite(row);
  }

  pendingWrites(bindingId?: string, generation?: number): WatchPendingWrite[] {
    const rows = this.#db.prepare('SELECT * FROM watch_pending_writes ORDER BY created_at ASC, watch_id ASC').all() as unknown as RawPendingWriteRow[];
    return rows.map(toPendingWrite).filter(pw =>
      (bindingId === undefined || pw.bindingId === undefined || pw.bindingId === bindingId)
      && (generation === undefined || pw.generation === undefined || pw.generation === generation));
  }

  /**
   * Retires pending config writes bound to a disconnected/abandoned Worker binding (or all pending writes when
   * `bindingId` is omitted, e.g. recovering via disconnect from a damaged binding record) and reclassifies any
   * `'awaiting_write'` hits for those watches (`GK-003`). The checks of their cards become `cancelled`.
   */
  retirePendingWritesForBinding(bindingId: string | undefined, input: RecordInboxPageInput): number {
    return this.#tx(() => {
      const rows = (bindingId === undefined
        ? this.#db.prepare('SELECT watch_id, card_id FROM watch_pending_writes').all()
        : this.#db.prepare('SELECT watch_id, card_id FROM watch_pending_writes WHERE binding_id = ? OR binding_id IS NULL').all(bindingId)
      ) as unknown as { watch_id: string; card_id: string | null }[];
      if (rows.length === 0) return 0;
      if (bindingId === undefined) {
        this.#db.prepare('DELETE FROM watch_pending_writes').run();
      } else {
        this.#db.prepare('DELETE FROM watch_pending_writes WHERE binding_id = ? OR binding_id IS NULL').run(bindingId);
      }
      for (const row of rows) {
        if (row.card_id !== null) this.#endCheck(row.card_id, 'cancelled', input.now);
        this.#reclassifyAwaitingHits(row.watch_id, input);
      }
      return rows.length;
    });
  }

  /**
   * Atomically commits a confirmed pending write into `watch_settings`, clears `watch_pending_writes`,
   * marks the check of its card as `applied`, and re-classifies any `'awaiting_write'` hits for `watchId` against the
   * newly committed watch row.
   */
  completePendingWrite(watchId: string, input: RecordInboxPageInput): Watch | undefined {
    return this.#tx(() => {
      const pw = this.pendingWrite(watchId);
      if (!pw) return undefined;
      const watch = this.#applyWatchWriteRaw(pw.botId, {
        watchId: pw.watchId,
        version: pw.version,
        config: pw.config,
        state: pw.targetState,
      }, input.now);
      this.#db.prepare('DELETE FROM watch_pending_writes WHERE watch_id = ?').run(watchId);
      if (pw.cardId !== undefined) this.#endCheck(pw.cardId, 'applied', input.now);
      this.#reclassifyAwaitingHits(watchId, input);
      return watch;
    });
  }

  /**
   * Atomically clears a rejected/unapplied pending write and re-classifies any `'awaiting_write'` hits
   * for `watchId` against the current `watch_settings` row.
   */
  clearPendingWrite(watchId: string, input: RecordInboxPageInput): number {
    return this.#tx(() => {
      this.#db.prepare('DELETE FROM watch_pending_writes WHERE watch_id = ?').run(watchId);
      return this.#reclassifyAwaitingHits(watchId, input);
    });
  }

  #endCheck(cardId: string, status: Extract<WatchCheckStatus, 'applied' | 'cancelled'>, now: number): void {
    this.#db.prepare('UPDATE watch_checks SET status = ?, updated_at = ? WHERE card_id = ?').run(status, now, cardId);
  }

  #applyWatchWriteRaw(botId: string, write: Pick<WatchCardWrite, 'watchId' | 'version' | 'config' | 'state'>, now: number): Watch | undefined {
    const existing = this.watch(write.watchId);
    if (!existing) {
      if (write.state === 'removed') return undefined;
      this.#db.prepare(
        'INSERT INTO watch_settings (watch_id, bot_id, version, config_json, state, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(write.watchId, botId, write.version, JSON.stringify(write.config), write.state, now);
      return this.watch(write.watchId);
    }
    if (existing.state === 'removed' || write.version < existing.version) return existing;
    if (write.version === existing.version && write.state === existing.state) return existing;
    const configJson = write.version > existing.version ? JSON.stringify(write.config) : JSON.stringify(existing.config);
    this.#db.prepare(
      'UPDATE watch_settings SET version = ?, config_json = ?, state = ? WHERE watch_id = ?',
    ).run(write.version, configJson, write.state, write.watchId);
    return this.watch(write.watchId);
  }

  #reclassifyAwaitingHits(watchId: string, input: RecordInboxPageInput): number {
    const rows = this.#db.prepare(`
      SELECT *
        FROM watch_hits
       WHERE watch_id = ? AND disposition = 'awaiting_write' AND turn_committed = 0
       ORDER BY binding_id ASC, generation ASC, seq ASC
    `).all(watchId) as unknown as RawHitRow[];
    if (rows.length === 0) return 0;

    const watch = this.watch(watchId);
    const pendingByBinding = new Map<string, RawHitRow[]>();
    const setTerminal = this.#db.prepare(`
      UPDATE watch_hits
         SET bot_id = ?, disposition = ?, turn_committed = 1
       WHERE hit_id = ? AND turn_committed = 0
    `);
    const setPending = this.#db.prepare(`
      UPDATE watch_hits
         SET bot_id = ?, disposition = 'pending', turn_key = ?, turn_request = ?, turn_attempt_started = 0, turn_committed = 0
       WHERE hit_id = ? AND turn_committed = 0
    `);

    for (const row of rows) {
      const disposition: WatchHitDisposition = !watch
        ? 'unknown_watch'
        : watch.state === 'removed'
          ? 'removed'
          : row.version !== watch.version
            ? 'superseded'
            : watch.state === 'paused'
              ? 'paused'
              : !input.isBotActive(watch.botId)
                ? 'bot_inactive'
                : 'pending';
      if (disposition === 'pending') {
        const list = pendingByBinding.get(row.binding_id) ?? [];
        list.push(row);
        pendingByBinding.set(row.binding_id, list);
      } else {
        setTerminal.run(watch?.botId ?? null, disposition, row.hit_id);
      }
    }

    if (watch && pendingByBinding.size > 0) {
      const source = input.catalog.find(entry => entry.id === watch.config.source.id);
      for (const entries of pendingByBinding.values()) {
        const turnKey = watchTurnKey(entries[0]!.hit_id);
        const turnRequest = watchRequest(
          watch,
          source,
          entries.map(row => ({
            generation: row.generation,
            seq: row.seq,
            watchId: row.watch_id,
            version: row.version,
            checkedAt: row.checked_at,
            asOf: row.as_of,
            value: row.value,
            previous: row.previous,
          })),
        );
        for (const row of entries) {
          setPending.run(watch.botId, turnKey, turnRequest, row.hit_id);
        }
      }
    }
    return rows.length;
  }

  // -------------------------------------------------------------------------
  // watch_cursors & watch_hits (Crash-safe hit-confirm-once persistence)
  // -------------------------------------------------------------------------

  cursor(bindingId: string): WatchCursor | undefined {
    const row = this.#db.prepare(
      'SELECT binding_id, generation, highest_seq, updated_at FROM watch_cursors WHERE binding_id = ?',
    ).get(bindingId) as { binding_id: string; generation: number; highest_seq: number; updated_at: number } | undefined;
    if (!row) return undefined;
    return { bindingId: row.binding_id, generation: row.generation, highestSeq: row.highest_seq, updatedAt: row.updated_at };
  }

  /**
   * Step 1 of the hit-confirm-once protocol: in ONE `BEGIN IMMEDIATE` transaction,
   * reject stale generations and already-seen sequences, advance `watch_cursors`,
   * classify each unseen hit, group pending hits by `watchId`, compute deterministic
   * `turn_key = watchTurnKey(firstHitId)` and freeze `turn_request` onto `watch_hits`
   * with `turn_committed = 0`.
   *
   * Must commit BEFORE the Host turn-start API is called and BEFORE Worker ack.
   */
  recordInboxPage(
    bindingId: string,
    hits: readonly WatchInboxHit[],
    input: RecordInboxPageInput,
  ): RecordInboxPageResult {
    return this.#tx(() => {
      const currentCursor = this.cursor(bindingId);
      let cursorGen = currentCursor?.generation ?? 0;
      let cursorSeq = currentCursor?.highestSeq ?? 0;

      const sorted = [...hits].sort((a, b) => a.generation - b.generation || a.seq - b.seq);
      const unseen: { hit: WatchInboxHit; hitId: string; watch: Watch | undefined; disposition: WatchHitDisposition }[] = [];

      for (const hit of sorted) {
        if (hit.generation < cursorGen) continue;
        if (hit.generation === cursorGen && hit.seq <= cursorSeq) continue;
        cursorGen = hit.generation;
        cursorSeq = hit.seq;
        const hitId = watchHitId(bindingId, hit.generation, hit.seq);
        const pendingWrite = this.pendingWrite(hit.watchId, bindingId, hit.generation);
        const watch = this.watch(hit.watchId);
        const disposition: WatchHitDisposition = pendingWrite !== undefined
          ? 'awaiting_write'
          : !watch
            ? 'unknown_watch'
            : watch.state === 'removed'
              ? 'removed'
              : hit.version !== watch.version
                ? 'superseded'
                : watch.state === 'paused'
                  ? 'paused'
                  : !input.isBotActive(watch.botId)
                    ? 'bot_inactive'
                    : 'pending';
        unseen.push({ hit, hitId, watch, disposition });
      }

      if (unseen.length === 0) {
        return { added: 0, pendingGroups: [] };
      }

      this.#db.prepare(`
        INSERT OR REPLACE INTO watch_cursors (binding_id, generation, highest_seq, updated_at)
        VALUES (?, ?, ?, ?)
      `).run(bindingId, cursorGen, cursorSeq, input.now);

      const insertHit = this.#db.prepare(`
        INSERT INTO watch_hits
          (hit_id, binding_id, generation, seq, watch_id, bot_id, version, checked_at, as_of, value, previous, disposition, turn_key, turn_request, turn_id, turn_attempt_started, turn_committed, turn_committed_seq, acked_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?)
      `);

      // Group pending hits by watchId while preserving ascending (generation, seq) order.
      const pendingByWatch = new Map<string, typeof unseen>();
      for (const entry of unseen) {
        if (entry.disposition === 'pending') {
          const list = pendingByWatch.get(entry.hit.watchId) ?? [];
          list.push(entry);
          pendingByWatch.set(entry.hit.watchId, list);
        } else {
          insertHit.run(
            entry.hitId,
            bindingId,
            entry.hit.generation,
            entry.hit.seq,
            entry.hit.watchId,
            entry.watch?.botId ?? null,
            entry.hit.version,
            entry.hit.checkedAt,
            entry.hit.asOf,
            entry.hit.value,
            entry.hit.previous,
            entry.disposition,
            null,
            null,
            null,
            entry.disposition === 'awaiting_write' ? 0 : 1,
            input.now,
          );
        }
      }

      const pendingGroups: PendingWatchTurnGroup[] = [];
      for (const [watchId, entries] of pendingByWatch) {
        const watch = entries[0]!.watch!;
        const source = input.catalog.find(entry => entry.id === watch.config.source.id);
        const turnKey = watchTurnKey(entries[0]!.hitId);
        const turnRequest = watchRequest(watch, source, entries.map(entry => entry.hit));
        const hitIds: string[] = [];
        for (const entry of entries) {
          hitIds.push(entry.hitId);
          insertHit.run(
            entry.hitId,
            bindingId,
            entry.hit.generation,
            entry.hit.seq,
            watchId,
            watch.botId,
            entry.hit.version,
            entry.hit.checkedAt,
            entry.hit.asOf,
            entry.hit.value,
            entry.hit.previous,
            'pending',
            turnKey,
            turnRequest,
            null,
            0,
            input.now,
          );
        }
        pendingGroups.push({
          turnKey,
          bindingId,
          generation: entries[0]!.hit.generation,
          watchId,
          botId: watch.botId,
          version: entries[0]!.hit.version,
          attemptStarted: false,
          turnRequest,
          hitIds,
        });
      }

      return { added: unseen.length, pendingGroups };
    });
  }

  /** Fast indexed check for any uncommitted pending hit group (`disposition = 'pending' AND turn_committed = 0`). */
  hasPendingTurnGroups(): boolean {
    const row = this.#db.prepare(`
      SELECT 1 AS found
        FROM watch_hits
       WHERE disposition = 'pending' AND turn_committed = 0
       LIMIT 1
    `).get() as { found: number } | undefined;
    return row !== undefined;
  }

  /** Reads all uncommitted pending hit groups (`disposition = 'pending' AND turn_committed = 0`), oldest first. */
  pendingTurnGroups(): PendingWatchTurnGroup[] {
    const rows = this.#db.prepare(`
      SELECT hit_id, binding_id, generation, watch_id, bot_id, version, turn_attempt_started, turn_key, turn_request
        FROM watch_hits
       WHERE disposition = 'pending' AND turn_committed = 0
       ORDER BY created_at ASC, generation ASC, seq ASC
    `).all() as unknown as {
      hit_id: string;
      binding_id: string;
      generation: number;
      watch_id: string;
      bot_id: string;
      version: number;
      turn_attempt_started: number;
      turn_key: string;
      turn_request: string;
    }[];

    const groups = new Map<string, { bindingId: string; generation: number; watchId: string; botId: string; version: number; attemptStarted: boolean; turnRequest: string; hitIds: string[] }>();
    for (const row of rows) {
      const existing = groups.get(row.turn_key);
      if (existing) {
        existing.hitIds.push(row.hit_id);
        if (row.turn_attempt_started === 1) existing.attemptStarted = true;
      } else {
        groups.set(row.turn_key, {
          bindingId: row.binding_id,
          generation: row.generation,
          watchId: row.watch_id,
          botId: row.bot_id,
          version: row.version,
          attemptStarted: row.turn_attempt_started === 1,
          turnRequest: row.turn_request,
          hitIds: [row.hit_id],
        });
      }
    }
    return [...groups.entries()].map(([turnKey, group]) => ({ turnKey, ...group }));
  }

  /** Marks that Host Turn admission has been attempted for `turnKey` so crash recovery reconciles idempotently (`F5`). */
  markTurnAttemptStarted(turnKey: string): number {
    return this.#tx(() => {
      const res = this.#db.prepare(`
        UPDATE watch_hits
           SET turn_attempt_started = 1
         WHERE turn_key = ? AND turn_committed = 0 AND turn_attempt_started = 0
      `).run(turnKey);
      return Number(res.changes);
    });
  }

  /** Step 3: marks a turn group durably committed locally after the Host turn-start API returns `turnId`. */
  commitTurnGroup(turnKey: string, turnId: string): number {
    return this.#tx(() => {
      const nextSeq = (this.#db.prepare(
        'SELECT COALESCE(MAX(turn_committed_seq), 0) + 1 AS next_seq FROM watch_hits',
      ).get() as { next_seq: number }).next_seq;
      const res = this.#db.prepare(`
        UPDATE watch_hits
           SET disposition = 'turn', turn_id = ?, turn_attempt_started = 1, turn_committed = 1, turn_committed_seq = ?
         WHERE turn_key = ? AND turn_committed = 0
      `).run(turnId, nextSeq, turnKey);
      return Number(res.changes);
    });
  }

  /** Marks an uncommitted group permanently non-deliverable (e.g. Bot archived or watch removed before admission). */
  abandonTurnGroup(turnKey: string, disposition: Exclude<WatchHitDisposition, 'pending' | 'awaiting_write' | 'turn'>): number {
    return this.#tx(() => {
      const res = this.#db.prepare(`
        UPDATE watch_hits
           SET disposition = ?, turn_committed = 1
         WHERE turn_key = ? AND turn_committed = 0
      `).run(disposition, turnKey);
      return Number(res.changes);
    });
  }

  /** Fast indexed check for any uncommitted hit (`turn_committed = 0`, including both `'pending'` and `'awaiting_write'`). */
  hasUncommittedHits(): boolean {
    const row = this.#db.prepare(`
      SELECT 1 AS found
        FROM watch_hits
       WHERE turn_committed = 0
       LIMIT 1
    `).get() as { found: number } | undefined;
    return row !== undefined;
  }

  /**
   * Returns a coded refusal string when plugin-owned watch state blocks Topology L -> H switch export
   * (`docs/spec.md` Watch plugin §Topology H, ADR-059 D6), or `undefined` when clean to export.
   */
  switchExportRefusal(): string | undefined {
    if (this.liveWatches().length > 0) return 'watch_topology_unsupported: live watches exist';
    if (this.hasUncommittedHits()) return 'watch_topology_unsupported: pending watch hits exist';
    if (this.watchChecks('checking').length > 0) return 'watch_topology_unsupported: pending watch dry-run checks exist';
    if (this.pendingWrites().length > 0) return 'watch_topology_unsupported: pending watch config writes exist';
    return undefined;
  }

  /** Fast indexed check for any committed/terminal hit awaiting Worker ack (`turn_committed = 1 AND acked_at IS NULL`). */
  hasUnackedCommittedHits(bindingId: string, generation: number): boolean {
    const row = this.#db.prepare(`
      SELECT 1 AS found
        FROM watch_hits
       WHERE binding_id = ? AND generation = ? AND turn_committed = 1 AND acked_at IS NULL
       LIMIT 1
    `).get(bindingId, generation) as { found: number } | undefined;
    return row !== undefined;
  }

  /**
   * Highest contiguous `seq` for `(bindingId, generation)` whose hits have all been durably committed
   * (either turned into a Host Turn or resolved to a terminal disposition). Returns `0` when the earliest
   * uncommitted hit blocks acknowledgment (`F1`, ADR-059 D6).
   */
  contiguousCommittedSeq(bindingId: string, generation: number): number {
    const firstOpen = this.#db.prepare(`
      SELECT MIN(seq) AS seq
        FROM watch_hits
       WHERE binding_id = ? AND generation = ? AND turn_committed = 0
    `).get(bindingId, generation) as { seq: number | null };
    const row = (firstOpen.seq === null
      ? this.#db.prepare(`
        SELECT MAX(seq) AS seq
          FROM watch_hits
         WHERE binding_id = ? AND generation = ? AND turn_committed = 1
      `).get(bindingId, generation)
      : this.#db.prepare(`
        SELECT MAX(seq) AS seq
          FROM watch_hits
         WHERE binding_id = ? AND generation = ? AND turn_committed = 1 AND seq < ?
      `).get(bindingId, generation, firstOpen.seq)) as { seq: number | null };
    return row.seq ?? 0;
  }

  /** Records the Worker ack timestamp on hits `seq <= through` of `(bindingId, generation)`. */
  markAcked(bindingId: string, generation: number, through: number, now: number): number {
    return this.#tx(() => {
      const res = this.#db.prepare(`
        UPDATE watch_hits
           SET acked_at = ?
         WHERE binding_id = ? AND generation = ? AND seq <= ? AND acked_at IS NULL
      `).run(now, bindingId, generation, through);
      return Number(res.changes);
    });
  }

  hits(watchId?: string): WatchHit[] {
    const rows = (watchId === undefined
      ? this.#db.prepare('SELECT * FROM watch_hits ORDER BY generation ASC, seq ASC').all()
      : this.#db.prepare('SELECT * FROM watch_hits WHERE watch_id = ? ORDER BY generation ASC, seq ASC').all(watchId)) as unknown as RawHitRow[];
    return rows.map(toHit);
  }

  /** Distinct committed hit Turns delivered for `watchId`. */
  countHitTurns(watchId: string): number {
    const row = this.#db.prepare(
      'SELECT COUNT(DISTINCT turn_id) AS count FROM watch_hits WHERE watch_id = ? AND turn_id IS NOT NULL',
    ).get(watchId) as { count: number };
    return Number(row.count);
  }

  /** Whether `turnId` was created by a committed watch hit in this plugin store. */
  hasHitTurn(turnId: string): boolean {
    const row = this.#db.prepare(
      'SELECT 1 AS found FROM watch_hits WHERE turn_id = ? LIMIT 1',
    ).get(turnId) as { found: number } | undefined;
    return row !== undefined;
  }

  /** Most recent committed hit Turn id for `watchId`, ordered by monotonic local commit sequence (`F6`, ADR-059 D8). */
  latestHitTurnId(watchId: string): string | undefined {
    const row = this.#db.prepare(`
      SELECT turn_id
        FROM watch_hits
       WHERE watch_id = ? AND turn_id IS NOT NULL
       ORDER BY turn_committed_seq DESC, created_at DESC, generation DESC, seq DESC
       LIMIT 1
    `).get(watchId) as { turn_id: string } | undefined;
    return row?.turn_id;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#db.close();
  }
}
