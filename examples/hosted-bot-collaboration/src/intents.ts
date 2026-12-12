import type { Pool, PoolClient } from 'pg';
import type { DeviceTerminal, TaskAttempt } from '@byok-sdk/cloud';
import { agentKey, canonical, fifoHeads, frozenInput, hash, isSealed, promoteOccurrence, queuedExpiry, RetiredIntentIdentityError, SealedDispatchUnavailableError,
  submitFrozen, taskId,
  type Conclusion, type RetryPolicy, type ExecutionTemplate, type FrozenExecutionInput, type FrozenSubmitPort, type Intent, type IntentExecution, type Json } from '@byok-sdk/server/execution-core';
import { clearFreshReaderSession, type CollaborationState, concludeRoutineTurn, DEVICE_CONCURRENCY, dreamIntentIds, executionStartedAt,
  failureOfTerminal, type IntentConclusions, memoryWarningOfTerminal, retryDeclinedResume, routineOccurrence, type Turn, turnIntentKey, usageOfExecution } from '@byok-sdk/bot-collaboration/host-kit';
import { admitDeviceSlot, autonomousIntentIds, type DispatchIntent, type ExecutionUsageFact, mainThreadId, type settleDelegations, type SyncFacts, type SyncStep,
  type TurnFailure, userFirst } from '@byok-sdk/bot-collaboration/rules';
import { activeBinding, DeviceBindingError, deviceRefusals } from './binding';
import { STORE_VERSION } from './ddl';
import { idOf, storedKey } from './layout';
import { retiredIntents, retiredTurns } from './retention';
import { switchDueVersions, type RoutineSlice } from './routines';
import { inSchema, lockScope } from './transaction';

/**
 * What a Turn freezes: the `freeze` step input of the sync rule, or a promoted routine occurrence. `key` is the Turn’s live intent key.
 * A Host intent (#955) has its own key and the name of its handler.
 */
export interface IntentFreeze<E extends IntentExecution = IntentExecution> {
  key: string; source: 'user' | 'bot' | 'routine'; waitUntil: number;
  /** A sealed execution comes only from a routine occurrence (#953): K4 `promoteOccurrence` checked it. */
  execution: E; handler?: string;
}
/** The K4 times of a promoted routine intent (#793 D2f): its retry bound, and `superseded` when a newer slot already exists. */
export interface RoutineTimes { retryUntil?: number; conclusion?: Conclusion }

/**
 * The retry policy of H's own intents: one attempt. K4 opens a new generation only while `attempts < maxAttempts` (K4
 * `core.ts` reconcile), and `validateRetry` accepts `maxAttempts: 1` with no delays, so K4 reads it as "never retry".
 */
const ONE_ATTEMPT: RetryPolicy = { maxAttempts: 1, delaysMs: [], retryFailures: false };

/**
 * Saves one intent of generation 0 with its frozen input and its stable task id, `taskId(key, 0)`. The caller holds the
 * scope lock. A second freeze of the same Turn with the same identity changes nothing and returns the stored input, whose
 * task id is the stored row's (an imported row may be of a later generation, #975); another identity throws.
 * The handler is part of the identity, so a Turn never takes over a Host intent row, and a Host intent never a Turn's.
 * A Turn whose intent compaction retired throws `RetiredIntentIdentityError` (#793 S8).
 */
export async function freezeIntent<E extends IntentExecution>(client: PoolClient, scope: string, freeze: IntentFreeze<E>, routine: RoutineTimes = {}):
  Promise<E & { taskId: string }> {
  // H never retries a task (#793 D2d option A), so it cannot honor a K4 retry policy. It refuses one instead of dropping it.
  if ((freeze as IntentFreeze & { retry?: unknown }).retry !== undefined) throw new Error('H intents have no retry policy');
  // Only the sync's freeze of a promoted routine occurrence has a stored routine whose version pins the template's
  // `routineRef`. A Host intent has a handler, whatever its source, so it never takes a sealed execution.
  if (isSealed(freeze.execution) && (freeze.source !== 'routine' || freeze.handler !== undefined)) {
    throw new Error('A sealed execution must be a routine template occurrence');
  }
  const scopeKey = storedKey(scope), key = storedKey(freeze.key);
  const input = frozenInput(freeze.execution, taskId(freeze.key, 0)) as unknown as E & { taskId: string };
  const prior = await client.query<{ source: string; handler: string | null; task_id: string; input: string; wait_until: string }>(
    'SELECT source, handler, task_id, input::text AS input, wait_until::text FROM intent WHERE scope = $1 AND key = $2', [scopeKey, key]);
  if (prior.rows[0]) {
    const row = prior.rows[0], stored = JSON.parse(row.input) as E & { taskId: string };
    if (row.source !== freeze.source || row.handler !== (freeze.handler ?? null)
      || canonical(stored) !== canonical(frozenInput(freeze.execution, row.task_id) as unknown as Json) || Number(row.wait_until) !== freeze.waitUntil) {
      throw new Error('Intent identity conflict');
    }
    return stored;
  }
  if ((await retiredIntents(client, scopeKey, [freeze.key])).size) throw new RetiredIntentIdentityError();
  // A new intent can create execution, so its device must have an active H binding (#793 D2e).
  await activeBinding(client, scopeKey, freeze.execution.deviceId);
  await client.query(`INSERT INTO intent (scope, key, task_id, generation, ordinal, agent, source, handler, input, retry, wait_until, submission,
      retry_until, conclusion)
    SELECT $1, $2, $3, 0, coalesce(max(ordinal) + 1, 0), $4, $5, $10, $6::json, $11::json, $7, 'reserved', $8, $9 FROM intent WHERE scope = $1`,
  [scopeKey, key, input.taskId, agentKey(scope, freeze.execution), freeze.source, JSON.stringify(input), freeze.waitUntil,
    routine.retryUntil ?? null, routine.conclusion ?? null, freeze.handler ?? null, JSON.stringify(ONE_ATTEMPT)]);
  return input;
}

/**
 * The frozen input of a task, the Turn that froze it, and the Host intent handler name (#1362), null for a Bot Turn.
 * The input never changes after the freeze.
 */
export async function frozenIntent(client: PoolClient, scope: string, task: string): Promise<{ turnId: string; input: FrozenExecutionInput;
  handler: string | null } | undefined> {
  const found = await client.query<{ key: string; input: FrozenExecutionInput; handler: string | null }>(
    'SELECT key, input, handler FROM intent WHERE scope = $1 AND task_id = $2', [storedKey(scope), task]);
  const row = found.rows[0];
  return row && { turnId: JSON.parse(row.key) as string, input: row.input, handler: row.handler };
}

/** The frozen input of the current task of intent `key`: the K4 `intent(key)` that L reads. */
export async function currentIntent(client: PoolClient, scope: string, key: string): Promise<{ turnId: string; input: FrozenExecutionInput } | undefined> {
  const found = await client.query<{ input: FrozenExecutionInput }>('SELECT input FROM intent WHERE scope = $1 AND key = $2', [storedKey(scope), storedKey(key)]);
  return found.rows[0] && { turnId: key, input: found.rows[0].input };
}

/**
 * The frozen input of task `task` of an earlier generation of an imported intent (#975 D1): the intent's input with that
 * task id.
 */
export async function earlierIntent(client: PoolClient, scope: string, task: string): Promise<{ turnId: string; input: FrozenExecutionInput } | undefined> {
  const found = await client.query<{ key: string; input: FrozenExecutionInput }>(`SELECT e.key, i.input FROM intent_execution e
    JOIN intent i ON i.scope = e.scope AND i.key = e.key WHERE e.scope = $1 AND e.task_id = $2`, [storedKey(scope), task]);
  const row = found.rows[0];
  if (!row) return undefined;
  const { taskId: _current, ...execution } = row.input;
  return { turnId: JSON.parse(row.key) as string, input: frozenInput(execution as IntentExecution, task) };
}

type IntentFact = NonNullable<ReturnType<SyncFacts['intent']>>;
type Turns = CollaborationState['turns'];

/** The live intent key of a Turn, or the original key of a Host intent. */
export function liveIntentKey(turns: Turns, id: string): string {
  return Object.hasOwn(turns, id) ? turnIntentKey(turns[id]!) : id;
}

function storedTurnKeys(turns: Turns, turnIds: readonly string[]): Map<string, string> {
  return new Map(turnIds.map(id => [id, storedKey(liveIntentKey(turns, id))]));
}

/** K8 scheduling reads the current intents of open Turns, including terminals that K8 has yet to consume. */
export async function turnIntents(client: PoolClient, scope: string, turns: Turns): Promise<Record<string, Intent>> {
  const keys = Object.values(turns).filter(turn => !turn.conclusion).map(turn => storedKey(turnIntentKey(turn)));
  const found = await client.query<{ key: string; source: Intent['source']; input: FrozenExecutionInput; conclusion: Conclusion | null;
    tries: number; ordinal: string; agent: string; generation: number; wait_until: string; retry: RetryPolicy; next_at: string }>(
    `SELECT key, source, input, conclusion, tries, ordinal::text, agent, generation, wait_until::text, retry, next_at::text
      FROM intent WHERE scope = $1 AND key = ANY($2::text[])`, [storedKey(scope), keys]);
  return Object.fromEntries(found.rows.map(row => {
    const key = idOf(row.key), id = hash(key), { taskId, ...execution } = row.input;
    return [id, { id, key, taskId, execution, source: row.source, agent: row.agent, sequence: Number(row.ordinal),
      generation: row.generation, waitUntil: Number(row.wait_until), retry: row.retry, notBefore: Number(row.next_at),
      attempts: row.tries, phase: row.conclusion ? 'settled' : row.tries > 0 ? 'inflight' : 'queued',
      ...(row.conclusion ? { conclusion: row.conclusion } : {}) } satisfies Intent];
  }));
}
/**
 * The intent facts of these Turns, read from the intent rows in the caller's transaction, the keys of the started rows, the
 * envelope type and decline code of each row's terminal, execution timing/usage across generations (ADR-041 §6.2), structured
 * failure/memory-warning facts (ADR-057 D9), and the frozen device of each open row whose delivered offer no device has
 * claimed: K8 `intentFacts.offeredTo` (delegation.ts) in H's columns, where the stored SDK attempt is still `offered`.
 * The reconciliation writes that attempt, so this fact lags the SDK by up to its poll interval.
 */
async function loadIntentFacts(client: PoolClient, scope: string, keys: readonly string[]) {
  const scopeKey = storedKey(scope);
  const found = await client.query<{ key: string; task_id: string; generation: number; conclusion: IntentFact['conclusion'] | null;
    cancel_reason: IntentFact['cancelReason'] | null; started: boolean; preparation_error: string | null;
    attempt: TaskAttempt | null; terminal: DeviceTerminal | null;
    session_mode: string | null; offered_to: string | null }>(
    `SELECT key, task_id, generation, conclusion, cancel_reason, started, preparation_error, attempt, terminal,
      input->'payload'->'session'->>'mode' AS session_mode,
      CASE WHEN conclusion IS NULL AND submission = 'delivered' AND NOT started AND attempt->>'status' = 'offered'
        THEN input->>'deviceId' END AS offered_to
      FROM intent WHERE scope = $1 AND key = ANY($2::text[])`,
    [scopeKey, keys]);
  const earlierByKey = new Map<string, Array<{ task_id: string; started: boolean; attempt: TaskAttempt; terminal: DeviceTerminal }>>();
  if (found.rows.some(row => row.generation > 0)) {
    const earlier = await client.query<{ key: string; task_id: string; started: boolean; attempt: TaskAttempt; terminal: DeviceTerminal }>(
      `SELECT key, task_id, started, attempt, terminal FROM intent_execution
        WHERE scope = $1 AND key = ANY($2::text[]) ORDER BY key, generation`,
      [scopeKey, keys]);
    for (const entry of earlier.rows) {
      const list = earlierByKey.get(entry.key);
      if (list) list.push(entry);
      else earlierByKey.set(entry.key, [entry]);
    }
  }
  const facts = new Map(found.rows.map(row => [row.key, { taskId: row.task_id, ...(row.conclusion ? { conclusion: row.conclusion } : {}),
    ...(row.cancel_reason ? { cancelReason: row.cancel_reason } : {}) } satisfies IntentFact]));
  const startedAt = new Map<string, number>(), usages = new Map<string, ExecutionUsageFact[]>(), failures = new Map<string, TurnFailure>();
  const memoryWarnings = new Map<string, readonly string[]>(), prepErrors = new Map<string, string>(), earlierStarted = new Set<string>();
  for (const row of found.rows) {
    const claimedAt = executionStartedAt(row.attempt ?? undefined);
    if (claimedAt !== undefined) startedAt.set(row.key, claimedAt);
    if (row.preparation_error !== null) prepErrors.set(row.key, row.preparation_error);
    const failure = failureOfTerminal(row.terminal?.envelope);
    if (failure) failures.set(row.key, failure);
    const warning = memoryWarningOfTerminal(row.terminal?.envelope);
    if (warning?.length) memoryWarnings.set(row.key, warning);
    const rows: ExecutionUsageFact[] = [];
    for (const prev of earlierByKey.get(row.key) ?? []) {
      const usage = usageOfExecution(prev.task_id, prev.started, prev.attempt ?? undefined, prev.terminal?.envelope);
      if (usage) {
        earlierStarted.add(row.key);
        rows.push(usage);
      }
    }
    const current = usageOfExecution(row.task_id, row.started, row.attempt ?? undefined, row.terminal?.envelope);
    if (current) rows.push(current);
    if (rows.length) usages.set(row.key, rows);
  }
  return { facts, started: new Set(found.rows.filter(row => row.started).map(row => row.key)),
    startedAt, usages, failures, memoryWarnings, prepErrors,
    terminals: new Map(found.rows.flatMap(row => row.terminal === null ? [] : [[row.key, row.terminal.envelope] as const])),
    sessionModes: new Map(found.rows.flatMap(row => row.session_mode === null ? [] : [[row.key, row.session_mode] as const])),
    offered: new Map(found.rows.flatMap(row => row.offered_to === null ? [] : [[row.key, row.offered_to] as const])),
    earlierStarted };
}
/**
 * Turn ids among `turnIds` whose K4 intent has been submitted or has attempt evidence (`tries > 0`).
 * Used by thread close disposal (`close_thread`, `autoCloseIdleThreads`, ADR-057 D4a/D7).
 */
export async function submittedIntents(client: PoolClient, scope: string, turns: Turns, turnIds: readonly string[]): Promise<Set<string>> {
  if (!turnIds.length) return new Set();
  const keys = storedTurnKeys(turns, turnIds);
  const found = await client.query<{ key: string }>(
    'SELECT key FROM intent WHERE scope = $1 AND key = ANY($2::text[]) AND tries > 0',
    [storedKey(scope), [...keys.values()]]);
  const submitted = new Set(found.rows.map(row => row.key));
  return new Set(turnIds.filter(id => submitted.has(keys.get(id)!)));
}
/** The intent facts that a command reads (K8 `CommandPorts.intents`). The caller holds the scope lock. */
export async function commandIntentFacts(client: PoolClient, scope: string, turns: Turns): Promise<Pick<SyncFacts, 'intent'>> {
  const keys = storedTurnKeys(turns, Object.keys(turns));
  const { facts } = await loadIntentFacts(client, scope, [...keys.values()]);
  return { intent: id => facts.get(keys.get(id) ?? storedKey(id)) };
}
/**
 * The sync rule facts of these Turns, read in the sync transaction. `started` is the reconciliation's attempt fact
 * (D2d). `retired` reads the intent tombstones of compaction (S8) and the Turn tombstones of retention (D2g).
 * `deviceRefusal` (#956) reads the binding of each Bot's current device once, so the K8 step holds a Turn whose device a
 * freeze would refuse, and the rest of the scope syncs. The freeze still checks the binding as the last guard.
 * `dreamHold` (#2334) is K8 `dreamHolds` of the scope's routine slice, where a tried row is inflight.
 */
export async function syncFacts(client: PoolClient, scope: string, state: CollaborationState,
  dreamHolds: ReadonlyMap<string, number>): Promise<SyncFacts & {
    terminal(turnId: string): DeviceTerminal['envelope'] | undefined;
    retryResume(turn: Turn): boolean;
  }> {
  const turnIds = Object.keys(state.turns), keys = storedTurnKeys(state.turns, turnIds), bots = state.team.bots;
  const { facts, started, startedAt, usages, failures, memoryWarnings, prepErrors, terminals, sessionModes } =
    await loadIntentFacts(client, scope, [...keys.values()]);
  // Retention retires Turn ids (#793 D2g). Compaction retires live intent keys (#793 S8).
  const scopeKey = storedKey(scope);
  const retired = await retiredTurns(client, scopeKey, turnIds);
  const compacted = await retiredIntents(client, scopeKey, turnIds.map(id => liveIntentKey(state.turns, id)));
  const devices = await deviceRefusals(client, scopeKey, [...new Set(Object.values(bots).map(bot => bot.execution.deviceId))]);
  const key = (id: string) => keys.get(id) ?? storedKey(id);
  return { intent: id => facts.get(key(id)), executionStarted: id => started.has(key(id)),
    declineCode: id => {
      const terminal = terminals.get(key(id));
      return terminal?.type === 'task.decline' ? terminal.payload.code : undefined;
    },
    executionStartedAt: id => startedAt.get(key(id)),
    executionUsages: id => usages.get(key(id)) ?? [],
    failure: id => failures.get(key(id)),
    memoryWarning: id => memoryWarnings.get(key(id)),
    preparationError: id => prepErrors.get(key(id)),
    retired: id => compacted.has(liveIntentKey(state.turns, id)) ? 'result_retired' : retired.has(id) ? 'turn_retired' : undefined,
    deviceRefusal: botId => Object.hasOwn(bots, botId) ? devices.get(bots[botId]!.execution.deviceId) : undefined,
    dreamHold: botId => dreamHolds.get(botId),
    terminal: id => terminals.get(key(id)),
    retryResume: turn => {
      const stored = key(turn.id);
      return retryDeclinedResume(state, turn, facts.get(stored)?.conclusion, sessionModes.get(stored), terminals.get(stored));
    } };
}

/**
 * K4 `cancel` of the open intent of Turn `turnId`, then the K4 drain's `queuedExpiry` for a row that no submit tried: the
 * claim runs under the same scope lock, so that row has no SDK call. A tried row keeps its cancel reason and waits for the
 * reconciliation to check its attempt. Returns true when the row concluded. The caller holds the scope lock.
 */
export async function cancelIntent(client: PoolClient, scope: string, turnId: string, now: number): Promise<boolean> {
  const [scopeKey, key] = [storedKey(scope), storedKey(turnId)];
  const found = await client.query<{ tries: number; wait_until: string; retry_until: string | null }>(`UPDATE intent SET cancel_reason = 'cancelled'
    WHERE scope = $1 AND key = $2 AND conclusion IS NULL RETURNING tries, wait_until::text, retry_until::text`, [scopeKey, key]);
  const row = found.rows[0];
  if (!row || row.tries > 0) return false;
  const conclusion = queuedExpiry({ cancelReason: 'cancelled', waitUntil: Number(row.wait_until),
    ...(row.retry_until === null ? {} : { retryUntil: Number(row.retry_until) }) }, now);
  await client.query('UPDATE intent SET conclusion = $3 WHERE scope = $1 AND key = $2', [scopeKey, key, conclusion]);
  return true;
}

/**
 * The intent conclusions that the K8 delivery rules read (#793 D2b-out-2), keyed by K4 `hash(turnId)`.
 * The caller holds the scope lock.
 */
export async function intentConclusions(client: PoolClient, scope: string): Promise<IntentConclusions> {
  const rows = await client.query<{ key: string; conclusion: Conclusion | null }>('SELECT key, conclusion FROM intent WHERE scope = $1', [storedKey(scope)]);
  return { intents: Object.fromEntries(rows.rows.map(row => [hash(idOf(row.key)), row.conclusion === null ? {} : { conclusion: row.conclusion }])) };
}

/**
 * K8 `deliverCancels` (host.ts): the K4 cancel of the frozen target of each committed delegation cancel fact, then
 * `delivered`. L marks a fact delivered whatever K4 finds, and so does H. The caller holds the scope lock and writes
 * `state` in the same transaction. Returns true when it delivered a fact.
 */
export async function deliverCancels(client: PoolClient, scope: string, state: CollaborationState, now: number): Promise<boolean> {
  let delivered = false;
  for (const d of Object.values(state.delegations)) {
    if (!d.cancel || d.cancel.delivered) continue;
    await cancelIntent(client, scope, liveIntentKey(state.turns, d.cancel.targetTurnId), now);
    d.cancel.delivered = true;
    delivered = true;
  }
  return delivered;
}

/**
 * The K4 facts that K8 `settleDelegations` (#793 D2f-5) and `observeDevices` (#793 S11) read, from the intent rows of these
 * Turns: a Turn started when any generation of its intent did, the current
 * row or an earlier one that an import moved (`intent_execution`, #975). A generation started when the reconciliation saw a
 * claim (`started`) or it has a terminal that is not a decline. The caller holds the scope lock.
 */
export async function settleFacts(client: PoolClient, scope: string, turns: Turns, turnIds: readonly string[]): Promise<SettleFacts> {
  const keys = storedTurnKeys(turns, turnIds), key = (id: string) => keys.get(id) ?? storedKey(id);
  const { facts, started, terminals, offered, earlierStarted } = await loadIntentFacts(client, scope, [...keys.values()]);
  return {
    intent: id => facts.get(key(id)),
    started: id => {
      const stored = key(id), terminal = terminals.get(stored);
      return started.has(stored) || terminal !== undefined && terminal.type !== 'task.decline' || earlierStarted.has(stored);
    },
    declineCode: id => {
      const terminal = terminals.get(key(id));
      return terminal?.type === 'task.decline' ? terminal.payload.code : undefined;
    },
    offeredTo: id => offered.get(key(id)),
  };
}
type SettleFacts = Parameters<typeof settleDelegations>[1];

/**
 * Writes the intent side of one sync step (K8 commit.ts). A routine step and a routine Turn's `ended`
 * step run the K4 rules on `slice`, which the caller writes back after the last step. The caller holds the scope lock.
 * Returns true when the step changed an intent fact or an occurrence, so the sync runs its Turns again.
 */
export async function writeSyncStep(client: PoolClient, scope: string, state: CollaborationState, turn: Turn, step: SyncStep<ExecutionTemplate>, slice: RoutineSlice,
  now: number): Promise<boolean> {
  if (step.kind === 'freeze') {
    await freezeIntent(client, scope, step.input);
    clearFreshReaderSession(state, turn, step.input.execution);
    if (step.input.source === 'user') await prioritiseUser(client, scope, state, step.input.key);
    return true;
  }
  if (step.kind === 'routine') {
    // K4 times the intent from the occurrence record. The row takes the step's execution and those times, not the K4
    // retry policy, because H never retries (#793 D2d option A). The freeze checks the device binding (#793 D2e).
    const intent = promoteOccurrence(slice.state, scope, routineOccurrence(turn), step.execution);
    await freezeIntent(client, scope, { key: turn.id, source: 'routine', waitUntil: intent.waitUntil, execution: step.execution },
      { ...(intent.retryUntil === undefined ? {} : { retryUntil: intent.retryUntil }), ...(intent.conclusion ? { conclusion: intent.conclusion } : {}) });
    clearFreshReaderSession(state, turn, step.execution);
    return true;
  }
  // A concluded occurrence can make a staged version due (K8 commit.ts:54).
  if (step.kind === 'ended') return turn.source === 'routine' && concludeRoutineTurn(slice.state, turn);
  // An untried row concludes now, and L drains again for it.
  if (step.kind === 'cancel') return cancelIntent(client, scope, turnIntentKey(turn), now);
  return false;
}

/** Runs L's priority rule in the enqueue transaction; submitted intents keep their order and frozen identity. */
async function prioritiseUser(client: PoolClient, scope: string, state: CollaborationState, key: string): Promise<void> {
  const scopeKey = storedKey(scope);
  const found = await client.query<{ key: string; agent: string; ordinal: string; tries: number; top: string }>(
    `SELECT key, agent, ordinal::text, tries, (SELECT max(ordinal) FROM intent WHERE scope = $1)::text AS top
      FROM intent WHERE scope = $1 AND conclusion IS NULL
      AND agent = (SELECT agent FROM intent WHERE scope = $1 AND key = $2)`, [scopeKey, storedKey(key)]);
  const rows = found.rows.map(row => ({ id: hash(idOf(row.key)), agent: row.agent, sequence: Number(row.ordinal),
    phase: row.tries === 0 ? 'queued' : 'inflight', attempts: row.tries }));
  const autonomous = autonomousIntentIds(Object.values(state.turns), dreamIntentIds(state));
  const plan = userFirst(rows, hash(key), autonomous, Number(found.rows[0]!.top));
  if (!plan) return;
  const keys = new Map(found.rows.map(row => [hash(idOf(row.key)), row.key]));
  for (const { id, sequence } of plan.assignments) {
    await client.query('UPDATE intent SET ordinal = $3 WHERE scope = $1 AND key = $2', [scopeKey, keys.get(id), sequence]);
  }
}

export interface SubmitterOptions {
  /** The SDK calls of the tenant that owns `scope`. */
  port: (scope: string) => FrozenSubmitPort;
  now?: () => number;
  /** How long a try holds a row. Keep each SDK call shorter than this. */
  leaseMs?: number;
  /** The wait after a failed try. */
  backoffMs?: number;
  /** The most rows that one pass takes. */
  batch?: number;
  /**
   * The concurrent task limit of each device (#1229 item 1, ADR-057 D3), as L's `deviceConcurrency`. Default 16. The submitter
   * leaves one slot free for main-thread work; submitted work is never cancelled to make room.
   */
  deviceConcurrency?: number;
  /**
   * Called once for each scope where this pass concluded an intent with no SDK call (the queued expiry, or a sealed row
   * with no sealed lane), in the order of its first one, at the end of the pass. The Host syncs those scopes, so the Turn
   * of that intent settles, as for the reconciler's `changed`. A throw from the callback propagates.
   */
  changed?: (scope: string) => void;
}
type Claim = { scopeKey: string; key: string; tries: number; input: FrozenExecutionInput; waitUntil: number; modeRevision: number };
/** A row whose try threw outside the SDK call, for example on an unknown store version. The pass went on. */
export interface SubmitFailure { scope: string; turnId: string; error: unknown }
export interface SubmitPass { tried: number; failed: SubmitFailure[] }

/** Whether an intent row belongs to a Bot's `main` thread, matching K8 `isMainThread` / `dispatchRow` (ADR-057 D3). */
function isMainIntent(row: { bot_id: string | null; thread_id: string | null; thread_origin: string | null }): boolean {
  return row.thread_id !== null && (row.thread_origin === 'main' || (row.bot_id !== null && row.thread_id === mainThreadId(row.bot_id)));
}
/**
 * K8 `admitDeviceSlot` (#1229 item 1, ADR-057 D3) for the row `key` over the open intents of its device in the scope.
 * A row holds a slot, as in L, once it is tried and has delivery or attempt evidence. Returns false for a row that is not open.
 */
async function admitsDeviceSlot(client: PoolClient, scopeKey: string, key: string, limit: number): Promise<boolean> {
  const found = await client.query<{ key: string; agent: string; ordinal: string; tries: number; device: string; occupies: boolean;
    bot_id: string | null; thread_id: string | null; thread_origin: string | null }>(
    `SELECT i.key, i.agent, i.ordinal::text, i.tries, i.input->>'deviceId' AS device,
      i.tries > 0 AND (i.submission = 'delivered' OR i.attempt IS NOT NULL OR i.started) AS occupies,
      t.body->>'botId' AS bot_id, t.body->>'threadId' AS thread_id, th.body->>'origin' AS thread_origin
      FROM intent i
      LEFT JOIN entity t ON t.scope = i.scope AND t.kind = 'turn' AND t.key = i.key
      LEFT JOIN entity th ON th.scope = i.scope AND th.kind = 'thread' AND t.body->>'threadId' IS NOT NULL
        AND th.key = (t.body->'threadId')::text
      WHERE i.scope = $1 AND i.conclusion IS NULL
        AND i.input->>'deviceId' = (SELECT input->>'deviceId' FROM intent WHERE scope = $1 AND key = $2)`, [scopeKey, key]);
  const rows: DispatchIntent[] = found.rows.map(row => ({ id: row.key, agent: row.agent, sequence: Number(row.ordinal),
    phase: row.tries === 0 ? 'queued' : 'inflight', attempts: row.tries, main: isMainIntent(row), deviceId: row.device, occupies: row.occupies }));
  const intent = rows.find(row => row.id === key);
  return intent !== undefined && admitDeviceSlot(intent, rows, limit);
}

/**
 * Submits frozen intents (#793 D2b-1). It uses the K4 rules: the FIFO head, the queued expiry and `submitFrozen`.
 * Each try raises `tries` under the scope lock before any SDK call. A late write is fenced by that value, and a
 * delivered row never changes back. A tried row past `wait_until` is never submitted again: it gets
 * `cancel_reason = 'expired'` and no conclusion, because an attempt can still exist (D2d checks it).
 */
export class HostedSubmitter {
  private readonly now: () => number;
  private readonly deviceConcurrency: number;
  constructor(private readonly pool: Pool, readonly schema: string, private readonly options: SubmitterOptions) {
    this.now = options.now ?? Date.now;
    this.deviceConcurrency = options.deviceConcurrency ?? DEVICE_CONCURRENCY;
    if (!Number.isSafeInteger(this.deviceConcurrency) || this.deviceConcurrency < 1) throw new Error('Invalid device concurrency');
  }

  /**
   * One pass over the due FIFO heads. A follower is never due, so it cannot fill the batch ahead of a head. A row
   * whose try throws is backed off when its scope can be locked, and the pass goes on with the next row.
   */
  async run(): Promise<SubmitPass> {
    const due = await this.due();
    const pass: SubmitPass = { tried: 0, failed: [] }, changed = new Set<string>();
    for (const row of due) {
      try { if (await this.try(row.scope, row.key, changed)) pass.tried++; }
      catch (error) {
        pass.failed.push({ scope: JSON.parse(row.scope) as string, turnId: JSON.parse(row.key) as string, error });
        // The backoff can fail too, for example when the scope has an unknown store version. Then nothing is written.
        await this.backOff(row.scope, row.key, error).catch(() => undefined);
      }
    }
    for (const scope of changed) this.options.changed?.(scope);
    return pass;
  }

  /**
   * The due FIFO heads of one pass, at most `batch`. The NOT EXISTS head filter must match K4 fifoHeads, which the claim
   * checks again under the scope lock. A scope of a store version this code does not support is left out before the
   * limit: its rows cannot be claimed or written, so they must not fill a pass ahead of the healthy scopes. So is an
   * exported scope, and one with an uncommitted import (#975). A head that its device has no slot for (#1229) keeps its
   * `next_at`, as L does not delay it, so the scan reads on in pages past it and the held heads cannot fill the batch. A held head whose
   * queued expiry is reached is still picked, so the claim concludes it.
   */
  private due(): Promise<Array<{ scope: string; key: string }>> {
    const batch = this.options.batch ?? 100, now = this.now();
    return inSchema(this.pool, this.schema, async client => {
      const picked: Array<{ scope: string; key: string }> = [];
      // An untried row holds no slot, so its answer depends only on its scope, device and main-thread reservation while the scan reads.
      const answers = new Map<string, boolean>();
      const admits = async (row: { scope: string; key: string; tries: number; device: string; bot_id: string | null; thread_id: string | null; thread_origin: string | null }) => {
        if (row.tries > 0) return admitsDeviceSlot(client, row.scope, row.key, this.deviceConcurrency);
        const memo = JSON.stringify([row.scope, row.device, isMainIntent(row)]);
        if (!answers.has(memo)) answers.set(memo, await admitsDeviceSlot(client, row.scope, row.key, this.deviceConcurrency));
        return answers.get(memo)!;
      };
      let after: [string, string, string] | undefined;
      for (;;) {
        const page = await client.query<{ scope: string; key: string; next_at: string; ordinal: string; tries: number; wait_until: string;
          retry_until: string | null; device: string; bot_id: string | null; thread_id: string | null; thread_origin: string | null }>(
          `SELECT i.scope, i.key, i.next_at::text, i.ordinal::text, i.tries, i.wait_until::text, i.retry_until::text,
            i.input->>'deviceId' AS device, t.body->>'botId' AS bot_id, t.body->>'threadId' AS thread_id, th.body->>'origin' AS thread_origin
            FROM intent i JOIN scope s ON s.scope = i.scope
            LEFT JOIN entity t ON t.scope = i.scope AND t.kind = 'turn' AND t.key = i.key
            LEFT JOIN entity th ON th.scope = i.scope AND th.kind = 'thread' AND t.body->>'threadId' IS NOT NULL
              AND th.key = (t.body->'threadId')::text
            WHERE s.state_version = $3 AND s.switch_export IS NULL AND s.switch_import IS NULL AND i.conclusion IS NULL AND i.submission <> 'delivered' AND i.cancel_reason IS NULL
            AND i.next_at <= $1 AND (
              (i.input->'payload'->>'homeAccess') = 'memory-reader'
              OR NOT EXISTS (SELECT 1 FROM intent o WHERE o.scope = i.scope AND o.agent = i.agent
                AND o.conclusion IS NULL AND o.ordinal < i.ordinal
                AND (o.input->'payload'->>'homeAccess') IS DISTINCT FROM 'memory-reader')
            )
            ${after ? 'AND (i.next_at, i.scope, i.ordinal) > ($4::bigint, $5::text, $6::bigint)' : ''}
            ORDER BY i.next_at, i.scope, i.ordinal LIMIT $2`, [now, batch, STORE_VERSION, ...(after ?? [])]);
        for (const row of page.rows) {
          // The claim settles a queued expiry before the slot check, as K4 does whatever the admission says.
          const expires = row.tries === 0 && queuedExpiry({ waitUntil: Number(row.wait_until),
            ...(row.retry_until === null ? {} : { retryUntil: Number(row.retry_until) }) }, now) !== undefined;
          if (!expires && !await admits(row)) continue;
          picked.push({ scope: row.scope, key: row.key });
          if (picked.length === batch) return picked;
        }
        const last = page.rows.at(-1);
        if (page.rows.length < batch || !last) return picked;
        after = [last.next_at, last.scope, last.ordinal];
      }
    }, true);
  }

  /** Saves the error of a failed try and delays the row. It does not touch a row that another try holds. */
  private backOff(scopeKey: string, key: string, error: unknown): Promise<void> {
    return inSchema(this.pool, this.schema, async client => {
      await lockScope(client, scopeKey);
      const now = this.now();
      await client.query(`UPDATE intent SET last_error = $3, next_at = $5 WHERE scope = $1 AND key = $2 AND conclusion IS NULL
        AND submission <> 'delivered' AND cancel_reason IS NULL AND next_at <= $4`,
      [scopeKey, key, error instanceof Error ? error.message : String(error), now, now + (this.options.backoffMs ?? 30_000)]);
    });
  }

  private async try(scopeKey: string, key: string, changed: Set<string>): Promise<boolean> {
    const claim = await this.claim(scopeKey, key), scope = JSON.parse(scopeKey) as string;
    if (claim === 'skipped') return false;
    if (claim === 'concluded') {
      changed.add(scope);
      return true;
    }
    let outcome: 'delivered' | 'stopped' | { error: unknown };
    try { outcome = await submitFrozen(this.options.port(scope), claim.input, () => this.mayStillSubmit(claim)); }
    catch (error) { outcome = { error }; }
    await this.settleTry(claim, outcome);
    return true;
  }

  /**
   * The K4 check right before the SDK call: the wait is open, and the row has no conclusion and no cancel reason.
   * It reads outside the scope lock, so a sync cancel after this read can still reach the SDK. D2d's attempt check
   * is the guard for that case.
   */
  private async mayStillSubmit(claim: Claim): Promise<boolean> {
    const open = await inSchema(this.pool, this.schema, async client => {
      const found = await client.query<{ open: boolean }>(
        'SELECT conclusion IS NULL AND cancel_reason IS NULL AS open FROM intent WHERE scope = $1 AND key = $2', [claim.scopeKey, claim.key]);
      if (found.rows[0]?.open !== true) return false;
      // The device binding must still be the one that the claim saw (#793 D2e). A change throws, so the try backs off
      // with the error; a stop would record an expiry.
      if (await activeBinding(client, claim.scopeKey, claim.input.deviceId) !== claim.modeRevision) {
        throw new DeviceBindingError(claim.input.deviceId, 'revision');
      }
      return true;
    }, true);
    // The clock is read after the round trip, so a read that crosses the deadline stops the submit.
    return open && this.now() < claim.waitUntil;
  }

  /** Step 1: under the scope lock, expire an untried row, fail an untried sealed row with no sealed lane, or take the lease and raise `tries`. */
  private claim(scopeKey: string, key: string): Promise<Claim | 'skipped' | 'concluded'> {
    return inSchema(this.pool, this.schema, async client => {
      await lockScope(client, scopeKey);
      const now = this.now();
      const found = await client.query<{ agent: string; ordinal: string; tries: number; wait_until: string; retry_until: string | null; input: FrozenExecutionInput }>(
        `SELECT agent, ordinal::text, tries, wait_until::text, retry_until::text, input FROM intent WHERE scope = $1 AND key = $2
          AND conclusion IS NULL AND submission <> 'delivered' AND cancel_reason IS NULL AND next_at <= $3 FOR UPDATE`, [scopeKey, key, now]);
      const row = found.rows[0];
      if (!row) return 'skipped';
      // The K4 head (ADR-057 D3): the lowest open writer sequence of the agent, plus every open memory-reader.
      const open = await client.query<{ key: string; ordinal: string; home_access: string | null }>(
        `SELECT key, ordinal::text, input->'payload'->>'homeAccess' AS home_access FROM intent
          WHERE scope = $1 AND agent = $2 AND conclusion IS NULL`, [scopeKey, row.agent]);
      const heads = fifoHeads(open.rows.map(other => ({
        key: other.key, agent: row.agent, sequence: Number(other.ordinal),
        execution: { payload: other.home_access === 'memory-reader' ? { homeAccess: 'memory-reader' as const } : {} },
      })));
      if (!heads.some(head => head.key === key)) return 'skipped';
      const waitUntil = Number(row.wait_until);
      // K4 `begin`: an untried row stops at `wait_until`, or at `retry_until` when a newer routine slot ends its retries.
      // A tried row keeps its submit to `wait_until`, as K4 `submit` does not read `retryUntil`.
      if (row.tries === 0) {
        const conclusion = queuedExpiry({ waitUntil, ...(row.retry_until === null ? {} : { retryUntil: Number(row.retry_until) }) }, now);
        if (conclusion) {
          await client.query('UPDATE intent SET conclusion = $3 WHERE scope = $1 AND key = $2', [scopeKey, key, conclusion]);
          await switchDueVersions(client, scopeKey, now);
          return 'concluded';
        }
      }
      // K4 `begin`: a row that its device has no slot for keeps its phase and waits; it is not backed off.
      if (!await admitsDeviceSlot(client, scopeKey, key, this.deviceConcurrency)) return 'skipped';
      if (row.tries === 0) {
        // K4 `begin`: a sealed row that was never tried fails before any SDK call when the port has no sealed lane, so it
        // does not hold its agent's queue until `wait_until`. A tried row may have reached the SDK, so it keeps its resubmit.
        if (isSealed(row.input) && !this.options.port(JSON.parse(scopeKey) as string).submitSealed) {
          // K4 `begin` records the error's code as `preparationError` (#975 D6-2); `last_error` is the submit diagnostic.
          await client.query('UPDATE intent SET conclusion = $3, preparation_error = $4 WHERE scope = $1 AND key = $2',
            [scopeKey, key, 'failed', new SealedDispatchUnavailableError().code]);
          await switchDueVersions(client, scopeKey, now);
          return 'concluded';
        }
      }
      // The try can create execution, so the device must have an active H binding (#793 D2e). A throw backs the row off.
      const modeRevision = await activeBinding(client, scopeKey, row.input.deviceId);
      const raised = await client.query<{ tries: number }>(`UPDATE intent SET submission = 'uncertain', tries = tries + 1, next_at = $3
        WHERE scope = $1 AND key = $2 RETURNING tries`, [scopeKey, key, now + (this.options.leaseMs ?? 60_000)]);
      return { scopeKey, key, tries: raised.rows[0]!.tries, input: row.input, waitUntil, modeRevision };
    });
  }

  /** Step 3: the late write of one try, fenced by its `tries` value. */
  private async settleTry(claim: Claim, outcome: 'delivered' | 'stopped' | { error: unknown }): Promise<void> {
    await inSchema(this.pool, this.schema, async client => {
      await lockScope(client, claim.scopeKey);
      const fence = `WHERE scope = $1 AND key = $2 AND tries = $3 AND submission <> 'delivered'`;
      const values = [claim.scopeKey, claim.key, claim.tries];
      if (outcome === 'delivered') await client.query(`UPDATE intent SET submission = 'delivered', last_error = NULL ${fence}`, values);
      // A sync cancel during the try keeps its reason.
      else if (outcome === 'stopped') await client.query(`UPDATE intent SET cancel_reason = 'expired' ${fence} AND cancel_reason IS NULL`, values);
      else {
        const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
        await client.query(`UPDATE intent SET last_error = $4, next_at = $5 ${fence}`,
          [...values, message, this.now() + (this.options.backoffMs ?? 30_000)]);
      }
    });
  }
}
