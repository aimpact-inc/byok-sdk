/**
 * Unified Postgres {@link RunStore} & {@link ExtensionRowStore} mirroring
 * `aimpact-inc/byok-rust` (`crates/byok-store/src/postgres/runs.rs`) 1:1.
 *
 * Portable across Node and Cloudflare Workers (`platform: 'neutral'`, zero `node:` imports).
 */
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
  type BlobHold,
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
} from '../run-store.js';
import type { PoolClient } from 'pg';
import type { ByokPool } from '../pool.js';
import type { Clock } from '../stores.js';
import { pinValidatedReferenceInTransaction, releaseReferencesInTransaction } from './core/objects.js';
import {
  loadExtensionRow,
  PostgresExtensionRowStore,
  putExtensionRowsInTx,
} from './extension-rows.js';
import { RunNews } from './run-news.js';

/** Every read of a transaction has to see what others committed while it waited for a lock. */
const BEGIN_WRITE = 'BEGIN ISOLATION LEVEL READ COMMITTED';

type Querier = Pick<PoolClient, 'query'>;

const RUN_SQL = 'SELECT body FROM runs WHERE tenant_id = $1 AND id = $2';
const QUEUE_SQL = `SELECT revision, last, holder FROM queues
  WHERE tenant_id = $1 AND installation = $2 AND agent = $3 AND lane = $4`;
const NEXT_SQL = `SELECT body FROM runs
  WHERE tenant_id = $1 AND installation = $2 AND agent = $3 AND lane = $4
    AND queued_at IS NOT NULL
  ORDER BY queued_at LIMIT 1`;

function asBigInt(value: unknown): bigint {
  return typeof value === 'bigint' ? value : BigInt(String(value));
}

function asRevision(value: unknown): number {
  const num = Number(value);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error(`Invalid queue revision: ${String(value)}`);
  }
  return num;
}

function queueCols(key: QueueKey): readonly [InstallationId, string, string] {
  return [key.installation, key.agent, runLaneKey(key.home)];
}

function compareQueueCols(a: readonly [string, string, string], b: readonly [string, string, string]): number {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! < b[i]!) return -1;
    if (a[i]! > b[i]!) return 1;
  }
  return 0;
}

async function lockRegisteredDeviceInTx(
  client: Querier,
  tenant: TenantId,
  installation: InstallationId,
): Promise<void> {
  const res = await client.query(
    'SELECT 1 FROM device WHERE tenant_id = $1 AND device_id = $2 AND NOT revoked FOR KEY SHARE',
    [tenant, installation],
  );
  if ((res.rowCount ?? res.rows.length) !== 1) {
    throw new StoreNotRegisteredError(installation);
  }
}

async function putQueueInTx(
  client: Querier,
  tenant: TenantId,
  write: RunChange,
  queue: Queue,
): Promise<void> {
  const [installation, agent, lane] = queueCols(write.key);
  if (write.expectedQueue === null) {
    const res = await client.query(
      `INSERT INTO queues (tenant_id, installation, agent, lane, revision, last, holder)
       VALUES ($1, $2, $3, $4, 1, $5::bigint, $6) ON CONFLICT DO NOTHING`,
      [tenant, installation, agent, lane, queue.last.toString(), queue.holder],
    );
    if ((res.rowCount ?? 0) !== 1) {
      throw new StoreConflictError(`Queue ${installation}/${agent}/${lane} already exists`);
    }
  } else {
    const res = await client.query(
      `UPDATE queues SET revision = revision + 1, last = $5::bigint, holder = $6
       WHERE tenant_id = $1 AND installation = $2 AND agent = $3 AND lane = $4 AND revision = $7::bigint`,
      [tenant, installation, agent, lane, queue.last.toString(), queue.holder, String(write.expectedQueue)],
    );
    if ((res.rowCount ?? 0) !== 1) {
      throw new StoreConflictError(`Queue revision conflict on ${installation}/${agent}/${lane}`);
    }
  }
}

async function putRunInTx(
  client: Querier,
  tenant: TenantId,
  run: Run,
  request: string | undefined,
): Promise<void> {
  const id = run.submission.id;
  const queuedAt = runQueuedAt(run);
  const wake = runWake(run);
  const body = serializeRun(run);
  if (request === undefined) {
    const res = await client.query(
      `UPDATE runs SET queued_at = $3::bigint, wake = $4::bigint, ended = $5::bigint, body = $6
       WHERE tenant_id = $1 AND id = $2`,
      [
        tenant,
        id,
        queuedAt === null ? null : queuedAt.toString(),
        wake === null ? null : wake.toString(),
        run.ended === null ? null : run.ended.toString(),
        body,
      ],
    );
    if ((res.rowCount ?? 0) !== 1) {
      throw new StoreConflictError(`Run ${id} does not exist for update`);
    }
    return;
  }
  const [installation, agent, lane] = queueCols(runQueueKey(run.submission));
  const res = await client.query(
    `INSERT INTO runs (tenant_id, id, installation, agent, lane, queued_at, wake, body)
     VALUES ($1, $2, $3, $4, $5, $6::bigint, $7::bigint, $8) ON CONFLICT DO NOTHING`,
    [
      tenant,
      id,
      installation,
      agent,
      lane,
      queuedAt === null ? null : queuedAt.toString(),
      wake === null ? null : wake.toString(),
      body,
    ],
  );
  if ((res.rowCount ?? 0) !== 1) {
    throw new StoreConflictError(`Run ${id} already exists`);
  }
  await client.query(
    'INSERT INTO requests (tenant_id, run, body) VALUES ($1, $2, $3)',
    [tenant, id, request],
  );
  await lockRegisteredDeviceInTx(client, tenant, installation);
}

async function deliverInTx(
  client: Querier,
  tenant: TenantId,
  installation: InstallationId,
  mail: Mail,
): Promise<void> {
  // The row of the stream stays locked until the commit, so no reader sees a number before a lower one.
  const { rows } = await client.query<{ readonly last_seq: bigint | string }>(
    `INSERT INTO streams (tenant_id, installation, last_seq) VALUES ($1, $2, 1)
     ON CONFLICT (tenant_id, installation) DO UPDATE SET last_seq = streams.last_seq + 1 RETURNING last_seq`,
    [tenant, installation],
  );
  await client.query(
    'INSERT INTO mailbox (tenant_id, installation, seq, attempt, body) VALUES ($1, $2, $3::bigint, $4, $5)',
    [tenant, installation, String(rows[0]!.last_seq), mailAttempt(mail), JSON.stringify(mail)],
  );
}

/**
 * Writes what the rows and the runs of a commit hold. It takes the locks of the objects in the order of
 * their hashes, so that two commits never wait for each other.
 */
async function putHoldsInTx(
  client: PoolClient,
  tenant: TenantId,
  rows: readonly RowChange[],
  runs: readonly BlobHold[],
  now: string,
): Promise<void> {
  const holds = [
    ...rows.flatMap((row) => (row.holds ?? []).map((object) => (
      { object, refKind: ROW_REFERENCE_KIND, refId: rowReferenceId(row), ifHere: false }
    ))),
    ...runs.map(({ run, ifHere = false, ...object }) => ({ object, refKind: RUN_REFERENCE_KIND, refId: run as string, ifHere })),
  ].sort((a, b) => (a.object.hash < b.object.hash ? -1 : a.object.hash > b.object.hash ? 1 : 0));
  // A new row holds nothing yet.
  const replaced = rows.filter((row) => row.holds !== undefined && row.expected !== null).map(rowReferenceId);
  if (replaced.length > 0) {
    await client.query(
      `SELECT 1 FROM object_manifest WHERE tenant_id = $1 AND (hash = ANY($2::text[]) OR hash IN (
         SELECT hash FROM object_reference WHERE tenant_id = $1 AND ref_kind = $3 AND ref_id = ANY($4::text[])
       )) ORDER BY hash FOR UPDATE`,
      [tenant, holds.map(({ object }) => object.hash), ROW_REFERENCE_KIND, replaced],
    );
    for (const id of replaced) await releaseReferencesInTransaction(client, tenant, ROW_REFERENCE_KIND, id, now);
  }
  for (const { object, refKind, refId, ifHere } of holds) {
    const isHeld = await pinValidatedReferenceInTransaction(client, tenant, { ...object, refKind }, refId, now);
    if (!isHeld && !ifHere) throw new ObjectNotHereError(object.hash);
  }
}

/**
 * Unified Postgres {@link RunStore} & {@link ExtensionRowStore} over the
 * tables of the runs in `deploy/sql/0001_schema.sql`.
 */
export class PostgresRunStore extends PostgresExtensionRowStore implements RunStore {
  private readonly news = new RunNews();

  constructor(pool: ByokPool, private readonly clock: Clock) {
    super(pool);
  }

  async loadRun(tenant: TenantId, runId: RunId): Promise<Run | null> {
    const res = await this.pool.query<{ readonly body: string }>(RUN_SQL, [tenant, runId]);
    const row = res.rows[0];
    return row === undefined ? null : deserializeRun(row.body);
  }

  async loadRequest(tenant: TenantId, runId: RunId): Promise<string | null> {
    const res = await this.pool.query<{ readonly body: string }>(
      'SELECT body FROM requests WHERE tenant_id = $1 AND run = $2',
      [tenant, runId],
    );
    return res.rows[0]?.body ?? null;
  }

  async loadQueue(tenant: TenantId, key: QueueKey): Promise<Versioned<Queue> | null> {
    const [installation, agent, lane] = queueCols(key);
    const res = await this.pool.query<{
      readonly revision: bigint | number | string;
      readonly last: bigint | string;
      readonly holder: string | null;
    }>(QUEUE_SQL, [tenant, installation, agent, lane]);
    const row = res.rows[0];
    if (row === undefined) return null;
    return {
      revision: asRevision(row.revision),
      value: { holder: row.holder === null ? null : row.holder as RunId, last: asBigInt(row.last) },
    };
  }

  async loadAttempt(tenant: TenantId, attemptId: AttemptId): Promise<Versioned<Attempt> | null> {
    const row = await loadExtensionRow(this.pool, tenant, RUN_ATTEMPT_EXTENSION_AREA, attemptId);
    if (row === null) return null;
    return { revision: row.revision, value: JSON.parse(row.value) as Attempt };
  }

  async scope(tenant: TenantId, runId: RunId, attemptId?: AttemptId): Promise<Scope | null> {
    const client = await this.pool.connect();
    try {
      // One repeatable-read snapshot across run, queue, next queued run, and attempt.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const runRes = await client.query<{ readonly body: string }>(RUN_SQL, [tenant, runId]);
      const runRow = runRes.rows[0];
      if (runRow === undefined) {
        await client.query('COMMIT');
        return null;
      }
      const run = deserializeRun(runRow.body);
      const [installation, agent, lane] = queueCols(runQueueKey(run.submission));
      const queueRes = await client.query<{
        readonly revision: bigint | number | string;
        readonly last: bigint | string;
        readonly holder: string | null;
      }>(QUEUE_SQL, [tenant, installation, agent, lane]);
      const queueRow = queueRes.rows[0];
      if (queueRow === undefined) {
        throw new Error(`Invariant violation: run ${runId} has no queue row`);
      }
      const nextRes = await client.query<{ readonly body: string }>(NEXT_SQL, [tenant, installation, agent, lane]);
      const targetAttempt = attemptId ?? runAttemptId(run) ?? undefined;
      const attemptRow = targetAttempt === undefined
        ? null
        : await loadExtensionRow(client, tenant, RUN_ATTEMPT_EXTENSION_AREA, targetAttempt);
      await client.query('COMMIT');
      return {
        run,
        queue: {
          revision: asRevision(queueRow.revision),
          value: { holder: queueRow.holder === null ? null : queueRow.holder as RunId, last: asBigInt(queueRow.last) },
        },
        attempt: attemptRow === null
          ? null
          : { revision: attemptRow.revision, value: JSON.parse(attemptRow.value) as Attempt },
        next: nextRes.rows[0] === undefined ? null : deserializeRun(nextRes.rows[0].body),
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async commit(tenant: TenantId, commit: Commit): Promise<void> {
    validateRunCommit(commit);
    const client = await this.pool.connect();
    try {
      await client.query(BEGIN_WRITE);
      if (commit.mail !== undefined) {
        await lockRegisteredDeviceInTx(client, tenant, commit.mail.installation);
      }
      // Lock/update queues in canonical key order across multi-queue commits to prevent deadlocks.
      const queueWrites = commit.runs
        .filter((write): write is RunChange & { readonly change: { readonly queue: Queue } } =>
          write.change.queue !== null)
        .map((write, index) => ({ write, index, cols: queueCols(write.key) }))
        .sort((a, b) => compareQueueCols(a.cols, b.cols) || a.index - b.index);
      for (const { write } of queueWrites) {
        await putQueueInTx(client, tenant, write, write.change.queue);
      }

      const attemptRows: RowChange[] = [];
      for (const write of commit.runs) {
        for (const run of write.change.runs) {
          await putRunInTx(client, tenant, run, write.request);
        }
        if (write.change.attempt !== null) {
          attemptRows.push({
            area: RUN_ATTEMPT_EXTENSION_AREA,
            key: write.change.attempt.id,
            expected: write.expectedAttempt,
            body: JSON.stringify(write.change.attempt),
          });
        }
        if (write.change.started !== null) {
          attemptRows.push({
            area: RUN_ATTEMPT_EXTENSION_AREA,
            key: write.change.started.id,
            expected: null,
            body: JSON.stringify(write.change.started),
          });
        }
      }

      const held = [...new Set((commit.holds ?? []).map(({ run }) => run))].sort();
      if (held.length > 0) {
        const kept = await client.query(
          'SELECT 1 FROM requests WHERE tenant_id = $1 AND run = ANY($2::text[]) ORDER BY run FOR KEY SHARE',
          [tenant, held],
        );
        if (kept.rows.length !== held.length) throw new StoreConflictError(HELD_BY_NO_RUN);
      }

      // Apply all checked rows, attempt rows, and extension rows in one sorted lock order.
      await putExtensionRowsInTx(
        client,
        tenant,
        commit.checks,
        [...attemptRows, ...commit.rows],
      );

      await putHoldsInTx(client, tenant, commit.rows, commit.holds ?? [], this.clock.now().toISOString());

      // One installation after the other in the same order, because each takes the lock of a stream.
      const messages = commit.runs.flatMap((write) => write.change.messages.map((message) => ({
        installation: write.key.installation, mail: { kind: 'attempt', message } as Mail,
      })));
      if (commit.mail !== undefined) {
        messages.push({ installation: commit.mail.installation, mail: { kind: 'row', ...commit.mail.mail } });
      }
      messages.sort((a, b) => (a.installation < b.installation ? -1 : a.installation > b.installation ? 1 : 0));
      for (const { installation, mail } of messages) await deliverInTx(client, tenant, installation, mail);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    this.news.tellTenant(tenant);
    for (const write of commit.runs) {
      if (write.change.messages.length > 0) this.news.tell(tenant, write.key.installation);
    }
    if (commit.mail !== undefined) this.news.tell(tenant, commit.mail.installation);
  }

  override writeRows(...[tenant, { checks = [], rows }]: Parameters<RunStore['writeRows']>): Promise<void> {
    return this.commit(tenant, { runs: [], checks, rows });
  }

  async deliveries(
    tenant: TenantId,
    installation: InstallationId,
    after: number,
    limit: number,
  ): Promise<readonly Delivery[]> {
    const { rows } = await this.pool.query<{ readonly seq: bigint | string; readonly body: string }>(
      `SELECT seq, body FROM mailbox
       WHERE tenant_id = $1 AND installation = $2 AND seq > $3::bigint ORDER BY seq LIMIT $4::bigint`,
      [tenant, installation, String(after), String(limit)],
    );
    return rows.map((row) => ({ seq: Number(row.seq), mail: JSON.parse(row.body) as Mail }));
  }

  async delivered(tenant: TenantId, installation: InstallationId): Promise<number> {
    const { rows } = await this.pool.query<{ readonly delivered_seq: bigint | string }>(
      'SELECT delivered_seq FROM streams WHERE tenant_id = $1 AND installation = $2',
      [tenant, installation],
    );
    return Number(rows[0]?.delivered_seq ?? 0);
  }

  async markDelivered(tenant: TenantId, installation: InstallationId, upTo: number): Promise<void> {
    await this.pool.query(
      'UPDATE streams SET delivered_seq = $3::bigint WHERE tenant_id = $1 AND installation = $2 AND delivered_seq < $3::bigint',
      [tenant, installation, String(upTo)],
    );
  }

  async dropAcknowledged(tenant: TenantId, installation: InstallationId, upTo: number): Promise<void> {
    const acknowledged = 'FROM mailbox WHERE tenant_id = $1 AND installation = $2 AND attempt IS NULL AND seq <= $3::bigint';
    const values = [tenant, installation, String(upTo)];
    const { rows } = await this.pool.query(`SELECT 1 ${acknowledged} LIMIT 1`, values);
    if (rows.length > 0) await this.pool.query(`DELETE ${acknowledged}`, values);
  }

  /** Tells only what this process wrote. */
  async listen(tenant: TenantId, installation: InstallationId): Promise<News> {
    return this.news.listen(tenant, installation);
  }

  async listenTenant(tenant: TenantId): Promise<News> {
    return this.news.listenTenant(tenant);
  }

  private async readDue(
    column: 'wake' | 'ended',
    until: bigint,
    options?: { readonly after?: Due; readonly limit?: number },
  ): Promise<readonly Due[]> {
    const limit = options?.limit ?? 1000;
    const afterAt = options?.after ? options.after.at.toString() : '-1';
    const afterTenant = options?.after ? options.after.tenantId : '';
    const afterRun = options?.after ? options.after.runId : '';
    const res = await this.pool.query<{
      readonly at: bigint | string;
      readonly tenant_id: string;
      readonly id: string;
    }>(
      `SELECT ${column} AS at, tenant_id, id FROM runs
       WHERE ${column} IS NOT NULL AND ${column} <= $1::bigint
         AND (${column}, tenant_id, id) > ($2::bigint, $3, $4)
       ORDER BY ${column}, tenant_id, id LIMIT $5::bigint`,
      [until.toString(), afterAt, afterTenant, afterRun, String(limit)],
    );
    return res.rows.map((row) => ({
      at: asBigInt(row.at),
      tenantId: row.tenant_id as TenantId,
      runId: row.id as RunId,
    }));
  }

  due(now: bigint, options?: { readonly after?: Due; readonly limit?: number }): Promise<readonly Due[]> {
    return this.readDue('wake', now, options);
  }

  ended(until: bigint, options?: { readonly after?: Due; readonly limit?: number }): Promise<readonly Due[]> {
    return this.readDue('ended', until, options);
  }

  async forgetRun(tenant: TenantId, run: Run, rows: readonly RowChange[] = []): Promise<void> {
    validateRunCommit({ runs: [], checks: [], rows });
    const id = run.submission.id;
    const body = serializeRun(run);
    const client = await this.pool.connect();
    try {
      await client.query(BEGIN_WRITE);
      const res = await client.query(
        `UPDATE runs SET ended = NULL, body = $3
         WHERE tenant_id = $1 AND id = $2 AND ended IS NOT NULL`,
        [tenant, id, body],
      );
      if ((res.rowCount ?? 0) !== 1) {
        throw new StoreConflictError(`Run ${id} is not ended or was already forgotten`);
      }
      await client.query('DELETE FROM requests WHERE tenant_id = $1 AND run = $2', [tenant, id]);
      await client.query(
        'DELETE FROM mailbox WHERE tenant_id = $1 AND attempt = ANY($2::text[])',
        [tenant, runAttemptIds(run)],
      );
      // Rows before objects, as in `commit`.
      if (rows.length > 0) {
        await putExtensionRowsInTx(client, tenant, [], rows);
      }
      const now = this.clock.now().toISOString();
      await releaseReferencesInTransaction(client, tenant, RUN_REFERENCE_KIND, id, now);
      await putHoldsInTx(client, tenant, rows, [], now);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    this.news.tellTenant(tenant);
  }

  async nextWake(): Promise<bigint | null> {
    const res = await this.pool.query<{ readonly wake: bigint | string }>(
      'SELECT wake FROM runs WHERE wake IS NOT NULL ORDER BY wake LIMIT 1',
    );
    const row = res.rows[0];
    return row === undefined ? null : asBigInt(row.wake);
  }

  async openRun(tenant: TenantId, installation: InstallationId): Promise<RunId | null> {
    const res = await this.pool.query<{ readonly id: string }>(
      `(SELECT 1 AS place, id FROM runs
        WHERE tenant_id = $1 AND installation = $2 AND queued_at IS NOT NULL
        ORDER BY agent, lane, queued_at LIMIT 1)
       UNION ALL
       (SELECT 2, holder FROM queues
        WHERE tenant_id = $1 AND installation = $2 AND holder IS NOT NULL LIMIT 1)
       ORDER BY place LIMIT 1`,
      [tenant, installation],
    );
    const id = res.rows[0]?.id;
    return id === undefined ? null : id as RunId;
  }
}
