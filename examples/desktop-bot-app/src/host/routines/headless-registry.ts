/**
 * How a test of the app or of a fork drives the routines of a composed Host. No bridge, relay or phone reaches it, so the
 * product has no way to start a routine now.
 */
import { threadId, turnId } from '@byok-sdk/bot-collaboration/next';
import { Schedule } from '@byok-sdk/host';
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { type BotsHost, OWNER } from '../bots/contract.ts';
import type { ComposedHost } from '../compose.ts';

export interface HeadlessRoutineWakeResult {
  readonly turnId: string;
  /** The routine has the same id. */
  readonly threadId: string;
}

export interface HeadlessRoutineHostHandle {
  /** Starts the routine for the time `plannedAt`, its `nextRunAt`, which the clock of the Host has to have reached. */
  deliverScheduledWake(routineId: string, plannedAt: number): Promise<HeadlessRoutineWakeResult>;
  /** Changes the routine as the owner. */
  updateRoutine(input: { readonly routineId: string; readonly schedule?: RoutineScheduleFields; readonly prompt?: string }): Promise<void>;
  /** The attempt that a device works on for the turn, once there is one. */
  taskIdForTurn(turn: string): Promise<string | undefined>;
  turnConcluded(turn: string): Promise<boolean>;
}

export function headlessRoutineHost({ tenant, routines, views, turns, now }: BotsHost): HeadlessRoutineHostHandle {
  return {
    async deliverScheduledWake(routineId, plannedAt) {
      const id = threadId(routineId);
      // The Host can have started it already, and then this starts nothing.
      const [failed] = await routines.advance(now());
      if (failed !== undefined) throw failed.error;
      const last = (await routines.get(tenant, id))?.last;
      if (!last || last.planned < plannedAt) throw new Error(`The time ${plannedAt} of routine ${routineId} has not come`);
      if (last.became.kind === 'nothing') throw new Error(`Routine ${routineId} started nothing: ${last.became.why}`);
      return { turnId: last.became.turn, threadId: id };
    },
    updateRoutine: ({ routineId, schedule, prompt }) => routines.edit(tenant, OWNER, threadId(routineId), {
      ...(schedule === undefined ? {} : { schedule: Schedule.of(schedule) }), ...(prompt === undefined ? {} : { prompt }),
    }, now()),
    taskIdForTurn: async turn => (await views.attempts(tenant, OWNER, turnId(turn))).at(-1),
    turnConcluded: async turn => await turns.bots.turnEnd(tenant, turnId(turn)) !== null,
  };
}

const handles = new WeakMap<ComposedHost, HeadlessRoutineHostHandle>();

export function registerHeadlessRoutineHost(host: ComposedHost, handle: HeadlessRoutineHostHandle): void {
  handles.set(host, handle);
}

export function unregisterHeadlessRoutineHost(host: ComposedHost): void {
  handles.delete(host);
}

export function getHeadlessRoutineHost(host: ComposedHost): HeadlessRoutineHostHandle {
  const handle = handles.get(host);
  if (handle === undefined) {
    throw new Error('ComposedHost has no active headless routine handle (already closed or not composed via composeHost)');
  }
  return handle;
}
