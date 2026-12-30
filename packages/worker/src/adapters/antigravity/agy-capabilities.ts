import type { RuntimeCapabilities } from '@byok-sdk/runtime';
import type { RuntimeIsolationAbsentSources } from '@byok-sdk/runtime/internal';

/**
 * What the agy adapter can do: the one authority for its descriptor, the wire
 * capability matrix and the generated docs/adapter-capabilities.md table
 * (#1103). The runtime contract suite refuses to skip a case for a capability
 * declared here.
 *
 * On the default native lane (`device-default` / `subscription`), agy runs in
 * the user's native `~/.gemini` so it uses the user's own Google sign-in; OAR
 * has no verified separation of user configuration from native login, so user
 * instructions, skills, hooks and MCP servers are inherited (`false`). The
 * optional keyed BYOK lane (`home` + `resolveKey`) still isolates them in its
 * SDK-owned OS home. agy always persists its conversations below its home, and
 * resume needs them. Display-only message drafts stream from ACP
 * `agent_message_chunk` (`text_delta`) updates. It refuses an MCP entry with
 * `env` or `headers`, so `mcpToolsets` covers only credential-free entries.
 */
export const AGY_RUNTIME_CAPABILITIES: RuntimeCapabilities = Object.freeze({
  steer: true,
  resume: true,
  approvalInteractive: false,
  mcpToolsets: true,
  skills: true,
  messageDraft: true,
  preparedLane: false,
  isolation: Object.freeze({
    userInstructions: false, userOutputStyle: true, userMemory: false, userSkills: false, userHookContext: false,
    userMcpServers: false, sessionPersistence: false,
  }),
});

/** Isolation sources the qualified agy has none of, with evidence; the contract plan marks each `absent`. */
export const AGY_ABSENT_ISOLATION_SOURCES: RuntimeIsolationAbsentSources = Object.freeze({
  userOutputStyle: 'https://antigravity.google/docs/cli/reference (settings keys: none selects a response style; `verbosity` only sets what the UI shows), agy 1.5.1 binary',
});
