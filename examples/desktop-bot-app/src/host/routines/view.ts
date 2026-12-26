import type { RoutineSummary } from '@byok-sdk/bot-collaboration';
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { BridgeError } from '../../bridge/protocol.ts';

/** One routine as Profile › Activity › Scheduled shows it (#2713). Every field comes from K8's `routines` and thread records. */
export interface RoutineView {
  readonly id: string;
  readonly botId: string;
  /** The routine's own thread (ADR-057 D8): its runs are Turns there, and the thread opens from the row. */
  readonly threadId: string;
  /** The routine thread's title: the first line of the prompt the Bot scheduled. */
  readonly title: string;
  readonly prompt: string;
  readonly schedule: RoutineScheduleFields;
  readonly lifecycle: 'active' | 'paused';
  /** Epoch ms of the next reserved run; null while paused, or while a new version waits for a run to finish. */
  readonly nextRunAt: number | null;
  /** The latest calendar error K4 recorded for the routine, if any. */
  readonly lastError?: { readonly at: number; readonly message: string };
}

/** The open routines of a Bot, with their thread titles. A completed routine is no longer scheduled, so it is left out. */
export function routineViews(routines: readonly RoutineSummary[], titles: ReadonlyMap<string, string>): RoutineView[] {
  return routines.flatMap((routine): RoutineView[] => {
    if (routine.lifecycle === 'completed') return [];
    const prompt = routine.definition.prompt ?? '';
    return [{
      id: routine.id, botId: routine.owner, threadId: routine.threadId, title: titles.get(routine.threadId) ?? prompt, prompt,
      schedule: routine.definition.schedule, lifecycle: routine.lifecycle, nextRunAt: routine.nextRunAt ?? null,
      ...(routine.lastError ? { lastError: { at: routine.lastError.at, message: routine.lastError.message } } : {}),
    }];
  });
}

const LIFECYCLES = new Set(['active', 'paused', 'completed']);

/** The params of `routine.setLifecycle`. */
export function lifecycleParams(params: unknown): { botId: string; routineId: string; lifecycle: 'active' | 'paused' | 'completed' } {
  const value = typeof params === 'object' && params !== null && !Array.isArray(params) ? params as Record<string, unknown> : undefined;
  const { botId, routineId, lifecycle } = value ?? {};
  if (typeof botId !== 'string' || botId === '' || typeof routineId !== 'string' || routineId === ''
    || typeof lifecycle !== 'string' || !LIFECYCLES.has(lifecycle)) {
    throw new BridgeError('invalid_params', 'routine.setLifecycle needs { botId, routineId, lifecycle: active | paused | completed }');
  }
  return { botId, routineId, lifecycle: lifecycle as 'active' | 'paused' | 'completed' };
}
