import type { BrainCapabilities } from '@byok-sdk/brain';
import type { BrainIsolationAbsentSources } from '@byok-sdk/brain/internal';

/**
 * Best-case Grok capabilities under its adapter options. The descriptor
 * projects these for the constructed options; the generated capability table
 * and brain contract suite cover this best case (#1103).
 */
export const GROK_BRAIN_CAPABILITIES: BrainCapabilities = Object.freeze({
  steer: false,
  resume: true,
  approvalInteractive: false,
  mcpToolsets: true,
  skills: false,
  messageDraft: true,
  preparedLane: false,
  isolation: Object.freeze({
    userInstructions: true, userOutputStyle: false, userMemory: false, userSkills: false, userHookContext: false,
    userMcpServers: true, sessionPersistence: false,
  }),
});

/** Isolation sources the qualified grok has none of, with evidence; the contract plan marks each `absent`. */
export const GROK_ABSENT_ISOLATION_SOURCES: BrainIsolationAbsentSources = Object.freeze({});
