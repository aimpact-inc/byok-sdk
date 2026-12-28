/**
 * Unified Postgres {@link RunStore} & {@link ExtensionRowStore} mirroring
 * `aimpact-inc/byok-rust` (`crates/byok-store/src/postgres/runs.rs`) 1:1.
 *
 * Portable across Node and Cloudflare Workers (`platform: 'neutral'`, zero `node:` imports).
 */
import {
  type Attempt,
  type AttemptId,
  type ContentHash,
  type InstallationId,
  type Message,
  type Queue,
  type QueueKey,
  type Run,
  type RunId,
  type TenantId,
  runId as asRunId,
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
import type { MailboxAdmission } from '../mailbox.js';
import {
  type Commit,
  type Due,
  type Mail,
  RUN_ATTEMPT_EXTENSION_AREA,
  type RowChange,
  type RunChange,
  type RunMailboxEncoder,
  type RunStore,
  type Scope,
  StoreConflictError,
  StoreNotRegisteredError,
  type Versioned,
  runLaneKey,
  validateRunCommit,
} from '../run-store.js';
import type { Clock } from '../stores.js';
import type { PoolClient } from 'pg';
import type { ByokPool } from '../pool.js';
import { closeHeadApprovalInTx } from './approvals.js';
import { BEGIN_OUTBOX_WRITE, insertOutboxRow } from './core/outbox-writer.js';
import {
  loadExtensionRow,
  PostgresExtensionRowStore,
  putExtensionRowsInTx,
  putRowInTx,
  type PostgresExtensionRowMetrics,
} from './extension-rows.js';

export interface PostgresRunStoreOptions {
  readonly clock?: Clock;
  /** Enforce that new runs and mail target an active registered row in `device`. Default `false`. */
  readonly requireRegisteredDevice?: boolean;
  /** Deliver `Message` and `RunMail` entries into `outbox` in the same transaction. Default `false`. */
  readonly deliverMailbox?: boolean;
  /** Wire-layer envelope encoder required when `deliverMailbox` is enabled. */
  readonly mailboxEncoder?: RunMailboxEncoder;
  readonly metrics?: PostgresExtensionRowMetrics;
}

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

async function sha256HexPortable(body: string): Promise<{ readonly hash: string; readonly byteSize: bigint }> {
  const bytes = new TextEncoder().encode(body);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (const byte of digest) hex += byte.toString(16).padStart(2, '0');
  return { hash: `sha256:${hex}`, byteSize: BigInt(bytes.byteLength) };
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
  requireRegisteredDevice: boolean,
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
  if (requireRegisteredDevice) {
    await lockRegisteredDeviceInTx(client, tenant, installation);
  }
}

async function deterministicUuidPortable(seed: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed));
  const bytes = new Uint8Array(digest, 0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function runIdFromAttemptId(attemptId: AttemptId): string {
  const dot = attemptId.lastIndexOf('.');
  return dot > 0 ? attemptId.slice(0, dot) : attemptId;
}

async function postOutboxRowInTx(
  client: PoolClient,
  tenant: TenantId,
  installation: InstallationId,
  messageId: string,
  materializeEnvelope: (seq: number) => Promise<string>,
  admission: MailboxAdmission,
  nowIso: string,
): Promise<void> {
  await insertOutboxRow(client, tenant, {
    deviceId: installation,
    messageId,
    admission,
    now: nowIso,
    materialize: async (seq) => {
      const body = await materializeEnvelope(seq);
      const { hash, byteSize } = await sha256HexPortable(body);
      return {
        body,
        bodyHash: hash as ContentHash,
        byteSize: BigInt(byteSize),
      };
    },
  });
}

async function deliverRunMessagesInTx(
  client: PoolClient,
  tenant: TenantId,
  installation: InstallationId,
  messages: readonly Message[],
  nowIso: string,
  encoder: RunMailboxEncoder,
): Promise<void> {
  for (const msg of messages) {
    if (msg.type === 'offer') {
      if (encoder.prepareOffer === undefined) {
        throw new Error('PostgresRunStore mailboxEncoder must implement prepareOffer for durable offer delivery');
      }
      const requestBody = (await client.query<{ readonly body: string }>(
        'SELECT body FROM requests WHERE tenant_id = $1 AND run = $2',
        [tenant, runIdFromAttemptId(msg.attempt)],
      )).rows[0]?.body ?? null;
      const prepared = await encoder.prepareOffer({
        tenant,
        installation,
        ts: nowIso,
        message: msg,
        requestBody,
      });
      const attemptResult = await client.query(
        `INSERT INTO task (
           tenant_id, task_id, device_id, agent_id, agent_profile_revision,
           owner_device_id, status, offered_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, NULL, 'offered', $6, $6)
         ON CONFLICT (tenant_id, task_id) DO NOTHING`,
        [tenant, msg.attempt, installation, prepared.agentRef.agentId, prepared.agentRef.profileRevision, nowIso],
      );
      if ((attemptResult.rowCount ?? 0) !== 1) {
        throw new StoreConflictError(`Run attempt ${msg.attempt} already exists in task`);
      }
      const receiptResult = await client.query(
        `INSERT INTO device_request_receipts (tenant_id, key, body, recorded_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, key) DO NOTHING`,
        [tenant, prepared.offerReceipt.key, prepared.offerReceipt.body, nowIso],
      );
      if ((receiptResult.rowCount ?? 0) !== 1) {
        throw new StoreConflictError(`Offer receipt ${prepared.offerReceipt.key} already exists`);
      }
      await postOutboxRowInTx(
        client,
        tenant,
        installation,
        prepared.messageId,
        async (seq) => prepared.encodeAtSeq(seq),
        'limited',
        nowIso,
      );
      continue;
    }
    const messageId = `run:cancel:${msg.attempt}`;
    await client.query(
      `UPDATE task
       SET status = 'cancel_requested',
           cancel_requested_at = COALESCE(cancel_requested_at, $3),
           cancel_reason = COALESCE(cancel_reason, $4),
           cancel_message_id = COALESCE(cancel_message_id, $5),
           updated_at = $3
       WHERE tenant_id = $1 AND task_id = $2 AND status IN ('offered', 'claimed', 'running')`,
      [tenant, msg.attempt, nowIso, msg.reason, messageId],
    );
    await closeHeadApprovalInTx(client, tenant, msg.attempt);
    await postOutboxRowInTx(
      client,
      tenant,
      installation,
      messageId,
      async (seq) => {
        const id = await deterministicUuidPortable(`${tenant}\0${installation}\0${messageId}`);
        return encoder.encodeMessage({ id, ts: nowIso, seq, message: msg, requestBody: null });
      },
      'cancellation',
      nowIso,
    );
  }
}

async function postRunMailInTx(
  client: PoolClient,
  tenant: TenantId,
  mail: Mail,
  nowIso: string,
  encoder: RunMailboxEncoder,
): Promise<void> {
  await postOutboxRowInTx(
    client,
    tenant,
    mail.installation,
    mail.messageId,
    async (seq) => encoder.stampMail(mail.body, seq),
    'limited',
    nowIso,
  );
}

/**
 * Unified Postgres {@link RunStore} & {@link ExtensionRowStore} over the co-frozen
 * Step 4 tables in `deploy/sql/0001_schema.sql`.
 */
export class PostgresRunStore extends PostgresExtensionRowStore implements RunStore {
  readonly #clock: Clock | undefined;
  readonly #requireRegisteredDevice: boolean;
  readonly #deliverMailbox: boolean;
  readonly #mailboxEncoder: RunMailboxEncoder | undefined;

  constructor(pool: ByokPool, options: PostgresRunStoreOptions = {}) {
    super(pool, options.metrics);
    this.#clock = options.clock;
    this.#requireRegisteredDevice = options.requireRegisteredDevice ?? false;
    this.#deliverMailbox = options.deliverMailbox ?? false;
    this.#mailboxEncoder = options.mailboxEncoder;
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
      value: { holder: row.holder === null ? null : asRunId(row.holder), last: asBigInt(row.last) },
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
          value: { holder: queueRow.holder === null ? null : asRunId(queueRow.holder), last: asBigInt(queueRow.last) },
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
    const hasDelivery = commit.mail !== undefined || commit.runs.some((write) => write.change.messages.length > 0);
    if (hasDelivery && !this.#deliverMailbox) {
      throw new Error('PostgresRunStore commit carries mail or run messages while deliverMailbox is disabled');
    }
    const encoder = this.#mailboxEncoder;
    if (hasDelivery && encoder === undefined) {
      throw new Error('PostgresRunStore commit carries mail or run messages without a mailboxEncoder');
    }
    const client = await this.pool.connect();
    try {
      await client.query(BEGIN_OUTBOX_WRITE);
      const nowIso = this.#clock ? this.#clock.now().toISOString() : new Date(0).toISOString();
      if (commit.mail !== undefined && this.#requireRegisteredDevice) {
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
          await putRunInTx(client, tenant, run, write.request, this.#requireRegisteredDevice);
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

      // Apply all checked rows, attempt rows, and extension rows in one sorted lock order.
      await putExtensionRowsInTx(
        client,
        tenant,
        commit.checks,
        [...attemptRows, ...commit.rows],
        this.metrics,
      );

      if (this.#deliverMailbox) {
        for (const write of commit.runs) {
          if (write.change.messages.length > 0) {
            await deliverRunMessagesInTx(client, tenant, write.key.installation, write.change.messages, nowIso, encoder!);
          }
        }
        if (commit.mail !== undefined) {
          await postRunMailInTx(client, tenant, commit.mail, nowIso, encoder!);
        }
      }

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async #readDue(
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
      runId: asRunId(row.id),
    }));
  }

  due(now: bigint, options?: { readonly after?: Due; readonly limit?: number }): Promise<readonly Due[]> {
    return this.#readDue('wake', now, options);
  }

  ended(until: bigint, options?: { readonly after?: Due; readonly limit?: number }): Promise<readonly Due[]> {
    return this.#readDue('ended', until, options);
  }

  async forgetRun(tenant: TenantId, run: Run, rows: readonly RowChange[] = []): Promise<void> {
    validateRunCommit({ runs: [], checks: [], rows });
    const id = run.submission.id;
    const body = serializeRun(run);
    const client = await this.pool.connect();
    try {
      await client.query(BEGIN_OUTBOX_WRITE);
      const res = await client.query(
        `UPDATE runs SET ended = NULL, body = $3
         WHERE tenant_id = $1 AND id = $2 AND ended IS NOT NULL`,
        [tenant, id, body],
      );
      if ((res.rowCount ?? 0) !== 1) {
        throw new StoreConflictError(`Run ${id} is not ended or was already forgotten`);
      }
      await client.query('DELETE FROM requests WHERE tenant_id = $1 AND run = $2', [tenant, id]);
      if (this.#deliverMailbox) {
        const idsToDelete: string[] = [];
        for (const attemptId of runAttemptIds(run)) {
          idsToDelete.push(`run:offer:${attemptId}`, `run:cancel:${attemptId}`);
          if (this.#mailboxEncoder?.offerMessageId !== undefined) {
            const taskRow = (await client.query<{ readonly agent_id: string; readonly agent_profile_revision: string }>(
              'SELECT agent_id, agent_profile_revision FROM task WHERE tenant_id = $1 AND task_id = $2',
              [tenant, attemptId],
            )).rows[0];
            if (taskRow !== undefined) {
              idsToDelete.push(
                await this.#mailboxEncoder.offerMessageId({
                  tenant,
                  installation: run.submission.installation,
                  taskId: attemptId,
                  agentRef: { agentId: taskRow.agent_id, profileRevision: taskRow.agent_profile_revision },
                }),
              );
            }
          }
        }
        if (idsToDelete.length > 0) {
          await client.query(
            `DELETE FROM outbox
             WHERE tenant_id = $1 AND device_id = $2 AND message_id = ANY($3::text[])`,
            [tenant, run.submission.installation, idsToDelete],
          );
        }
      }
      if (rows.length > 0) {
        await putExtensionRowsInTx(client, tenant, [], rows, this.metrics);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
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
    return id === undefined ? null : asRunId(id);
  }
}
