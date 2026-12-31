import type { InstallationId, TenantId } from '@byok-sdk/kernel';
import {
  PRESENCE_LEVELS,
  type PresenceStore,
  type TenantReadiness,
  type TenantReadinessDevice,
} from '../../presence.js';
import { DEVICE_PLACES, DEVICE_ROW_AREAS } from '../../run-store.js';
import {
  type Revocation,
  RevocationUnfinishedError,
} from '../ports.js';
import type {
  AccessToken,
  DeviceDirectory,
  DeviceRecord,
  DeviceRegistration,
  DeviceRegistrationResult,
  DeviceScopedStores,
} from '../ports.js';
import type { DatabaseSync } from 'node:sqlite';

type DeviceHarnessList = NonNullable<DeviceRecord['harnesses']>;
export type DeviceDigestFn = (input: {
  readonly tenantId: string;
  readonly productId: string;
  readonly deviceId: string;
}) => Promise<string>;

const DEVICE_FENCE_DIGEST_NAMESPACE = 'byok-pair-device-v1';

async function defaultDeviceFenceDigest(input: {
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

export const DEVICE_SCHEMA = `
CREATE TABLE device_directory (
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL UNIQUE,
  product_id TEXT NOT NULL,
  machine_id TEXT,
  device_name TEXT NOT NULL,
  device_public_key TEXT NOT NULL,
  proof_key_id TEXT NOT NULL,
  proof_key_epoch INTEGER NOT NULL CHECK (proof_key_epoch >= 0),
  capabilities_json TEXT,
  harnesses_json TEXT,
  revoked TEXT,
  PRIMARY KEY (tenant_id, device_id)
);
CREATE UNIQUE INDEX device_directory_machine
  ON device_directory (tenant_id, product_id, machine_id) WHERE machine_id IS NOT NULL AND revoked IS NULL;
CREATE INDEX device_directory_revoked ON device_directory (tenant_id, device_id) WHERE revoked IS NOT NULL;
CREATE TABLE access_token (
  hash BLOB NOT NULL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (length(hash) = 32)
) STRICT, WITHOUT ROWID;
CREATE INDEX access_token_device ON access_token (tenant_id, device_id);
CREATE INDEX access_token_expires ON access_token (expires_at);
`;

interface Coordinator {
  run<T>(operation: (db: DatabaseSync) => T | Promise<T>): Promise<T>;
  transaction<T>(operation: (db: DatabaseSync) => T | Promise<T>, afterCommit?: (result: T) => void | Promise<void>): Promise<T>;
  transactionSync<T>(body: (db: DatabaseSync) => T, afterCommit: (result: T) => void | Promise<void>): Promise<T>;
}

type Row = Record<string, unknown>;
function requiredString(row: Row, field: string): string {
  const value = row[field];
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid SQLite device ${field}`);
  return value;
}
function capabilities(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw new Error('Invalid SQLite device capabilities');
  }
  return Object.freeze([...value]);
}
function parseStoredHarnesses(value: unknown): DeviceHarnessList {
  if (!Array.isArray(value)) throw new Error('Invalid SQLite device harnesses');
  return value as DeviceHarnessList;
}
function fromRow(row: Row): DeviceRecord {
  const epoch = row.proof_key_epoch;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error('Invalid SQLite device proof_key_epoch');
  }
  return {
    tenantId: requiredString(row, 'tenant_id') as TenantId,
    deviceId: requiredString(row, 'device_id') as InstallationId,
    productId: requiredString(row, 'product_id'),
    deviceName: requiredString(row, 'device_name'),
    devicePublicKey: requiredString(row, 'device_public_key'),
    proofKeyId: requiredString(row, 'proof_key_id'),
    proofKeyEpoch: epoch,
    revoked: false,
    ...(row.machine_id === null ? {} : { machineId: requiredString(row, 'machine_id') }),
    ...(row.capabilities_json === null ? {} : {
      capabilities: capabilities(JSON.parse(requiredString(row, 'capabilities_json'))),
    }),
    ...(row.harnesses_json === null ? {} : {
      harnesses: parseStoredHarnesses(JSON.parse(requiredString(row, 'harnesses_json'))),
    }),
  };
}

type RegisterOutcome =
  | { readonly kind: 'conflict'; readonly currentDeviceDigest: string | null }
  | { readonly kind: 'registered'; readonly record: DeviceRecord; readonly superseded: readonly string[] };

/** The machine's current device id in (tenant, product); `device_directory_machine` keeps it to at most one. */
function currentMachineDevice(db: DatabaseSync, tenant: TenantId, productId: string, machineId: string): string | null {
  const row = db.prepare('SELECT device_id FROM device_directory WHERE tenant_id = ? AND product_id = ? AND machine_id = ? AND revoked IS NULL')
    .get(tenant, productId, machineId);
  return row === undefined ? null : requiredString(row, 'device_id');
}

/**
 * Ends the access of a registered device. Its row stays with the cause while it has an open run or a
 * row that hangs on it, and goes otherwise. Nothing can start after this transaction, because whatever
 * adds one of them checks the row.
 */
function endRegistration(db: DatabaseSync, tenant: TenantId, deviceId: string, cause: string): void {
  db.prepare('DELETE FROM access_token WHERE tenant_id = ? AND device_id = ?').run(tenant, deviceId);
  const open = db.prepare(
    `SELECT 1 FROM runs WHERE tenant_id = ?1 AND installation = ?2 AND queued_at IS NOT NULL
     UNION ALL SELECT 1 FROM queues WHERE tenant_id = ?1 AND installation = ?2 AND holder IS NOT NULL
     UNION ALL SELECT 1 FROM extension_places
       WHERE tenant_id = ?1 AND area IN (SELECT value FROM json_each(?3)) AND name = ?4 AND grp = ?2 LIMIT 1`,
  ).get(tenant, deviceId, JSON.stringify(DEVICE_ROW_AREAS), DEVICE_PLACES) !== undefined;
  if (open) {
    db.prepare('UPDATE device_directory SET revoked = ? WHERE tenant_id = ? AND device_id = ? AND revoked IS NULL')
      .run(cause, tenant, deviceId);
  } else {
    removeDevice(db, tenant, deviceId, 'revoked IS NULL');
  }
}

function removeDevice(db: DatabaseSync, tenant: TenantId, deviceId: string, state: 'revoked IS NULL' | 'revoked IS NOT NULL'): void {
  db.prepare('DELETE FROM access_token WHERE tenant_id = ? AND device_id = ?').run(tenant, deviceId);
  const removed = db.prepare(`DELETE FROM device_directory WHERE tenant_id = ? AND device_id = ? AND ${state}`)
    .run(tenant, deviceId);
  if (Number(removed.changes) !== 1) return;
  db.prepare('DELETE FROM mailbox WHERE tenant_id = ? AND installation = ? AND attempt IS NULL').run(tenant, deviceId);
}

function toRevocation(row: Row): Revocation {
  return {
    tenant: requiredString(row, 'tenant_id') as TenantId,
    installation: requiredString(row, 'device_id') as InstallationId,
    cause: requiredString(row, 'revoked'),
  };
}

/**
 * Enrollment, capability admission and pre-tenant auth read the same durable
 * row. Presence and nonces are process memory, so what they hold for a device
 * that lost its access is deleted after COMMIT, in the same coordinator slot: a
 * change that rolled back deletes none of it, and no later registration of the
 * id can start before the deletes finish.
 */
export class SqliteDeviceDirectory implements DeviceDirectory {
  readonly #deviceDigest: DeviceDigestFn;

  constructor(
    private readonly coordinator: Coordinator,
    private readonly state: DeviceScopedStores,
    deviceDigest: DeviceDigestFn = defaultDeviceFenceDigest,
  ) {
    this.#deviceDigest = deviceDigest;
  }

  /**
   * One IMMEDIATE transaction holds the write lock from the fence read to the
   * insert, so the fence compares against the device it supersedes (#2045).
   * The WebCrypto digest is awaited inside it; the coordinator queue keeps
   * every other operation of this process out until it settles.
   */
  async register(tenant: TenantId, input: DeviceRegistration): Promise<DeviceRegistrationResult> {
    const machineId = input.machineId;
    const outcome = await this.coordinator.transaction(async (db): Promise<RegisterOutcome> => {
      // Global device IDs resolve a tenant before authentication. A collision must
      // fail rather than replacing another tenant's authentication authority.
      const owner = db.prepare('SELECT tenant_id, device_id, revoked FROM device_directory WHERE device_id = ?').get(input.deviceId);
      if (owner !== undefined && owner.tenant_id !== tenant) throw new Error('Device ID already belongs to another tenant');
      if (owner !== undefined && owner.revoked !== null) throw new RevocationUnfinishedError(toRevocation(owner));
      let superseded: readonly string[] = [];
      if (machineId !== undefined) {
        const current = currentMachineDevice(db, tenant, input.productId, machineId);
        const currentDeviceDigest = current === null
          ? null
          : await this.#deviceDigest({ tenantId: tenant, productId: input.productId, deviceId: current });
        if (currentDeviceDigest !== input.expectedDeviceDigest) return { kind: 'conflict', currentDeviceDigest };
        if (current !== null && current !== input.deviceId) {
          endRegistration(db, tenant, current, 'device_superseded');
          superseded = [current];
        }
      }
      db.prepare(`INSERT INTO device_directory
        (tenant_id, device_id, product_id, machine_id, device_name, device_public_key, proof_key_id, proof_key_epoch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (tenant_id, device_id) DO UPDATE SET
          product_id = excluded.product_id, machine_id = excluded.machine_id,
          device_name = excluded.device_name, device_public_key = excluded.device_public_key,
          proof_key_id = excluded.proof_key_id, proof_key_epoch = excluded.proof_key_epoch,
          capabilities_json = NULL, harnesses_json = NULL`)
        .run(tenant, input.deviceId, input.productId, machineId ?? null,
          input.deviceName, input.devicePublicKey, input.proofKeyId, input.proofKeyEpoch);
      return {
        kind: 'registered',
        record: fromRow(db.prepare('SELECT * FROM device_directory WHERE tenant_id = ? AND device_id = ?').get(tenant, input.deviceId)!),
        superseded,
      };
    }, async (result) => {
      if (result.kind !== 'registered') return;
      for (const deviceId of result.superseded) await this.#deleteDeviceState(tenant, deviceId);
    });
    if (outcome.kind === 'conflict') return { outcome: 'conflict', currentDeviceDigest: outcome.currentDeviceDigest };
    return { outcome: 'registered', device: outcome.record };
  }

  get(tenant: TenantId, deviceId: string): Promise<DeviceRecord | undefined> {
    return this.coordinator.run(db => {
      const row = db.prepare('SELECT * FROM device_directory WHERE tenant_id = ? AND device_id = ? AND revoked IS NULL')
        .get(tenant, deviceId);
      return row === undefined ? undefined : fromRow(row);
    });
  }

  /** Deletes the device-scoped state whether or not a row was removed, so a retry recovers a failed cleanup. */
  revoke(tenant: TenantId, deviceId: string): Promise<void> {
    return this.coordinator.transactionSync(db => {
      db.prepare('DELETE FROM access_token WHERE tenant_id = ? AND device_id = ?').run(tenant, deviceId);
      endRegistration(db, tenant, deviceId, 'device_revoked');
    }, () => this.#deleteDeviceState(tenant, deviceId));
  }

  revocations(): Promise<readonly Revocation[]> {
    return this.coordinator.run(db => db.prepare(
      'SELECT tenant_id, device_id, revoked FROM device_directory WHERE revoked IS NOT NULL ORDER BY tenant_id, device_id',
    ).all().map(toRevocation));
  }

  forget(revocation: Revocation): Promise<void> {
    return this.coordinator.transaction(db => {
      removeDevice(db, revocation.tenant, revocation.installation, 'revoked IS NOT NULL');
    });
  }

  async #deleteDeviceState(tenant: TenantId, deviceId: string): Promise<void> {
    await this.state.presence.deleteDevice(tenant, deviceId);
    await this.state.nonces.deleteDevice(tenant, deviceId);
  }

  list(tenant: TenantId): Promise<readonly DeviceRecord[]> {
    return this.coordinator.run(db => db.prepare('SELECT * FROM device_directory WHERE tenant_id = ? AND revoked IS NULL ORDER BY device_id')
      .all(tenant).map(fromRow));
  }

  resolveByDeviceId(deviceId: string): Promise<DeviceRecord | undefined> {
    return this.coordinator.run(db => {
      const row = db.prepare('SELECT * FROM device_directory WHERE device_id = ? AND revoked IS NULL').get(deviceId);
      return row === undefined ? undefined : fromRow(row);
    });
  }

  async putToken(tenant: TenantId, deviceId: InstallationId, token: AccessToken, now: bigint): Promise<boolean> {
    if (token.hash.byteLength !== 32) {
      throw new RangeError(`AccessToken hash must be 32 bytes, got ${token.hash.byteLength}`);
    }
    return this.coordinator.transactionSync(db => {
      const active = db.prepare('SELECT 1 FROM device_directory WHERE tenant_id = ? AND device_id = ? AND revoked IS NULL')
        .get(tenant, deviceId);
      if (active === undefined) return false;
      db.prepare('DELETE FROM access_token WHERE expires_at <= ?').run(now);
      db.prepare('INSERT OR REPLACE INTO access_token (hash, tenant_id, device_id, expires_at) VALUES (?, ?, ?, ?)')
        .run(token.hash, tenant, deviceId, token.expiresAt);
      return true;
    }, () => {});
  }

  tokenHolder(hash: Uint8Array, now: bigint): Promise<DeviceRecord | undefined> {
    if (hash.byteLength !== 32) return Promise.resolve(undefined);
    return this.coordinator.run(db => {
      const row = db.prepare(
        'SELECT d.* FROM access_token t JOIN device_directory d ON d.tenant_id = t.tenant_id AND d.device_id = t.device_id WHERE t.hash = ? AND t.expires_at > ? AND d.revoked IS NULL',
      ).get(hash, now);
      return row === undefined ? undefined : fromRow(row);
    });
  }

  recordCapabilities(tenant: TenantId, input: {
    readonly deviceId: string; readonly capabilities: readonly string[]; readonly harnesses?: DeviceHarnessList;
  }): Promise<DeviceRecord | undefined> {
    return this.coordinator.transaction(db => {
      const row = db.prepare('SELECT * FROM device_directory WHERE tenant_id = ? AND device_id = ? AND revoked IS NULL')
        .get(tenant, input.deviceId);
      if (row === undefined) return undefined;
      fromRow(row);
      const declaredCapabilities = capabilities(input.capabilities);
      const harnesses = parseStoredHarnesses(input.harnesses ?? []);
      db.prepare('UPDATE device_directory SET capabilities_json = ?, harnesses_json = ? WHERE tenant_id = ? AND device_id = ?')
        .run(JSON.stringify(declaredCapabilities), JSON.stringify(harnesses), tenant, input.deviceId);
      return fromRow(db.prepare('SELECT * FROM device_directory WHERE tenant_id = ? AND device_id = ?').get(tenant, input.deviceId)!);
    });
  }

  async readiness(tenant: TenantId, presence: PresenceStore): Promise<TenantReadiness> {
    const devices = await this.list(tenant);
    const livePresence = await presence.list(tenant);
    const presenceByDevice = new Map(livePresence.map((hint) => [hint.deviceId, hint]));
    const activeDeviceIds = new Set<string>(
      devices.filter((device) => !device.revoked).map((device) => device.deviceId),
    );
    const observedPresenceByLevel = Object.fromEntries(
      PRESENCE_LEVELS.map((level) => [level, 0]),
    ) as Record<(typeof PRESENCE_LEVELS)[number], number>;
    for (const hint of livePresence) {
      if (!activeDeviceIds.has(hint.deviceId)) continue;
      observedPresenceByLevel[hint.level] += 1;
    }
    return {
      tenantId: tenant,
      activePairedDeviceCount: devices.filter((device) => !device.revoked).length,
      revokedDeviceCount: devices.filter((device) => device.revoked).length,
      observedPresenceCount: Object.values(observedPresenceByLevel).reduce(
        (total, count) => total + count,
        0,
      ),
      observedPresenceByLevel,
      devices: [...devices]
        .sort((left, right) => left.deviceId.localeCompare(right.deviceId))
        .map((device): TenantReadinessDevice => {
          const hint = device.revoked ? undefined : presenceByDevice.get(device.deviceId);
          return {
            deviceId: device.deviceId,
            productId: device.productId,
            deviceName: device.deviceName,
            revoked: device.revoked,
            ...(hint === undefined
              ? {}
              : {
                  presence: {
                    level: hint.level,
                    ...(hint.detail === undefined ? {} : { detail: hint.detail }),
                    ...(hint.configuredToolsets === undefined
                      ? {}
                      : { configuredToolsets: hint.configuredToolsets }),
                    ...(hint.clientVersion === undefined ? {} : { clientVersion: hint.clientVersion }),
                    ...(hint.protocolVersions === undefined
                      ? {}
                      : { protocolVersions: hint.protocolVersions }),
                    ...(hint.harnesses === undefined ? {} : { harnesses: hint.harnesses }),
                    ...(hint.runtimeUnavailable === undefined
                      ? {}
                      : { runtimeUnavailable: hint.runtimeUnavailable }),
                    observedAt: hint.observedAt,
                    expiresAt: hint.expiresAt,
                  },
                }),
          };
        }),
    };
  }

}
