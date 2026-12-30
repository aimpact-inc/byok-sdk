/**
 * Real Postgres evidence for pairing enrollment's all-or-nothing boundary.
 *
 * The trigger is test-local DDL, not a product fault hook: it raises inside the
 * enrollment transaction, after the code row is locked and the predecessor
 * superseded but before device insertion can finish. A retry proves the
 * enclosing transaction rolled the supersession back and left the code unspent.
 */
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { installationId, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../clock.js';
import { pairDeviceDigest } from '@byok-sdk/wire';
import { migrate } from '../migrate';
import type { ByokPool } from '../pool';
import { PostgresDeviceDirectory } from '../stores/devices';
import { PostgresPairingCodeStore } from '../stores/pairing-codes';
import { createDataplaneScope, SKIP_DATAPLANE } from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const TENANT = tenantId('tenant-pairing-transaction');
const MACHINE_ID = '11'.repeat(32);

function enrollment(pairingCode: string, deviceId: string, machineId?: string, expectedDeviceDigest: string | null = null) {
  return {
    pairingCode,
    deviceId: installationId(deviceId),
    deviceName: `name-${deviceId}`,
    devicePublicKey: `pk-${deviceId}`,
    proofKeyId: 'identity',
    proofKeyEpoch: 0,
    ...(machineId === undefined ? {} : { machineId }),
    expectedDeviceDigest,
  };
}

describe.skipIf(SKIP_DATAPLANE)('Postgres pairing enrollment transaction', () => {
  it('rolls back code consumption when the device insert fails, then permits retry', async () => {
    const scope = await createDataplaneScope();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      const pairing = new PostgresPairingCodeStore(scope.pool, clock);
      const devices = new PostgresDeviceDirectory(scope.pool, clock);
      await pairing.issue(TENANT, {
        code: 'retry-after-device-failure',
        productId: 'product-transaction',
        expiresAt: new Date(clock.now().getTime() + 600_000).toISOString(),
      });
      await devices.register(TENANT, {
        productId: 'product-transaction',
        deviceId: installationId('device-predecessor'),
        deviceName: 'predecessor',
        devicePublicKey: 'pk-predecessor',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        machineId: MACHINE_ID,
        expectedDeviceDigest: null,
      });
      const predecessor = await pairDeviceDigest({ tenantId: TENANT, productId: 'product-transaction', deviceId: 'device-predecessor' });

      await scope.pool.query(`
        CREATE FUNCTION fail_pairing_device_insert() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'injected pairing device insert failure';
        END;
        $$;
      `);
      await scope.pool.query(`
        CREATE TRIGGER fail_pairing_device_insert
        BEFORE INSERT ON device
        FOR EACH ROW EXECUTE FUNCTION fail_pairing_device_insert();
      `);

      await expect(
        pairing.redeemAndRegister(
          enrollment('retry-after-device-failure', 'device-failed', MACHINE_ID, predecessor),
        ),
      ).rejects.toThrow('injected pairing device insert failure');
      expect(await devices.get(TENANT, 'device-failed')).toBeUndefined();
      expect(await devices.get(TENANT, 'device-predecessor')).toBeDefined();
      expect(await devices.list(TENANT)).toHaveLength(1);
      await expect(
        scope.pool.query<{ redeemed_at: string | null }>(
          'SELECT redeemed_at FROM pairing_code WHERE code = $1',
          ['retry-after-device-failure'],
        ),
      ).resolves.toMatchObject({ rows: [{ redeemed_at: null }] });

      await scope.pool.query('DROP TRIGGER fail_pairing_device_insert ON device');
      await expect(
        pairing.redeemAndRegister(
          enrollment('retry-after-device-failure', 'device-retry', MACHINE_ID, predecessor),
        ),
      ).resolves.toMatchObject({
        outcome: 'registered',
        device: { tenantId: TENANT, productId: 'product-transaction', deviceId: 'device-retry' },
      });
      expect(await devices.get(TENANT, 'device-predecessor')).toBeUndefined();
      expect(await devices.list(TENANT)).toHaveLength(1);
    } finally {
      await scope.dispose();
    }
  });

  it('allows only one concurrent enrollment of one code', async () => {
    const scope = await createDataplaneScope();
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      const pairing = new PostgresPairingCodeStore(scope.pool, clock);
      const devices = new PostgresDeviceDirectory(scope.pool, clock);
      await pairing.issue(TENANT, {
        code: 'concurrent-enrollment',
        productId: 'product-transaction',
        expiresAt: new Date(clock.now().getTime() + 600_000).toISOString(),
      });

      const results = await Promise.all([
        pairing.redeemAndRegister(enrollment('concurrent-enrollment', 'device-a')),
        pairing.redeemAndRegister(enrollment('concurrent-enrollment', 'device-b')),
      ]);
      const enrolled = results.filter((result) => result.outcome === 'registered');
      expect(enrolled).toHaveLength(1);
      expect(await devices.list(TENANT)).toHaveLength(1);
      expect(await pairing.redeemAndRegister(enrollment('concurrent-enrollment', 'device-c'))).toEqual({ outcome: 'code_invalid' });
    } finally {
      await scope.dispose();
    }
  });

  it('serializes concurrent first-time registrations for the same machineId via the partial unique index without advisory locks (T48)', async () => {
    const scope = await createDataplaneScope(12);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      const devices = new PostgresDeviceDirectory(scope.pool, clock);
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, index) =>
          devices.register(TENANT, {
            productId: 'product-race',
            deviceId: installationId(`device-race-${index}`),
            deviceName: `race-${index}`,
            devicePublicKey: `pk-race-${index}`,
            proofKeyId: 'identity',
            proofKeyEpoch: 0,
            machineId: MACHINE_ID,
            expectedDeviceDigest: null,
          }),
        ),
      );
      const winners = results.filter((result) => result.outcome === 'registered');
      const conflicts = results.filter((result) => result.outcome === 'conflict');
      expect(winners).toHaveLength(1);
      expect(conflicts).toHaveLength(7);
      const winnerDigest = await pairDeviceDigest({
        tenantId: TENANT,
        productId: 'product-race',
        deviceId: winners[0]!.device.deviceId,
      });
      for (const conflict of conflicts) {
        expect(conflict.currentDeviceDigest).toBe(winnerDigest);
      }
      expect(await devices.list(TENANT)).toEqual([winners[0]!.device]);
    } finally {
      await scope.dispose();
    }
  });

  it('never lets a racing expectedDeviceDigest:null registration delete an already-committed active winner under READ COMMITTED (T48)', async () => {
    const scope = await createDataplaneScope(6);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      const winnerDir = new PostgresDeviceDirectory(scope.pool, clock);
      let pausedOnInsert!: () => void;
      const reachedInsert = new Promise<void>((resolve) => { pausedOnInsert = resolve; });
      let releaseLoser!: () => void;
      const allowLoserInsert = new Promise<void>((resolve) => { releaseLoser = resolve; });
      let pausedOnce = false;
      const interceptedPool = {
        async connect() {
          const client = await scope.pool.connect();
          const origQuery = client.query.bind(client);
          const wrapped = Object.create(client) as typeof client;
          wrapped.query = (async (...args: unknown[]) => {
            const first = args[0] as string | { readonly text?: string } | undefined;
            const sql = typeof first === 'string' ? first : first?.text ?? '';
            if (!pausedOnce && sql.includes('INSERT INTO device (')) {
              pausedOnce = true;
              pausedOnInsert();
              await allowLoserInsert;
            }
            return (origQuery as (...queryArgs: unknown[]) => Promise<unknown>)(...args);
          }) as typeof client.query;
          wrapped.release = (...args: Parameters<typeof client.release>) => client.release(...args);
          return wrapped;
        },
      } as unknown as ByokPool;
      const loserDir = new PostgresDeviceDirectory(interceptedPool, clock);

      // Start loser first: it locks 0 rows, passes expectedDeviceDigest === null,
      // and pauses immediately before its INSERT statement.
      const loserPromise = loserDir.register(TENANT, {
        productId: 'product-interleave',
        deviceId: installationId('device-loser'),
        deviceName: 'loser',
        devicePublicKey: 'pk-loser',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        machineId: MACHINE_ID,
        expectedDeviceDigest: null,
      });
      await reachedInsert;

      // Winner registers and commits while loser is poised before INSERT.
      const winnerResult = await winnerDir.register(TENANT, {
        productId: 'product-interleave',
        deviceId: installationId('device-winner'),
        deviceName: 'winner',
        devicePublicKey: 'pk-winner',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        machineId: MACHINE_ID,
        expectedDeviceDigest: null,
      });
      expect(winnerResult).toMatchObject({ outcome: 'registered', device: { deviceId: 'device-winner' } });

      // Release loser: it must not touch the active winner, its INSERT
      // must hit 23505 device_active_machine_key, and retry must report conflict
      // with digest(device-winner) while device-winner stays active.
      releaseLoser();
      const loserResult = await loserPromise;
      const winnerDigest = await pairDeviceDigest({
        tenantId: TENANT,
        productId: 'product-interleave',
        deviceId: 'device-winner',
      });
      expect(loserResult).toEqual({ outcome: 'conflict', currentDeviceDigest: winnerDigest });
      const active = await winnerDir.list(TENANT);
      expect(active.map((device) => device.deviceId)).toEqual(['device-winner']);
    } finally {
      await scope.dispose();
    }
  });

  it('never lets a concurrent same-deviceId expectedDeviceDigest:null registration overwrite an active winner (GK-002)', async () => {
    const scope = await createDataplaneScope(6);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      const winnerDir = new PostgresDeviceDirectory(scope.pool, clock);
      let pausedOnInsert!: () => void;
      const reachedInsert = new Promise<void>((resolve) => { pausedOnInsert = resolve; });
      let releaseLoser!: () => void;
      const allowLoserInsert = new Promise<void>((resolve) => { releaseLoser = resolve; });
      let pausedOnce = false;
      const interceptedPool = {
        async connect() {
          const client = await scope.pool.connect();
          const origQuery = client.query.bind(client);
          const wrapped = Object.create(client) as typeof client;
          wrapped.query = (async (...args: unknown[]) => {
            const first = args[0] as string | { readonly text?: string } | undefined;
            const sql = typeof first === 'string' ? first : first?.text ?? '';
            if (!pausedOnce && sql.includes('INSERT INTO device')) {
              pausedOnce = true;
              pausedOnInsert();
              await allowLoserInsert;
            }
            return (origQuery as (...queryArgs: unknown[]) => Promise<unknown>)(...args);
          }) as typeof client.query;
          wrapped.release = (...args: Parameters<typeof client.release>) => client.release(...args);
          return wrapped;
        },
      } as unknown as ByokPool;
      const loserDir = new PostgresDeviceDirectory(interceptedPool, clock);

      // Loser observes 0 rows, passes expectedDeviceDigest === null, and pauses before INSERT.
      const loserPromise = loserDir.register(TENANT, {
        productId: 'product-same-id',
        deviceId: installationId('device-same-id'),
        deviceName: 'loser-name',
        devicePublicKey: 'pk-loser',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        machineId: MACHINE_ID,
        expectedDeviceDigest: null,
      });
      await reachedInsert;

      // Winner registers the exact same deviceId and commits first.
      const winnerResult = await winnerDir.register(TENANT, {
        productId: 'product-same-id',
        deviceId: installationId('device-same-id'),
        deviceName: 'winner-name',
        devicePublicKey: 'pk-winner',
        proofKeyId: 'identity',
        proofKeyEpoch: 0,
        machineId: MACHINE_ID,
        expectedDeviceDigest: null,
      });
      expect(winnerResult).toMatchObject({
        outcome: 'registered',
        device: { deviceId: 'device-same-id', deviceName: 'winner-name', devicePublicKey: 'pk-winner' },
      });

      // Releasing loser must NOT overwrite winner via ON CONFLICT DO UPDATE;
      // it rolls back, retries the fence, and reports conflict with digest(winner).
      releaseLoser();
      const loserResult = await loserPromise;
      const winnerDigest = await pairDeviceDigest({
        tenantId: TENANT,
        productId: 'product-same-id',
        deviceId: 'device-same-id',
      });
      expect(loserResult).toEqual({ outcome: 'conflict', currentDeviceDigest: winnerDigest });
      const stored = await winnerDir.get(TENANT, 'device-same-id');
      expect(stored).toMatchObject({
        deviceId: 'device-same-id',
        deviceName: 'winner-name',
        devicePublicKey: 'pk-winner',
      });
    } finally {
      await scope.dispose();
    }
  });
});

describe('Postgres device fence digest parity (substrate-free)', () => {
  it('computes the same conflict fence digest as pairDeviceDigest', async () => {
    const client = {
      async query(sql: string) {
        if (sql.includes('SELECT device_id FROM device')) {
          return { rows: [{ device_id: 'device-existing' }] };
        }
        return { rows: [] };
      },
      release() {},
    };
    const pool = { async connect() { return client; } } as unknown as ByokPool;
    const devices = new PostgresDeviceDirectory(pool, createMutableClock());
    const result = await devices.register(TENANT, {
      productId: 'product-parity',
      deviceId: installationId('device-new'),
      deviceName: 'new',
      devicePublicKey: 'pk-new',
      proofKeyId: 'identity',
      proofKeyEpoch: 0,
      machineId: MACHINE_ID,
      expectedDeviceDigest: null,
    });
    const expected = await pairDeviceDigest({
      tenantId: TENANT,
      productId: 'product-parity',
      deviceId: 'device-existing',
    });
    expect(result).toEqual({ outcome: 'conflict', currentDeviceDigest: expected });
  });
});
