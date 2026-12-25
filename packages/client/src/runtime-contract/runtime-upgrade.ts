import { projectRuntimeObservation, type RuntimeObservation } from '../runtime-detection.js';
import type { RuntimeUpgradeAdvice } from './types.js';
import type { RuntimeAdapterDescriptor, RuntimeDetectResult } from '../types.js';
import {
  agyVersionToken,
  claudeVersionToken,
  codexVersionToken,
  dshVersionToken,
  grokVersionToken,
  opencodeVersionToken,
} from './runtime-version-tokens.js';

export type { RuntimeUpgradeAdvice } from './types.js';

export interface ManagedRuntimeUpgradeSpec {
  readonly kind: 'managed';
  readonly package: string;
  readonly token: (output: string) => string | undefined;
}

export interface VendorRuntimeUpgradeSpec {
  readonly kind: 'vendor';
  readonly token: (output: string) => string | undefined;
  readonly command: string;
  readonly reason: string;
}

function managed(packageName: string, token: (output: string) => string | undefined): ManagedRuntimeUpgradeSpec {
  return { kind: 'managed', package: packageName, token };
}

function vendor(command: string, reason: string, token: (output: string) => string | undefined): VendorRuntimeUpgradeSpec {
  return { kind: 'vendor', token, command, reason };
}

export const RUNTIME_UPGRADE_SPECS = {
  claude: managed('@anthropic-ai/claude-code', claudeVersionToken),
  codex: managed('@openai/codex', codexVersionToken),
  dsh: managed('@deepseek-ai/dsh', dshVersionToken),
  opencode: managed('@opencode/cli', opencodeVersionToken),
  agy: vendor('agy update', 'Use the Antigravity vendor installer to update the standalone CLI.', agyVersionToken),
  grok: vendor('npm install -g @xai-official/grok', 'The Grok installer writes to the user’s global Grok directory.', grokVersionToken),
} as const;

export type UpgradeableRuntimeId = keyof typeof RUNTIME_UPGRADE_SPECS;

/** Project local upgrade advice when detection refused a version below the minimum (#2772). */
export function projectRuntimeObservationWithUpgrade(descriptor: RuntimeAdapterDescriptor, detected: RuntimeDetectResult): RuntimeObservation {
  const observation = projectRuntimeObservation(descriptor, detected);
  const unsupported = observation.unsupportedVersion;
  if (unsupported === undefined) return observation;
  const upgrade = runtimeUpgradeAdvice(descriptor.id, unsupported.installedVersion, unsupported.requiredVersion);
  return upgrade === undefined ? observation : { ...observation, upgrade };
}

/** Build required upgrade advice for a runtime below its minimum version (#2772). */
export function runtimeUpgradeAdvice(id: string, output: string | undefined, minimumVersion?: string): RuntimeUpgradeAdvice | undefined {
  if (!Object.hasOwn(RUNTIME_UPGRADE_SPECS, id) || minimumVersion === undefined) return undefined;
  const release = RUNTIME_UPGRADE_SPECS[id as UpgradeableRuntimeId];
  const installedVersion = output === undefined ? undefined : release.token(output);
  const command = release.kind === 'vendor' ? release.command : `upgradeRuntime({ installRoot, runtimeId: '${id}' })`;
  return {
    state: 'required',
    ...(installedVersion === undefined ? {} : { installedVersion }),
    minimumVersion,
    command,
  };
}
