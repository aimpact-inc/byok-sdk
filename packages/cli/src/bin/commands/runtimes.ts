import type { DeviceEngineOptions } from '@byok-sdk/device';
import type { Runtime } from '@byok-sdk/runtime';
import { formatRuntimeLines, formatRunWithoutAsking } from '../../diagnostics/format.js';
import { probeRuntimes } from '../../diagnostics/runtime-probe.js';
import { buildRuntimes, resolvePiByokLauncher } from '@byok-sdk/worker/internal';

export interface RuntimesDeps {
  log?: (line: string) => void;
  /** DI for tests: probe these runtimes instead of constructing the real bundled set. */
  runtimes?: Runtime[];
}

export async function runRuntimesCommand(config: Omit<DeviceEngineOptions, 'resolveOfferOptions'>, deps: RuntimesDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const runtimes = deps.runtimes ?? buildRuntimes(config, resolvePiByokLauncher(config));
  const observations = await probeRuntimes(runtimes);
  for (const line of formatRuntimeLines(observations)) log(line);
  for (const line of formatRunWithoutAsking(config.runWithoutAsking === true, runtimes.map((runtime) => runtime.descriptor()))) log(line);
}
