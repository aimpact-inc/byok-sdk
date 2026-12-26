import path from 'node:path';
import { loadSdkKoffiAsset } from '@byok-sdk/platform';
import type { ModelProviderSecretName } from '@byok-sdk/device';
import {
  ByokKeysError,
  LinuxSecretServiceSecretStore,
  MacOsKeychainSecretStore,
  type SecretStore,
  WindowsCredentialManagerSecretStore,
} from '@byok-sdk/platform';

/**
 * CI-only macOS keychain path so self-hosted CI runners never write into the owner's login keychain.
 * Ignored outside macOS; fails closed outside `CI=true` or on a non-absolute / multi-line value.
 */
export const CI_MACOS_KEYCHAIN_PATH_ENV = 'BYOK_CI_MACOS_KEYCHAIN_PATH';

export function ciMacosKeychainPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const raw = env[CI_MACOS_KEYCHAIN_PATH_ENV];
  if (platform !== 'darwin' || raw === undefined || raw === '') return undefined;
  if (env.CI !== 'true') {
    throw new ByokKeysError('KEYCHAIN_ARGUMENT_INVALID', `${CI_MACOS_KEYCHAIN_PATH_ENV} is allowed only when CI=true`);
  }
  if (!path.posix.isAbsolute(raw) || /[\u0000\r\n]/u.test(raw)) {
    throw new ByokKeysError('KEYCHAIN_ARGUMENT_INVALID', `${CI_MACOS_KEYCHAIN_PATH_ENV} must be an absolute single-line path`);
  }
  return raw;
}

export interface PlatformSecretStoreOptions {
  /** `HostIdentity.secretServicePrefix`; required so no call site falls back to another profile's entries. */
  readonly secretServicePrefix: string | undefined;
  readonly macosKeychainPath?: string;
  readonly nativeAssetRoot?: string;
}

/**
 * The OS credential store that custody writes and the Pi launcher reads; both
 * must name the same entries, so both build it here. There is no plaintext
 * fallback: Linux without `secret-tool` fails at the first operation with the
 * store's own message.
 */
export function platformSecretStore<TName extends string = ModelProviderSecretName>(options: PlatformSecretStoreOptions): SecretStore<TName> {
  const servicePrefix = options.secretServicePrefix;
  switch (process.platform) {
    case 'darwin': {
      const keychainPath = options.macosKeychainPath ?? ciMacosKeychainPath();
      return new MacOsKeychainSecretStore<TName>({ ...(keychainPath === undefined ? {} : { keychainPath }), servicePrefix });
    }
    case 'linux':
      return new LinuxSecretServiceSecretStore<TName>({ servicePrefix });
    case 'win32': {
      // Packaged CJS and SEA Host processes pass nativeAssetRoot explicitly; workspace tests use node_modules.
      const koffi = options.nativeAssetRoot === undefined ? undefined : loadSdkKoffiAsset(options.nativeAssetRoot);
      return new WindowsCredentialManagerSecretStore<TName>({ servicePrefix, ...(koffi === undefined ? {} : { koffi }) });
    }
    default:
      throw new ByokKeysError('KEYCHAIN_UNAVAILABLE', `No OS credential store on ${process.platform}`);
  }
}
