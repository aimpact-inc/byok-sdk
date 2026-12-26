#!/usr/bin/env node

import { LinuxSecretServiceSecretStore } from '@byok-sdk/platform';
import { ByokKeysError } from '@byok-sdk/platform';
import { MacOsKeychainSecretStore } from '@byok-sdk/platform';
import {
  type PiProviderLauncherOptions,
  parsePiProviderLauncherOptions,
  runPiProviderLauncher,
} from '../pi-provider-launcher-core.js';
import type { SecretStore } from '@byok-sdk/platform';
import { WindowsCredentialManagerSecretStore } from '@byok-sdk/platform';

/** The base OS credential store. The launcher adds the selected DB's namespace. */
function createSecretStore(options: PiProviderLauncherOptions): SecretStore {
  switch (process.platform) {
    case 'darwin':
      return new MacOsKeychainSecretStore({
        keychainPath: options.macosKeychainPath,
        servicePrefix: options.secretServicePrefix,
      });
    case 'linux':
      return new LinuxSecretServiceSecretStore({ servicePrefix: options.secretServicePrefix });
    case 'win32':
      return new WindowsCredentialManagerSecretStore({ servicePrefix: options.secretServicePrefix });
    default:
      throw new ByokKeysError(
        'KEYCHAIN_UNAVAILABLE',
        `Pi BYOK credential launcher has no plaintext fallback on ${process.platform}`,
      );
  }
}

async function main(): Promise<void> {
  try {
    const options = parsePiProviderLauncherOptions(process.argv.slice(2));
    if (options.macosKeychainPath !== undefined && process.platform !== 'darwin') {
      throw new ByokKeysError(
        'KEYCHAIN_UNAVAILABLE',
        'macOS keychain path is only supported on darwin',
      );
    }
    process.exitCode = await runPiProviderLauncher(options, {
      createSecretStore: () => createSecretStore(options),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`pi provider launcher: ${message}\n`);
    process.exitCode = 1;
  }
}

void main();
