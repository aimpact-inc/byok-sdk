import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Every K8 suite runs on Windows, with the same assertions as on Linux and macOS.
export const windowsBotArgs = () => ['run', '--cwd', 'packages/bot-collaboration', 'test'];

if (import.meta.main) {
  console.log(`K8 Windows suite, no exclusions; actual platform: ${process.platform}`);
  const result = spawnSync('bun', windowsBotArgs(), {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: 'inherit', env: process.env,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
