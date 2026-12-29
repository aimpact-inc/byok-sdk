import { createOwnedTerminalProcessSpawn } from '@byok-sdk/platform/internal';
import type { OwnedSpawnDependencies } from '@byok-sdk/platform';
import { withoutProviderCredentials } from './provider-credential-environment.js';

/** Spawn an ACP `terminal/create` command inside the SDK's owned-process-tree boundary without ambient provider credentials. */
export function createOwnedTerminalSpawn(deps: OwnedSpawnDependencies = {}) {
  return createOwnedTerminalProcessSpawn({
    ...deps,
    label: 'acp terminal',
    sanitizeEnv: withoutProviderCredentials,
  });
}

export const spawnOwnedTerminalProcess = createOwnedTerminalSpawn();
