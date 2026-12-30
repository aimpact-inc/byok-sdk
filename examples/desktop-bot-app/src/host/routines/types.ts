import type { OperationInspection } from '@byok-sdk/host';

/** What a routine may read when nobody is there to ask, as the bridge carries it. Only types, because the window imports them. */
export type RoutineGrantStatus = 'granted' | 'revoked';

export type RoutineGrantDenialCode =
  | 'routine_not_found'
  | 'routine_inactive'
  | 'operation_unknown'
  | 'operation_not_read_only'
  | 'toolset_not_attached'
  | 'global_policy_denied'
  | 'global_policy_requires_ask'
  | 'grant_missing'
  | 'grant_revoked'
  | 'grant_version_mismatch'
  | 'grant_binding_mismatch'
  | 'account_unavailable'
  | 'evidence_missing';

export type ExtensionAuthDenialCode =
  | RoutineGrantDenialCode
  | 'bot_not_found'
  | 'requires_desktop_confirmation';

export type RoutineGrantResolver = 'owner' | 'operator';

export interface ExtensionDryRunParams {
  readonly extensionId: string;
  readonly operationId: string;
  readonly botId?: string;
  readonly routineId?: string;
}

export interface ExtensionDryRunResult {
  readonly dryRun: true;
  readonly extensionId: string;
  readonly operationId: string;
  readonly effect: 'read' | 'write';
  readonly available: boolean;
  readonly allowed: boolean;
  readonly denialCode?: ExtensionAuthDenialCode;
  readonly reason?: string;
  readonly resolver?: RoutineGrantResolver;
  readonly bindingDigest?: string;
  readonly scopeSummary: string;
  readonly inspection: OperationInspection;
}

export interface RoutineDryRunParams {
  readonly botId: string;
  readonly routineId: string;
  readonly extensionId: string;
  readonly operationId: string;
}

export interface RoutineDryRunResult {
  readonly dryRun: true;
  readonly botId: string;
  readonly routineId: string;
  /** Digest of the text and the times of the routine. */
  readonly definitionDigest: string;
  readonly routineLifecycle: 'active' | 'paused' | 'completed';
  readonly extensionId: string;
  readonly operationId: string;
  readonly effect: 'read' | 'write';
  readonly available: boolean;
  readonly allowed: boolean;
  readonly denialCode?: RoutineGrantDenialCode;
  readonly reason?: string;
  readonly resolver?: RoutineGrantResolver;
  readonly bindingDigest: string;
  readonly scopeSummary: string;
  readonly grantRevision: number;
  readonly grantStatus: 'none' | 'granted' | 'revoked' | 'stale';
}

export interface RoutineGrantsParams {
  readonly botId: string;
  readonly routineId?: string;
}

export interface RoutineGrantView {
  readonly botId: string;
  readonly routineId: string;
  readonly extensionId: string;
  readonly operationId: string;
  /** Digest of the text and the times of the routine. */
  readonly definitionDigest: string;
  readonly currentDefinitionDigest: string;
  readonly bindingDigest: string;
  readonly currentBindingDigest: string;
  readonly scopeSummary: string;
  readonly effect: 'read';
  readonly status: RoutineGrantStatus;
  readonly effective: boolean;
  readonly revision: number;
  readonly updatedAt: number;
}

export interface SetRoutineGrantParams {
  readonly botId: string;
  readonly routineId: string;
  readonly extensionId: string;
  readonly operationId: string;
  readonly status: RoutineGrantStatus;
  readonly expectedDefinitionDigest: string;
  readonly expectedBindingDigest: string;
  readonly expectedGrantRevision: number;
}

/**
 * Desensitized live runtime facts for one read operation supplied by the Host or an extension.
 * Must never carry credentials, tokens, or raw session material.
 */
export interface ReadOperationRuntimeEvidence {
  readonly available: boolean;
  readonly accountId?: string;
  readonly source?: string;
  readonly target?: string;
  readonly queryBounds?: string;
  readonly toolVersion?: string;
  readonly scopeSummary?: string;
  readonly reason?: string;
  readonly resolver?: RoutineGrantResolver;
}
