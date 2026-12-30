import {
  type Attempt,
  type AttemptId,
  type InstallationId,
  type Queue,
  type QueueKey,
  type Run,
  type RunId,
  type TenantId,
  runQueueKey,
  runWake,
} from '@byok-sdk/kernel';
import {
  deserializeRun,
  runAttemptId,
  runAttemptIds,
  runQueuedAt,
  serializeRun,
} from '@byok-sdk/kernel/internal';
import {
  type Commit,
  type Delivery,
  type Due,
  type Mail,
  type News,
  ObjectNotHereError,
  RUN_ATTEMPT_EXTENSION_AREA,
  HELD_BY_NO_RUN,
  ROW_REFERENCE_KIND,
  RUN_REFERENCE_KIND,
  type RowChange,
  type RunChange,
  type RunStore,
  type Scope,
  StoreConflictError,
  StoreNotRegisteredError,
  type Versioned,
  mailAttempt,
  rowReferenceId,
  runLaneKey,
  validateRunCommit,
} from '../../run-store.js';
import type { Clock } from '../../stores.js';
import { RunNews } from '../run-news.js';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
  checkRowInTx,
  loadRowFromDb,
  putRowInTx,
  SqliteExtensionRowStore,
  type SqliteRowRunner,
} from './extension-rows.js';
import { pinValidatedReferenceInTransaction, releaseReferencesInTransaction } from './objects.js';

function prepareBigInt(db: DatabaseSync, sql: string): StatementSync {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  return stmt;
}

function asBigInt(value: unknown): bigint {
  return typeof value === 'bigint' ? value : BigInt(String(value));
}

function asRevision(value: unknown): number {
  const num = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error(`Invalid queue revision: ${String(value)}`);
  }
  return num;
}

function readRunFromDb(db: DatabaseSync, tenant: TenantId, runId: RunId): Run | null {
  const row = db.prepare('SELECT body FROM runs WHERE tenant_id = ? AND id = ?')
    .get(tenant, runId) as { body: string } | undefined;
  return row === undefined ? null : deserializeRun(row.body);
}

function readQueueFromDb(
  db: DatabaseSync,
  tenant: TenantId,
  key: QueueKey,
): Versioned<Queue> | null {
  const lane = runLaneKey(key.home);
  const stmt = prepareBigInt(
    db,
    `SELECT revision, last, holder FROM queues
     WHERE tenant_id = ? AND installation = ? AND agent = ? AND lane = ?`,
  );
  const row = stmt.get(tenant, key.installation, key.agent, lane) as
    | { revision: bigint; last: bigint; holder: string | null }
    | undefined;
  if (row === undefined) return null;
  return {
    revision: asRevision(row.revision),
    value: {
      holder: row.holder === null ? null : String(row.holder) as RunId,
      last: asBigInt(row.last),
    },
  };
}

function readAttemptFromDb(
  db: DatabaseSync,
  tenant: TenantId,
  attemptId: AttemptId,
): Versioned<Attempt> | null {
  const row = loadRowFromDb(db, tenant, RUN_ATTEMPT_EXTENSION_AREA, attemptId);
  if (row === null) return null;
  return {
    revision: row.revision,
    value: JSON.parse(row.value) as Attempt,
  };
}

function assertDeviceRegisteredInTx(db: DatabaseSync, tenant: TenantId, installation: InstallationId): void {
  const row = db.prepare(
    'SELECT 1 FROM device_directory WHERE tenant_id = ? AND device_id = ? AND revoked IS NULL',
  ).get(tenant, installation);
  if (row === undefined) {
    throw new StoreNotRegisteredError(installation);
  }
}

function putQueueInTx(
  db: DatabaseSync,
  tenant: TenantId,
  write: RunChange,
  queue: Queue,
): void {
  const lane = runLaneKey(write.key.home);
  const holder: SQLInputValue = queue.holder;
  if (write.expectedQueue === null) {
    const res = db.prepare(
      `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
       VALUES (?, ?, ?, ?, 1, ?, ?) ON CONFLICT DO NOTHING`,
    ).run(tenant, write.key.installation, write.key.agent, lane, queue.last, holder);
    if (Number(res.changes) !== 1) {
      throw new StoreConflictError(`Queue ${write.key.installation}/${write.key.agent}/${lane} already exists`);
    }
  } else {
    const res = db.prepare(
      `UPDATE queues SET revision = revision + 1, last = ?, holder = ?
       WHERE tenant_id = ? AND installation = ? AND agent = ? AND lane = ? AND revision = ?`,
    ).run(queue.last, holder, tenant, write.key.installation, write.key.agent, lane, write.expectedQueue);
    if (Number(res.changes) !== 1) {
      throw new StoreConflictError(
        `Queue revision conflict on ${write.key.installation}/${write.key.agent}/${lane} (expected ${write.expectedQueue})`,
      );
    }
  }
}

function putRunInTx(
  db: DatabaseSync,
  tenant: TenantId,
  run: Run,
  request: string | undefined,
): void {
  const id = run.submission.id;
  const queuedAt: SQLInputValue = runQueuedAt(run);
  const wake: SQLInputValue = runWake(run);
  const body = serializeRun(run);
  if (request === undefined) {
    const ended: SQLInputValue = run.ended;
    const res = db.prepare(
      `UPDATE runs SET queued_at = ?, wake = ?, ended = ?, body = ?
       WHERE tenant_id = ? AND id = ?`,
    ).run(queuedAt, wake, ended, body, tenant, id);
    if (Number(res.changes) !== 1) {
      throw new StoreConflictError(`Run ${id} does not exist for update`);
    }
    return;
  }
  const key = runQueueKey(run.submission);
  const lane = runLaneKey(key.home);
  const res = db.prepare(
    `INSERT INTO runs (tenant_id, id, installation, agent, lane, queued_at, wake, body)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
  ).run(tenant, id, key.installation, key.agent, lane, queuedAt, wake, body);
  if (Number(res.changes) !== 1) {
    throw new StoreConflictError(`Run ${id} already exists`);
  }
  db.prepare(
    'INSERT INTO requests (tenant_id, run, body) VALUES (?, ?, ?)',
  ).run(tenant, id, request);
  assertDeviceRegisteredInTx(db, tenant, key.installation);
}

function putAttemptInTx(
  db: DatabaseSync,
  tenant: TenantId,
  attempt: Attempt,
  expectedRevision: number | null,
): void {
  putRowInTx(
    db,
    tenant,
    {
      area: RUN_ATTEMPT_EXTENSION_AREA,
      key: attempt.id,
      expected: expectedRevision,
      body: JSON.stringify(attempt),
    },
  );
}

function deliverInTx(db: DatabaseSync, tenant: TenantId, installation: InstallationId, mail: Mail): void {
  const { last_seq: seq } = db.prepare(
    `INSERT INTO streams (tenant_id, installation, last_seq) VALUES (?, ?, 1)
     ON CONFLICT (tenant_id, installation) DO UPDATE SET last_seq = last_seq + 1 RETURNING last_seq`,
  ).get(tenant, installation) as { last_seq: number };
  db.prepare('INSERT INTO mailbox (tenant_id, installation, seq, attempt, body) VALUES (?, ?, ?, ?, ?)')
    .run(tenant, installation, seq, mailAttempt(mail), JSON.stringify(mail));
}

/** Writes a row together with what it holds. */
function putHoldingRowInTx(
  db: DatabaseSync,
  tenant: TenantId,
  row: RowChange,
  now: string,
): void {
  putRowInTx(db, tenant, row);
  if (row.holds === undefined) return;
  const id = rowReferenceId(row);
  releaseReferencesInTransaction(db, tenant, ROW_REFERENCE_KIND, id, now);
  for (const object of row.holds) {
    if (!pinValidatedReferenceInTransaction(db, tenant, { ...object, refKind: ROW_REFERENCE_KIND }, id, now)) {
      throw new ObjectNotHereError(object.hash);
    }
  }
}

function readDueRunsFromDb(
  db: DatabaseSync,
  column: 'wake' | 'ended',
  until: bigint,
  options?: { readonly after?: Due; readonly limit?: number },
): Due[] {
  const limit = options?.limit ?? 1000;
  const afterAt = options?.after ? options.after.at : -1n;
  const afterTenant = options?.after ? options.after.tenantId : '';
  const afterRun = options?.after ? options.after.runId : '';
  const stmt = prepareBigInt(
    db,
    `SELECT ${column} AS at, tenant_id, id FROM runs
     WHERE ${column} IS NOT NULL AND ${column} <= ?
       AND (${column} > ? OR (${column} = ? AND (tenant_id > ? OR (tenant_id = ? AND id > ?))))
     ORDER BY ${column}, tenant_id, id LIMIT ?`,
  );
  const rows = stmt.all(until, afterAt, afterAt, afterTenant, afterTenant, afterRun, limit) as {
    at: bigint;
    tenant_id: string;
    id: string;
  }[];
  return rows.map((row) => ({
    at: asBigInt(row.at),
    tenantId: String(row.tenant_id) as TenantId,
    runId: String(row.id) as RunId,
  }));
}

/**
 * Unified SQLite {@link RunStore} & {@link ExtensionRowStore} over the
 * tables (`runs`, `requests`, `queues`, `extension_rows`, `extension_places`).
 * Every `commit()` writes queues, runs, requests, attempts, checked/changed
 * extension rows, index places, and mailbox messages in ONE `BEGIN IMMEDIATE` transaction.
 */
export class SqliteRunStore extends SqliteExtensionRowStore implements RunStore {
  private readonly news = new RunNews();

  constructor(runner: SqliteRowRunner, private readonly clock: Clock) {
    super(runner);
  }

  loadRun(tenant: TenantId, runId: RunId): Promise<Run | null> {
    return this.runner.run((db) => readRunFromDb(db, tenant, runId));
  }

  loadRequest(tenant: TenantId, runId: RunId): Promise<string | null> {
    return this.runner.run((db) => {
      const row = db.prepare('SELECT body FROM requests WHERE tenant_id = ? AND run = ?')
        .get(tenant, runId) as { body: string } | undefined;
      return row === undefined ? null : row.body;
    });
  }

  loadQueue(tenant: TenantId, key: QueueKey): Promise<Versioned<Queue> | null> {
    return this.runner.run((db) => readQueueFromDb(db, tenant, key));
  }

  loadAttempt(tenant: TenantId, attemptId: AttemptId): Promise<Versioned<Attempt> | null> {
    return this.runner.run((db) => readAttemptFromDb(db, tenant, attemptId));
  }

  scope(tenant: TenantId, runId: RunId, attemptId?: AttemptId): Promise<Scope | null> {
    return this.runner.run((db) => {
      const run = readRunFromDb(db, tenant, runId);
      if (run === null) return null;
      const key = runQueueKey(run.submission);
      const queue = readQueueFromDb(db, tenant, key);
      if (queue === null) {
        throw new Error(`Invariant violation: run ${runId} has no queue row`);
      }
      const lane = runLaneKey(key.home);
      const nextRow = db.prepare(
        `SELECT body FROM runs
         WHERE tenant_id = ? AND installation = ? AND agent = ? AND lane = ?
           AND queued_at IS NOT NULL
         ORDER BY queued_at LIMIT 1`,
      ).get(tenant, key.installation, key.agent, lane) as { body: string } | undefined;
      const targetAttempt = attemptId ?? runAttemptId(run) ?? undefined;
      const attempt = targetAttempt === undefined ? null : readAttemptFromDb(db, tenant, targetAttempt);
      return {
        run,
        queue,
        attempt,
        next: nextRow === undefined ? null : deserializeRun(nextRow.body),
      };
    });
  }

  async commit(tenant: TenantId, commit: Commit): Promise<void> {
    validateRunCommit(commit);
    await this.runner.transaction((db) => {
      if (commit.mail !== undefined) assertDeviceRegisteredInTx(db, tenant, commit.mail.installation);
      for (const write of commit.runs) {
        if (write.change.queue !== null) {
          putQueueInTx(db, tenant, write, write.change.queue);
        }
        for (const run of write.change.runs) {
          putRunInTx(db, tenant, run, write.request);
        }
        if (write.change.attempt !== null) {
          putAttemptInTx(db, tenant, write.change.attempt, write.expectedAttempt);
        }
        if (write.change.started !== null) {
          putAttemptInTx(db, tenant, write.change.started, null);
        }
        for (const message of write.change.messages) {
          deliverInTx(db, tenant, write.key.installation, { kind: 'attempt', message });
        }
      }
      for (const check of commit.checks) {
        checkRowInTx(db, tenant, check);
      }
      const now = this.clock.now().toISOString();
      for (const row of commit.rows) {
        putHoldingRowInTx(db, tenant, row, now);
      }
      const request = db.prepare('SELECT 1 FROM requests WHERE tenant_id = ? AND run = ?');
      for (const { run, ifHere, ...object } of commit.holds ?? []) {
        if (request.get(tenant, run) === undefined) throw new StoreConflictError(HELD_BY_NO_RUN);
        const isHeld = pinValidatedReferenceInTransaction(db, tenant, { ...object, refKind: RUN_REFERENCE_KIND }, run, now);
        if (!isHeld && ifHere !== true) {
          throw new ObjectNotHereError(object.hash);
        }
      }
      if (commit.mail !== undefined) {
        deliverInTx(db, tenant, commit.mail.installation, { kind: 'row', ...commit.mail.mail });
      }
    });
    this.news.tellTenant(tenant);
    for (const write of commit.runs) {
      if (write.change.messages.length > 0) this.news.tell(tenant, write.key.installation);
    }
    if (commit.mail !== undefined) this.news.tell(tenant, commit.mail.installation);
  }

  override writeRows(...[tenant, { checks = [], rows }]: Parameters<RunStore['writeRows']>): Promise<void> {
    return this.commit(tenant, { runs: [], checks, rows });
  }

  deliveries(tenant: TenantId, installation: InstallationId, after: number, limit: number): Promise<readonly Delivery[]> {
    return this.runner.run((db) => {
      const rows = db.prepare(
        'SELECT seq, body FROM mailbox WHERE tenant_id = ? AND installation = ? AND seq > ? ORDER BY seq LIMIT ?',
      ).all(tenant, installation, after, limit) as { seq: number; body: string }[];
      return rows.map((row) => ({ seq: row.seq, mail: JSON.parse(row.body) as Mail }));
    });
  }

  delivered(tenant: TenantId, installation: InstallationId): Promise<number> {
    return this.runner.run((db) => {
      const row = db.prepare('SELECT delivered_seq FROM streams WHERE tenant_id = ? AND installation = ?')
        .get(tenant, installation) as { delivered_seq: number } | undefined;
      return row?.delivered_seq ?? 0;
    });
  }

  async markDelivered(tenant: TenantId, installation: InstallationId, upTo: number): Promise<void> {
    await this.runner.transaction((db) => {
      db.prepare('UPDATE streams SET delivered_seq = ? WHERE tenant_id = ? AND installation = ? AND delivered_seq < ?')
        .run(upTo, tenant, installation, upTo);
    });
  }

  async dropAcknowledged(tenant: TenantId, installation: InstallationId, upTo: number): Promise<void> {
    const acknowledged = 'FROM mailbox WHERE tenant_id = ? AND installation = ? AND attempt IS NULL AND seq <= ?';
    const found = await this.runner.run((db) =>
      db.prepare(`SELECT 1 ${acknowledged} LIMIT 1`).get(tenant, installation, upTo));
    if (found === undefined) return;
    await this.runner.transaction((db) => {
      db.prepare(`DELETE ${acknowledged}`).run(tenant, installation, upTo);
    });
  }

  async listen(tenant: TenantId, installation: InstallationId): Promise<News> {
    return this.news.listen(tenant, installation);
  }

  async listenTenant(tenant: TenantId): Promise<News> {
    return this.news.listenTenant(tenant);
  }

  due(now: bigint, options?: { readonly after?: Due; readonly limit?: number }): Promise<readonly Due[]> {
    return this.runner.run((db) => readDueRunsFromDb(db, 'wake', now, options));
  }

  ended(until: bigint, options?: { readonly after?: Due; readonly limit?: number }): Promise<readonly Due[]> {
    return this.runner.run((db) => readDueRunsFromDb(db, 'ended', until, options));
  }

  async forgetRun(tenant: TenantId, run: Run, rows: readonly RowChange[] = []): Promise<void> {
    validateRunCommit({ runs: [], checks: [], rows });
    await this.runner.transaction((db) => {
      const id = run.submission.id;
      const res = db.prepare(
        `UPDATE runs SET ended = NULL, body = ?
         WHERE tenant_id = ? AND id = ? AND ended IS NOT NULL`,
      ).run(serializeRun(run), tenant, id);
      if (Number(res.changes) !== 1) {
        throw new StoreConflictError(`Run ${id} is not ended or was already forgotten`);
      }
      db.prepare('DELETE FROM requests WHERE tenant_id = ? AND run = ?').run(tenant, id);
      const forgetMessages = db.prepare('DELETE FROM mailbox WHERE tenant_id = ? AND attempt = ?');
      for (const attempt of runAttemptIds(run)) forgetMessages.run(tenant, attempt);
      const now = this.clock.now().toISOString();
      releaseReferencesInTransaction(db, tenant, RUN_REFERENCE_KIND, id, now);
      for (const row of rows) {
        putHoldingRowInTx(db, tenant, row, now);
      }
    });
    this.news.tellTenant(tenant);
  }

  nextWake(): Promise<bigint | null> {
    return this.runner.run((db) => {
      const stmt = prepareBigInt(db, 'SELECT wake FROM runs WHERE wake IS NOT NULL ORDER BY wake LIMIT 1');
      const row = stmt.get() as { wake: bigint } | undefined;
      return row === undefined ? null : asBigInt(row.wake);
    });
  }

  openRun(tenant: TenantId, installation: InstallationId): Promise<RunId | null> {
    return this.runner.run((db) => {
      const queued = db.prepare(
        `SELECT id FROM runs
         WHERE tenant_id = ? AND installation = ? AND queued_at IS NOT NULL LIMIT 1`,
      ).get(tenant, installation) as { id: string } | undefined;
      if (queued !== undefined) return String(queued.id) as RunId;
      const held = db.prepare(
        `SELECT holder FROM queues
         WHERE tenant_id = ? AND installation = ? AND holder IS NOT NULL LIMIT 1`,
      ).get(tenant, installation) as { holder: string } | undefined;
      return held === undefined ? null : String(held.holder) as RunId;
    });
  }
}
