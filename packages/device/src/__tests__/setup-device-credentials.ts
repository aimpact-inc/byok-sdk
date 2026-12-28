import { beforeEach, vi } from 'vitest';
import { resetTestDeviceCredentials } from '../../../platform/src/__tests__/fixtures/credential-backend';

// This is the unit-suite composition root. The production provider, including
// its native tests and fake-command tests, remains the real implementation.
// Public member state uses the real per-store SQLite database (`member.db`).
vi.mock('../daemon/device-credential-provider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../daemon/device-credential-provider')>();
  const { testDeviceCredentials, testDeviceMemberCustody } = await import('../../../platform/src/__tests__/fixtures/credential-backend');
  const { SqliteDeviceMemberStateStore } = await import('../daemon/device-member-state-store');
  return {
    ...actual,
    createDeviceCredentialStore: ({ productId }: { productId: string }) => testDeviceCredentials(productId),
    createDeviceMemberCustody: ({ productId }: { productId: string }) => testDeviceMemberCustody(productId),
    createDeviceMemberStateStore: ({ storeDir }: { storeDir: string }) => new SqliteDeviceMemberStateStore({ storeDir }),
  };
});

beforeEach(resetTestDeviceCredentials);
