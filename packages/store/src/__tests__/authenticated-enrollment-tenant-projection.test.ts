import { fileURLToPath } from 'node:url';
import { tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../clock.js';
import { PairResponseSchema } from '@byok-sdk/wire/internal';
import { describe, expect, it } from 'vitest';
import { migrate } from '../migrate';
import { PostgresDeviceDirectory } from '../stores/devices';
import {
  createDataplaneScope,
  createObjectStorageScope,
  SKIP_DATAPLANE,
  SKIP_REASON,
} from './support/dataplane';
import { openPostgresHost } from './support/run-host';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const TENANT = tenantId('tenant-enrollment-projection');
const OTHER_TENANT = tenantId('tenant-enrollment-projection-other');

if (SKIP_DATAPLANE) {
  describe.skip(`Postgres authenticated enrollment tenant projection — ${SKIP_REASON}`, () => {
    it('needs a real Postgres/SeaweedFS substrate', () => undefined);
  });
} else {
  describe('Postgres authenticated enrollment tenant projection', () => {
    it('projects the redeemed tenant through the real handler and reads the exact row after restart', async () => {
      const scope = await createDataplaneScope(2);
      let restartedPool: ReturnType<typeof scope.openRestartPool> | undefined;
      try {
        await migrate(scope.pool, DEPLOY_SQL);
        const clock = createMutableClock();
        const { app } = await openPostgresHost(scope.pool, clock, (await createObjectStorageScope()).config);

        const pairing = await app.createPairingCode(TENANT, { productId: 'stage-a-product' });
        const body = JSON.stringify({
          pairingCode: pairing.code,
          deviceName: 'Stage A host',
          devicePublicKey: 'stage-a-public-key',
          expectedDeviceDigest: null,
          tenantId: OTHER_TENANT,
        });
        const response = await app.fetch(new Request('http://host.test/byok/pair', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }));
        expect(response.status).toBe(200);
        const paired = PairResponseSchema.parse(await response.json());
        expect(paired.tenantId).toBe(TENANT);

        const replay = await app.fetch(new Request('http://host.test/byok/pair', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }));
        expect(replay.status).toBe(200);
        const replayed = PairResponseSchema.parse(await replay.json());
        expect(replayed).toMatchObject({
          tenantId: TENANT,
          deviceId: paired.deviceId,
        });

        restartedPool = scope.openRestartPool(2);
        const restartedDevices = new PostgresDeviceDirectory(restartedPool, clock);
        await expect(restartedDevices.get(TENANT, paired.deviceId)).resolves.toMatchObject({
          tenantId: TENANT,
          productId: 'stage-a-product',
          deviceId: paired.deviceId,
        });
        await expect(restartedDevices.get(OTHER_TENANT, paired.deviceId)).resolves.toBeUndefined();
      } finally {
        await restartedPool?.end();
        await scope.dispose();
      }
    });
  });
}
