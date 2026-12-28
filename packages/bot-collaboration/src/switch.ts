import {
  type Json,
  agentKey,
  frozenInput,
  isOccurrenceIntentKey,
  occurrenceIntentKey,
  parseRoutineWakeKey,
  routineWakeKey,
  taskId,
} from '@byok-sdk/host';
import type { HostLedger, LedgerDump } from '@byok-sdk/host/node';
import { canonical, hash } from '@byok-sdk/kernel';
import { stateOf, type CollaborationState } from './model.js';
import { exportMarkOf, sealSwitchExport, switchAttempts, SWITCH_EXPORT_VERSION, SwitchExportedError, SwitchExportError, SwitchImportedError, type ExecutionRecord, type IntentRecord, type OccurrenceRecord, type OutboxRecord,
  type RoutineRecord, type SwitchContent, type SwitchExport, type SwitchExportRefusal, type SwitchHeader } from './migration.js';

// The L side of the #975 state move. `switchContent` reads and checks an L ledger for the old owner's export.
// Each value either moves, is derived from values that move (the checks below), or is a
// named scheduler value of a concluded row or of the SDK's wakes, which a target writes for itself.

/** The import record of a new L owner: from the load until the commit toward L. */
export interface SwitchImport { digest: string; devices: string[]; discarding?: true }
/** Throws while the domain has an export mark. Each L write calls it after its own refusals, so those come first. */
export function refuseExported(state: CollaborationState): void {
  if (state.switchExport) throw new SwitchExportedError(state.switchExport.digest);
}
/** Refuse work on a ledger that still holds an uncommitted switch import. */
export function refuseImported(state: CollaborationState): void {
  if (state.switchImport) throw new SwitchImportedError(state.switchImport.digest);
}
/**
 * A restart reads the switch records before any write. A ledger with an import is not committed toward L yet, so no
 * `BotCollaboration` may run on it; a malformed export mark fails closed.
 */
export function checkSwitchRecords(state: CollaborationState): void {
  refuseImported(state);
  if (state.switchExport !== undefined) exportMarkOf(state.switchExport);
}


const INTENT_KEYS = ['id', 'key', 'source', 'execution', 'waitUntil', 'retry', 'agent', 'sequence', 'phase', 'generation', 'taskId', 'notBefore', 'attempts'];
const INTENT_OPTIONAL = ['memoryBlocked', 'preparationError', 'occurrence', 'retryUntil', 'cancelReason', 'conclusion'];
const EXECUTION_KEYS = ['input', 'submission', 'started'], EXECUTION_OPTIONAL = ['messageReceipt', 'attempt', 'terminal'];
const ROUTINE_KEYS = ['definition', 'lifecycle', 'status', 'next'];
const ROUTINE_OPTIONAL = ['pending', 'scheduleRetryAt', 'scheduleRetryCount', 'lastError', 'calendarErrors'];
const OCCURRENCE_KEYS = ['key', 'routineId', 'definitionVersion', 'trigger', 'wakeKey', 'recordedAt', 'nextAt', 'attempts'];
const OCCURRENCE_OPTIONAL = ['intentId', 'job', 'hook', 'conclusion', 'slotReplayCount'];
const LEDGER_KEYS = ['sequence', 'scanSequence', 'intents', 'executions', 'routines', 'occurrences', 'slots', 'outbox', 'applied',
  'application', 'scanWake'];
const LEDGER_OPTIONAL = ['memory', 'ignoredWakes'];

function refuse(reason: SwitchExportRefusal, message: string): never { throw new SwitchExportError(reason, `Switch export source: ${message}`); }
/** A stored copy that differs from the value it is derived from. */
function derived(ok: boolean, message: string): void { if (!ok) refuse('reference', message); }
/** Exact keys: a field that the neutral form does not name would be dropped, so it is refused. */
function exact(value: object, required: readonly string[], optional: readonly string[], what: string): void {
  const own = Object.keys(value);
  if (!required.every(key => own.includes(key)) || !own.every(key => required.includes(key) || optional.includes(key))) {
    refuse('invalid', `${what} has keys ${own.join(', ')}`);
  }
}
const same = (a: unknown, b: unknown) => canonical(a as Json) === canonical(b as Json);
/** The fields of `source` whose value is not undefined. */
function defined<T extends object>(source: T): Partial<T> {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** The K8 state of a ledger without the source Host's owner records, which a target writes for itself. */
function liveState(state: CollaborationState): CollaborationState {
  const live = structuredClone(state);
  delete live.topology; delete live.hostIntents; delete live.switchExport; delete live.switchImport;
  return live;
}

/**
 * Reads an L ledger dump into the neutral form, and refuses a stored copy that differs from the value it is derived from
 * (#975 "Export builder must check"). `tenant` names the ledger (its `agent` keys); `header` is the document's.
 */
export function switchContent(dump: LedgerDump, tenant: string, header: SwitchHeader): SwitchContent {
  const s = dump.body;
  exact(s, LEDGER_KEYS, LEDGER_OPTIONAL, 'The K4 ledger');
  // D4: memory binds the tenant inside its digests, and K4 cannot load it into another tenant.
  if (s.memory && Object.values(s.memory).some(rows => rows && Object.keys(rows).length) || dump.memoryTombstones.length) {
    refuse('invalid', 'the domain has Agent memory state, which a switch does not move');
  }
  // GK4B2-005: fail closed before sealing when unsupported Step 4 tenant-owned rows exist so nothing is silently dropped.
  if (
    dump.runs?.length ||
    dump.requests?.length ||
    dump.queues?.length ||
    dump.extensionRows?.length ||
    dump.actions?.length
  ) {
    refuse('invalid', 'the domain has Step 4 run, extension, or action rows, which a domain switch does not move');
  }
  exact(s.application, ['collaboration'], [], 'The K4 application state');
  const state = stateOf(s.application);
  const handlers = state.hostIntents ?? {};

  const intents: IntentRecord[] = [], tasks = new Set<string>(), succeeded = new Set<string>();
  for (const [id, intent] of Object.entries(s.intents)) {
    exact(intent, INTENT_KEYS, INTENT_OPTIONAL, `Intent ${intent.key}`);
    if (!intent.conclusion || intent.phase !== 'settled') refuse('open_work', `intent ${intent.key} is open`);
    derived(id === hash(intent.key), `intent ${intent.key} is stored under ${id}`);
    derived(intent.agent === agentKey(tenant, intent.execution), `intent ${intent.key} queues under another tenant`);
    derived(intent.taskId === taskId(intent.key, intent.generation), `intent ${intent.key} task id is not that of its generation`);
    derived(isOccurrenceIntentKey(intent.key) ? intent.occurrence !== undefined && intent.key === occurrenceIntentKey(intent.occurrence)
      : intent.occurrence === undefined,
      `intent ${intent.key} names occurrence ${String(intent.occurrence)}`);
    const current = s.executions[intent.taskId];
    if (!current) refuse('reference', `intent ${intent.key} has no execution`);
    exact(current, EXECUTION_KEYS, EXECUTION_OPTIONAL, `Execution ${intent.taskId}`);
    derived(same(current.input, frozenInput(intent.execution, intent.taskId)), `intent ${intent.key} execution differs from its frozen input`);
    derived(intent.attempts === switchAttempts({ submission: current.submission, generation: intent.generation }), `intent ${intent.key} attempts`);
    tasks.add(intent.taskId);
    const earlierExecutions: ExecutionRecord[] = [];
    for (let generation = 0; generation < intent.generation; generation++) {
      const task = taskId(intent.key, generation), earlier = s.executions[task];
      if (!earlier) refuse('reference', `intent ${intent.key} has no execution of generation ${generation}`);
      exact(earlier, EXECUTION_KEYS, EXECUTION_OPTIONAL, `Execution ${task}`);
      derived(same(earlier.input, frozenInput(intent.execution, task)), `intent ${intent.key} generation ${generation} input differs`);
      if (earlier.submission === 'reserved') refuse('invalid', `intent ${intent.key} generation ${generation} was never begun`);
      // A missing attempt or terminal stays missing, and the format refuses it.
      earlierExecutions.push(defined({ submission: earlier.submission, started: earlier.started, attempt: earlier.attempt as unknown as Json,
        terminal: earlier.terminal as unknown as Json, messageReceipt: earlier.messageReceipt }) as ExecutionRecord);
      tasks.add(task);
    }
    if (intent.conclusion === 'succeeded') succeeded.add(intent.taskId);
    const handler = Object.hasOwn(handlers, intent.key) ? handlers[intent.key]!.handler : undefined;
    intents.push(defined({
      key: intent.key, source: intent.source, handler, ordinal: intent.sequence, taskId: intent.taskId, generation: intent.generation,
      input: current.input as unknown as Json, waitUntil: intent.waitUntil, retry: intent.retry, submission: current.submission, started: current.started,
      attempt: current.attempt as unknown as Json | undefined, terminal: current.terminal as unknown as Json | undefined, messageReceipt: current.messageReceipt,
      earlierExecutions, preparationError: intent.preparationError, memoryBlocked: intent.memoryBlocked, cancelReason: intent.cancelReason,
      retryUntil: intent.retryUntil, conclusion: intent.conclusion,
    }) as IntentRecord);
  }
  // An execution that no intent names, a handler of no intent, or an `applied` entry other than a succeeded current task
  // would be dropped; K4 sets `applied` only with the success settle (`core.ts` terminal).
  for (const task of Object.keys(s.executions)) derived(tasks.has(task), `execution ${task} belongs to no intent`);
  for (const key of Object.keys(handlers)) derived(!!s.intents[hash(key)], `Host intent ${key} has no K4 intent`);
  derived(same(Object.keys(s.applied).sort(), [...succeeded].sort()), 'K4 applied is not the succeeded current tasks');

  const routines: RoutineRecord[] = Object.entries(s.routines).map(([id, routine], ordinal) => {
    exact(routine, ROUTINE_KEYS, ROUTINE_OPTIONAL, `Routine ${routine.definition.id}`);
    const { definition } = routine;
    derived(id === hash(definition.id), `routine ${definition.id} is stored under ${id}`);
    if (routine.next) {
      exact(routine.next, ['dedupKey', 'availableAt'], [], `Routine ${definition.id} next wake`);
      const parsed = parseRoutineWakeKey(routine.next.dedupKey);
      derived(parsed?.id === definition.id && parsed.version === definition.version && parsed.at === routine.next.availableAt
        && routine.next.dedupKey === routineWakeKey(definition.id, definition.version, routine.next.availableAt), `routine ${definition.id} next wake key`);
    }
    return defined({
      id: definition.id, ordinal, definition, pending: routine.pending, lifecycle: routine.lifecycle, status: routine.status,
      nextAt: routine.next?.availableAt ?? null, calendarErrors: routine.calendarErrors?.length ? routine.calendarErrors : undefined,
      scheduleRetryAt: routine.scheduleRetryAt, scheduleRetryCount: routine.scheduleRetryCount, lastError: routine.lastError,
    }) as RoutineRecord;
  });

  // The format pairs each Host job row with its open occurrence (`migration.ts` checkReferences).
  const slots = new Map<string, string>(), outbox: OutboxRecord[] = [];
  for (const [key, row] of Object.entries(s.outbox)) {
    if (row.kind === 'projection') refuse('projection_pending', `projection ${row.id} is not sent; flush it first`);
    if (row.kind === 'intent') refuse('open_work', `intent ${row.intentId} has a pending submit`);
    if (row.kind !== 'host-job') continue; // `schedule` and `cancel-wake` are this SDK's wakes; a target schedules its own.
    exact(row, ['kind', 'occurrenceKey'], [], `Host job ${row.occurrenceKey}`);
    derived(key === `host-job:${row.occurrenceKey}`, `Host job row ${key}`);
    outbox.push({ kind: 'host-job', occurrenceKey: row.occurrenceKey });
  }
  const occurrences: OccurrenceRecord[] = Object.entries(s.occurrences).map(([key, row], ordinal) => {
    exact(row, OCCURRENCE_KEYS, OCCURRENCE_OPTIONAL, `Occurrence ${key}`);
    derived(row.key === key, `occurrence ${row.key} is stored under ${key}`);
    const parsed = parseRoutineWakeKey(row.wakeKey);
    derived(parsed?.id === row.routineId && parsed.version === row.definitionVersion && parsed.at === row.trigger.plannedAt
      && row.wakeKey === routineWakeKey(row.routineId, row.definitionVersion, row.trigger.plannedAt), `occurrence ${key} wake key`);
    slots.set(hash(row.wakeKey), key);
    const intent = s.intents[hash(occurrenceIntentKey(key))];
    derived(intent ? row.intentId === intent.id : row.intentId === undefined, `occurrence ${key} intent id`);
    derived(row.attempts === switchAttempts(intent && { submission: s.executions[intent.taskId]!.submission, generation: intent.generation }),
      `occurrence ${key} attempts`);
    // A promoted occurrence's conclusion is its intent's (K4 `settle`), so it is not carried.
    derived(intent ? row.conclusion === intent.conclusion : true, `occurrence ${key} conclusion differs from its intent's`);
    if ((row.job === undefined) === (row.hook === undefined)) refuse('invalid', `occurrence ${key} is not exactly one of a Host job and a hook`);
    if (row.job) exact(row.job, ['attempts'], ['summary', 'executionSuperseded'], `Occurrence ${key} job`);
    if (row.hook) exact(row.hook, [], ['executionSuperseded'], `Occurrence ${key} hook`);
    return defined({
      key, ordinal, routineId: row.routineId, definitionVersion: row.definitionVersion, trigger: row.trigger, recordedAt: row.recordedAt,
      nextAt: row.nextAt, job: row.job ? defined({ attempts: row.job.attempts, summary: row.job.summary }) as OccurrenceRecord['job'] : null,
      executionSuperseded: !!(row.job ?? row.hook)!.executionSuperseded, conclusion: intent ? undefined : row.conclusion,
      slotReplayCount: row.slotReplayCount,
    }) as OccurrenceRecord;
  });
  derived(same(Object.entries(s.slots).sort(), [...slots].sort()), 'K4 slots are not one per occurrence');

  return {
    version: SWITCH_EXPORT_VERSION, ...header, collaboration: liveState(state),
    archived: dump.rows.map(row => defined({ namespace: row.namespace, id: row.id, body: row.value, expiresAt: row.expiresAt ?? undefined }) as SwitchContent['archived'][number]),
    intents, routines, occurrences, outbox,
    tombstones: dump.tombstones.map(row => defined({ kind: row.kind, digest: row.identity, expiresAt: row.expiresAt ?? undefined }) as SwitchContent['tombstones'][number]),
  };
}

/** Seals the content that a ledger holds now, under a given header. */
export function sealLedger(ledger: HostLedger, header: SwitchHeader): SwitchExport {
  return sealSwitchExport(switchContent(ledger.dumpForSwitch(), ledger.tenant, header));
}
