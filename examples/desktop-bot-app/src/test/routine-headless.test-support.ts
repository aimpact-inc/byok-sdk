import { randomUUID } from 'node:crypto';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import type { RuntimeOperationStartInput } from '@byok-sdk/client';
import type { RoutineScheduleFields } from '@byok-sdk/protocol';
import type { ComposedHost } from '../host/compose.ts';
import { getHeadlessRoutineHost, type HeadlessRoutineWakeResult } from '../host/routines/headless-registry.ts';
import type { RoutineView } from '../host/routines/view.ts';
import type { DesktopResultRuntime } from './result-runtime.test-support.ts';

/** Monotonic clock for deterministic headless K8 routine scheduling tests. */
export interface HeadlessClock {
  readonly now: () => number;
  advanceTo(targetMs: number): number;
  advanceBy(deltaMs: number): number;
}

export function createHeadlessClock(initialMs: number = Date.now()): HeadlessClock {
  let current = initialMs;
  return {
    now: () => current,
    advanceTo(targetMs: number): number {
      if (!Number.isSafeInteger(targetMs) || targetMs < current) {
        throw new RangeError(`HeadlessClock.advanceTo(${targetMs}) must be an integer >= current time (${current})`);
      }
      current = targetMs;
      return current;
    },
    advanceBy(deltaMs: number): number {
      if (!Number.isSafeInteger(deltaMs) || deltaMs < 0) {
        throw new RangeError(`HeadlessClock.advanceBy(${deltaMs}) must be a non-negative integer`);
      }
      current += deltaMs;
      return current;
    },
  };
}

export interface HeadlessRoutineCreateInput {
  readonly botId: string;
  readonly schedule: RoutineScheduleFields;
  readonly prompt: string;
  readonly replyText?: string;
}

export interface HeadlessRoutineRunNowInput {
  readonly botId: string;
  readonly routineId: string;
  readonly timeoutMs?: number;
}

export interface HeadlessRoutineTask {
  readonly turnId: string;
  readonly occurrenceKey: string;
  readonly definitionVersion: number;
  readonly threadId: string;
  readonly taskId: string;
  readonly start: RuntimeOperationStartInput;
  readonly session: NonNullable<ReturnType<DesktopResultRuntime['sessions']['get']>>;
}

export interface HeadlessRoutineHelper {
  readonly routine: {
    /**
     * Creates a scheduled routine through the real K8 `thread.send` -> `bot-turn-outcome.v4` `create_routine`
     * path (never bypassing K8 autonomy, limits, or K4 scheduling).
     */
    create(input: HeadlessRoutineCreateInput): Promise<RoutineView>;
    /**
     * Advances the injected monotonic clock to the routine's real K4 reserved `nextRunAt` and delivers the
     * real K4 `DueWake` into K8, waiting until the daemon starts the routine Turn on `runtime`.
     */
    runNow(input: HeadlessRoutineRunNowInput): Promise<HeadlessRoutineTask>;
    /** Stages the next routine definition version through K8 `updateRoutine`. */
    update(input: { readonly botId: string; readonly routineId: string; readonly schedule?: RoutineScheduleFields; readonly prompt?: string }): Promise<void>;
  };
}

async function waitUntil<T>(probe: () => T | undefined | Promise<T | undefined>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

/**
 * Portable headless test helper for desktop-bot-app and clean-room fork tests (#3215 / #3220).
 * Drives real K8 routine creation, K4 wake scheduling, and live daemon tool admission via an injected clock —
 * never adding a production immediate-execution Bridge RPC.
 */
export function createRoutineHeadlessHelper(options: {
  readonly host: ComposedHost;
  readonly runtime: DesktopResultRuntime;
  readonly clock: HeadlessClock;
  readonly timeoutMs?: number;
}): HeadlessRoutineHelper {
  const { host, runtime, clock } = options;
  const defaultTimeoutMs = options.timeoutMs ?? 15_000;
  const handle = getHeadlessRoutineHost(host);
  const { handlers } = host.domains;

  const waitForRuntimeTask = async (
    taskIdOf: () => string | undefined,
    timeoutMs: number,
    label: string,
  ): Promise<{ readonly taskId: string; readonly start: RuntimeOperationStartInput; readonly session: NonNullable<ReturnType<DesktopResultRuntime['sessions']['get']>> }> =>
    waitUntil(() => {
      const taskId = taskIdOf();
      if (taskId === undefined) return undefined;
      const session = runtime.sessions.get(taskId);
      const start = runtime.starts.find(entry => entry.manifest.taskId === taskId);
      if (session === undefined || start === undefined) return undefined;
      return { taskId, start, session };
    }, timeoutMs, label);

  return {
    routine: {
      async create(input: HeadlessRoutineCreateInput): Promise<RoutineView> {
        const beforeIds = new Set((await handlers['routine.list']({ botId: input.botId })).map(row => row.id));
        const sent = await handlers['thread.send']({
          actionId: `headless-create-routine-${randomUUID()}`,
          botId: input.botId,
          threadId: mainThreadId(input.botId),
          text: `Schedule routine: ${input.prompt}`,
        });
        const running = await waitForRuntimeTask(
          () => handle.taskIdForTurn(sent.turnId),
          defaultTimeoutMs,
          `main Turn ${sent.turnId} to start for routine.create`,
        );
        await running.session.finish(
          {
            create_routine: [{
              localId: 'new_routine_1',
              schedule: input.schedule,
              prompt: input.prompt,
            }],
          },
          true,
          input.replyText ?? `Scheduled routine: ${input.prompt}`,
        );
        return waitUntil(async () => {
          const list = await handlers['routine.list']({ botId: input.botId });
          const created = list.find(row => !beforeIds.has(row.id));
          if (created !== undefined) return created;
          if (handle.turnConcluded(sent.turnId)) {
            throw new Error(`K8 concluded Turn ${sent.turnId} without creating a routine (check Bot autonomy or routine limits)`);
          }
          return undefined;
        }, defaultTimeoutMs, `K8 to commit routine created by Turn ${sent.turnId}`);
      },

      async runNow(input: HeadlessRoutineRunNowInput): Promise<HeadlessRoutineTask> {
        const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
        const list = await handlers['routine.list']({ botId: input.botId });
        const routine = list.find(row => row.id === input.routineId);
        if (routine === undefined) {
          throw new Error(`Routine ${input.routineId} is not open for Bot ${input.botId}`);
        }
        if (routine.lifecycle !== 'active' || routine.nextRunAt === null) {
          throw new Error(`Routine ${input.routineId} is ${routine.lifecycle} and has no scheduled nextRunAt`);
        }
        const dueAt = Math.max(clock.now(), routine.nextRunAt);
        clock.advanceTo(dueAt);
        const wake: HeadlessRoutineWakeResult = await handle.deliverScheduledWake(input.botId, input.routineId, dueAt);
        const started = await waitForRuntimeTask(
          () => handle.taskIdForTurn(wake.turnId),
          timeoutMs,
          `routine Turn ${wake.turnId} to start on runtime`,
        );
        return {
          ...wake,
          ...started,
        };
      },

      async update(input) {
        await handle.updateRoutine(input.botId, {
          routineId: input.routineId,
          ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        });
      },
    },
  };
}
