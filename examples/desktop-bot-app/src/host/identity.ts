import { DEFAULT_SECRET_SERVICE_PREFIX } from '@byok-sdk/platform';

/** Selects a local data profile, so a test build never shares stores or keychain entries with the installed app. */
export const PROFILE_ENV = 'BYOK_PROFILE';

const PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/u;

/**
 * Who this Host is on this machine. `brand` stays the product's public and display identity. Local data, the device
 * enrollment and OS credential entries use the storage identity, which a profile suffixes. The default profile keeps
 * every value as before, so installed apps keep their data.
 */
export interface HostIdentity {
  /** `undefined` for the default profile. */
  readonly profile: string | undefined;
  /** `resolveHostLayout` input, the daemon `productId` (device enrollment) and the tenant of the Host. */
  readonly storageProductId: string;
  readonly storageName: string;
  /** Every `platformSecretStore` of this Host; `undefined` keeps the SDK default prefix. */
  readonly secretServicePrefix: string | undefined;
}

export class HostProfileError extends Error {
  override readonly name = 'HostProfileError';
}

export function hostIdentity(
  brand: { readonly productId: string; readonly productName: string },
  env: NodeJS.ProcessEnv = process.env,
): HostIdentity {
  const raw = env[PROFILE_ENV];
  if (raw === undefined || raw === '') {
    return { profile: undefined, storageProductId: brand.productId, storageName: brand.productName, secretServicePrefix: undefined };
  }
  if (!PROFILE.test(raw)) {
    throw new HostProfileError(`${PROFILE_ENV} must be 1-32 lowercase letters, digits or hyphens, starting with a letter or digit`);
  }
  return {
    profile: raw,
    storageProductId: `${brand.productId}-${raw}`,
    storageName: `${brand.productName}-${raw}`,
    secretServicePrefix: `${DEFAULT_SECRET_SERVICE_PREFIX}.profile.${raw}`,
  };
}
