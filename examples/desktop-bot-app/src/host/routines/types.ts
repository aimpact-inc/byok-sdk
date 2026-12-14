import type { OperationInspection } from '@byok-sdk/protocol/extension-preview';

/**
 * Pure-data routine authorization and dry-run bridge types (Node-free so renderer/bridge bundles stay platform-neutral).
 * Matches the frozen #3214 / Bridge 32 contract.
 */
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
  readonly definitionVersion: number;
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
  readonly definitionVersion: number;
  readonly currentDefinitionVersion: number;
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
  readonly expectedDefinitionVersion: number;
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
