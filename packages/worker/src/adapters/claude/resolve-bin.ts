import { resolveEnvOrPathBin } from '../runtime-executable.js';

export interface ResolvedBin {
  command: string;
  source: 'env' | 'path';
}

export function resolveClaudeBin(): ResolvedBin {
  return resolveEnvOrPathBin('BYOK_CLAUDE_BIN', 'claude');
}
