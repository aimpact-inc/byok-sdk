/**
 * The closed file-scope result vocabulary and grant/audit contract types. It is
 * deliberately separate from `file-scope-guard` so the runtime contract,
 * daemon admission, loopback IPC, and grant serializer can import it without
 * loading the worker's scoped target checks or filesystem primitives.
 *
 * It also owns the six SDK tool names that are *inside* a scoped session's
 * file boundary, so the per-task gate binding can brand the auto gate with the
 * out-of-scope default-ask floor without importing the Pi/typebox tool
 * implementations.
 */

/**
 * Every native file tool a scoped ordinary RPC session replaces. read/write/edit
 * mutate or read one target; find/grep/ls discover paths and text inside the
 * same roots. The native Pi versions are shadowed, never left as a bypass.
 */
export const SCOPED_FILE_TOOL_NAMES = Object.freeze(['read', 'write', 'edit', 'find', 'grep', 'ls'] as const);
export type ScopedFileToolName = (typeof SCOPED_FILE_TOOL_NAMES)[number];

/** Root IDs owned by the SDK rather than by Host workspace configuration. */
export const RESERVED_FILE_SCOPE_ROOT_IDS: readonly string[] = Object.freeze(['home', 'run', 'skills']);

/** Internal grant for the dreaming lane; not a Host-configurable file policy. */
export interface MemoryFileScope {
  readonly mode: 'memory';
  readonly roots?: never;
}

const SCOPED_FILE_TOOL_NAME_SET: ReadonlySet<string> = new Set(SCOPED_FILE_TOOL_NAMES);
export function isScopedFileToolName(value: string): value is ScopedFileToolName {
  return SCOPED_FILE_TOOL_NAME_SET.has(value);
}

/** The closed reasons the guard reports. */
export type FileScopeGuardReason =
  | 'outside_scope'
  | 'read_only'
  | 'symlink'
  | 'hardlink'
  | 'not_regular_file'
  | 'cross_device'
  | 'path_syntax'
  | 'cwd_outside_scope'
  | 'internal_path'
  | 'root_identity_changed'
  | 'unsupported_platform'
  | 'root_missing'
  | 'not_directory'
  | 'io_error';

export type FileScopeGuardCode = 'file_scope_denied' | 'file_scope_unavailable' | 'file_scope_unsupported';

/** Closed values the deny-audit channel may carry; anything else is rejected. */
export const FILE_SCOPE_GUARD_REASONS: readonly FileScopeGuardReason[] = Object.freeze([
  'outside_scope', 'read_only', 'symlink', 'hardlink', 'not_regular_file', 'cross_device',
  'path_syntax', 'cwd_outside_scope', 'internal_path', 'root_identity_changed',
  'unsupported_platform', 'root_missing', 'not_directory', 'io_error',
]);
export const FILE_SCOPE_GUARD_CODES: readonly FileScopeGuardCode[] = Object.freeze([
  'file_scope_denied', 'file_scope_unavailable', 'file_scope_unsupported',
]);

/** A filesystem identity captured once and rechecked before use. */
export interface FileScopeIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

/** One validated root: `path` is canonical, `lexicalPath` is what the Host configured. */
export interface FileScopeRootGrant {
  readonly id: string;
  readonly path: string;
  readonly lexicalPath: string;
  readonly identity: FileScopeIdentity;
  readonly access: 'read' | 'write';
}

/** The immutable grant an admitted offer hands to the scoped tools. */
export interface FileScopeGrant {
  readonly mode: 'home' | 'workspaces' | 'memory';
  /** The canonical Agent home; never absent. Read+write for a writer, read-only for a memory reader. */
  readonly home: FileScopeRootGrant;
  /**
   * A memory reader's own run directory (`<home>/.byok/runs/<name>`, the
   * reader lease's cwd), read+write. Present only for a memory reader; it is
   * the one path under `.byok` that is not internal.
   */
  readonly run?: FileScopeRootGrant;
  /** The daemon's projected task skills, always read-only. */
  readonly skills?: FileScopeRootGrant;
  /** Explicit workspace roots only; SDK-owned roots are carried separately. */
  readonly roots: readonly FileScopeRootGrant[];
  /** Stable digest over the canonical grant; audit/log only, never a wire value. */
  readonly digest: string;
}

/**
 * The home access of this attempt. A writer owns the home read+write. A
 * memory reader reads the home and writes only its run directory: the cwd of
 * its reader lease, which on resume is the run directory the session handoff
 * recorded, so it is never derived from the task id.
 */
export type FileScopeAttempt =
  | { readonly homeAccess: 'writer' }
  | { readonly homeAccess: 'memory-reader'; readonly cwd: string };

/** One per-call denial the scoped tools report; allow is never reported (D12). */
export interface ScopedFileDenial {
  readonly toolCallId?: string;
  readonly toolName: ScopedFileToolName;
  readonly code: FileScopeGuardCode;
  readonly reason: FileScopeGuardReason;
  readonly rootId?: string;
  readonly access?: 'read' | 'write';
}

/** Local file-scope audit (D12): deny and policy adoption are recorded; allow never is. */
export interface FileScopeAudit {
  readonly taskId: string;
  readonly decision: 'deny' | 'policy-adoption';
  readonly lane: 'rpc' | 'prepared' | 'durable';
  readonly homeAccess: 'writer' | 'memory-reader';
  readonly scope: {
    readonly source: 'host';
    readonly mode: FileScopeGrant['mode'];
    readonly digest: string;
  };
  /** Adoption only: every root id the grant covers, home first, then run when present. */
  readonly rootIds?: readonly string[];
  /** Denial only: the root that failed, when one was identified. */
  readonly rootId?: string;
  /** Denial only: the requested access, when one was identified. */
  readonly access?: 'read' | 'write';
  /** Denial only: the typed failure code. */
  readonly code?: FileScopeGuardCode;
  /** Denial only: the typed failure reason. */
  readonly reason?: FileScopeGuardReason;
  /** Denial only: the native tool name; never a path or content. */
  readonly toolName?: string;
  /** Denial only: the runtime's own call id, when it supplied one. */
  readonly toolCallId?: string;
}
