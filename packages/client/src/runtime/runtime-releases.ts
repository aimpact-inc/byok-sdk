import { MINIMUM_AGY_VERSION, agyVersionToken } from '../adapters/antigravity/agy-version.js';
import { MINIMUM_CLAUDE_VERSION, claudeVersionToken } from '../adapters/claude/claude-version.js';
import { MINIMUM_CODEX_VERSION, codexVersionToken } from '../adapters/codex/codex-version.js';
import { MINIMUM_DSH_VERSION, dshVersionToken } from '../adapters/dsh/dsh-version.js';
import { MINIMUM_GROK_VERSION, grokVersionToken } from '../adapters/grok/grok-version.js';
import { MINIMUM_OPENCODE_VERSION, opencodeVersionToken } from '../adapters/opencode/opencode-version.js';
import { checkSuggestedVersion, type SuggestedRuntimeVersionAdvice, type SuggestedRuntimeVersionsManifest } from './oar-suggested-versions.js';
import { projectRuntimeObservation, type RuntimeObservation } from '../runtime-detection.js';
import type { RuntimeAdapterDescriptor, RuntimeDetectResult } from '../types.js';

export {
  SUGGESTED_RUNTIME_VERSIONS_URL,
  suggestedRuntimeVersions,
  parseSuggestedRuntimeVersions,
  type SuggestedRuntimeVersionEntry,
  type SuggestedRuntimeVersionsManifest,
  type SuggestedRuntimeVersionAdvice,
} from './oar-suggested-versions.js';

/** SDK adapter IDs and the @botiverse/oar runtime IDs they run on. */
const OAR_RUNTIME_IDS: ReadonlyMap<string, string> = new Map([
  ['claude', 'claude'], ['codex', 'codex'], ['agy', 'antigravity'], ['grok', 'grok'], ['dsh', 'dsh'], ['pi', 'pi'], ['opencode', 'opencode'],
]);

/** Check the installed version and report advice using the SDK adapter ID. */
export function checkSuggestedRuntimeVersion(
  runtimeId: string,
  installedVersion: string | undefined,
  manifest?: SuggestedRuntimeVersionsManifest,
): SuggestedRuntimeVersionAdvice | null {
  const oarId = OAR_RUNTIME_IDS.get(runtimeId);
  if (oarId === undefined) return null;
  const advice = checkSuggestedVersion(oarId, installedVersion, manifest);
  return advice === null ? null : { ...advice, runtime: runtimeId };
}

interface RuntimeRelease {
  readonly minimumVersion: string;
  readonly token: (output: string) => string | undefined;
}

function managed(packageName: string, minimumVersion: string, token: RuntimeRelease['token']): RuntimeRelease & {
  readonly kind: 'managed'; readonly package: string;
} {
  return { kind: 'managed', package: packageName, minimumVersion, token };
}

const RUNTIME_RELEASES = {
  claude: managed('@anthropic-ai/claude-code', MINIMUM_CLAUDE_VERSION, claudeVersionToken),
  codex: managed('@openai/codex', MINIMUM_CODEX_VERSION, codexVersionToken),
  dsh: managed('@deepseek-ai/dsh', MINIMUM_DSH_VERSION, dshVersionToken),
  opencode: managed('@opencode/cli', MINIMUM_OPENCODE_VERSION, opencodeVersionToken),
  agy: { kind: 'vendor', minimumVersion: MINIMUM_AGY_VERSION, token: agyVersionToken, command: 'agy update', reason: 'Use the Antigravity vendor installer to update the standalone CLI.' },
  grok: { kind: 'vendor', minimumVersion: MINIMUM_GROK_VERSION, token: grokVersionToken, command: 'npm install -g @xai-official/grok', reason: 'The Grok installer writes to the user’s global Grok directory.' },
} as const;

export type UpgradeableRuntimeId = keyof typeof RUNTIME_RELEASES;

export function runtimeRelease(id: string): (typeof RUNTIME_RELEASES)[UpgradeableRuntimeId] | undefined {
  return Object.hasOwn(RUNTIME_RELEASES, id) ? RUNTIME_RELEASES[id as UpgradeableRuntimeId] : undefined;
}

export interface RuntimeUpgradeAdvice {
  readonly state: 'required';
  readonly installedVersion?: string;
  readonly minimumVersion: string;
  /** A Host SDK call for managed runtimes or the vendor's command. */
  readonly command: string;
}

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
  const release = runtimeRelease(id);
  if (release === undefined || minimumVersion === undefined) return undefined;
  const installedVersion = output === undefined ? undefined : release.token(output);
  const command = release.kind === 'vendor' ? release.command : `upgradeRuntime({ installRoot, runtimeId: '${id}' })`;
  return {
    state: 'required',
    ...(installedVersion === undefined ? {} : { installedVersion }),
    minimumVersion,
    command,
  };
}
