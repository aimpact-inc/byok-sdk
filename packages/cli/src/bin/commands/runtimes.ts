import type { DaemonConfig } from '@byok-sdk/device';
import type { RuntimeAdapter } from '@byok-sdk/runtime';
import { formatRuntimeLines, formatRunWithoutAsking } from '../../diagnostics/format.js';
import { probeRuntimes } from '../../diagnostics/runtime-probe.js';
import { buildRuntimeAdapters, resolvePiByokLauncher } from '@byok-sdk/worker/internal';

export interface RuntimesDeps {
  log?: (line: string) => void;
  /** DI for tests: probe these adapters instead of constructing the real bundled pi/claude/codex set. */
  adapters?: RuntimeAdapter[];
}

export async function runRuntimesCommand(config: DaemonConfig, deps: RuntimesDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const adapters = deps.adapters ?? buildRuntimeAdapters(config, resolvePiByokLauncher(config));
  const runtimes = await probeRuntimes(adapters);
  for (const line of formatRuntimeLines(runtimes)) log(line);
  for (const line of formatRunWithoutAsking(config.runWithoutAsking === true, adapters.map(adapter => adapter.descriptor))) log(line);
}
