import type { RoutineScheduleFields } from '@byok-sdk/protocol';
import type { ComposedHost } from '../compose.ts';

export interface HeadlessRoutineWakeResult {
  readonly turnId: string;
  readonly occurrenceKey: string;
  readonly definitionVersion: number;
  readonly threadId: string;
}

/**
 * In-process test-only handle attached to a `ComposedHost` instance via WeakMap.
 * Never exposed over stdio Bridge, `bridge-contract.json`, Web relay, or paired phone.
 */
export interface HeadlessRoutineHostHandle {
  /** Delivers the routine's real K4 reserved wake once the injected clock has reached `next.availableAt`. */
  deliverScheduledWake(botId: string, routineId: string, nowMs: number): Promise<HeadlessRoutineWakeResult>;
  /** Stages the next routine definition version through K8's owner `updateRoutine` API. */
  updateRoutine(botId: string, input: { readonly routineId: string; readonly schedule?: RoutineScheduleFields; readonly prompt?: string }): Promise<void>;
  /** Returns the current K4 taskId bound to `turnId`, if promoted. */
  taskIdForTurn(turnId: string): string | undefined;
  /** Returns whether K8 has concluded `turnId`. */
  turnConcluded(turnId: string): boolean;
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
