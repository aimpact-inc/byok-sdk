// Built as its own private entry (`#byok-acp-runtime`): adapters load the ACP stack and its
// `@agentclientprotocol/sdk` dependency lazily, at session start, never at import.
import { antigravityAcpProfile } from '../../vendor/oar/runtimes/antigravity/session.js';
import { grokSessionCapabilities as oarGrokSessionCapabilities } from '../../vendor/oar/runtimes/grok/options.js';
import { opencodeSessionCapabilities as oarOpencodeSessionCapabilities } from '../../vendor/oar/runtimes/opencode/options.js';

/** @param {{ readonly steer?: boolean; readonly images?: boolean }} declared */
function pickSessionCapabilities(declared) {
  return {
    ...(declared.steer === undefined ? {} : { steer: declared.steer }),
    ...(declared.images === undefined ? {} : { images: declared.images }),
  };
}

export { AcpError } from '../../vendor/oar/shared/acp/errors.js';
export { SessionNotFoundError } from '../../vendor/oar/contracts/session-not-found-error.js';
export { RuntimeFailureError } from '../../vendor/oar/contracts/runtime-failure-error.js';
export { UnsupportedOptionError } from '../../vendor/oar/contracts/errors.js';
export { ModelConfirmationError } from '../../vendor/oar/contracts/model-confirmation-error.js';
export { grokSession } from '../../vendor/oar/runtimes/grok/session.js';
export { antigravitySession } from '../../vendor/oar/runtimes/antigravity/session.js';
export { opencodeSession } from '../../vendor/oar/runtimes/opencode/session.js';
export { cursorSession } from './cursor-acp-profile.js';
export { cursorListModels } from './cursor-list-models.js';
export { SessionUnavailableError } from '../../vendor/oar/contracts/session-unavailable-error.js';
export { grokListModels } from '../../vendor/oar/runtimes/grok/list-models.js';
export { grokAccountUsage } from '../../vendor/oar/runtimes/grok/account-usage.js';
export { antigravityListModels } from '../../vendor/oar/runtimes/antigravity/list-models.js';
export const antigravitySessionCapabilities = () => ({ steer: antigravityAcpProfile.steerParams !== undefined });
export const grokSessionCapabilities = () => pickSessionCapabilities(oarGrokSessionCapabilities({ kind: 'available', via: 'executable', command: 'grok' }));
/** @param {Parameters<typeof oarOpencodeSessionCapabilities>[0]} installation */
export const opencodeSessionCapabilities = (installation) => pickSessionCapabilities(oarOpencodeSessionCapabilities(installation));
