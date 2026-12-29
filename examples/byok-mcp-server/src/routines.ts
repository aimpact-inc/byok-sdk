import { type Runs, Schedule, ScheduleUnfitError } from '@byok-sdk/host';
import type { Waking } from '@byok-sdk/host/node';
import { type TenantId, installationId, runConclusion, runId } from '@byok-sdk/kernel';
import { JoinRefusedError, type RowChange, type WakingRow } from '@byok-sdk/store';
import {
  type HostOfferPlainPayload,
  RequiredToolsetsSchema,
  type RoutineScheduleFields,
  type TerminalProjectionSelection,
  TerminalProjectionSelectionSchema,
} from '@byok-sdk/wire';
import type { ScopedTool } from './http';
import type { BetaLedger } from './ledger';
import { BetaError, hash, invalid, runtimeTarget, snapshotJsonObject, taskArguments, text, type Caller, type TaskArguments } from './model';
import { type Row, changeOf, newestPlace } from './rows';
import { type ToolHost, input, integer, isUnfit, json, outcomeOf, selectDevice } from './tools';

/** Opaque result contract on the offers of routines that send a resultSchema. */
export const ROUTINE_RESULT_CONTRACT = 'byok-mcp-routine-v1';

const ROUTINES = 'mcp.routines';
const PAGE = 64;
const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 20;
/** A device that declines for now is asked again. A run that failed may have done something, so it is not repeated. */
const RETRY = { delays: [5n * 60_000n, 15n * 60_000n], failures: false };

/** One routine, as its row says it. */
interface Routine {
  readonly keyId: string;
  readonly localId: string;
  readonly argsHash: string;
  readonly createdAt: number;
  readonly schedule: RoutineScheduleFields;
  readonly deviceId: string;
  readonly offer: HostOfferPlainPayload;
  /** When it starts work next. `null` when it was cancelled. */
  readonly next: number | null;
  /** What it did last: the run that it started, or why the device could not take one. */
  readonly last?: { readonly plannedAt: number; readonly trigger: 'scheduled' | 'catch_up' } & ({ readonly taskId: string } | { readonly refused: string });
}

interface Created { readonly routineId: string; readonly routine: Routine; readonly deduplicated: boolean }

export interface RoutineOptions {
  readonly host: { readonly tenant: TenantId; readonly runs: Runs };
  readonly ledger: BetaLedger;
  /** How long one run may wait for its device before it expires. */
  readonly waitMs: number;
  /** A run that starts later than this after its planned time is a catch-up. */
  readonly lateAfterMs: number;
}

/**
 * The routines, one row each. The wake time of the row is the next planned time. Give this object to
 * `host.wake(…)`: the alarm of the Host then calls {@link advance} on time.
 *
 * Starting a run and moving the wake time is one commit. So a crash at any moment neither loses a run
 * nor starts it twice. When the Host was away for several planned times, one run makes up for them.
 */
export class Routines implements Waking {
  constructor(private readonly options: RoutineOptions) {}

  async nextWake(): Promise<bigint | null> {
    const [first] = await this.options.host.runs.store.wakingRows(ROUTINES, BigInt(Number.MAX_SAFE_INTEGER), { limit: 1 });
    return first?.at ?? null;
  }

  /** Starts what is due. A routine that fails holds no other one up, and is tried again. */
  async advance(now: bigint): Promise<readonly { readonly error: unknown }[]> {
    const failed: { error: unknown }[] = [];
    let after: WakingRow | undefined;
    for (;;) {
      const page = await this.options.host.runs.store.wakingRows(ROUTINES, now, { limit: PAGE, ...(after === undefined ? {} : { after }) });
      for (const due of page) await this.#start(due.key, Number(due.at), Number(now)).catch((error: unknown) => {
        // Refused by its own join: the routine changed while this call read it.
        if (!(error instanceof JoinRefusedError)) failed.push({ error });
      });
      after = page.at(-1);
      if (after === undefined) return failed;
    }
  }

  async #start(routineId: string, planned: number, now: number): Promise<void> {
    const { host: { tenant, runs }, ledger, waitMs, lateAfterMs } = this.options;
    const routine = (await this.#read(routineId))!.value;
    if ((await ledger.getKey(routine.keyId))?.revokedAt !== undefined) return this.complete(routineId);
    const next = Number(Schedule.of(routine.schedule).next(BigInt(now)));
    const last = { plannedAt: planned, trigger: now - planned > lateAfterMs ? 'catch_up' : 'scheduled' } as const;
    /** The routine after this planned time, unless it was cancelled since then. */
    const moved = async (outcome: { taskId: string } | { refused: string }): Promise<RowChange> => {
      const row = await this.#read(routineId);
      if (row?.value.next !== planned) throw new JoinRefusedError('The routine is not due any more');
      return routineChange(row, { ...row.value, next, last: { ...last, ...outcome } });
    };
    const taskId = `${routineId}-${planned}`;
    try {
      await runs.apply(tenant, { kind: 'submit', work: {
        run: runId(taskId), installation: installationId(routine.deviceId), offer: routine.offer,
        home: { access: 'writer' }, wait: BigInt(waitMs), retry: RETRY,
      } }, BigInt(now), async () => ({ checks: [await ledger.liveKey(routine.keyId)], rows: [await moved({ taskId })] }));
    } catch (error) {
      // The device cannot take this work, and waiting does not change that. So this time is left out.
      if (!isUnfit(error)) throw error;
      const refused = error.message;
      await ledger.rows.write(async () => ({ result: undefined, rows: [await moved({ refused })] }));
    }
  }

  /** The routine that an earlier call with the same local id created. */
  async find(keyId: string, localId: string, definition: unknown): Promise<{ routineId: string; routine: Routine } | undefined> {
    const routineId = this.#routineId(keyId, localId);
    const routine = (await this.#read(routineId))?.value;
    if (routine && routine.argsHash !== hash(definition)) throw new BetaError('idempotency_conflict', 'Routine identity has different arguments');
    return routine && { routineId, routine };
  }
  #routineId(keyId: string, localId: string): string { return hash(['byok-mcp-routine-v1', this.options.host.tenant, keyId, localId]); }
  #read(routineId: string): Promise<Row<Routine> | null> { return this.options.ledger.rows.read<Routine>(ROUTINES, routineId); }

  /** Creates the routine and takes its slot in one commit, or returns the one that is there. */
  async create(caller: Caller, definition: unknown, fields: Pick<Routine, 'localId' | 'schedule' | 'deviceId' | 'offer'>): Promise<Created> {
    const { ledger } = this.options;
    return ledger.rows.write<Created>(async () => {
      const key = await ledger.authorize(caller, 'routines.write');
      const earlier = await this.find(key.keyId, fields.localId, definition);
      if (earlier) return { result: { ...earlier, deduplicated: true }, rows: [] };
      const owner = await ledger.liveKey(key.keyId);
      const usage = await ledger.usage(key.keyId);
      if (usage.value.routines.length >= key.quota.routines) throw new BetaError('quota_exceeded', 'Routine slots are full', 1);
      const now = ledger.now();
      const routineId = this.#routineId(key.keyId, fields.localId);
      const routine: Routine = { ...fields, keyId: key.keyId, argsHash: hash(definition), createdAt: now, next: Number(Schedule.of(fields.schedule).next(BigInt(now))) };
      return { result: { routineId, routine, deduplicated: false }, checks: [owner], rows: [
        routineChange({ area: ROUTINES, key: routineId, revision: null, value: routine }, routine),
        changeOf(usage, { ...usage.value, routines: [...usage.value.routines, routineId] }),
      ] };
    });
  }

  /** The routine starts nothing more, and its slot is free. A run that it started goes on. */
  async complete(routineId: string): Promise<void> {
    const { rows } = this.options.ledger;
    await rows.write(async () => {
      const row = await this.#read(routineId);
      if (row === null || row.value.next === null) return { result: undefined, rows: [] };
      const usage = await this.options.ledger.usage(row.value.keyId);
      return { result: undefined, rows: [
        routineChange(row, { ...row.value, next: null }),
        changeOf(usage, { ...usage.value, routines: usage.value.routines.filter(id => id !== routineId) }),
      ] };
    });
  }

  async cancel(caller: Caller, routineId: string): Promise<void> {
    const key = await this.options.ledger.authorize(caller, 'routines.write');
    if ((await this.#read(routineId))?.value.keyId !== key.keyId) throw new BetaError('not_found', 'Resource not found');
    await this.complete(routineId);
  }

  async list(caller: Caller, query: { cursor?: string; limit: number }): Promise<{ routines: Array<{ routineId: string; routine: Routine }>; nextCursor?: string }> {
    const key = await this.options.ledger.authorize(caller, 'routines.read');
    const { rows, ...rest } = await this.options.ledger.rows.newest<Routine>(ROUTINES, key.keyId, query);
    return { routines: rows.map(row => ({ routineId: row.key, routine: row.value })), ...rest };
  }
}

function routineChange(row: Row<Routine>, routine: Routine): RowChange {
  return changeOf(row, routine, { places: [newestPlace(routine.keyId, routine.createdAt)], wake: routine.next === null ? null : BigInt(routine.next) });
}

export interface RoutineToolOptions {
  readonly host: ToolHost;
  readonly ledger: BetaLedger;
  readonly routines: Routines;
  /** The Host's egress policy for routine runs. The device must accept it. */
  readonly egressPolicy: HostOfferPlainPayload['egressPolicy'];
}

const routineIdProperty = { type: 'string', description: 'A routineId that byok_routine_create returned to this key.' } as const;

interface RoutineInput {
  readonly localId: string;
  /** What the local id stands for. The same local id with another definition is refused. */
  readonly definition: { schedule: RoutineScheduleFields; task: TaskArguments };
  readonly terminalProjection: TerminalProjectionSelection;
}
function routineInput(args: Readonly<Record<string, unknown>> | undefined): RoutineInput {
  const value = input(args, ['localId', 'schedule', 'task'], ['localId', 'schedule', 'task']);
  const localId = text(value.localId);
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(localId)) invalid();
  const task = taskArguments(value.task);
  // A run of a routine gets its id from the routine and the planned time, and the SDK has no workspace selection.
  if (task.clientRequestId !== undefined) throw new BetaError('invalid_input', 'A routine task takes no clientRequestId');
  if (task.workspace !== undefined) throw new BetaError('invalid_input', 'workspace selection is not available for beta routines');
  if (task.toolsets !== undefined && !RequiredToolsetsSchema.safeParse(task.toolsets).success) invalid();
  const projection = TerminalProjectionSelectionSchema.safeParse(task.resultSchema === undefined ? { mode: 'none' }
    : { mode: 'result-document', contract: ROUTINE_RESULT_CONTRACT, schema: task.resultSchema });
  if (!projection.success) throw new BetaError('invalid_input', 'resultSchema is not a supported result schema');
  return { localId, definition: { schedule: scheduleFields(value.schedule), task }, terminalProjection: projection.data };
}
function scheduleFields(value: unknown): RoutineScheduleFields {
  try {
    // SAFETY: `Schedule.of` checks every field, and refuses unknown ones.
    return Schedule.of(snapshotJsonObject(value) as unknown as RoutineScheduleFields).toJSON();
  } catch (error) {
    if (error instanceof ScheduleUnfitError) throw new BetaError('invalid_input', error.message);
    throw error;
  }
}
const iso = (at: number | null): string | null => at === null ? null : new Date(at).toISOString();
const view = (routineId: string, { next }: Routine) => ({ routineId, lifecycle: next === null ? 'completed' : 'active', nextAt: iso(next) });

export function createRoutineTools({ host, ledger, routines, egressPolicy }: RoutineToolOptions): ScopedTool[] {
  async function lastOccurrence({ last }: Routine) {
    if (last === undefined) return {};
    const occurrence = { plannedAt: iso(last.plannedAt), trigger: last.trigger };
    if ('refused' in last) return { lastOccurrence: { ...occurrence, refused: last.refused } };
    const run = (await host.runs.get(host.tenant, runId(last.taskId)))!;
    const { document } = await outcomeOf(host, run);
    return { lastOccurrence: { ...occurrence, taskId: last.taskId, attempts: run.attempts, conclusion: runConclusion(run)?.kind, document } };
  }

  return [
    {
      scope: 'routines.write',
      definition: { name: 'byok_routine_create',
        description: 'Run a coding task on a schedule on a paired byok device. Each due time starts one task. '
          + 'The same localId with the same arguments returns the same routine (deduplicated: true). A routine never changes; '
          + 'to change one, cancel it and create another with a new localId.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['localId', 'schedule', 'task'], properties: {
          localId: { type: 'string', description: 'Your own id for this routine: 1-160 letters, digits, dot, underscore, colon or hyphen.' },
          schedule: { type: 'object', description: 'One local time on matching days: { minute, hour, tz } plus optional daysOfWeek '
            + '(mon..sun) or dayOfMonth (1-31, optional month 1-12). tz is an IANA zone name.' },
          task: { type: 'object', additionalProperties: false, required: ['runtime', 'instruction'], properties: {
            runtime: { type: 'string', description: 'A runtime this key may use (see byok_runtimes).' },
            instruction: { type: 'string', description: 'The task for the coding agent. At most 32 KiB.' },
            toolsets: { type: 'array', items: { type: 'string' }, description: 'Device-configured MCP toolset ids the task needs.' },
            resultSchema: { type: 'object', description: 'Optional JSON schema of the structured result each run must submit.' },
          } },
        } } },
      async call(caller, args) {
        const { localId, definition, terminalProjection } = routineInput(args);
        const { schedule, task } = definition;
        const key = await ledger.authorize(caller, 'routines.write');
        const earlier = await routines.find(key.keyId, localId, definition);
        if (earlier) return json({ ...view(earlier.routineId, earlier.routine), deduplicated: true });
        if (!key.runtimes.includes(task.runtime)) throw new BetaError('forbidden', 'Device or runtime not granted');
        const { routineId, routine, deduplicated } = await routines.create(caller, definition, { localId, schedule,
          deviceId: await selectDevice(host, key, task.runtime),
          offer: { target: runtimeTarget(task.runtime), session: { mode: 'fresh' }, instruction: task.instruction, agentRef: key.agentRef!,
            egressPolicy, terminalProjection, ...(task.toolsets ? { requiredToolsets: [...task.toolsets] } : {}) } });
        return json({ ...view(routineId, routine), deduplicated });
      },
    },
    {
      scope: 'routines.read',
      definition: { name: 'byok_routine_list', description: 'List the routines this key created, newest first, with the next run time '
          + 'and the last run: its taskId, conclusion and, when it completed, its result document.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {
          cursor: { type: 'string', description: 'nextCursor from the previous page.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
        } } },
      async call(caller, args) {
        const value = input(args, ['cursor', 'limit']);
        const page = await routines.list(caller, { limit: integer(value.limit, 1, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT),
          ...(value.cursor === undefined ? {} : { cursor: text(value.cursor) }) });
        return json({ ...page, routines: await Promise.all(page.routines.map(async ({ routineId, routine }) => ({
          ...view(routineId, routine), localId: routine.localId, createdAt: iso(routine.createdAt), schedule: routine.schedule,
          runtime: routine.offer.target.lane === 'harness' ? routine.offer.target.harnessId : undefined, ...await lastOccurrence(routine) }))) });
      },
    },
    {
      scope: 'routines.write',
      definition: { name: 'byok_routine_cancel', description: 'Stop a routine. It starts no new runs; a run already started finishes. '
          + 'Safe to repeat. A cancelled routine cannot resume.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['routineId'], properties: { routineId: routineIdProperty } } },
      async call(caller, args) {
        const routineId = text(input(args, ['routineId'], ['routineId']).routineId);
        await routines.cancel(caller, routineId);
        return json({ routineId, state: 'completed' });
      },
    },
  ];
}
