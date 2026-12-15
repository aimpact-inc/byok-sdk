import path from 'node:path';
import type { SdkHelperHostConfig } from '@byok-sdk/client';
import type { PiByokLauncherConfig } from '@byok-sdk/client/adapters';
import { parsePiProviderLauncherOptions, runPiProviderLauncher } from '@byok-sdk/keys';
import { ciMacosKeychainPath, platformSecretStore } from './secret-store.ts';

/** The argv command under which the Host executable re-enters as the Pi provider launcher. */
export const PI_LAUNCHER_COMMAND = 'byok-pi-provider-launcher';

/** The provider profile store custody writes and the launcher reads (#1499 s1.5). */
export function keysDbPath(hostStorageRoot: string): string {
  return path.join(hostStorageRoot, 'host', 'keys.db');
}

/** `piByokLauncher` for the daemon: Pi launches re-enter this Host's own executable. */
export function piByokLauncher(
  helperHost: SdkHelperHostConfig,
  hostStorageRoot: string,
  options: { readonly secretServicePrefix: string | undefined; readonly macosKeychainPath?: string },
): PiByokLauncherConfig {
  if (helperHost.executable === undefined) throw new Error('The Pi launcher re-entry needs the Host executable named explicitly');
  const macosKeychainPath = options.macosKeychainPath ?? ciMacosKeychainPath();
  return {
    command: helperHost.executable,
    args: [...(helperHost.entry === undefined ? [] : [helperHost.entry]), PI_LAUNCHER_COMMAND],
    profileDbPath: keysDbPath(hostStorageRoot),
    sessionDir: path.join(hostStorageRoot, 'host', 'pi-sessions'),
    ...(options.secretServicePrefix === undefined ? {} : { secretServicePrefix: options.secretServicePrefix }),
    ...(macosKeychainPath === undefined ? {} : { macosKeychainPath }),
  };
}

/** Runs the launcher on the arguments after the command; resolves to the Pi child's exit code. */
export async function runPiLauncher(
  args: string[],
  options?: { readonly nativeAssetRoot?: string },
): Promise<number> {
  const launcherOptions = parsePiProviderLauncherOptions(args);
  return runPiProviderLauncher(launcherOptions, {
    createSecretStore: () => platformSecretStore({
      secretServicePrefix: launcherOptions.secretServicePrefix,
      ...(launcherOptions.macosKeychainPath === undefined ? {} : { macosKeychainPath: launcherOptions.macosKeychainPath }),
      ...(options?.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: options.nativeAssetRoot }),
    }),
  });
}
