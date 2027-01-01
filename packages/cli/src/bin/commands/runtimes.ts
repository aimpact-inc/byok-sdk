import type { DeviceEngineOptions } from '@byok-sdk/device';
import type { Brain } from '@byok-sdk/brain';
import { formatBrainLines, formatRunWithoutAsking } from '../../diagnostics/format.js';
import { probeBrains } from '../../diagnostics/runtime-probe.js';
import { buildBrains, resolvePiByokLauncher } from '@byok-sdk/worker/internal';

export interface BrainsDeps {
  log?: (line: string) => void;
  /** DI for tests: probe these brains instead of constructing the real bundled set. */
  brains?: Brain[];
}

export async function runBrainsCommand(config: Omit<DeviceEngineOptions, 'resolveOfferOptions'>, deps: BrainsDeps = {}): Promise<void> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const brains = deps.brains ?? buildBrains(config, resolvePiByokLauncher(config));
  const observations = await probeBrains(brains);
  for (const line of formatBrainLines(observations)) log(line);
  for (const line of formatRunWithoutAsking(config.runWithoutAsking === true, brains.map((brain) => brain.descriptor()))) log(line);
}
