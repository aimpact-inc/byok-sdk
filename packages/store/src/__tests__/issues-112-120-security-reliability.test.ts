import { fileURLToPath } from 'node:url';
import { installationId, tenantId } from '@byok-sdk/kernel';
import { createMutableClock } from '../clock.js';
import { describe, expect, it } from 'vitest';
import { migrate } from '../migrate';
import { PostgresPairingCodeStore } from '../stores/pairing-codes';
import { createDataplaneScope, SKIP_DATAPLANE, SKIP_REASON } from './support/dataplane';

const DEPLOY_SQL = fileURLToPath(new URL('../../../../deploy/sql', import.meta.url));
const TENANT = tenantId('tenant-issues-112-120');

function enrollment(code: string, deviceId: string) {
  return {
    pairingCode: code,
    deviceId: installationId(deviceId),
    deviceName: 'durable-dataplane-device',
    devicePublicKey: 'durable-public-key',
    proofKeyId: 'identity',
    proofKeyEpoch: 0,
    expectedDeviceDigest: null,
  };
}

describe.skipIf(SKIP_DATAPLANE)(`Issue #112 Postgres regression — ${SKIP_REASON}`, () => {
  it('keeps one immutable pairing completion and replays only the exact enrollment binding', async () => {
    const scope = await createDataplaneScope(8);
    try {
      await migrate(scope.pool, DEPLOY_SQL);
      const clock = createMutableClock();
      const pairing = new PostgresPairingCodeStore(scope.pool, clock);
      await pairing.issue(TENANT, {
        code: 'ISSUE112',
        productId: 'issue-product',
        expiresAt: new Date(clock.now().getTime() + 60_000).toISOString(),
      });

      const attempts = await Promise.all([
        pairing.redeemAndRegister(enrollment('ISSUE112', 'device-a')),
        pairing.redeemAndRegister(enrollment('ISSUE112', 'device-b')),
      ]);
      expect(attempts).toEqual([
        { outcome: 'registered', device: expect.objectContaining({ deviceId: 'device-a' }) },
        { outcome: 'registered', device: expect.objectContaining({ deviceId: 'device-a' }) },
      ]);
      await expect(pairing.redeemAndRegister({ ...enrollment('ISSUE112', 'device-c'), deviceName: 'conflict' }))
        .resolves.toEqual({ outcome: 'code_invalid' });
      await expect(scope.pool.query<{ count: string }>('SELECT count(*)::text AS count FROM device WHERE tenant_id = $1', [TENANT]))
        .resolves.toMatchObject({ rows: [{ count: '1' }] });
    } finally {
      await scope.dispose();
    }
  });
});
