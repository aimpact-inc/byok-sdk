// Built as its own private entry (`#byok-acp-runtime`): adapters load the ACP stack and its
// `@agentclientprotocol/sdk` dependency lazily, at session start, never at import.
import { antigravityAcpProfile } from '../../vendor/oar/runtimes/antigravity/session.js';

export { AcpError } from '../../vendor/oar/shared/acp/errors.js';
export { SessionNotFoundError } from '../../vendor/oar/contracts/session-not-found-error.js';
export { RuntimeFailureError } from '../../vendor/oar/contracts/runtime-failure-error.js';
export { UnsupportedOptionError } from '../../vendor/oar/contracts/errors.js';
export { ModelConfirmationError } from '../../vendor/oar/contracts/model-confirmation-error.js';
export { antigravitySession } from '../../vendor/oar/runtimes/antigravity/session.js';
export { cursorSession } from './cursor-acp-profile.js';
export { cursorListModels } from './cursor-list-models.js';
export { SessionUnavailableError } from '../../vendor/oar/contracts/session-unavailable-error.js';
export { antigravityListModels } from '../../vendor/oar/runtimes/antigravity/list-models.js';
export const antigravitySessionCapabilities = () => ({ steer: antigravityAcpProfile.steerParams !== undefined });
