import type { BrainCapabilities } from '@byok-sdk/brain';
import type { BrainIsolationAbsentSources } from '@byok-sdk/brain/internal';

/** Native user configuration and transcripts are inherited. */
export const OPENCODE_BRAIN_CAPABILITIES: BrainCapabilities = Object.freeze({
  steer: false,
  resume: true,
  approvalInteractive: false,
  mcpToolsets: true,
  skills: false,
  messageDraft: false,
  preparedLane: false,
  isolation: Object.freeze({
    userInstructions: false, userOutputStyle: false, userMemory: false, userSkills: false, userHookContext: false,
    userMcpServers: false, sessionPersistence: false,
  }),
});
