// Pure version-token normalizers shared by runtime upgrade advice and standalone
// Node scripts that import `adapters/*/*-version.ts` directly without a bundler.

/** @param {string} output */
export function agyVersionToken(output) {
  return output.trim();
}

/** @param {string} output */
export function claudeVersionToken(output) {
  return /^(\S+)/.exec(output.trim())?.[1] ?? output.trim();
}

/** @param {string} output */
export function codexVersionToken(output) {
  return /^codex-cli\s+(\S+)/.exec(output.trim())?.[1] ?? output.trim();
}

/** @param {string} output */
export function dshVersionToken(output) {
  return output.trim().split('\n')[0]?.trim() ?? '';
}

/** @param {string} output */
export function grokVersionToken(output) {
  return /^grok\s+(\S+)/.exec(output.trim())?.[1] ?? output.trim();
}

/** @param {string} output */
export function opencodeVersionToken(output) {
  return /^(?:opencode v)?((?:1|2)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/.exec(output.trim())?.[1];
}
