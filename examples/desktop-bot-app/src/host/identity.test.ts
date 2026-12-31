import { DeviceRoot } from '@byok-sdk/device';
const resolveHostLayout = DeviceRoot.resolveLayout;
import { describe, expect, it } from 'vitest';
import { hostIdentity, HostProfileError } from './identity.ts';

const brand = { productId: 'byok-desktop-bots', productName: 'BYOK Bots' };
const layoutOf = (identity: ReturnType<typeof hostIdentity>) =>
  resolveHostLayout({ productId: identity.storageProductId, productName: identity.storageName, platform: 'darwin', homeDir: '/Users/u' });

describe('hostIdentity', () => {
  it('keeps every storage value of an installed app when no profile is set', () => {
    for (const env of [{}, { BYOK_PROFILE: '' }]) {
      const identity = hostIdentity(brand, env);
      expect(identity).toEqual({ profile: undefined, storageProductId: brand.productId, storageName: brand.productName, secretServicePrefix: undefined });
      expect(layoutOf(identity)).toEqual(resolveHostLayout({ ...brand, platform: 'darwin', homeDir: '/Users/u' }));
    }
  });

  it('gives a named profile its own stores, enrollment id and keychain prefix', () => {
    const base = hostIdentity(brand, {});
    const staging = hostIdentity(brand, { BYOK_PROFILE: 'staging' });
    expect(staging).toEqual({
      profile: 'staging', storageProductId: 'byok-desktop-bots-staging', storageName: 'BYOK Bots-staging',
      secretServicePrefix: 'com.byok.keys.profile.staging',
    });
    expect(layoutOf(staging).storeDir).not.toBe(layoutOf(base).storeDir);
    expect(layoutOf(staging).hostStorageRoot).not.toBe(layoutOf(base).hostStorageRoot);
  });

  it('refuses a profile that is not one lowercase path segment', () => {
    for (const BYOK_PROFILE of ['Staging', '../prod', 'a b', '-x', 'x'.repeat(33)]) {
      expect(() => hostIdentity(brand, { BYOK_PROFILE })).toThrow(HostProfileError);
    }
  });
});
