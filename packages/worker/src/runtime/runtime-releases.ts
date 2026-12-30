import { MINIMUM_AGY_VERSION } from '../adapters/antigravity/agy-version.js';
import { MINIMUM_CLAUDE_VERSION } from '../adapters/claude/claude-version.js';
import { MINIMUM_CODEX_VERSION } from '../adapters/codex/codex-version.js';
import { MINIMUM_DSH_VERSION } from '../adapters/dsh/dsh-version.js';
import { MINIMUM_GROK_VERSION } from '../adapters/grok/grok-version.js';
import { MINIMUM_OPENCODE_VERSION } from '../adapters/opencode/opencode-version.js';
import { checkSuggestedVersion, type SuggestedRuntimeVersionAdvice, type SuggestedRuntimeVersionsManifest } from './oar-suggested-versions.js';
import { RUNTIME_UPGRADE_SPECS, type UpgradeableRuntimeId } from '@byok-sdk/runtime/internal';

export { type RuntimeUpgradeAdvice } from '@byok-sdk/runtime';
export {
  type UpgradeableRuntimeId,
  projectRuntimeObservationWithUpgrade,
  runtimeUpgradeAdvice,
} from '@byok-sdk/runtime/internal';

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

const RUNTIME_RELEASES = {
  claude: { ...RUNTIME_UPGRADE_SPECS.claude, minimumVersion: MINIMUM_CLAUDE_VERSION },
  codex: { ...RUNTIME_UPGRADE_SPECS.codex, minimumVersion: MINIMUM_CODEX_VERSION },
  dsh: { ...RUNTIME_UPGRADE_SPECS.dsh, minimumVersion: MINIMUM_DSH_VERSION },
  opencode: { ...RUNTIME_UPGRADE_SPECS.opencode, minimumVersion: MINIMUM_OPENCODE_VERSION },
  agy: { ...RUNTIME_UPGRADE_SPECS.agy, minimumVersion: MINIMUM_AGY_VERSION },
  grok: { ...RUNTIME_UPGRADE_SPECS.grok, minimumVersion: MINIMUM_GROK_VERSION },
} as const;

export function runtimeRelease(id: string): (typeof RUNTIME_RELEASES)[UpgradeableRuntimeId] | undefined {
  return Object.hasOwn(RUNTIME_RELEASES, id) ? RUNTIME_RELEASES[id as UpgradeableRuntimeId] : undefined;
}
