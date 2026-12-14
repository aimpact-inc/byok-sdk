/**
 * The routine bridge domain (#2713, ADR-057 D8, #3215 Bridge 32): a Bot's scheduled routines, per-routine
 * read-only grants, and dry-run evaluation. The Host handlers live in `src/host/k8/domain.ts`.
 */
import type {
  RoutineDryRunParams,
  RoutineDryRunResult,
  RoutineGrantsParams,
  RoutineGrantView,
  SetRoutineGrantParams,
} from '../../host/routines/types.ts';
import type { RoutineView } from '../../host/routines/view.ts';
import type { BridgeDomain } from '../domain.ts';

export type {
  RoutineDryRunParams,
  RoutineDryRunResult,
  RoutineGrantsParams,
  RoutineGrantView,
  SetRoutineGrantParams,
};

export interface RoutineMethods {
  /** The Bot's routines that are not completed, in creation order. An unknown Bot is refused. */
  'routine.list': { params: { botId: string }; result: RoutineView[] };
  /**
   * Pauses (`paused`), resumes (`active`) or ends (`completed`) one routine of the Bot. Ending it stops new runs, and a
   * run in progress finishes; its thread can then be closed. A completed routine cannot be resumed.
   */
  'routine.setLifecycle': { params: { botId: string; routineId: string; lifecycle: 'active' | 'paused' | 'completed' }; result: null };
  /** Desktop-owner-only dry-run of one operation for a scheduled routine (zero tool calls, writes, or state mutations). */
  'routine.dryRun': { params: RoutineDryRunParams; result: RoutineDryRunResult };
  /** Desktop-owner-only view of persisted per-routine read grants for a Bot (optionally filtered to one routine). */
  'routine.grants': { params: RoutineGrantsParams; result: RoutineGrantView[] };
  /** Desktop-owner-only optimistic-concurrency update of one per-routine read grant (`granted` or `revoked`). */
  'routine.setGrant': { params: SetRoutineGrantParams; result: RoutineGrantView };
}

export const ROUTINE_DOMAIN = {
  renderer: ['routine.list', 'routine.setLifecycle', 'routine.dryRun', 'routine.grants', 'routine.setGrant'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<RoutineMethods>;
