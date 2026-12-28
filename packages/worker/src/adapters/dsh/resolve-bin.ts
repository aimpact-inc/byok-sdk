import type { ResolvedBin } from '../codex/resolve-bin.js';
import { resolveEnvOrPathBin } from '../runtime-executable.js';

export function resolveDshBin(): ResolvedBin {
  return resolveEnvOrPathBin('BYOK_DSH_BIN', 'dsh');
}
