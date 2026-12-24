import { createOwnedTerminalProcessSpawn } from '../platform/owned-terminal-process.js';
import type { OwnedSpawnDependencies } from '../platform/owned-line-process.js';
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
