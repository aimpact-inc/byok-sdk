import { MINIMUM_AGY_VERSION } from '../adapters/antigravity/agy-version.js';
import { MINIMUM_CLAUDE_VERSION } from '../adapters/claude/claude-version.js';
import { MINIMUM_CODEX_VERSION } from '../adapters/codex/codex-version.js';
import { MINIMUM_DSH_VERSION } from '../adapters/dsh/dsh-version.js';
import { MINIMUM_GROK_VERSION } from '../adapters/grok/grok-version.js';
import { MINIMUM_OPENCODE_VERSION } from '../adapters/opencode/opencode-version.js';
import { checkSuggestedVersion, type SuggestedBrainVersionAdvice, type SuggestedBrainVersionsManifest } from './oar-suggested-versions.js';
import { BRAIN_UPGRADE_SPECS, type UpgradeableBrainId } from '@byok-sdk/brain/internal';

export { type BrainUpgradeAdvice } from '@byok-sdk/brain';
export {
  type UpgradeableBrainId,
  projectBrainObservationWithUpgrade,
  brainUpgradeAdvice,
} from '@byok-sdk/brain/internal';

export {
  SUGGESTED_BRAIN_VERSIONS_URL,
  suggestedBrainVersions,
  parseSuggestedBrainVersions,
  type SuggestedBrainVersionEntry,
  type SuggestedBrainVersionsManifest,
  type SuggestedBrainVersionAdvice,
} from './oar-suggested-versions.js';

/** SDK adapter IDs and the @botiverse/oar brain IDs they run on. */
const OAR_BRAIN_IDS: ReadonlyMap<string, string> = new Map([
  ['claude', 'claude'], ['codex', 'codex'], ['agy', 'antigravity'], ['grok', 'grok'], ['dsh', 'dsh'], ['pi', 'pi'], ['opencode', 'opencode'],
]);

/** Check the installed version and report advice using the SDK adapter ID. */
export function checkSuggestedBrainVersion(
  brainId: string,
  installedVersion: string | undefined,
  manifest?: SuggestedBrainVersionsManifest,
): (Omit<SuggestedBrainVersionAdvice, 'runtime'> & {readonly brain:string}) | null {
  const oarId = OAR_BRAIN_IDS.get(brainId);
  if (oarId === undefined) return null;
  const advice = checkSuggestedVersion(oarId, installedVersion, manifest);
  if (!advice) return null;
  const {runtime: _upstreamId, ...details} = advice;
  return { ...details, brain: brainId };
}

const BRAIN_RELEASES = {
  claude: { ...BRAIN_UPGRADE_SPECS.claude, minimumVersion: MINIMUM_CLAUDE_VERSION },
  codex: { ...BRAIN_UPGRADE_SPECS.codex, minimumVersion: MINIMUM_CODEX_VERSION },
  dsh: { ...BRAIN_UPGRADE_SPECS.dsh, minimumVersion: MINIMUM_DSH_VERSION },
  opencode: { ...BRAIN_UPGRADE_SPECS.opencode, minimumVersion: MINIMUM_OPENCODE_VERSION },
  agy: { ...BRAIN_UPGRADE_SPECS.agy, minimumVersion: MINIMUM_AGY_VERSION },
  grok: { ...BRAIN_UPGRADE_SPECS.grok, minimumVersion: MINIMUM_GROK_VERSION },
} as const;

export function brainRelease(id: string): (typeof BRAIN_RELEASES)[UpgradeableBrainId] | undefined {
  return Object.hasOwn(BRAIN_RELEASES, id) ? BRAIN_RELEASES[id as UpgradeableBrainId] : undefined;
}
