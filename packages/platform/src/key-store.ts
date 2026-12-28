import { ByokKeysError } from './errors.js';
import { LinuxSecretServiceSecretStore } from './linux-secret-service.js';
import { MacOsKeychainSecretStore } from './macos-keychain.js';
import type { KeyStore } from './secret-store.js';
import { WindowsCredentialManagerSecretStore } from './windows-credential-manager.js';

/** `servicePrefix`, `account` and `storagePrefix` address the entries: another value finds other secrets. */
export interface KeyStoreOptions {
  /** Default: `DEFAULT_SECRET_SERVICE_PREFIX`. */
  servicePrefix?: string;
  /** Default: `local-device`. */
  account?: string;
  /** macOS and Linux: the marker before each stored value. Default: `byok-b64-v1:`. */
  storagePrefix?: string;
  /** macOS: an existing keychain file. Default: the default keychain of the user. */
  keychainPath?: string;
  /** Windows: the module of `loadSdkKoffiAsset`, for a package without `node_modules`. */
  koffi?: unknown;
}

/**
 * The key store of the operating system for the current user: a macOS keychain,
 * the Windows Credential Manager or the Linux Secret Service. Opening it reads
 * nothing, so a store that cannot be used fails at the first call. No plaintext
 * file ever takes its place.
 */
export function openKeyStore<TName extends string = string>(options: KeyStoreOptions = {}): KeyStore<TName> {
  const { servicePrefix, account, storagePrefix, keychainPath, koffi } = options;
  switch (process.platform) {
    case 'darwin':
      return new MacOsKeychainSecretStore<TName>({ servicePrefix, account, storagePrefix, keychainPath });
    case 'linux':
      return new LinuxSecretServiceSecretStore<TName>({ servicePrefix, account, storagePrefix });
    case 'win32':
      return new WindowsCredentialManagerSecretStore<TName>({ servicePrefix, account, koffi });
    default:
      throw new ByokKeysError('KEYCHAIN_UNAVAILABLE', `No key store on ${process.platform}`);
  }
}
