/** Schema-free protocol values. `constants.ts` lists the public ones. */
export * from './version.js';
export * from './capability-constants.js';
export * from './failure-reason.js';

/** Default UTF-8 JSON byte ceiling for inline activity events with tool payloads. */
export const DEFAULT_MAX_INLINE_EVENT_BYTES = 64 * 1024;
/** Maximum UTF-8 JSON bytes of a structured-only MCP result envelope in the observation index. */
export const MCP_OBSERVATION_MAX_STRUCTURED_BYTES = 512 * 1024;
/** Maximum number of entries in one task's MCP observation index. */
export const MCP_OBSERVATION_INDEX_MAX_ENTRIES = 1000;
/** Maximum total UTF-8 JSON bytes of entries in one task's MCP observation index. */
export const MCP_OBSERVATION_INDEX_MAX_BYTES = 4 * 1024 * 1024;

/** Maximum raw UTF-8 content bytes in one local Host Agent-memory export; no truncation. */
export const AGENT_MEMORY_MAX_SNAPSHOT_BYTES = 1024 * 1024;
/** Maximum memory files in one local Host export, including MEMORY.md. */
export const AGENT_MEMORY_MAX_SNAPSHOT_FILES = 128;
/** Maximum raw UTF-8 content bytes in one Agent-memory note. */
export const AGENT_MEMORY_MAX_FILE_BYTES = 256 * 1024;
/** Maximum directory entries visited while walking Agent-memory notes. */
export const AGENT_MEMORY_MAX_SNAPSHOT_ENTRIES = 512;
/**
 * Maximum UTF-8 bytes of the resident Agent-memory file, `MEMORY.md` (#1439).
 * The device refuses a larger `memory_save` or Host intent, and a writer
 * terminal reports a larger file a runtime left with its own file tools
 * (`residentMemoryOverLimit`). Nothing truncates it.
 */
export const MOST_RESIDENT_BYTES = 8 * 1024;

/** The closed wire v9 runtime ids. Other adapter ids use the harness ID namespace (`harnessId`). */
export const RUNTIME_IDS = Object.freeze(['pi', 'claude', 'codex', 'agy'] as const);

/**
 * Why a runtime is unavailable before claim (#1103 D6). Append-only: a cause is
 * never renamed, removed or given a new meaning. The wire reads an unknown
 * well-formed token as `unknown` and keeps it verbatim (#1121), so a newer
 * device can add one without a protocol bump. Names are snake_case, unlike the
 * kebab-case detection kinds, because the mapping is explicit and never a
 * string transformation.
 */
export const RUNTIME_UNAVAILABLE_CAUSES = Object.freeze([
  /** Detection: `not-found`. */
  'not_installed',
  /** Detection: `not-executable`. */
  'not_executable',
  /** Detection: `timeout`. */
  'probe_timeout',
  /** Detection: `probe-failed`. */
  'probe_failed',
  /** Detection: `refused` / `app_server_unavailable`. */
  'app_server_unavailable',
  /** Detection: `refused` / `acp_unavailable`. */
  'acp_unavailable',
  /** Detection: `refused` / `platform_unsupported`. */
  'platform_unsupported',
  /** The login-shell environment capture failed (#1095). */
  'environment_unavailable',
  /** A Host-configured version policy blocked the installed token (#1103). */
  'version_blocked',
  /** The offer named an id this daemon has no adapter for. */
  'runtime_not_configured',
  /** The device runtime allowlist excludes the requested id. */
  'runtime_not_allowed',
  /** Automatic selection exhausted every candidate. */
  'none_available',
  /**
   * Detection: `refused` / `agent_user_context_unavailable`. The device cannot
   * build the SDK-owned runtime home that `agentUserContext: 'excluded'` needs
   * (on Windows: no symbolic links without Developer Mode or an administrator).
   */
  'agent_user_context_unavailable',
  /**
   * The runtime may run tool calls without asking (`onlyWithoutAsking`), and
   * the user on this device has not enabled `DaemonConfig.runWithoutAsking`.
   */
  'needs_user_consent',
] as const);

declare const unrecognized: unique symbol;
/**
 * A well-formed token of an open vocabulary (#1121) that this version does not
 * know. A decode makes it. A sender that means such a token has to say so, so a
 * typing error in a known one does not compile.
 */
export type UnrecognizedToken = string & { readonly [unrecognized]: true };

/** One append-only `runtime_unavailable` cause, or one that this version does not know. */
export type RuntimeUnavailableCause = (typeof RUNTIME_UNAVAILABLE_CAUSES)[number] | UnrecognizedToken;

/** Maximum length of a served model name. */
export const TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH = 160;

/**
 * The ONE implementation of "no two selected MCP toolsets may declare the same
 * stdio server name".
 *
 * A server name identifies one local MCP server in the projected manifest, so
 * two selected toolsets that both declare `docs` make the projection ambiguous:
 * no consumer can tell which definition, argv or tool approvals the name means.
 * The selection is refused rather than resolved by toolset order.
 *
 * It lives in this schema-free entry because every admission of a selection
 * must be able to reach it, including the Desktop renderer: the NSH bundle
 * forbids `@byok-sdk/client` and its source, so a client-owned export cannot
 * serve all of them.
 *
 * Returns the first name a second toolset declares, in selection and declaration
 * order, or `undefined` when the selection is unambiguous. Names only: two
 * toolsets that agree on `{command, args}` are still two definitions.
 */
export function collidingMcpToolsetServerName(serverNamesByToolset: Iterable<readonly string[]>): string | undefined {
  const declared = new Set<string>();
  for (const serverNames of serverNamesByToolset) {
    for (const serverName of serverNames) {
      if (declared.has(serverName)) return serverName;
      declared.add(serverName);
    }
  }
  return undefined;
}

/** The name and the epoch of the key that a pairing registers. A device has no other one. */
export const DEVICE_PROOF_KEY = { id: 'identity', epoch: 0 } as const;
