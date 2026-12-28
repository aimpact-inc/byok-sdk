/**
 * @experimental
 * Durable PostgreSQL + canonical R2/S3 {@link SaasHostStore} for Topology H
 * multi-instance SaaS Host deployments (#3273).
 *
 * State lives in the three tenant-first tables added by
 * `deploy/sql/0044_saas_host_store.sql`:
 * - `saas_host_capability_grant` (`PRIMARY KEY (tenant_id, declaration_id)`)
 * - `saas_host_task_ownership` (`PRIMARY KEY (tenant_id, task_id)`)
 * - `saas_host_execution_receipt` (`PRIMARY KEY (tenant_id, task_id)`)
 *
 * Concurrency & durability guarantees:
 * - **Deadlock-free lock order:** `['saas-host-grant', tenant, declarationId]`
 *   is always acquired before `['saas-host-task-ownership', taskId]`.
 * - **Atomic grant-fenced ownership claim:** `claimTaskOwnership` with
 *   `SaasHostTaskOwnershipClaimInput` verifies the tenant grant, prevents
 *   cross-tenant and same-tenant duplicate dispatch, and persists immutable
 *   pre-submit dispatch intent in one transaction.
 * - **Cross-instance revocation fencing:** `revokeGrant` deletes the grant and,
 *   when `cancelInFlight: true`, marks every unsettled task of
 *   `(tenant, declarationId)` with a durable cancellation fence before returning
 *   their task ids for `ByokCloud.cancelTask`.
 * - **First-terminal-wins settlement:** `settleReceipt` / `putReceipt` never
 *   downgrade or overwrite an already-settled terminal receipt; identical
 *   replays converge idempotently across concurrent workers.
 * - **Canonical object-storage offload:** terminal results exceeding
 *   `inlineResultLimitBytes` offload through the single canonical tenant layout
 *   (`[keyPrefix/]tenants/<tenantId>/objects/sha256/<hex>`) using
 *   `PostgresQuotaStore` + `PostgresObjectStore` + `R2CloudBlobStore` and pin
 *   `object_reference` (`ref_kind = 'saas_host_receipt'`). Committed device
 *   artifacts in `result.artifactRefs` are pinned under
 *   `ref_kind = 'saas_host_artifact'`. Every object readback verifies byte
 *   length and SHA-256 fail-closed.
 * - **One commit for a terminal and its references (#3325):** the winning
 *   terminal row and those `object_reference` pins are written on one client
 *   and one transaction, under the manifest row locks taken in hash order. A
 *   losing settlement pins nothing. An identical replay re-pins idempotently,
 *   which repairs a terminal settled before this ordering existed. Object-store
 *   uploads stay outside the transaction.
 *
 * Worker-safe (`./runtime`): uses only `pg`, WebCrypto (`crypto.subtle`), and
 * `fetch` via `aws4fetch`.
 */
import {
  ByokCoreError,
  type ContentHash,
  type TenantId,
  contentHash,
  isContentHash,
  isCoreError,
  isTenantId,
} from '@byok-sdk/kernel';
import { assertCanonicalTimestamp } from '@byok-sdk/kernel/internal';
import type { Clock } from '../stores.js';
import { ByokCloudError } from '../errors.js';
import type {
  CapabilityActor,
  SaasHostGrantRevocation,
  SaasHostReceiptSettleResult,
  SaasHostStore,
  SaasHostTaskIntent,
  SaasHostTaskOwnership,
  SaasHostTaskOwnershipClaim,
  SaasHostTaskOwnershipClaimInput,
  TenantCapabilityGrant,
  TenantExecutionReceipt,
} from './saas-host-port.js';
import type { Pool, PoolClient } from 'pg';
import type { ByokPool } from '../pool.js';
import { assertByokPool } from '../pool-brand.js';
import { PostgresObjectStore, pinReferencesInTransaction } from './core/objects.js';
import { PostgresQuotaStore } from './core/quota.js';
import { R2CloudBlobStore, R2ObjectMaintenanceStore, type ObjectStoreFetch } from './r2-blobs.js';
import type { PostgresObjectStorageOptions } from './index.js';

type StoredReceiptResult = NonNullable<TenantExecutionReceipt['result']>;

/** Matches `@byok-sdk/protocol`'s `MAX_INLINE_BYTES` (64 KiB). */
export const DEFAULT_SAAS_HOST_INLINE_RESULT_LIMIT_BYTES = 64 * 1024;

const MAX_INLINE_RESULT_LIMIT_BYTES = 16 * 1024 * 1024;
const RECEIPT_OBJECT_RESERVATION_TTL_MS = 15 * 60_000;
const RECEIPT_CONTENT_TYPE = 'application/json';
const RECEIPT_REF_KIND = 'saas_host_receipt';
const ARTIFACT_REF_KIND = 'saas_host_artifact';
const CAPABILITY_ACTORS: readonly CapabilityActor[] = Object.freeze(['person', 'bot', 'routine']);
const HEX_DIGITS = '0123456789abcdef';

/** Options for {@link PostgresSaasHostStore} / {@link createPostgresSaasHostStore}. */
export interface PostgresSaasHostStoreOptions {
  readonly pool: ByokPool;
  readonly clock: Clock;
  /**
   * Optional canonical R2/S3 configuration shared with `createPostgresCloudStores`
   * / `createPostgresCoreStores`. Required when terminal receipt payloads exceed
   * `inlineResultLimitBytes`, when reading object-backed receipts, or when
   * pinning committed device artifacts via `object_reference`.
   */
  readonly objectStorage?: PostgresObjectStorageOptions;
  /**
   * Maximum serialized UTF-8 byte size of `TenantExecutionReceipt.result` stored
   * inline in Postgres `result_json`. Payloads strictly larger than this bound
   * offload to canonical R2/S3 object storage (`[keyPrefix/]tenants/<tenant>/objects/sha256/<hex>`).
   * Defaults to {@link DEFAULT_SAAS_HOST_INLINE_RESULT_LIMIT_BYTES} (64 KiB).
   */
  readonly inlineResultLimitBytes?: number;
}

interface GrantRow {
  readonly tenant_id: string;
  readonly declaration_id: string;
  readonly enabled: boolean;
  readonly allowed_actors: unknown;
  readonly granted_at: Date;
}

interface OwnershipIntentRow {
  readonly tenant_id: string;
  readonly task_id: string;
  readonly declaration_id: string | null;
  readonly device_id: string | null;
  readonly account_id: string | null;
  readonly account_label: string | null;
  readonly claimed_at: Date;
  readonly cancel_requested_at: Date | null;
  readonly cancel_reason: string | null;
}

interface ReceiptRow {
  readonly tenant_id: string;
  readonly task_id: string;
  readonly declaration_id: string;
  readonly device_id: string;
  readonly account_id: string | null;
  readonly account_label: string | null;
  readonly status: 'offered' | 'complete' | 'failed' | 'cancelled';
  readonly result_body_kind: 'none' | 'inline' | 'object';
  readonly result_json: unknown;
  readonly result_object_hash: string | null;
  readonly result_byte_size: bigint | null;
  readonly recorded_at: Date;
}

interface ObjectPlane {
  readonly quota: PostgresQuotaStore;
  readonly objects: PostgresObjectStore;
  readonly blobs: R2CloudBlobStore;
  readonly fetch: ObjectStoreFetch;
}

interface EncodedResult {
  readonly bodyKind: 'none' | 'inline' | 'object';
  readonly json: string | null;
  readonly objectHash: ContentHash | null;
  readonly byteSize: bigint | null;
}

const RECEIPT_SELECT_COLUMNS = [
  'tenant_id',
  'task_id',
  'declaration_id',
  'device_id',
  'account_id',
  'account_label',
  'status',
  'result_body_kind',
  'result_json',
  'result_object_hash',
  'result_byte_size',
  'recorded_at',
].join(', ');

function assertTenant(tenant: TenantId): void {
  if (!isTenantId(tenant)) {
    throw new ByokCloudError('coordination_input_invalid', 'Expected a valid TenantId.');
  }
}

function assertNonEmptyId(value: string, field: string): void {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new ByokCloudError('coordination_input_invalid', `Expected a non-empty trimmed ${field}.`);
  }
}

function assertOptionalNonEmpty(value: string | undefined, field: string): void {
  if (value !== undefined) assertNonEmptyId(value, field);
}

function assertActors(actors: readonly unknown[]): readonly CapabilityActor[] {
  if (!Array.isArray(actors) || actors.length === 0) {
    throw new ByokCloudError('coordination_input_invalid', 'Grant allowedActors must be a non-empty array.');
  }
  const unique: CapabilityActor[] = [];
  for (const actor of actors) {
    if (typeof actor !== 'string' || !(CAPABILITY_ACTORS as readonly string[]).includes(actor)) {
      throw new ByokCloudError('coordination_input_invalid', `Invalid capability actor ${JSON.stringify(actor)}.`);
    }
    if (!unique.includes(actor as CapabilityActor)) unique.push(actor as CapabilityActor);
  }
  return Object.freeze(unique);
}

function parseTimestamp(value: string, field: string): string {
  assertNonEmptyId(value, field);
  try {
    return assertCanonicalTimestamp(value, field);
  } catch {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new ByokCloudError('coordination_input_invalid', `Invalid ISO timestamp for ${field}.`);
    }
    return parsed.toISOString();
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item));
  const out: Record<string, unknown> = Object.create(null);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry !== undefined) out[key] = canonicalizeValue(entry);
  }
  return out;
}

function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function stableJsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!stableJsonEqual(left[i], right[i])) return false;
    }
    return true;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined).sort();
  const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined).sort();
  if (leftKeys.length !== rightKeys.length) return false;
  for (let i = 0; i < leftKeys.length; i += 1) {
    const key = leftKeys[i]!;
    if (key !== rightKeys[i]) return false;
    if (!stableJsonEqual(leftRecord[key], rightRecord[key])) return false;
  }
  return true;
}

function receiptsEqual(left: TenantExecutionReceipt, right: TenantExecutionReceipt): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.taskId === right.taskId &&
    left.declarationId === right.declarationId &&
    left.deviceId === right.deviceId &&
    left.accountId === right.accountId &&
    left.accountLabel === right.accountLabel &&
    left.status === right.status &&
    left.recordedAt === right.recordedAt &&
    stableJsonEqual(left.result, right.result)
  );
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) {
    out += HEX_DIGITS[(byte >> 4) & 0xf];
    out += HEX_DIGITS[byte & 0xf];
  }
  return out;
}

async function sha256ContentHash(bytes: Uint8Array): Promise<ContentHash> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return contentHash(`sha256:${toHex(new Uint8Array(digest))}`);
}

function toGrant(row: GrantRow): TenantCapabilityGrant {
  return Object.freeze({
    tenantId: row.tenant_id as TenantId,
    declarationId: row.declaration_id,
    enabled: row.enabled === true,
    allowedActors: assertActors(Array.isArray(row.allowed_actors) ? row.allowed_actors : []),
    grantedAt: row.granted_at.toISOString(),
  });
}

function toTaskIntent(row: OwnershipIntentRow): SaasHostTaskIntent | undefined {
  if (row.declaration_id === null || row.device_id === null) return undefined;
  return Object.freeze({
    tenantId: row.tenant_id as TenantId,
    taskId: row.task_id,
    declarationId: row.declaration_id,
    deviceId: row.device_id,
    ...(row.account_id === null ? {} : { accountId: row.account_id }),
    ...(row.account_label === null ? {} : { accountLabel: row.account_label }),
    claimedAt: row.claimed_at.toISOString(),
    ...(row.cancel_requested_at === null ? {} : { cancelRequestedAt: row.cancel_requested_at.toISOString() }),
    ...(row.cancel_reason === null ? {} : { cancelReason: row.cancel_reason }),
  });
}

function freezeReceipt(receipt: TenantExecutionReceipt): TenantExecutionReceipt {
  return Object.freeze({
    tenantId: receipt.tenantId,
    taskId: receipt.taskId,
    declarationId: receipt.declarationId,
    deviceId: receipt.deviceId,
    ...(receipt.accountId === undefined ? {} : { accountId: receipt.accountId }),
    ...(receipt.accountLabel === undefined ? {} : { accountLabel: receipt.accountLabel }),
    status: receipt.status,
    ...(receipt.result === undefined ? {} : { result: receipt.result }),
    recordedAt: receipt.recordedAt,
  });
}

function lockGrantKey(tenant: TenantId, declarationId: string): string {
  return JSON.stringify(['saas-host-grant', tenant, declarationId]);
}

function lockTaskOwnershipKey(taskId: string): string {
  return JSON.stringify(['saas-host-task-ownership', taskId]);
}

/**
 * @experimental
 * Durable PostgreSQL + canonical R2/S3 implementation of {@link SaasHostStore}.
 */
export class PostgresSaasHostStore implements SaasHostStore {
  readonly #pool: Pool;
  readonly #clock: Clock;
  readonly #objectPlane: ObjectPlane | undefined;
  readonly #inlineResultLimitBytes: number;

  constructor(options: PostgresSaasHostStoreOptions) {
    assertByokPool(options.pool, 'PostgresSaasHostStore');
    const inlineLimit = options.inlineResultLimitBytes ?? DEFAULT_SAAS_HOST_INLINE_RESULT_LIMIT_BYTES;
    if (!Number.isSafeInteger(inlineLimit) || inlineLimit < 0 || inlineLimit > MAX_INLINE_RESULT_LIMIT_BYTES) {
      throw new ByokCloudError(
        'coordination_input_invalid',
        `inlineResultLimitBytes must be an integer in [0, ${String(MAX_INLINE_RESULT_LIMIT_BYTES)}].`,
      );
    }
    this.#pool = options.pool;
    this.#clock = options.clock;
    this.#inlineResultLimitBytes = inlineLimit;
    if (options.objectStorage !== undefined) {
      const objects = new PostgresObjectStore(
        options.pool,
        options.clock,
        new R2ObjectMaintenanceStore(options.objectStorage),
      );
      this.#objectPlane = {
        quota: new PostgresQuotaStore(options.pool, options.clock),
        objects,
        blobs: new R2CloudBlobStore({ ...options.objectStorage, objects }),
        fetch: options.objectStorage.fetch ?? ((request) => globalThis.fetch(request)),
      };
    }
  }

  async getGrant(tenant: TenantId, declarationId: string): Promise<TenantCapabilityGrant | undefined> {
    assertTenant(tenant);
    assertNonEmptyId(declarationId, 'declarationId');
    const result = await this.#pool.query<GrantRow>(
      `SELECT tenant_id, declaration_id, enabled, allowed_actors, granted_at
         FROM saas_host_capability_grant
        WHERE tenant_id = $1 AND declaration_id = $2`,
      [tenant, declarationId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : toGrant(row);
  }

  async putGrant(tenant: TenantId, grant: TenantCapabilityGrant): Promise<void> {
    assertTenant(tenant);
    assertNonEmptyId(grant.declarationId, 'declarationId');
    if (grant.tenantId !== tenant) {
      throw new ByokCloudError('coordination_input_invalid', 'Grant tenantId must match the scoped TenantId.');
    }
    const actors = assertActors(grant.allowedActors);
    const grantedAt = parseTimestamp(grant.grantedAt, 'grantedAt');
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        lockGrantKey(tenant, grant.declarationId),
      ]);
      await client.query(
        `INSERT INTO saas_host_capability_grant (
           tenant_id, declaration_id, enabled, allowed_actors, granted_at
         ) VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (tenant_id, declaration_id) DO UPDATE
           SET enabled = EXCLUDED.enabled,
               allowed_actors = EXCLUDED.allowed_actors,
               granted_at = EXCLUDED.granted_at`,
        [tenant, grant.declarationId, grant.enabled === true, JSON.stringify(actors), grantedAt],
      );
      await client.query('COMMIT');
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async deleteGrant(tenant: TenantId, declarationId: string): Promise<void> {
    await this.revokeGrant(tenant, declarationId, { cancelInFlight: false });
  }

  async revokeGrant(
    tenant: TenantId,
    declarationId: string,
    options?: {
      readonly cancelInFlight?: boolean;
      readonly reason?: string;
      readonly revokedAt?: string;
    },
  ): Promise<SaasHostGrantRevocation> {
    assertTenant(tenant);
    assertNonEmptyId(declarationId, 'declarationId');
    assertOptionalNonEmpty(options?.reason, 'reason');
    const cancelInFlight = options?.cancelInFlight === true;
    const revokedAt = options?.revokedAt !== undefined
      ? parseTimestamp(options.revokedAt, 'revokedAt')
      : this.#now();

    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        lockGrantKey(tenant, declarationId),
      ]);
      const deleted = await client.query(
        `DELETE FROM saas_host_capability_grant
          WHERE tenant_id = $1 AND declaration_id = $2`,
        [tenant, declarationId],
      );
      const revoked = (deleted.rowCount ?? 0) > 0;

      if (!cancelInFlight) {
        await client.query('COMMIT');
        return Object.freeze({ revoked, inFlightTaskIds: Object.freeze([]) });
      }

      // Lock unsettled ownership rows in deterministic task_id order and stamp
      // the durable cancellation fence so racing mid-dispatch workers converge.
      const lockedOwnership = await client.query<{ readonly task_id: string }>(
        `SELECT o.task_id
           FROM saas_host_task_ownership o
          WHERE o.tenant_id = $1
            AND o.declaration_id = $2
            AND NOT EXISTS (
              SELECT 1
                FROM saas_host_execution_receipt r
               WHERE r.tenant_id = o.tenant_id
                 AND r.task_id = o.task_id
                 AND r.status <> 'offered'
            )
          ORDER BY o.task_id
          FOR UPDATE OF o`,
        [tenant, declarationId],
      );
      const ownershipTaskIds = lockedOwnership.rows.map((row) => row.task_id);
      if (ownershipTaskIds.length > 0) {
        await client.query(
          `UPDATE saas_host_task_ownership
              SET cancel_requested_at = COALESCE(cancel_requested_at, $3),
                  cancel_reason = CASE
                    WHEN cancel_requested_at IS NULL THEN $4
                    ELSE cancel_reason
                  END
            WHERE tenant_id = $1
              AND task_id = ANY($2::text[])`,
          [tenant, ownershipTaskIds, revokedAt, options?.reason ?? null],
        );
      }

      const offeredReceipts = await client.query<{ readonly task_id: string }>(
        `SELECT task_id
           FROM saas_host_execution_receipt
          WHERE tenant_id = $1
            AND declaration_id = $2
            AND status = 'offered'
          ORDER BY task_id`,
        [tenant, declarationId],
      );
      await client.query('COMMIT');

      const merged = new Set<string>(ownershipTaskIds);
      for (const row of offeredReceipts.rows) merged.add(row.task_id);
      return Object.freeze({
        revoked,
        inFlightTaskIds: Object.freeze([...merged].sort()),
      });
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async checkTaskOwnership(tenant: TenantId, taskId: string): Promise<SaasHostTaskOwnership> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    const result = await this.#pool.query<{ readonly tenant_id: string }>(
      `SELECT tenant_id
         FROM saas_host_task_ownership
        WHERE task_id = $1
        LIMIT 1`,
      [taskId],
    );
    const row = result.rows[0];
    if (row === undefined) return 'missing';
    return row.tenant_id === tenant ? 'owned' : 'conflict';
  }

  async claimTaskOwnership(
    tenant: TenantId,
    taskId: string,
    input?: SaasHostTaskOwnershipClaimInput,
  ): Promise<SaasHostTaskOwnershipClaim> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    let claimedAt: string;
    if (input !== undefined) {
      assertNonEmptyId(input.declarationId, 'declarationId');
      assertNonEmptyId(input.deviceId, 'deviceId');
      assertOptionalNonEmpty(input.accountId, 'accountId');
      assertOptionalNonEmpty(input.accountLabel, 'accountLabel');
      claimedAt = parseTimestamp(input.claimedAt, 'claimedAt');
    } else {
      claimedAt = this.#now();
    }

    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      // Canonical lock order: grant fence first, then task ownership fence.
      if (input !== undefined) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          lockGrantKey(tenant, input.declarationId),
        ]);
        const grantResult = await client.query<GrantRow>(
          `SELECT tenant_id, declaration_id, enabled, allowed_actors, granted_at
             FROM saas_host_capability_grant
            WHERE tenant_id = $1 AND declaration_id = $2`,
          [tenant, input.declarationId],
        );
        const grantRow = grantResult.rows[0];
        if (grantRow === undefined) {
          await client.query('ROLLBACK');
          return 'grant_missing';
        }
        const grant = toGrant(grantRow);
        if (!grant.enabled) {
          await client.query('ROLLBACK');
          return 'grant_disabled';
        }
        if (!grant.allowedActors.includes(input.actor)) {
          await client.query('ROLLBACK');
          return 'grant_missing';
        }
      }

      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        lockTaskOwnershipKey(taskId),
      ]);
      const existing = await client.query<{ readonly tenant_id: string }>(
        `SELECT tenant_id
           FROM saas_host_task_ownership
          WHERE task_id = $1
          LIMIT 1`,
        [taskId],
      );
      const owner = existing.rows[0];
      if (owner !== undefined) {
        await client.query('COMMIT');
        return owner.tenant_id === tenant ? 'owned' : 'conflict';
      }

      await client.query(
        `INSERT INTO saas_host_task_ownership (
           tenant_id, task_id, declaration_id, device_id, account_id, account_label,
           claimed_at, cancel_requested_at, cancel_reason
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, NULL)`,
        [
          tenant,
          taskId,
          input?.declarationId ?? null,
          input?.deviceId ?? null,
          input?.accountId ?? null,
          input?.accountLabel ?? null,
          claimedAt,
        ],
      );
      await client.query('COMMIT');
      return 'claimed';
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async getTaskIntent(tenant: TenantId, taskId: string): Promise<SaasHostTaskIntent | undefined> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    const result = await this.#pool.query<OwnershipIntentRow>(
      `SELECT tenant_id, task_id, declaration_id, device_id, account_id, account_label,
              claimed_at, cancel_requested_at, cancel_reason
         FROM saas_host_task_ownership
        WHERE tenant_id = $1 AND task_id = $2`,
      [tenant, taskId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : toTaskIntent(row);
  }

  async releaseTaskOwnership(tenant: TenantId, taskId: string): Promise<void> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        lockTaskOwnershipKey(taskId),
      ]);
      await client.query(
        `DELETE FROM saas_host_task_ownership o
          WHERE o.tenant_id = $1
            AND o.task_id = $2
            AND NOT EXISTS (
              SELECT 1
                FROM saas_host_execution_receipt r
               WHERE r.tenant_id = o.tenant_id
                 AND r.task_id = o.task_id
            )`,
        [tenant, taskId],
      );
      await client.query('COMMIT');
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async putReceipt(tenant: TenantId, receipt: TenantExecutionReceipt): Promise<void> {
    const validated = this.#validateReceipt(tenant, receipt);
    const encoded = await this.#encodeResult(tenant, validated.taskId, validated.status, validated.result);
    const outcome = await this.#upsertReceiptRow(tenant, validated, encoded);
    if (!outcome.settled) {
      throw new ByokCloudError(
        'coordination_input_invalid',
        `Receipt for task ${validated.taskId} is already settled as ${outcome.existing.status}.`,
      );
    }
  }

  async settleReceipt(tenant: TenantId, receipt: TenantExecutionReceipt): Promise<SaasHostReceiptSettleResult> {
    const validated = this.#validateReceipt(tenant, receipt);
    if (validated.status === 'offered') {
      throw new ByokCloudError('coordination_input_invalid', 'settleReceipt requires a terminal receipt status.');
    }
    const encoded = await this.#encodeResult(tenant, validated.taskId, validated.status, validated.result);
    return this.#upsertReceiptRow(tenant, validated, encoded);
  }

  async getReceipt(tenant: TenantId, taskId: string): Promise<TenantExecutionReceipt | undefined> {
    assertTenant(tenant);
    assertNonEmptyId(taskId, 'taskId');
    const result = await this.#pool.query<ReceiptRow>(
      `SELECT ${RECEIPT_SELECT_COLUMNS}
         FROM saas_host_execution_receipt
        WHERE tenant_id = $1 AND task_id = $2`,
      [tenant, taskId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : this.#hydrateReceipt(tenant, row);
  }

  async listReceipts(tenant: TenantId): Promise<readonly TenantExecutionReceipt[]> {
    assertTenant(tenant);
    const result = await this.#pool.query<ReceiptRow>(
      `SELECT ${RECEIPT_SELECT_COLUMNS}
         FROM saas_host_execution_receipt
        WHERE tenant_id = $1
        ORDER BY recorded_at ASC, task_id ASC`,
      [tenant],
    );
    const out: TenantExecutionReceipt[] = [];
    for (const row of result.rows) {
      out.push(await this.#hydrateReceipt(tenant, row));
    }
    return Object.freeze(out);
  }

  #validateReceipt(tenant: TenantId, receipt: TenantExecutionReceipt): TenantExecutionReceipt {
    assertTenant(tenant);
    assertNonEmptyId(receipt.taskId, 'taskId');
    assertNonEmptyId(receipt.declarationId, 'declarationId');
    assertNonEmptyId(receipt.deviceId, 'deviceId');
    assertOptionalNonEmpty(receipt.accountId, 'accountId');
    assertOptionalNonEmpty(receipt.accountLabel, 'accountLabel');
    if (receipt.tenantId !== tenant) {
      throw new ByokCloudError('coordination_input_invalid', 'Receipt tenantId must match the scoped TenantId.');
    }
    if (
      receipt.status !== 'offered' &&
      receipt.status !== 'complete' &&
      receipt.status !== 'failed' &&
      receipt.status !== 'cancelled'
    ) {
      throw new ByokCloudError('coordination_input_invalid', `Invalid receipt status ${String(receipt.status)}.`);
    }
    if (receipt.status === 'offered' && receipt.result !== undefined) {
      throw new ByokCloudError('coordination_input_invalid', 'An offered receipt cannot carry a terminal result.');
    }
    const recordedAt = parseTimestamp(receipt.recordedAt, 'recordedAt');
    return freezeReceipt({ ...receipt, recordedAt });
  }

  async #encodeResult(
    tenant: TenantId,
    taskId: string,
    status: TenantExecutionReceipt['status'],
    result: StoredReceiptResult | undefined,
  ): Promise<EncodedResult> {
    if (result === undefined) {
      return { bodyKind: 'none', json: null, objectHash: null, byteSize: null };
    }
    if (status === 'offered') {
      throw new ByokCloudError('coordination_input_invalid', 'An offered receipt cannot carry a terminal result.');
    }
    const serialized = canonicalJsonString(result);
    const bytes = new TextEncoder().encode(serialized);
    const byteSize = BigInt(bytes.byteLength);
    if (bytes.byteLength <= this.#inlineResultLimitBytes) {
      return { bodyKind: 'inline', json: serialized, objectHash: null, byteSize };
    }
    const hash = await this.#putReceiptObject(tenant, taskId, bytes);
    return { bodyKind: 'object', json: null, objectHash: hash, byteSize };
  }

  async #upsertReceiptRow(
    tenant: TenantId,
    receipt: TenantExecutionReceipt,
    encoded: EncodedResult,
  ): Promise<SaasHostReceiptSettleResult> {
    const updatedAt = this.#now();
    const client = await this.#pool.connect();
    let existingRow: ReceiptRow | undefined;
    try {
      await client.query('BEGIN');
      const written = await client.query<ReceiptRow>(
        `INSERT INTO saas_host_execution_receipt (
           tenant_id, task_id, declaration_id, device_id, account_id, account_label,
           status, result_body_kind, result_json, result_object_hash, result_byte_size,
           recorded_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13)
         ON CONFLICT (tenant_id, task_id) DO UPDATE
           SET declaration_id = EXCLUDED.declaration_id,
               device_id = EXCLUDED.device_id,
               account_id = EXCLUDED.account_id,
               account_label = EXCLUDED.account_label,
               status = EXCLUDED.status,
               result_body_kind = EXCLUDED.result_body_kind,
               result_json = EXCLUDED.result_json,
               result_object_hash = EXCLUDED.result_object_hash,
               result_byte_size = EXCLUDED.result_byte_size,
               recorded_at = EXCLUDED.recorded_at,
               updated_at = EXCLUDED.updated_at
          WHERE saas_host_execution_receipt.status = 'offered'
         RETURNING ${RECEIPT_SELECT_COLUMNS}`,
        [
          tenant,
          receipt.taskId,
          receipt.declarationId,
          receipt.deviceId,
          receipt.accountId ?? null,
          receipt.accountLabel ?? null,
          receipt.status,
          encoded.bodyKind,
          encoded.json,
          encoded.objectHash,
          encoded.byteSize,
          receipt.recordedAt,
          updatedAt,
        ],
      );
      if (written.rows[0] !== undefined) {
        // The terminal row and every reference it needs commit together: a
        // fault in between rolls the receipt back too, so no reader can see a
        // settled terminal whose body or artifacts orphan GC may still take.
        if (receipt.status !== 'offered') {
          await this.#pinTerminalReferences(client, tenant, receipt.taskId, encoded.objectHash, receipt.result);
        }
        await client.query('COMMIT');
        return Object.freeze({ settled: true as const, receipt });
      }
      const selected = await client.query<ReceiptRow>(
        `SELECT ${RECEIPT_SELECT_COLUMNS}
           FROM saas_host_execution_receipt
          WHERE tenant_id = $1 AND task_id = $2`,
        [tenant, receipt.taskId],
      );
      existingRow = selected.rows[0];
      await client.query('COMMIT');
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }

    if (existingRow === undefined) {
      throw new ByokCloudError(
        'coordination_input_invalid',
        `Receipt for task ${receipt.taskId} vanished during settlement.`,
      );
    }
    if (receipt.status === 'offered') {
      const identityMatches =
        existingRow.tenant_id === receipt.tenantId &&
        existingRow.task_id === receipt.taskId &&
        existingRow.declaration_id === receipt.declarationId &&
        existingRow.device_id === receipt.deviceId &&
        (existingRow.account_id ?? undefined) === receipt.accountId &&
        (existingRow.account_label ?? undefined) === receipt.accountLabel;
      if (identityMatches) {
        return Object.freeze({ settled: true as const, receipt });
      }
      const existing = await this.#hydrateReceipt(tenant, existingRow);
      return Object.freeze({ settled: false as const, existing });
    }
    // A losing settlement pinned nothing: its references were only ever going
    // to be written in the winner's transaction. An offloaded body it uploaded
    // stays an unreferenced committed object for orphan GC.
    const existing = await this.#hydrateReceipt(tenant, existingRow);
    if (!receiptsEqual(existing, receipt)) return Object.freeze({ settled: false as const, existing });
    // An identical replay (a lost reply, a second worker, or a sync of a
    // terminal settled before #3325) re-pins what the winning terminal needs.
    // The pins are idempotent, so this is the repair for a terminal that the
    // old commit order left without its artifact references.
    await this.#repinSettledTerminal(tenant, existingRow, existing.result);
    return Object.freeze({ settled: true as const, receipt: existing });
  }

  async #repinSettledTerminal(tenant: TenantId, row: ReceiptRow, result: StoredReceiptResult | undefined): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      // Same lock order as settlement: the receipt row, then manifest rows in hash order.
      const locked = await client.query<{ readonly status: string; readonly result_object_hash: string | null }>(
        `SELECT status, result_object_hash
           FROM saas_host_execution_receipt
          WHERE tenant_id = $1 AND task_id = $2
          FOR UPDATE`,
        [tenant, row.task_id],
      );
      const current = locked.rows[0];
      // Terminal rows are immutable; only tenant erasure removes one, and then
      // there is nothing left to protect.
      if (current !== undefined && current.status !== 'offered' && current.result_object_hash === row.result_object_hash) {
        const bodyHash = row.result_object_hash === null ? null : contentHash(row.result_object_hash);
        await this.#pinTerminalReferences(client, tenant, row.task_id, bodyHash, result);
      }
      await client.query('COMMIT');
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => {});
      throw cause;
    } finally {
      client.release();
    }
  }

  async #putReceiptObject(tenant: TenantId, taskId: string, bytes: Uint8Array): Promise<ContentHash> {
    const plane = this.#requireObjectPlane('offload object-backed SaaS Host receipt');
    const hash = await sha256ContentHash(bytes);
    const byteSize = BigInt(bytes.byteLength);

    const existing = await plane.objects.get(tenant, hash);
    if (existing?.state === 'committed') {
      if (existing.byteSize !== byteSize) {
        throw new ByokCoreError(
          'storage_integrity_mismatch',
          `Committed object ${hash} disagrees with SaaS Host receipt shape.`,
        );
      }
      return hash;
    }

    const reservation = await plane.quota.reserve(tenant, {
      reservationId: `saas-host-receipt:${globalThis.crypto.randomUUID()}`,
      kind: 'object',
      expectedBytes: byteSize,
      contentHash: hash,
      contentType: RECEIPT_CONTENT_TYPE,
      ttlMs: RECEIPT_OBJECT_RESERVATION_TTL_MS,
    });

    if (reservation.state === 'reserved') {
      let uploadUrl: string;
      try {
        const grant = await plane.blobs.createUpload(tenant, reservation);
        uploadUrl = grant.uploadUrl;
      } catch (error) {
        await plane.quota.abortReservation(tenant, reservation.reservationId).catch(() => {});
        if (isCoreError(error, 'object_state_invalid')) {
          const raced = await plane.objects.get(tenant, hash);
          if (raced?.state === 'committed' && raced.byteSize === byteSize) {
            return hash;
          }
        }
        throw error;
      }

      try {
        const bodyCopy = new Uint8Array(bytes.byteLength);
        bodyCopy.set(bytes);
        const putResponse = await plane.fetch(
          new Request(uploadUrl, {
            method: 'PUT',
            headers: {
              'content-type': RECEIPT_CONTENT_TYPE,
              'content-length': String(bytes.byteLength),
            },
            body: bodyCopy.buffer,
          }),
        );
        if (!putResponse.ok) {
          throw new ByokCloudError(
            'coordination_input_invalid',
            `Object store PUT for SaaS Host receipt ${taskId} answered HTTP ${String(putResponse.status)}.`,
          );
        }
        const observed = await plane.blobs.observeUpload(tenant, hash, reservation);
        if (observed === undefined) {
          throw new ByokCoreError(
            'storage_integrity_mismatch',
            `Uploaded SaaS Host receipt object ${hash} could not be observed for finalization.`,
          );
        }
        await plane.quota.finalizeReservation(tenant, {
          reservationId: reservation.reservationId,
          ...observed,
        });
      } catch (error) {
        await plane.quota.abortReservation(tenant, reservation.reservationId).catch(() => {});
        throw error;
      }
    }

    return hash;
  }

  /**
   * Pins, on the settlement's own transaction, what a terminal receipt needs:
   * its offloaded body under `saas_host_receipt` (required: a terminal must
   * never point at bytes GC may take, so an unpinnable body throws and rolls the
   * receipt back) and every committed artifact in `result.artifactRefs` under
   * `saas_host_artifact`.
   *
   * Artifacts are pinned whether or not `objectStorage` is configured: the pin
   * is a manifest row, and orphan GC run by any other composition on the same
   * database would otherwise be free to delete them. An artifact that is not
   * `committed` in this tenant (no manifest row, still `pending`, already
   * `delete_pending` or `deleted`) is recorded in the receipt as reported but
   * not pinned — there are no bytes to protect, and pinning must not fabricate
   * or resurrect an object. A ref whose hash is not a canonical content hash
   * names no object in this tenant's store and is likewise left alone.
   */
  async #pinTerminalReferences(
    client: PoolClient,
    tenant: TenantId,
    taskId: string,
    bodyHash: ContentHash | null,
    result: StoredReceiptResult | undefined,
  ): Promise<void> {
    const refs: { hash: ContentHash; refKind: string; refId: string; contentType?: string }[] = [];
    if (bodyHash !== null) {
      refs.push({ hash: bodyHash, refKind: RECEIPT_REF_KIND, refId: taskId, contentType: RECEIPT_CONTENT_TYPE });
    }
    for (const ref of result?.artifactRefs ?? []) {
      if (isContentHash(ref.contentHash)) {
        refs.push({
          hash: ref.contentHash,
          refKind: ARTIFACT_REF_KIND,
          refId: taskId,
          ...(ref.contentType === undefined ? {} : { contentType: ref.contentType }),
        });
      }
    }
    if (refs.length === 0) return;
    const outcomes = await pinReferencesInTransaction(client, tenant, refs, this.#now());
    const body = outcomes.find((outcome) => outcome.refKind === RECEIPT_REF_KIND);
    if (body !== undefined && !body.pinned) {
      throw new ByokCoreError(
        'object_state_invalid',
        `SaaS Host receipt body ${body.hash} for task ${taskId} is ${body.state}, not committed; the terminal was not recorded.`,
      );
    }
  }

  async #hydrateReceipt(tenant: TenantId, row: ReceiptRow): Promise<TenantExecutionReceipt> {
    let result: StoredReceiptResult | undefined;
    if (row.result_body_kind === 'inline') {
      if (row.result_json === null || typeof row.result_json !== 'object') {
        throw new ByokCloudError(
          'coordination_input_invalid',
          `Inline SaaS Host receipt ${row.task_id} is missing a valid JSON result payload.`,
        );
      }
      result = row.result_json as StoredReceiptResult;
    } else if (row.result_body_kind === 'object') {
      if (row.result_object_hash === null || !isContentHash(row.result_object_hash) || row.result_byte_size === null) {
        throw new ByokCloudError(
          'coordination_input_invalid',
          `Object-backed SaaS Host receipt ${row.task_id} has invalid object metadata.`,
        );
      }
      result = await this.#readReceiptObject(tenant, row.task_id, row.result_object_hash, row.result_byte_size);
    }

    return Object.freeze({
      tenantId: row.tenant_id as TenantId,
      taskId: row.task_id,
      declarationId: row.declaration_id,
      deviceId: row.device_id,
      ...(row.account_id === null ? {} : { accountId: row.account_id }),
      ...(row.account_label === null ? {} : { accountLabel: row.account_label }),
      status: row.status,
      ...(result === undefined ? {} : { result }),
      recordedAt: row.recorded_at.toISOString(),
    });
  }

  async #readReceiptObject(
    tenant: TenantId,
    taskId: string,
    expectedHash: ContentHash,
    expectedByteSize: bigint,
  ): Promise<StoredReceiptResult> {
    const plane = this.#requireObjectPlane('read object-backed SaaS Host receipt');
    const downloadUrl = await plane.blobs.getDownloadUrl(tenant, expectedHash);
    if (downloadUrl === undefined) {
      throw new ByokCloudError(
        'coordination_input_invalid',
        `Object-backed SaaS Host receipt ${taskId} (${expectedHash}) is absent or no longer committed.`,
      );
    }
    const response = await plane.fetch(new Request(downloadUrl, { method: 'GET' }));
    if (!response.ok) {
      throw new ByokCloudError(
        'coordination_input_invalid',
        `Object store GET for SaaS Host receipt ${taskId} answered HTTP ${String(response.status)}.`,
      );
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (BigInt(bytes.byteLength) !== expectedByteSize) {
      throw new ByokCoreError(
        'storage_integrity_mismatch',
        `Object-backed SaaS Host receipt ${taskId} expected ${String(expectedByteSize)} bytes, received ${String(bytes.byteLength)}.`,
      );
    }
    const actualHash = await sha256ContentHash(bytes);
    if (actualHash !== expectedHash) {
      throw new ByokCoreError(
        'storage_integrity_mismatch',
        `Object-backed SaaS Host receipt ${taskId} digest mismatch: expected ${expectedHash}, got ${actualHash}.`,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch (cause) {
      throw new ByokCloudError(
        'coordination_input_invalid',
        `Object-backed SaaS Host receipt ${taskId} contains unreadable JSON.`,
        { cause },
      );
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ByokCloudError(
        'coordination_input_invalid',
        `Object-backed SaaS Host receipt ${taskId} decoded to a non-object payload.`,
      );
    }
    return parsed as StoredReceiptResult;
  }

  #requireObjectPlane(action: string): ObjectPlane {
    if (this.#objectPlane === undefined) {
      throw new ByokCloudError(
        'coordination_input_invalid',
        `PostgresSaasHostStore requires objectStorage configuration to ${action}.`,
      );
    }
    return this.#objectPlane;
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }
}

/**
 * @experimental
 * Creates a durable PostgreSQL + canonical R2/S3 {@link PostgresSaasHostStore}.
 */
export function createPostgresSaasHostStore(options: PostgresSaasHostStoreOptions): PostgresSaasHostStore {
  return new PostgresSaasHostStore(options);
}
