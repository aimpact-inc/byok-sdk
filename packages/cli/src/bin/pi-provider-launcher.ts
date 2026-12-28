#!/usr/bin/env node

import { ByokKeysError, openKeyStore } from '@byok-sdk/platform';
import {
  parsePiProviderLauncherOptions,
  runPiProviderLauncher,
} from '../pi-provider-launcher-core.js';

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
      createSecretStore: () => openKeyStore({
        keychainPath: options.macosKeychainPath,
        servicePrefix: options.secretServicePrefix,
      }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`pi provider launcher: ${message}\n`);
    process.exitCode = 1;
  }
}

void main();
