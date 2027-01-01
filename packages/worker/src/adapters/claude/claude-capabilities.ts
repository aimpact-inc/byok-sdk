import type { BrainCapabilities } from '@byok-sdk/brain';
import type { BrainIsolationAbsentSources } from '@byok-sdk/brain/internal';

/**
 * Best-case Claude capabilities under its adapter options. The descriptor
 * projects these for the constructed options; the generated capability table
 * and brain contract suite cover this best case (#1103).
 */
export const CLAUDE_BRAIN_CAPABILITIES: BrainCapabilities = Object.freeze({
  steer: false,
  resume: true,
  approvalInteractive: false,
  toolAuthorizationAuto: true,
  mcpToolsets: true,
  skills: true,
  messageDraft: true,
  preparedLane: false,
  isolation: Object.freeze({
    userInstructions: true, userOutputStyle: true, userMemory: true, userSkills: false, userHookContext: false,
    userMcpServers: true, sessionPersistence: true,
  }),
});

/** Isolation sources the qualified claude has none of, with evidence; the contract plan marks each `absent`. */
export const CLAUDE_ABSENT_ISOLATION_SOURCES: BrainIsolationAbsentSources = Object.freeze({});
