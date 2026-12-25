import type { BridgeDomain } from '../domain.ts';
import type {
  PermissionMutationResult, PermissionRulesView, RunWithoutAsking, SetToolDecisionParams,
} from '../../host/permissions/types.ts';

export type {
  HostToolView, LockedToolsetView, PermissionMutationResult, PermissionRulesView, RunWithoutAsking, SetToolDecisionParams, ToolDecision,
} from '../../host/permissions/types.ts';

export interface PermissionsMethods {
  'permissions.view': { params: undefined; result: PermissionRulesView };
  'permissions.setToolDecision': { params: SetToolDecisionParams; result: PermissionMutationResult };
  'permissions.runWithoutAsking': { params: undefined; result: RunWithoutAsking };
  /** Saves the owner's answer and returns it. The desktop window only. */
  'permissions.setRunWithoutAsking': { params: { enabled: boolean }; result: RunWithoutAsking };
}

export const PERMISSIONS_DOMAIN = {
  renderer: ['permissions.view', 'permissions.setToolDecision', 'permissions.runWithoutAsking', 'permissions.setRunWithoutAsking'], main: [], shellToHost: [],
} as const satisfies BridgeDomain<PermissionsMethods>;
