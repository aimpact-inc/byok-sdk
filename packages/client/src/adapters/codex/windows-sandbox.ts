import { objectRecord as recordOf } from '../shared-rules.js';

/**
 * Without `windows.sandbox` Codex has no sandbox on Windows and asks before
 * every command and file change, so with nobody to ask it can write nothing.
 * `unelevated` needs no administrator. It keeps writes inside the working
 * folder, but it does not keep a command from the network.
 */
export function windowsSandboxConfig(user: Readonly<Record<string, unknown>>, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const chosen = recordOf(user.windows)?.sandbox ?? undefined;
  return platform === 'win32' && chosen === undefined ? { 'windows.sandbox': 'unelevated' } : {};
}
