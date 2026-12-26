import type { ResolvedBin } from '../codex/resolve-bin.js';
import { resolveEnvOrPathBin } from '../runtime-executable.js';

export function resolveGrokBin(): ResolvedBin {
  return resolveEnvOrPathBin('BYOK_GROK_BIN', 'grok');
}
