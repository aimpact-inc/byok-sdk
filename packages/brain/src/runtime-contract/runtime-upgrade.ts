import { projectBrainObservation, type BrainObservation } from '../runtime-detection.js';
import type { BrainUpgradeAdvice } from './types.js';
import type { BrainAdapterDescriptor, BrainDetectResult } from '../types.js';
import {
  agyVersionToken,
  claudeVersionToken,
  codexVersionToken,
  dshVersionToken,
  grokVersionToken,
  opencodeVersionToken,
} from './runtime-version-tokens.js';

export type { BrainUpgradeAdvice } from './types.js';

export interface ManagedBrainUpgradeSpec {
  readonly kind: 'managed';
  readonly package: string;
  readonly token: (output: string) => string | undefined;
}

export interface VendorBrainUpgradeSpec {
  readonly kind: 'vendor';
  readonly token: (output: string) => string | undefined;
  readonly command: string;
  readonly reason: string;
}

function managed(packageName: string, token: (output: string) => string | undefined): ManagedBrainUpgradeSpec {
  return { kind: 'managed', package: packageName, token };
}

function vendor(command: string, reason: string, token: (output: string) => string | undefined): VendorBrainUpgradeSpec {
  return { kind: 'vendor', token, command, reason };
}

export const BRAIN_UPGRADE_SPECS = {
  claude: managed('@anthropic-ai/claude-code', claudeVersionToken),
  codex: managed('@openai/codex', codexVersionToken),
  dsh: managed('@deepseek-ai/dsh', dshVersionToken),
  opencode: managed('@opencode/cli', opencodeVersionToken),
  agy: vendor('agy update', 'Use the Antigravity vendor installer to update the standalone CLI.', agyVersionToken),
  grok: vendor('npm install -g @xai-official/grok', 'The Grok installer writes to the user’s global Grok directory.', grokVersionToken),
} as const;

export type UpgradeableBrainId = keyof typeof BRAIN_UPGRADE_SPECS;

/** Project local upgrade advice when detection refused a version below the minimum (#2772). */
export function projectBrainObservationWithUpgrade(descriptor: BrainAdapterDescriptor, detected: BrainDetectResult): BrainObservation {
  const observation = projectBrainObservation(descriptor, detected);
  const unsupported = observation.unsupportedVersion;
  if (unsupported === undefined) return observation;
  const upgrade = brainUpgradeAdvice(descriptor.id, unsupported.installedVersion, unsupported.requiredVersion);
  return upgrade === undefined ? observation : { ...observation, upgrade };
}

/** Build required upgrade advice for a brain below its minimum version (#2772). */
export function brainUpgradeAdvice(id: string, output: string | undefined, minimumVersion?: string): BrainUpgradeAdvice | undefined {
  if (!Object.hasOwn(BRAIN_UPGRADE_SPECS, id) || minimumVersion === undefined) return undefined;
  const release = BRAIN_UPGRADE_SPECS[id as UpgradeableBrainId];
  const installedVersion = output === undefined ? undefined : release.token(output);
  const command = release.kind === 'vendor' ? release.command : `upgradeBrain({ installRoot, brainId: '${id}' })`;
  return {
    state: 'required',
    ...(installedVersion === undefined ? {} : { installedVersion }),
    minimumVersion,
    command,
  };
}
