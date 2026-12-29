import type { Routine, Thread } from '@byok-sdk/bot-collaboration/rules';
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { BridgeError } from '../../bridge/protocol.ts';

/** One routine as Profile › Activity › Scheduled shows it. */
export interface RoutineView {
  readonly id: string;
  readonly botId: string;
  /** Its own thread: each run is a turn there, and the row opens it. */
  readonly threadId: string;
  /** The title of that thread: first the beginning of the prompt, then what the owner called it. */
  readonly title: string;
  readonly prompt: string;
  readonly schedule: RoutineScheduleFields;
  readonly lifecycle: 'active' | 'paused';
  /** Epoch ms. Null while it is paused. */
  readonly nextRunAt: number | null;
  /** The last planned time, epoch ms, when it started nothing. */
  readonly lastError?: { readonly at: number };
}

/** What this file reads of the `RoutineView` of the package. The window imports the file, so it takes types only from its entry `./rules`. */
type RoutineRow = { readonly routine: Routine; readonly thread: { readonly thread: Pick<Thread, 'title'> } };

/** The routines that have not ended, the oldest first. `rows` is what `Views.routines` gives, the newest first. */
export function routineViews(rows: readonly RoutineRow[]): RoutineView[] {
  return rows.flatMap(({ routine, thread: { thread } }): RoutineView[] => {
    const { id, bot, prompt, schedule, lifecycle, next, last } = routine;
    if (lifecycle === 'ended') return [];
    return [{
      id, botId: bot, threadId: id, title: thread.title, prompt, schedule, lifecycle, nextRunAt: next,
      ...(last?.became.kind === 'nothing' ? { lastError: { at: last.planned } } : {}),
    }];
  }).reverse();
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
