import { createHash } from 'node:crypto';
import {
  createEnvelope,
  decodeEnvelope,
  encodeEnvelope,
  TaskOfferPayloadSchema,
  type TaskOfferPayload,
} from '@byok-sdk/protocol';
import {
  deserializeRun,
  MailboxStreamClosedError,
  RUN_ATTEMPT_EXTENSION_AREA,
  runAttemptId,
  runAttemptIds,
  runLaneKey,
  runQueuedAt,
  runQueueKey,
  runWake,
  serializeRun,
  StoreConflictError,
  StoreNotRegisteredError,
  validateRunCommit,
  type Clock,
  type DueRun,
  type MailboxStreamCloseCause,
  type RowChange,
  type Run,
  type RunAttempt,
  type RunChangeInput,
  type RunCommit,
  type RunMail,
  type RunMessage,
  type RunQueue,
  type RunQueueKey,
  type RunScope,
  type RunStore,
  type TenantId,
  type Versioned,
} from '@byok-sdk/core';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
  checkRowInTx,
  loadRowFromDb,
  putRowInTx,
  SqliteExtensionRowStore,
  type ExtensionRowMetrics,
  type SqliteRowRunner,
} from './extension-rows.js';

export interface SqliteRunStoreOptions {
  /** Clock used for mailbox message timestamps when delivering messages in the same transaction. */
  readonly clock?: Clock;
  /** Enforce that new runs and mail target an enrolled device in `device_directory`. Default `false`. */
  readonly requireRegisteredDevice?: boolean;
  /** Deliver `RunMessage` and `RunMail` entries into `mailbox_message` in the same transaction. Default `false`. */
  readonly deliverMailbox?: boolean;
  /** Optional instrumentation counters for O(1) read/write benchmarks. */
  readonly metrics?: ExtensionRowMetrics;
}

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

function readRunFromDb(db: DatabaseSync, tenant: TenantId, runId: string): Run | null {
  const row = db.prepare('SELECT body FROM runs WHERE tenant_id = ? AND id = ?')
    .get(tenant, runId) as { body: string } | undefined;
  return row === undefined ? null : deserializeRun(row.body);
}

function readQueueFromDb(
  db: DatabaseSync,
  tenant: TenantId,
  key: RunQueueKey,
): Versioned<RunQueue> | null {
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
      holder: row.holder === null ? null : String(row.holder),
      last: asBigInt(row.last),
    },
  };
}

function readAttemptFromDb(
  db: DatabaseSync,
  tenant: TenantId,
  attemptId: string,
): Versioned<RunAttempt> | null {
  const row = loadRowFromDb(db, tenant, RUN_ATTEMPT_EXTENSION_AREA, attemptId);
  if (row === null) return null;
  return {
    revision: row.revision,
    value: JSON.parse(row.value) as RunAttempt,
  };
}

function assertDeviceRegisteredInTx(db: DatabaseSync, tenant: TenantId, installation: string): void {
  const row = db.prepare(
    'SELECT 1 FROM device_directory WHERE tenant_id = ? AND device_id = ?',
  ).get(tenant, installation);
  if (row === undefined) {
    throw new StoreNotRegisteredError(installation);
  }
}

function putQueueInTx(
  db: DatabaseSync,
  tenant: TenantId,
  write: RunChangeInput,
  queue: RunQueue,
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
  requireRegisteredDevice: boolean,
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
  if (requireRegisteredDevice) {
    assertDeviceRegisteredInTx(db, tenant, key.installation);
  }
}

function putAttemptInTx(
  db: DatabaseSync,
  tenant: TenantId,
  attempt: RunAttempt,
  expectedRevision: number | null,
  metrics?: ExtensionRowMetrics,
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
    metrics,
  );
}

function sha256Prefixed(body: string): string {
  return `sha256:${createHash('sha256').update(body, 'utf8').digest('hex')}`;
}

function deterministicUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function runIdFromAttemptId(attemptId: string): string {
  const dot = attemptId.lastIndexOf('.');
  return dot > 0 ? attemptId.slice(0, dot) : attemptId;
}

function buildOfferPayload(agent: string, requestBody: string | null): TaskOfferPayload {
  if (requestBody !== null) {
    try {
      const parsed: unknown = JSON.parse(requestBody);
      const checked = TaskOfferPayloadSchema.safeParse(parsed);
      if (checked.success) return checked.data;
    } catch {
      // Non-JSON opaque request body falls through to minimal valid protocol v9 offer payload.
    }
  }
  return {
    instruction: requestBody ?? '',
    agentRef: { agentId: agent, profileRevision: 'v1' },
    session: { mode: 'fresh' },
    target: { lane: 'auto' },
    terminalProjection: { mode: 'none' },
    egressPolicy: {
      policyRevision: 'run-default',
      activity: { delivery: 'latest-value', maxCoalesceMs: 1_000, maxEventBytes: 65_536 },
      reliable: { maxPendingEventsPerAgent: 64, maxPendingBytesPerAgent: 262_144, maxPendingBytesPerTenant: 1_048_576 },
      transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
    },
  };
}

function materializeRunMessageEnvelope(
  db: DatabaseSync,
  tenant: TenantId,
  installation: string,
  messageId: string,
  msg: RunMessage,
  seq: number,
  nowIso: string,
): string {
  const id = deterministicUuid(`${tenant}\0${installation}\0${messageId}`);
  if (msg.type === 'cancel') {
    return encodeEnvelope(createEnvelope('task.cancel', { reason: msg.reason }, { id, ts: nowIso, taskId: msg.attempt, seq }));
  }
  const runId = runIdFromAttemptId(msg.attempt);
  const reqRow = db.prepare('SELECT body FROM requests WHERE tenant_id = ? AND run = ?')
    .get(tenant, runId) as { body: string } | undefined;
  const payload = buildOfferPayload(msg.agent, reqRow?.body ?? null);
  return encodeEnvelope(createEnvelope('task.offer', payload, { id, ts: nowIso, taskId: msg.attempt, seq }));
}

function postMailboxRowInTx(
  db: DatabaseSync,
  tenant: TenantId,
  installation: string,
  messageId: string,
  materialize: (seq: number) => string,
  nowIso: string,
): void {
  db.prepare(
    'INSERT OR IGNORE INTO mailbox_cursor (tenant_id, device_id, updated_at) VALUES (?, ?, ?)',
  ).run(tenant, installation, nowIso);
  // Refuse a retired/closed stream before the idempotency read, matching SQLite appendMailbox and Postgres insertOutboxRow.
  const stream = db.prepare(
    'SELECT closed_cause, next_seq FROM mailbox_cursor WHERE tenant_id = ? AND device_id = ?',
  ).get(tenant, installation) as { closed_cause: MailboxStreamCloseCause | null; next_seq: number | bigint };
  if (stream.closed_cause !== null) {
    throw new MailboxStreamClosedError(installation, stream.closed_cause);
  }
  const existing = db.prepare(
    'SELECT 1 FROM mailbox_message WHERE tenant_id = ? AND device_id = ? AND message_id = ?',
  ).get(tenant, installation, messageId);
  if (existing !== undefined) return;
  const seq = Number(stream.next_seq);
  const body = materialize(seq);
  // Fail closed unless the serialized row is a valid current-protocol wire envelope (survives SqliteCoordinator reopen).
  decodeEnvelope(body);
  db.prepare(
    'UPDATE mailbox_cursor SET next_seq = ?, updated_at = ? WHERE tenant_id = ? AND device_id = ?',
  ).run(seq + 1, nowIso, tenant, installation);
  const byteSize = String(Buffer.byteLength(body, 'utf8'));
  db.prepare(
    `INSERT INTO mailbox_message
       (tenant_id, device_id, seq, message_id, body, body_hash, byte_size, state, appended_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).run(tenant, installation, seq, messageId, body, sha256Prefixed(body), byteSize, nowIso);
}

function deliverRunMessagesInTx(
  db: DatabaseSync,
  tenant: TenantId,
  installation: string,
  messages: readonly RunMessage[],
  nowIso: string,
): void {
  for (const msg of messages) {
    const messageId = `run:${msg.type}:${msg.attempt}`;
    postMailboxRowInTx(
      db,
      tenant,
      installation,
      messageId,
      (seq) => materializeRunMessageEnvelope(db, tenant, installation, messageId, msg, seq, nowIso),
      nowIso,
    );
  }
}

function postRunMailInTx(db: DatabaseSync, tenant: TenantId, mail: RunMail, nowIso: string): void {
  postMailboxRowInTx(
    db,
    tenant,
    mail.installation,
    mail.messageId,
    (seq) => {
      const parsed = decodeEnvelope(mail.body);
      return parsed.seq === seq ? mail.body : encodeEnvelope({ ...parsed, seq } as Parameters<typeof encodeEnvelope>[0]);
    },
    nowIso,
  );
}

function readDueRunsFromDb(
  db: DatabaseSync,
  column: 'wake' | 'ended',
  until: bigint,
  options?: { readonly after?: DueRun; readonly limit?: number },
): DueRun[] {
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
    runId: String(row.id),
  }));
}

/**
 * Unified SQLite {@link RunStore} & {@link ExtensionRowStore} over the co-frozen
 * Step 4 tables (`runs`, `requests`, `queues`, `extension_rows`, `extension_places`).
 * Every `commit()` writes queues, runs, requests, attempts, checked/changed
 * extension rows, index places, and mailbox messages in ONE `BEGIN IMMEDIATE` transaction.
 */
export class SqliteRunStore extends SqliteExtensionRowStore implements RunStore {
  readonly #clock: Clock | undefined;
  readonly #requireRegisteredDevice: boolean;
  readonly #deliverMailbox: boolean;

  constructor(runner: SqliteRowRunner, options: SqliteRunStoreOptions = {}) {
    super(runner, options.metrics);
    this.#clock = options.clock;
    this.#requireRegisteredDevice = options.requireRegisteredDevice ?? false;
    this.#deliverMailbox = options.deliverMailbox ?? false;
  }

  loadRun(tenant: TenantId, runId: string): Promise<Run | null> {
    return this.runner.run((db) => readRunFromDb(db, tenant, runId));
  }

  loadRequest(tenant: TenantId, runId: string): Promise<string | null> {
    return this.runner.run((db) => {
      const row = db.prepare('SELECT body FROM requests WHERE tenant_id = ? AND run = ?')
        .get(tenant, runId) as { body: string } | undefined;
      return row === undefined ? null : row.body;
    });
  }

  loadQueue(tenant: TenantId, key: RunQueueKey): Promise<Versioned<RunQueue> | null> {
    return this.runner.run((db) => readQueueFromDb(db, tenant, key));
  }

  loadAttempt(tenant: TenantId, attemptId: string): Promise<Versioned<RunAttempt> | null> {
    return this.runner.run((db) => readAttemptFromDb(db, tenant, attemptId));
  }

  scope(tenant: TenantId, runId: string, attemptId?: string): Promise<RunScope | null> {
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

  async commit(tenant: TenantId, commit: RunCommit): Promise<void> {
    validateRunCommit(commit);
    const hasDelivery = commit.mail !== undefined || commit.runs.some((write) => write.change.messages.length > 0);
    if (hasDelivery && !this.#deliverMailbox) {
      throw new Error('SqliteRunStore commit carries mail or run messages while deliverMailbox is disabled');
    }
    return this.runner.transaction((db) => {
      const nowIso = this.#clock ? this.#clock.now().toISOString() : new Date(0).toISOString();
      if (commit.mail !== undefined && this.#requireRegisteredDevice) {
        assertDeviceRegisteredInTx(db, tenant, commit.mail.installation);
      }
      for (const write of commit.runs) {
        if (write.change.queue !== null) {
          putQueueInTx(db, tenant, write, write.change.queue);
        }
        for (const run of write.change.runs) {
          putRunInTx(db, tenant, run, write.request, this.#requireRegisteredDevice);
        }
        if (write.change.attempt !== null) {
          putAttemptInTx(db, tenant, write.change.attempt, write.expectedAttempt, this.metrics);
        }
        if (write.change.started !== null) {
          putAttemptInTx(db, tenant, write.change.started, null, this.metrics);
        }
        if (this.#deliverMailbox && write.change.messages.length > 0) {
          deliverRunMessagesInTx(db, tenant, write.key.installation, write.change.messages, nowIso);
        }
      }
      for (const check of commit.checks) {
        checkRowInTx(db, tenant, check, this.metrics);
      }
      for (const row of commit.rows) {
        putRowInTx(db, tenant, row, this.metrics);
      }
      if (this.#deliverMailbox && commit.mail !== undefined) {
        postRunMailInTx(db, tenant, commit.mail, nowIso);
      }
    });
  }

  due(now: bigint, options?: { readonly after?: DueRun; readonly limit?: number }): Promise<readonly DueRun[]> {
    return this.runner.run((db) => readDueRunsFromDb(db, 'wake', now, options));
  }

  ended(until: bigint, options?: { readonly after?: DueRun; readonly limit?: number }): Promise<readonly DueRun[]> {
    return this.runner.run((db) => readDueRunsFromDb(db, 'ended', until, options));
  }

  forgetRun(tenant: TenantId, run: Run, rows: readonly RowChange[] = []): Promise<void> {
    validateRunCommit({ runs: [], checks: [], rows });
    return this.runner.transaction((db) => {
      const id = run.submission.id;
      const res = db.prepare(
        `UPDATE runs SET ended = NULL, body = ?
         WHERE tenant_id = ? AND id = ? AND ended IS NOT NULL`,
      ).run(serializeRun(run), tenant, id);
      if (Number(res.changes) !== 1) {
        throw new StoreConflictError(`Run ${id} is not ended or was already forgotten`);
      }
      db.prepare('DELETE FROM requests WHERE tenant_id = ? AND run = ?').run(tenant, id);
      if (this.#deliverMailbox) {
        for (const attemptId of runAttemptIds(run)) {
          db.prepare(
            `DELETE FROM mailbox_message
             WHERE tenant_id = ? AND device_id = ? AND message_id IN (?, ?)`,
          ).run(tenant, run.submission.installation, `run:offer:${attemptId}`, `run:cancel:${attemptId}`);
        }
      }
      for (const row of rows) {
        putRowInTx(db, tenant, row, this.metrics);
      }
    });
  }

  nextWake(): Promise<bigint | null> {
    return this.runner.run((db) => {
      const stmt = prepareBigInt(db, 'SELECT wake FROM runs WHERE wake IS NOT NULL ORDER BY wake LIMIT 1');
      const row = stmt.get() as { wake: bigint } | undefined;
      return row === undefined ? null : asBigInt(row.wake);
    });
  }

  openRun(tenant: TenantId, installation: string): Promise<string | null> {
    return this.runner.run((db) => {
      const queued = db.prepare(
        `SELECT id FROM runs
         WHERE tenant_id = ? AND installation = ? AND queued_at IS NOT NULL LIMIT 1`,
      ).get(tenant, installation) as { id: string } | undefined;
      if (queued !== undefined) return String(queued.id);
      const held = db.prepare(
        `SELECT holder FROM queues
         WHERE tenant_id = ? AND installation = ? AND holder IS NOT NULL LIMIT 1`,
      ).get(tenant, installation) as { holder: string } | undefined;
      return held === undefined ? null : String(held.holder);
    });
  }
}
