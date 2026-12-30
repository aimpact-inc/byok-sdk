import { DeviceCredentialStore, DeviceCredentialStoreError, type DeviceCredentialConfig } from './device-credential-store.js';
import { OsDeviceMemberCustody, type DeviceMemberCustodyBackend } from './device-member-custody.js';
import { SqliteDeviceMemberStateStore, type DeviceMemberStateStore } from './device-member-state-store.js';
import { pickPlainDataProperties } from '@byok-sdk/runtime/internal';

interface CredentialProviderOptions {
  productId: string;
  storeDir: string;
  deviceCredentials?: DeviceCredentialConfig;
  nativeAssetRoot?: string;
}

/** Read and validate device credential custody config once as plain data. */
export function readDeviceCredentialConfig(
  value: unknown,
  onInvalid: (message: string) => Error = (message) => new DeviceCredentialStoreError(message),
  options?: { readonly rejectUnknownKeys?: boolean },
): DeviceCredentialConfig {
  let picked: Record<'macosKeychainPath' | 'filePath', unknown>;
  try {
    picked = pickPlainDataProperties(value, ['macosKeychainPath', 'filePath']);
  } catch {
    throw onInvalid('deviceCredentials must be plain data with optional macosKeychainPath and filePath strings');
  }
  if (
    options?.rejectUnknownKeys === true &&
    Object.keys(value as object).some((key) => key !== 'macosKeychainPath' && key !== 'filePath')
  ) {
    throw onInvalid('deviceCredentials contains unknown properties');
  }
  const { macosKeychainPath, filePath } = picked;
  if (macosKeychainPath !== undefined && typeof macosKeychainPath !== 'string') {
    throw onInvalid('deviceCredentials.macosKeychainPath must be a string');
  }
  if (filePath !== undefined && typeof filePath !== 'string') {
    throw onInvalid('deviceCredentials.filePath must be a string');
  }
  if (macosKeychainPath !== undefined && filePath !== undefined) {
    throw onInvalid('deviceCredentials.macosKeychainPath and deviceCredentials.filePath are mutually exclusive');
  }
  return {
    ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
    ...(filePath === undefined ? {} : { filePath }),
  };
}

function configuredCustody(options: CredentialProviderOptions): DeviceCredentialConfig {
  return options.deviceCredentials === undefined ? {} : readDeviceCredentialConfig(options.deviceCredentials);
}

/** The default OS composition; tests inject their backend at this boundary. */
export function createDeviceCredentialStore(options: CredentialProviderOptions): DeviceCredentialStore {
  return new DeviceCredentialStore({
    productId: options.productId,
    storeDir: options.storeDir,
    ...configuredCustody(options),
    nativeAssetRoot: options.nativeAssetRoot,
  });
}

/** The device member secret entries, in the same OS provider, keychain, or private file as the enrollment; tests inject theirs here too. */
export function createDeviceMemberCustody(options: CredentialProviderOptions): DeviceMemberCustodyBackend {
  return new OsDeviceMemberCustody({
    productId: options.productId,
    storeDir: options.storeDir,
    ...configuredCustody(options),
    nativeAssetRoot: options.nativeAssetRoot,
  });
}

/** Public device member state stored as one atomic SQLite record in `<storeDir>/member.db`. */
export function createDeviceMemberStateStore(options: Pick<CredentialProviderOptions, 'storeDir'>): DeviceMemberStateStore {
  return new SqliteDeviceMemberStateStore({ storeDir: options.storeDir });
}
