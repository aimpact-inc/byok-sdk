/**
 * Postgres {@link DeviceDirectory}.
 *
 * Rows live under the composite key `(tenant_id, device_id)`, so a cross-tenant
 * read is not "denied" — it addresses a different key space and finds nothing
 * (§12.6.2 layer 3). `resolveByDeviceId` is the documented pre-tenant entry
 * point, and it is safe for exactly one reason: the row it returns CARRIES its
 * tenant, so the caller never compares a tenant it was handed against one it
 * guessed. One row, two access paths, never two copies to keep in sync — a
 * stale pre-tenant index would be a revoked device that can still get a token.
 *
 * Revocation ends the access in one transaction. A device with an open run keeps its row, marked `revoked`
 * with the cause, until the Host closed the runs; every read but `revocations` excludes such a row, so a
 * revoked device reads like a device that was never registered. Without an open run the row goes at once.
 */
import type { InstallationId, TenantId } from '@byok-sdk/kernel';
import {
  type PresenceHarnessFact,
  type PresenceLevel,
  type PresenceRuntimeUnavailableFact,
  type PresenceStore,
  type TenantReadiness,
  type TenantReadinessDevice,
  freezePresenceHarnessFact,
  freezePresenceRuntimeUnavailable,
} from '../presence.js';
import type { Clock } from '../stores.js';
import { DEVICE_PLACES, DEVICE_ROW_AREAS } from '../run-store.js';
import { type Revocation, RevocationUnfinishedError } from './ports.js';
import type {
  AccessToken,
  DeviceDirectory,
  DeviceRecord,
  DeviceRegistration,
  DeviceRegistrationResult,
} from './ports.js';
import type { Pool, PoolClient } from 'pg';
import type { ByokPool } from '../pool.js';
import { DELETE_DEVICE_PRESENCE } from './core/presence.js';
import { E2EE_MEMBER_STATE_DELETES } from './e2ee-member.js';
import { DELETE_DEVICE_NONCES } from './nonces.js';

/** Whatever the default of the database is: the lock of a machine below reads the row again after it waited. */
export const BEGIN_REGISTRATION = 'BEGIN ISOLATION LEVEL READ COMMITTED';

type DeviceHarnessList = NonNullable<DeviceRecord['harnesses']>;

const DEVICE_FENCE_DIGEST_NAMESPACE = 'byok-pair-device-v1';

/** Base64url SHA-256 of `["byok-pair-device-v1", tenantId, productId, deviceId]` (parity-tested against `pairDeviceDigest`). */
async function deviceFenceDigest(input: {
  readonly tenantId: string;
  readonly productId: string;
  readonly deviceId: string;
}): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([DEVICE_FENCE_DIGEST_NAMESPACE, input.tenantId, input.productId, input.deviceId]),
  );
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

interface DeviceRow {
  readonly tenant_id: string;
  readonly device_id: string;
  readonly product_id: string;
  readonly device_name: string;
  readonly device_public_key: string;
  readonly proof_key_id: string;
  readonly proof_key_epoch: number;
  readonly revoked: boolean;
  readonly machine_id: string | null;
  readonly harnesses: DeviceHarnessList | null;
  readonly capabilities: readonly string[] | null;
}

/**
 * `tenant_id` is read back from the row rather than re-branded from the
 * argument, so `resolveByDeviceId` and `get` produce records the same way.
 * The cast is confined here: this module is the boundary where a database
 * string becomes the branded identity core mints elsewhere.
 */
function toRecord(row: DeviceRow): DeviceRecord {
  return {
    tenantId: row.tenant_id as TenantId,
    productId: row.product_id,
    deviceId: row.device_id as InstallationId,
    deviceName: row.device_name,
    devicePublicKey: row.device_public_key,
    proofKeyId: row.proof_key_id,
    proofKeyEpoch: row.proof_key_epoch,
    revoked: row.revoked,
    ...(row.machine_id == null ? {} : { machineId: row.machine_id }),
    ...(row.harnesses == null ? {} : { harnesses: row.harnesses }),
    ...(row.capabilities == null ? {} : { capabilities: Object.freeze([...row.capabilities]) }),
  };
}

const SELECT_COLUMNS =
  'tenant_id, device_id, product_id, device_name, device_public_key, proof_key_id, proof_key_epoch, revoked, machine_id, capabilities, harnesses';

/**
 * What hangs on the registration of a device and goes with it (see `DeviceDirectory`), through the same statements that
 * `deleteDevice` of the stores runs, but in the transaction that ends the registration.
 *
 * Deliberately NOT here:
 *
 * - `proof_request_receipt`: what a device did stays true after it lost its access. It goes when it is old.
 * - `device_assertion_replay` — the single-use ledger for device and task
 *   assertions. It is a deny-list: deleting an entry can only re-admit an
 *   assertion that was already spent, and re-registering the same id with the
 *   same key would restore every other input the check reads (#2264). Its
 *   entries expire within the assertion TTL and `collectExpired` removes them.
 *
 * Every statement here and in `E2EE_MEMBER_STATE_DELETES` is index-covered
 * by its table's primary key, except `e2ee_scope_key_package`, which deletes
 * through its `(tenant_id, recipient)` index.
 */
const DELETE_DEVICE_TOKENS = 'DELETE FROM access_token WHERE tenant_id = $1 AND device_id = ANY($2::text[])';
const DEVICE_STATE_DELETES = [DELETE_DEVICE_PRESENCE, DELETE_DEVICE_NONCES, DELETE_DEVICE_TOKENS] as const;

async function runDeletes(
  client: PoolClient,
  statements: readonly string[],
  tenant: TenantId,
  deviceIds: readonly string[],
): Promise<void> {
  if (deviceIds.length === 0) return;
  for (const statement of statements) {
    await client.query(statement, [tenant, [...deviceIds]]);
  }
}

/** Best-effort unwind — the original failure is what the caller must see, not a rollback that also failed. */
async function rollback(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // The caller reports the original transaction failure.
    return;
  }
}

const MAX_MACHINE_CONFLICT_RETRIES = 32;

class ActiveMachineConflictError extends Error {
  constructor() {
    super('Concurrent active-machine device registration conflict.');
    this.name = 'ActiveMachineConflictError';
  }
}

/**
 * Whether Postgres rejected a concurrent active-machine registration via the
 * partial unique index `device_active_machine_key` (`23505`) or via the
 * guarded same-`device_id` `ON CONFLICT DO UPDATE` fence. Cross-tenant
 * `device_id` collisions (`device_device_id_key`) are never retried.
 */
export function isActiveMachineConflict(cause: unknown): boolean {
  if (cause instanceof ActiveMachineConflictError) return true;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    cause.code === '23505' &&
    'constraint' in cause &&
    cause.constraint === 'device_active_machine_key'
  );
}

/**
 * The client-scoped registration mutation shared by standalone device
 * registration and pairing enrollment. Its caller owns the transaction so the
 * guarded pairing-code update, machine supersession cleanup, and insert can
 * commit or roll back together, and opens it with {@link BEGIN_REGISTRATION}.
 *
 * `conflict` has written nothing; the caller rolls the transaction back.
 */
export async function registerDeviceOnClient(
  client: PoolClient,
  tenant: TenantId,
  input: DeviceRegistration,
): Promise<DeviceRegistrationResult> {
  const revoking = await client.query<RevokedRow>(
    'SELECT tenant_id, device_id, revoked_cause FROM device WHERE tenant_id = $1 AND device_id = $2 AND revoked',
    [tenant, input.deviceId],
  );
  if (revoking.rows.length > 0) throw new RevocationUnfinishedError(toRevocation(revoking.rows[0]!));
  // Re-pairing an existing device replaces its registration in place rather
  // than creating a second row, matching the SQLite directory. `revoked`
  // resets because a fresh pairing IS a new grant.
  //
  // With a machine identity present this is SEVERAL statements — delete this
  // tenant/product's prior rows for the same machine, delete the state those
  // rows were the only reason to keep, then insert — and they must commit or
  // fail together: a partial apply is either a machine holding two rows or a
  // machine holding none. The supersession runs FIRST because
  // `device_active_machine_key` (0015) is a partial unique index, so
  // inserting before deleting would collide with the row this call replaces.
  //
  // The predecessor row is REMOVED rather than flagged: a superseded grant
  // that lingers is a credential every read path has to remember to exclude,
  // and the history of what that device did lives in the audit tables keyed
  // by its device_id string, which this deliberately does not touch.
  //
  // `device_id <> $4` skips the device being registered: re-pairing the SAME
  // id is the ON CONFLICT replacement below, not a supersession of itself.
  //
  // Deliberately not one multi-CTE statement: a data-modifying CTE sees the
  // snapshot from the start of the statement, so the INSERT could not observe
  // the DELETE's effect and the unique index would reject exactly the
  // supersession this exists to perform.
  let lockedCurrentId: string | undefined;
  if (input.machineId !== undefined) {
    // T48: serialize machine supersession without transaction advisory locks.
    // Under READ COMMITTED, EvalPlanQual drops a row we waited on if a
    // concurrent supersession deleted it before our lock succeeded. Loop
    // `SELECT ... FOR UPDATE` and break on 0 rows only when a fresh non-locking
    // snapshot also sees no active row, then restrict `DELETE` so it never
    // deletes an active row we did not lock as `currentId` — forcing any
    // concurrent first-registration to collide on `device_active_machine_key`
    // (`23505`) and retry cleanly.
    const selectCurrentForUpdateSql =
      'SELECT device_id FROM device WHERE tenant_id = $1 AND product_id = $2 AND machine_id = $3 AND NOT revoked FOR UPDATE';
    const selectCurrentExistsSql =
      'SELECT device_id FROM device WHERE tenant_id = $1 AND product_id = $2 AND machine_id = $3 AND NOT revoked LIMIT 1';
    let currentId: string | undefined;
    let settled = false;
    for (let lockAttempt = 0; lockAttempt < MAX_MACHINE_CONFLICT_RETRIES; lockAttempt += 1) {
      const locked = await client.query<{ device_id: string }>(selectCurrentForUpdateSql, [
        tenant,
        input.productId,
        input.machineId,
      ]);
      if (locked.rows.length > 0) {
        currentId = locked.rows[0]!.device_id;
        settled = true;
        break;
      }
      const observed = await client.query<{ device_id: string }>(selectCurrentExistsSql, [
        tenant,
        input.productId,
        input.machineId,
      ]);
      if (observed.rows.length === 0) {
        currentId = undefined;
        settled = true;
        break;
      }
    }
    if (!settled) {
      throw new Error('Concurrent machine registration contention exceeded retry budget.');
    }
    lockedCurrentId = currentId;
    const currentDeviceDigest = currentId === undefined
      ? null
      : await deviceFenceDigest({ tenantId: tenant, productId: input.productId, deviceId: currentId });
    if (currentDeviceDigest !== input.expectedDeviceDigest) return { outcome: 'conflict', currentDeviceDigest };
    const supersededIds = currentId === undefined || currentId === input.deviceId ? [] : [currentId];
    for (const deviceId of supersededIds) await endRegistration(client, tenant, deviceId, 'device_superseded');
    await runDeletes(client, DEVICE_STATE_DELETES, tenant, supersededIds);
    await runDeletes(client, E2EE_MEMBER_STATE_DELETES, tenant, supersededIds);
  }
  // When registering with a machine fence and we did not lock `input.deviceId`
  // as the authorized current incumbent, refuse to overwrite an unobserved
  // active row on the same `(product_id, machine_id)` via `ON CONFLICT DO UPDATE`;
  // returning 0 rows triggers a clean rollback + fence retry. The same holds for a row whose
  // revocation began after the read above; the retry then reports it.
  const guardSameMachineActive = input.machineId !== undefined && lockedCurrentId !== input.deviceId;
  const result = await client.query<DeviceRow>(
    `INSERT INTO device (
       tenant_id, device_id, product_id, device_name, device_public_key,
       proof_key_id, proof_key_epoch, revoked, machine_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8)
     ON CONFLICT (tenant_id, device_id) DO UPDATE
       SET product_id = EXCLUDED.product_id,
           device_name = EXCLUDED.device_name,
           device_public_key = EXCLUDED.device_public_key,
           proof_key_id = EXCLUDED.proof_key_id,
           proof_key_epoch = EXCLUDED.proof_key_epoch,
           revoked = false,
           machine_id = EXCLUDED.machine_id,
           capabilities = NULL, harnesses = NULL
     WHERE NOT device.revoked${guardSameMachineActive
       ? ' AND (device.product_id IS DISTINCT FROM EXCLUDED.product_id OR device.machine_id IS DISTINCT FROM EXCLUDED.machine_id)'
       : ''}
     RETURNING ${SELECT_COLUMNS}`,
    [
      tenant,
      input.deviceId,
      input.productId,
      input.deviceName,
      input.devicePublicKey,
      input.proofKeyId,
      input.proofKeyEpoch,
      input.machineId ?? null,
    ],
  );
  if (result.rows.length === 0) {
    throw new ActiveMachineConflictError();
  }
  return { outcome: 'registered', device: toRecord(result.rows[0]!) };
}

interface RevokedRow {
  readonly tenant_id: string;
  readonly device_id: string;
  readonly revoked_cause: string;
}

function toRevocation(row: RevokedRow): Revocation {
  return { tenant: row.tenant_id as TenantId, installation: row.device_id as InstallationId, cause: row.revoked_cause };
}

/**
 * Ends the access of a registered device. Its row stays with the cause while it has an open run or a
 * row that hangs on it, and goes otherwise. Whatever adds one of them shares the lock of this row, so
 * nothing can start after the read below.
 */
async function endRegistration(client: PoolClient, tenant: TenantId, deviceId: string, cause: string): Promise<void> {
  const locked = await client.query(
    'SELECT 1 FROM device WHERE tenant_id = $1 AND device_id = $2 AND NOT revoked FOR UPDATE',
    [tenant, deviceId],
  );
  if (locked.rows.length === 0) return;
  const open = await client.query(
    `(SELECT 1 FROM runs WHERE tenant_id = $1 AND installation = $2 AND queued_at IS NOT NULL LIMIT 1)
     UNION ALL (SELECT 1 FROM queues WHERE tenant_id = $1 AND installation = $2 AND holder IS NOT NULL LIMIT 1)
     UNION ALL (SELECT 1 FROM extension_places WHERE tenant_id = $1 AND area = ANY($3::text[]) AND name = $4 AND grp = $2 LIMIT 1)`,
    [tenant, deviceId, DEVICE_ROW_AREAS, DEVICE_PLACES],
  );
  if (open.rows.length === 0) {
    await removeDevice(client, tenant, deviceId, 'NOT revoked');
  } else {
    await client.query(
      'UPDATE device SET revoked = true, revoked_cause = $3 WHERE tenant_id = $1 AND device_id = $2',
      [tenant, deviceId, cause],
    );
  }
}

async function removeDevice(client: PoolClient, tenant: TenantId, deviceId: string, state: 'revoked' | 'NOT revoked'): Promise<void> {
  const removed = await client.query(
    `DELETE FROM device WHERE tenant_id = $1 AND device_id = $2 AND ${state} RETURNING device_id`,
    [tenant, deviceId],
  );
  if (removed.rows.length === 0) return;
  await client.query(
    'DELETE FROM mailbox WHERE tenant_id = $1 AND installation = $2 AND attempt IS NULL',
    [tenant, deviceId],
  );
}

/** Read one active device while a caller-owned transaction still holds its authority lock. */
export async function getDeviceOnClient(
  client: PoolClient,
  tenant: TenantId,
  deviceId: string,
): Promise<DeviceRecord | undefined> {
  const result = await client.query<DeviceRow>(
    `SELECT ${SELECT_COLUMNS} FROM device WHERE tenant_id = $1 AND device_id = $2 AND NOT revoked`,
    [tenant, deviceId],
  );
  const row = result.rows[0];
  return row === undefined ? undefined : toRecord(row);
}

export class PostgresDeviceDirectory implements DeviceDirectory {
  readonly #pool: Pool;
  readonly #clock: Clock;

  constructor(pool: ByokPool, clock: Clock) {
    this.#pool = pool;
    this.#clock = clock;
  }

  async register(tenant: TenantId, input: DeviceRegistration): Promise<DeviceRegistrationResult> {
    const client = await this.#pool.connect();
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await client.query(BEGIN_REGISTRATION);
          const result = await registerDeviceOnClient(client, tenant, input);
          await client.query(result.outcome === 'conflict' ? 'ROLLBACK' : 'COMMIT');
          return result;
        } catch (cause) {
          await rollback(client);
          if (isActiveMachineConflict(cause) && attempt + 1 < MAX_MACHINE_CONFLICT_RETRIES) {
            continue;
          }
          throw cause;
        }
      }
    } finally {
      client.release();
    }
  }

  async get(tenant: TenantId, deviceId: string): Promise<DeviceRecord | undefined> {
    const client = await this.#pool.connect();
    try {
      return await getDeviceOnClient(client, tenant, deviceId);
    } finally {
      client.release();
    }
  }

  /**
   * Revocation removes the registration and the device-scoped state that only
   * existed to serve it in one transaction: a half-applied revoke that left
   * live presence or an unspent challenge nonce behind would be state for a
   * device the directory can no longer name.
   *
   * It does nothing for a device that this tenant does not own.
   */
  async revoke(tenant: TenantId, deviceId: string): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query(BEGIN_REGISTRATION);
      await endRegistration(client, tenant, deviceId, 'device_revoked');
      // Whether or not a row went: a repeated revoke recovers a failed one and
      // clears state a racing write recreated (see `DeviceDirectory.revoke`).
      await runDeletes(client, DEVICE_STATE_DELETES, tenant, [deviceId]);
      await runDeletes(client, E2EE_MEMBER_STATE_DELETES, tenant, [deviceId]);
      await client.query('COMMIT');
    } catch (cause) {
      await rollback(client);
      throw cause;
    } finally {
      client.release();
    }
  }

  async revocations(): Promise<readonly Revocation[]> {
    const { rows } = await this.#pool.query<RevokedRow>(
      'SELECT tenant_id, device_id, revoked_cause FROM device WHERE revoked ORDER BY tenant_id, device_id',
    );
    return rows.map(toRevocation);
  }

  async forget({ tenant, installation }: Revocation): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query(BEGIN_REGISTRATION);
      await removeDevice(client, tenant, installation, 'revoked');
      await client.query('COMMIT');
    } catch (cause) {
      await rollback(client);
      throw cause;
    } finally {
      client.release();
    }
  }

  async recordCapabilities(
    tenant: TenantId,
    input: { readonly deviceId: string; readonly harnesses?: DeviceHarnessList; readonly capabilities: readonly string[] },
  ): Promise<DeviceRecord | undefined> {
    const result = await this.#pool.query<DeviceRow>(
      `UPDATE device
          SET capabilities = $3::jsonb, harnesses = $4::jsonb
        WHERE tenant_id = $1 AND device_id = $2 AND revoked = false
      RETURNING ${SELECT_COLUMNS}`,
      [tenant, input.deviceId, JSON.stringify([...input.capabilities]), JSON.stringify(input.harnesses ?? [])],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : toRecord(row);
  }

  async list(tenant: TenantId): Promise<readonly DeviceRecord[]> {
    const result = await this.#pool.query<DeviceRow>(
      `SELECT ${SELECT_COLUMNS} FROM device WHERE tenant_id = $1 AND NOT revoked ORDER BY device_id`,
      [tenant],
    );
    return result.rows.map(toRecord);
  }

  async readiness(tenant: TenantId, _presence: PresenceStore): Promise<TenantReadiness> {
    // One tenant-scoped aggregate over durable devices and the latest live
    // presence row. The presence parameter keeps the port shape identical to
    // the SQLite directory; SQL is the set-wise authority here.
    const result = await this.#pool.query<{
      device_id: string;
      product_id: string;
      device_name: string;
      revoked: boolean;
      presence_level: string | null;
      presence_detail: string | null;
      presence_configured_toolsets: readonly string[] | null;
      presence_client_version: string | null;
      presence_protocol_versions: readonly number[] | null;
      presence_harnesses: readonly PresenceHarnessFact[] | null;
      presence_runtime_unavailable: readonly PresenceRuntimeUnavailableFact[] | null;
      presence_observed_at: string | null;
      presence_expires_at: string | null;
      active_paired_device_count: number | string;
      revoked_device_count: number | string;
      observed_presence_count: number | string;
      observed_online_count: number | string;
      observed_thinking_count: number | string;
      observed_working_count: number | string;
      observed_error_count: number | string;
      observed_offline_count: number | string;
    }>(
      `SELECT
         d.device_id,
         d.product_id,
         d.device_name,
         d.revoked,
         CASE WHEN NOT d.revoked THEN p.level END AS presence_level,
         CASE WHEN NOT d.revoked THEN p.detail END AS presence_detail,
         CASE WHEN NOT d.revoked THEN p.configured_toolsets END AS presence_configured_toolsets,
         CASE WHEN NOT d.revoked THEN p.client_version END AS presence_client_version,
         CASE WHEN NOT d.revoked THEN p.protocol_versions END AS presence_protocol_versions,
         CASE WHEN NOT d.revoked THEN p.harnesses END AS presence_harnesses,
         CASE WHEN NOT d.revoked THEN p.runtime_unavailable END AS presence_runtime_unavailable,
         CASE WHEN NOT d.revoked THEN p.observed_at END AS presence_observed_at,
         CASE WHEN NOT d.revoked THEN p.expires_at END AS presence_expires_at,
         (COUNT(*) FILTER (WHERE NOT d.revoked) OVER ())::int AS active_paired_device_count,
         (COUNT(*) FILTER (WHERE d.revoked) OVER ())::int AS revoked_device_count,
         (COUNT(*) FILTER (WHERE NOT d.revoked AND p.device_id IS NOT NULL) OVER ())::int AS observed_presence_count,
         (COUNT(*) FILTER (WHERE NOT d.revoked AND p.level = 'online') OVER ())::int AS observed_online_count,
         (COUNT(*) FILTER (WHERE NOT d.revoked AND p.level = 'thinking') OVER ())::int AS observed_thinking_count,
         (COUNT(*) FILTER (WHERE NOT d.revoked AND p.level = 'working') OVER ())::int AS observed_working_count,
         (COUNT(*) FILTER (WHERE NOT d.revoked AND p.level = 'error') OVER ())::int AS observed_error_count,
         (COUNT(*) FILTER (WHERE NOT d.revoked AND p.level = 'offline') OVER ())::int AS observed_offline_count
       FROM device d
       LEFT JOIN device_presence p
         ON p.tenant_id = d.tenant_id
        AND p.device_id = d.device_id
        AND p.expires_at > $2
       WHERE d.tenant_id = $1 AND NOT d.revoked
       ORDER BY d.device_id`,
      [tenant, this.#clock.now().toISOString()],
    );
    const row = result.rows[0];
    const count = (value: number | string): number => Number(value);
    const devices: TenantReadinessDevice[] = result.rows.map((device) => ({
      deviceId: device.device_id,
      productId: device.product_id,
      deviceName: device.device_name,
      revoked: device.revoked,
      ...(device.presence_level === null
        ? {}
        : {
            presence: {
              level: device.presence_level as PresenceLevel,
              ...(device.presence_detail === null ? {} : { detail: device.presence_detail }),
              ...(device.presence_configured_toolsets === null
                ? {}
                : { configuredToolsets: Object.freeze([...device.presence_configured_toolsets]) }),
              ...(device.presence_client_version === null
                ? {}
                : { clientVersion: device.presence_client_version }),
              ...(device.presence_protocol_versions === null
                ? {}
                : { protocolVersions: Object.freeze([...device.presence_protocol_versions]) }),
              ...(device.presence_harnesses === null
                ? {}
                : { harnesses: Object.freeze(device.presence_harnesses.map(freezePresenceHarnessFact)) }),
              ...(device.presence_runtime_unavailable === null
                ? {}
                : { runtimeUnavailable: freezePresenceRuntimeUnavailable(device.presence_runtime_unavailable) }),
              observedAt: device.presence_observed_at!,
              expiresAt: device.presence_expires_at!,
            },
          }),
    }));
    return {
      tenantId: tenant,
      activePairedDeviceCount: count(row?.active_paired_device_count ?? 0),
      revokedDeviceCount: count(row?.revoked_device_count ?? 0),
      observedPresenceCount: count(row?.observed_presence_count ?? 0),
      observedPresenceByLevel: {
        online: count(row?.observed_online_count ?? 0),
        thinking: count(row?.observed_thinking_count ?? 0),
        working: count(row?.observed_working_count ?? 0),
        error: count(row?.observed_error_count ?? 0),
        offline: count(row?.observed_offline_count ?? 0),
      },
      devices,
    };
  }

  async resolveByDeviceId(deviceId: string): Promise<DeviceRecord | undefined> {
    const result = await this.#pool.query<DeviceRow>(
      `SELECT ${SELECT_COLUMNS} FROM device WHERE device_id = $1 AND NOT revoked`,
      [deviceId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : toRecord(row);
  }

  async putToken(tenant: TenantId, deviceId: InstallationId, token: AccessToken, now: bigint): Promise<boolean> {
    if (token.hash.byteLength !== 32) {
      throw new RangeError(`AccessToken hash must be 32 bytes, got ${token.hash.byteLength}`);
    }
    const hashParam = Buffer.from(token.hash.buffer, token.hash.byteOffset, token.hash.byteLength);
    const client = await this.#pool.connect();
    try {
      await client.query(BEGIN_REGISTRATION);
      const active = await client.query(
        'SELECT 1 FROM device WHERE tenant_id = $1 AND device_id = $2 AND NOT revoked FOR SHARE',
        [tenant, deviceId],
      );
      if (active.rows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      await client.query(
        `DELETE FROM access_token
          WHERE (tenant_id, hash) IN (
            SELECT tenant_id, hash FROM access_token
             WHERE tenant_id = $1 AND expires_at <= $2
             ORDER BY expires_at
             LIMIT 64
             FOR UPDATE SKIP LOCKED
          )`,
        [tenant, now.toString()],
      );
      await client.query(
        `INSERT INTO access_token (tenant_id, hash, device_id, expires_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (tenant_id, hash) DO UPDATE
           SET device_id = EXCLUDED.device_id,
               expires_at = EXCLUDED.expires_at`,
        [tenant, hashParam, deviceId, token.expiresAt.toString()],
      );
      await client.query('COMMIT');
      return true;
    } catch (cause) {
      await rollback(client);
      throw cause;
    } finally {
      client.release();
    }
  }

  async tokenHolder(hash: Uint8Array, now: bigint): Promise<DeviceRecord | undefined> {
    if (hash.byteLength !== 32) return undefined;
    const hashParam = Buffer.from(hash.buffer, hash.byteOffset, hash.byteLength);
    const result = await this.#pool.query<DeviceRow>(
      `SELECT d.tenant_id, d.device_id, d.product_id, d.device_name, d.device_public_key,
              d.proof_key_id, d.proof_key_epoch, d.revoked, d.machine_id, d.capabilities, d.harnesses
         FROM access_token t
         JOIN device d ON d.tenant_id = t.tenant_id AND d.device_id = t.device_id
        WHERE t.hash = $1 AND t.expires_at > $2 AND NOT d.revoked
        LIMIT 2`,
      [hashParam, now.toString()],
    );
    return result.rows.length === 1 ? toRecord(result.rows[0]!) : undefined;
  }
}
