import { resolveEnvOrPathBin } from '../runtime-executable.js';

export interface ResolvedBin {
  command: string;
  source: 'env' | 'path';
}

export function resolveCodexBin(): ResolvedBin {
  return resolveEnvOrPathBin('BYOK_CODEX_BIN', 'codex');
}
