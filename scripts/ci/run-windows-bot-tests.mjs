import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// #738: openTeam -> createBotPersonaProjection writes AGENTS.md with the SDK
// writeHomeFile, which runs on Windows. Every K8 suite runs here, with the
// same assertions as on Linux and macOS.
export const windowsBotArgs = () => ['run', '--cwd', 'packages/bot-collaboration', 'test'];

if (import.meta.main) {
  console.log(`K8 Windows suite, no exclusions; actual platform: ${process.platform}`);
  // Temporary timing comparison. The full suite always runs. Every additional failure stays red.
  const root = mkdtempSync(join(tmpdir(), 'k8-timing-'));
  const focus = ['--', 'src/history-authority.test.ts', 'src/routine-contract.test.ts', '-t', 'at most eight|#606 acceptance 4'];
  try {
    for (let i = 0; i <= 2; ++i) {
      const file = join(root, String(i));
      const result = spawnSync('bun', [...windowsBotArgs(), ...(i === 0 ? [] : focus)], {
        cwd: fileURLToPath(new URL('../../', import.meta.url)), stdio: 'inherit', env: { ...process.env, K8_OBSERVE: file },
      });
      if (result.error) throw result.error;
      if (result.status !== 0) process.exitCode = result.status ?? 1;
      if (existsSync(file)) {
        const trace = readFileSync(file, 'utf8').replace(/[^a-zA-Z0-9 !|/\[\]-]/g, ' ').slice(0, 4000);
        console.log('::notice title=K8 timing ' + i + '::' + trace);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
