import {
  type CollectExpiredInput,
  type CollectExpiredResult,
  assertCollectExpiredInput,
} from '@byok-sdk/kernel';
/**
 * Postgres {@link PresenceStore} (§12.3).
 *
 * Presence is lossy, TTL-bounded, unsigned, and never authoritative. It is a
 * bounded upsert with one row per device. Nothing here may be
 * used to derive coordination state, execution state, authorization, billing or
 * recovery — which is why this file shares no vocabulary with `board.ts` and
 * none with the frozen wire states.
 *
 * **Expiry is absence, and it is expressed as a read filter.** A hint past its
 * `expiresAt` is invisible to every read, so no reader can observe a stale
 * level and mistake it for a live one. The embedded server's store deletes the
 * entry lazily on read; here the row stays and the predicate excludes it. Same
 * observable answer, and a `SELECT` that does not write to answer itself.
 *
 * Every instant is the injected clock's. Asserting TTL behavior against a wall
 * clock means sleeping or accepting flakes, which is why the port takes `ttlMs`
 * and the composition supplies the clock.
 */
import { ByokCoreError, type TenantId } from '@byok-sdk/kernel';
import {
  type PresenceHarnessFact,
  type PresenceHint,
  type PresenceHintInput,
  type PresenceLevel,
  type PresenceRuntimeUnavailableFact,
  type PresenceStore,
  freezePresenceHarnessFact,
  freezePresenceRuntimeUnavailable,
} from '../../presence.js';
import type { Clock } from '../../stores.js';
import type { Pool } from 'pg';
import type { ByokPool } from '../../pool.js';

const PRESENCE_COLUMNS =
  'tenant_id, device_id, level, detail, configured_toolsets, client_version, protocol_versions, harnesses, runtime_unavailable, observed_at, expires_at';

interface PresenceRow {
  readonly tenant_id: string;
  readonly device_id: string;
  readonly level: string;
  readonly detail: string | null;
  readonly configured_toolsets: readonly string[] | null;
  readonly client_version: string | null;
  readonly protocol_versions: readonly number[] | null;
  readonly harnesses: readonly PresenceHarnessFact[] | null;
  readonly runtime_unavailable: readonly PresenceRuntimeUnavailableFact[] | null;
  readonly observed_at: string;
  readonly expires_at: string;
}

function toHint(row: PresenceRow): PresenceHint {
  return {
    tenantId: row.tenant_id as TenantId,
    deviceId: row.device_id,
    level: row.level as PresenceLevel,
    ...(row.detail === null ? {} : { detail: row.detail }),
    ...(row.configured_toolsets === null
      ? {}
      : { configuredToolsets: Object.freeze([...row.configured_toolsets]) }),
    ...(row.client_version === null ? {} : { clientVersion: row.client_version }),
    ...(row.protocol_versions === null
      ? {}
      : { protocolVersions: Object.freeze([...row.protocol_versions]) }),
    ...(row.harnesses === null ? {} : { harnesses: Object.freeze(row.harnesses.map(freezePresenceHarnessFact)) }),
    ...(row.runtime_unavailable === null ? {} : { runtimeUnavailable: freezePresenceRuntimeUnavailable(row.runtime_unavailable) }),
    observedAt: row.observed_at,
    expiresAt: row.expires_at,
  };
}

function assertTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new ByokCoreError(
      'hint_ttl_invalid',
      `Hint ttl must be a positive number of milliseconds, received ${String(ttlMs)}.`,
    );
  }
}

function assertMinimumInterval(minimumIntervalMs: number): void {
  if (!Number.isFinite(minimumIntervalMs) || minimumIntervalMs < 0) {
    throw new ByokCoreError(
      'hint_ttl_invalid',
      `Hint minimum interval must be a non-negative number of milliseconds, received ${String(minimumIntervalMs)}.`,
    );
  }
}

/** The presence of a device whose registration ends; `devices.ts` runs it in its own transaction. */
export const DELETE_DEVICE_PRESENCE = 'DELETE FROM device_presence WHERE tenant_id = $1 AND device_id = ANY($2::text[])';

export class PostgresPresenceStore implements PresenceStore {
  readonly #pool: Pool;
  readonly #clock: Clock;

  constructor(pool: ByokPool, clock: Clock) {
    this.#pool = pool;
    this.#clock = clock;
  }

  async collectExpired(tenant: TenantId, input: CollectExpiredInput): Promise<CollectExpiredResult> {
    assertCollectExpiredInput(input);
    const result = await this.#pool.query<{removed: string; more: boolean}>(
      `WITH candidates AS MATERIALIZED (
         SELECT ctid FROM device_presence WHERE tenant_id = $1 AND (expires_at <= $2)
         ORDER BY expires_at LIMIT $3 + 1 FOR UPDATE SKIP LOCKED
       ), deleted AS (
         DELETE FROM device_presence WHERE ctid IN (SELECT ctid FROM candidates LIMIT $3) RETURNING 1
       ) SELECT (SELECT count(*) FROM deleted)::text AS removed,
                EXISTS(SELECT 1 FROM candidates OFFSET $3) AS more`,
      [tenant, input.now, input.limit],
    );
    return { removed: Number(result.rows[0]!.removed), expired: 0, releasedBytes: 0n, more: result.rows[0]!.more };
  }

  async deleteDevice(tenant: TenantId, deviceId: string): Promise<void> {
    await this.#pool.query(DELETE_DEVICE_PRESENCE, [tenant, [deviceId]]);
  }

  async publish(tenant: TenantId, input: PresenceHintInput): Promise<PresenceHint> {
    assertTtl(input.ttlMs);
    assertMinimumInterval(input.minimumIntervalMs);
    const now = this.#clock.now();
    const observedAt = now.toISOString();
    const allowedBefore = new Date(now.getTime() - input.minimumIntervalMs).toISOString();
    const result = await this.#pool.query<PresenceRow>(
      `INSERT INTO device_presence (${PRESENCE_COLUMNS})
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11)
       ON CONFLICT (tenant_id, device_id) DO UPDATE
          SET level       = EXCLUDED.level,
              detail      = EXCLUDED.detail,
              configured_toolsets = EXCLUDED.configured_toolsets,
              client_version = EXCLUDED.client_version,
              protocol_versions = EXCLUDED.protocol_versions,
              harnesses   = EXCLUDED.harnesses,
              runtime_unavailable = EXCLUDED.runtime_unavailable,
              observed_at = EXCLUDED.observed_at,
              expires_at  = EXCLUDED.expires_at
        WHERE device_presence.expires_at <= EXCLUDED.observed_at
           OR device_presence.observed_at <= $12
           OR $13::boolean
       RETURNING ${PRESENCE_COLUMNS}`,
      [
        tenant,
        input.deviceId,
        input.level,
        input.detail ?? null,
        input.configuredToolsets === undefined ? null : JSON.stringify(input.configuredToolsets),
        input.clientVersion ?? null,
        input.protocolVersions === undefined ? null : JSON.stringify(input.protocolVersions),
        input.harnesses === undefined ? null : JSON.stringify(input.harnesses.map(freezePresenceHarnessFact)),
        input.runtimeUnavailable === undefined ? null : JSON.stringify(freezePresenceRuntimeUnavailable(input.runtimeUnavailable)),
        observedAt,
        new Date(now.getTime() + input.ttlMs).toISOString(),
        allowedBefore,
        input.minimumIntervalMs === 0,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new ByokCoreError(
        'hint_rate_limited',
        `Presence for ${input.deviceId} was published more recently than the configured minimum interval.`,
      );
    }
    return toHint(row);
  }

  async read(tenant: TenantId, deviceId: string): Promise<PresenceHint | undefined> {
    const result = await this.#pool.query<PresenceRow>(
      `SELECT ${PRESENCE_COLUMNS} FROM device_presence
        WHERE tenant_id = $1 AND device_id = $2 AND expires_at > $3`,
      [tenant, deviceId, this.#now()],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : toHint(row);
  }

  async list(tenant: TenantId): Promise<readonly PresenceHint[]> {
    const result = await this.#pool.query<PresenceRow>(
      `SELECT ${PRESENCE_COLUMNS} FROM device_presence
        WHERE tenant_id = $1 AND expires_at > $2
        ORDER BY device_id COLLATE "C"`,
      [tenant, this.#now()],
    );
    return result.rows.map(toHint);
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }
}
