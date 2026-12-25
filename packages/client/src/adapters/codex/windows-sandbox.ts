import { objectRecord as recordOf } from '../shared-rules.js';

/** The older way to choose a Windows sandbox. Codex still reads it when `windows.sandbox` is absent. */
const OLDER_KEYS = ['elevated_windows_sandbox', 'experimental_windows_sandbox', 'enable_experimental_windows_sandbox'];

/**
 * Without a sandbox of its own on Windows Codex asks before every command and
 * file change, so with nobody to ask it can write nothing. `unelevated` needs
 * no administrator. It keeps writes inside the working folder, but it does not
 * keep a command from the network.
 */
export function windowsSandboxConfig(user: Readonly<Record<string, unknown>>, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const features = recordOf(user.features);
  const chosen = (recordOf(user.windows)?.sandbox ?? undefined) !== undefined || OLDER_KEYS.some(key => features?.[key] === true);
  return platform === 'win32' && !chosen ? { 'windows.sandbox': 'unelevated' } : {};
}
