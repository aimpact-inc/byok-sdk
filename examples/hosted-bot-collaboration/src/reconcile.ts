import type { Pool, PoolClient } from 'pg';
import type { DeviceTerminal, TaskAttempt } from '@byok-sdk/cloud';
import { canonical, FrozenOfferMismatchError, occurrenceOfIntentKey, sameFrozenOffer, type Conclusion, type FrozenExecutionInput, type FrozenSubmitPort,
  type Json } from '@byok-sdk/server/execution-core';
import { botOutcomePorts, type CollaborationState, IntentOutcomeError, type OutboxIntent, outcomeFailure, revisionOf, routeTerminal,
  runHostIntentHandler, turnForIntent } from '@byok-sdk/bot-collaboration/host-kit';
import { isMainThread } from '@byok-sdk/bot-collaboration/rules';
import { STORE_VERSION } from './ddl';
import { cancelIntent, liveIntentKey, submittedIntents } from './intents';
import { commitStored } from './retention';
import { storedKey } from './layout';
import { hostedRoutineCommands, loadSlice, switchDueVersions, writeSlice } from './routines';
import { inSchema, lockScope } from './transaction';
import type { Decision, HostedCollaborationStore, Publish, StorePorts } from './store';

/** What a Host intent handler gets in the terminal transaction (#955). `publish` writes a projection row in the same commit. */
export interface HostedIntentTransaction {
  readonly intent: { readonly key: string; readonly taskId: string };
  readonly terminal: DeviceTerminal;
  publish: Publish;
}
/**
 * Handles the `task.complete` result document of a Host intent (#955). Synchronous: a throw or
 * a thenable leaves the intent open as `handler_failed`.
 */
export type HostedIntentHandler = (document: unknown, transaction: HostedIntentTransaction) => void;

/** The SDK calls of one tenant that the reconciliation uses. */
export interface HostedTaskPort extends Pick<FrozenSubmitPort, 'offer'> {
  attempt(taskId: string): Promise<TaskAttempt | undefined>;
  deviceTerminal(taskId: string): Promise<DeviceTerminal | undefined>;
  /** `ifUnclaimed`: cancel only a task that no device has claimed, in one step against the claim. */
  cancel(taskId: string, reason: string, options?: { readonly ifUnclaimed?: true }): Promise<unknown>;
}
/** The device terminal of a task and the attempt read after it. */
export interface TaskEvidence { terminal: DeviceTerminal; attempt: TaskAttempt }

export interface ReconcilerOptions {
  /** The SDK calls of the tenant that owns `scope`. */
  port: (scope: string) => HostedTaskPort;
  /** The Host clock. The terminal transaction reads it too; the store builds its command ports (#793 S9). */
  now?: () => number;
  /** The wait before the next readback of a row that has no terminal yet. */
  pollMs?: number;
  /** The most rows that one pass takes. */
  batch?: number;
  /**
   * Called once for each scope where this pass committed a conclusion or a first claim (`started`), in the order of its first
   * one, at the end of the pass before it returns (#793 D2f-5). The Host syncs those scopes, so the steps that follow, such as
   * a freeze or thread report flush, run at once. Work that threw or
   * rolled back reports nothing. A throw from the callback propagates. The probe of `failStuckIntent` (#955) reports its
   * scope the same way, also when the call then refuses.
   */
  changed?: (scope: string) => void;
  /**
   * K4 `yieldUnclaimed` (#2334), as K8 `dreamYield`: asked with the scope's committed K8 state, read on its own, for a
   * delivered routine row with no terminal, no cancel reason and no observed claim. A reason cancels the task only if no
   * device has claimed it. The row gets no cancel reason, so a claim is never interrupted. Absent: nothing yields.
   */
  yieldUnclaimed?: (state: CollaborationState, intentKey: string) => string | undefined;
}
/** A row whose reconciliation threw. The pass went on with the next row. */
export interface ReconcileFailure { scope: string; turnId: string; error: unknown }
export interface ReconcilePass { concluded: number; failed: ReconcileFailure[] }
type Row = { input: FrozenExecutionInput; waitUntil: number; cancelReason: 'expired' | 'cancelled' | null; concluded: boolean; started: boolean;
  delivered: boolean; routine: boolean };

/**
 * Reads the SDK result of each tried intent and concludes it (#793 D2d), with the K4 rules of `reconcile` and `finish`.
 * Each SDK call runs outside the scope lock. Each write takes the lock and is fenced on `conclusion IS NULL`, so a
 * second reconciler or a replayed terminal changes nothing. H never retries a task: it keeps generation 0, because no
 * K8 wait window is longer than the first K4 retry delay (#793 D2d option A).
 */
export class HostedReconciler {
  private readonly now: () => number;
  constructor(private readonly pool: Pool, readonly schema: string, private readonly store: HostedCollaborationStore,
    private readonly options: ReconcilerOptions) {
    this.now = options.now ?? Date.now;
  }

  /** One pass over the due rows. A row that throws gets its next readback later, and the pass goes on. */
  async run(): Promise<ReconcilePass> {
    // A scope of a store version this code does not support, or an exported one or one with an uncommitted import, is left out before the
    // limit, as in the submit scan.
    const due = await inSchema(this.pool, this.schema, client => client.query<{ scope: string; key: string }>(
      `SELECT i.scope, i.key FROM intent i JOIN scope s ON s.scope = i.scope
        WHERE s.state_version = $3 AND s.switch_export IS NULL AND s.switch_import IS NULL AND i.conclusion IS NULL AND i.submission <> 'reserved' AND i.reconcile_at <= $1
        ORDER BY i.reconcile_at, i.scope, i.key LIMIT $2`, [this.now(), this.options.batch ?? 100, STORE_VERSION]), true);
    const pass: ReconcilePass = { concluded: 0, failed: [] }, changed = new Set<string>();
    for (const row of due.rows) {
      try {
        if (await this.reconcile(row.scope, row.key, () => changed.add(JSON.parse(row.scope) as string))) {
          pass.concluded++;
          changed.add(JSON.parse(row.scope) as string);
        }
      }
      catch (error) {
        const scope = JSON.parse(row.scope) as string;
        pass.failed.push({ scope, turnId: JSON.parse(row.key) as string, error });
        // A refused terminal rolled back, so its reason commits on its own: one audit line for each new reason (#955).
        if (error instanceof IntentOutcomeError) await this.store.refuseTerminal(scope, error, this.now).catch(() => undefined);
        await this.later(row.scope, row.key).catch(() => undefined);
      }
    }
    for (const scope of changed) this.options.changed?.(scope);
    return pass;
  }

  /**
   * Owner settle (#955): settles as `failed` the open intent `key` of `scope` whose
   * terminal H refuses with `IntentOutcomeError`, so its FIFO moves on. A fresh reconciliation of that row decides that it is
   * stuck, so the call also works in a process that has not seen the refusal; a Host handler that failed runs once more in
   * it. Then one transaction under the scope lock settles the row with no terminal and writes the audit line. Refuses an
   * unknown key, a settled intent (also one that this reconciliation concluded), and an intent whose terminal H did not
   * refuse, such as a row that no submit tried yet or one still waiting for its device. Another error of the
   * reconciliation is thrown as it is. The caller syncs the scope afterwards, so a Bot Turn ends `failed`.
   */
  async failStuckIntent(scope: string, key: string): Promise<void> {
    const scopeKey = storedKey(scope), stored = storedKey(key);
    const found = await inSchema(this.pool, this.schema, client => client.query<{ concluded: boolean; tried: boolean }>(
      `SELECT conclusion IS NOT NULL AS concluded, submission <> 'reserved' AS tried FROM intent WHERE scope = $1 AND key = $2`,
      [scopeKey, stored]), true);
    const row = found.rows[0];
    if (!row) throw new Error(`Unknown intent: ${key}`);
    if (row.concluded) throw new Error(`Intent already settled: ${key}`);
    let refused: IntentOutcomeError | undefined, concluded = false, claimed = false;
    if (row.tried) {
      try { concluded = await this.reconcile(scopeKey, stored, () => { claimed = true; }); } catch (error) {
        if (!(error instanceof IntentOutcomeError) || error.key !== key) throw error;
        refused = error;
      }
      // The probe committed a conclusion or a first claim, as a pass does, so the Host syncs the scope before the refusal.
      if (concluded || claimed) this.options.changed?.(scope);
      if (concluded) throw new Error(`Intent already settled: ${key}`);
    }
    if (!refused) throw new Error(`Intent is not stuck: ${key} has no refused terminal`);
    await this.store.failIntent(scope, refused, this.now);
  }

  /** K4 `reconcile` for one tried row. Returns true when the row concluded. */
  private async reconcile(scopeKey: string, key: string, started: () => void): Promise<boolean> {
    const row = await this.read(scopeKey, key);
    if (!row || row.concluded) return false;
    const port = this.options.port(JSON.parse(scopeKey) as string), task = row.input.taskId;
    // Verify the immutable input before accepting any later evidence.
    const offer = await port.offer(task);
    if (offer && !sameFrozenOffer(offer, row.input)) throw new FrozenOfferMismatchError();
    let terminal = await port.deviceTerminal(task);
    let cancelReason = row.cancelReason;
    // Only an earlier observed claim removes the waiting deadline.
    if (!terminal && !cancelReason && !row.started && this.now() >= row.waitUntil) {
      const stored = await this.expire(scopeKey, key);
      if (stored === 'concluded') return false;
      cancelReason = stored;
    }
    // Only an open dream can yield, so a row reads the whole scope state only when `dream_state` names its occurrence (#2338).
    const { yieldUnclaimed } = this.options;
    if (yieldUnclaimed && !terminal && !cancelReason && !row.started && row.delivered && row.routine && await this.openDream(scopeKey, key)) {
      const reason = yieldUnclaimed(await this.store.read(JSON.parse(scopeKey) as string), JSON.parse(key) as string);
      if (reason !== undefined) await port.cancel(task, reason, { ifUnclaimed: true });
    }
    // Read before the attempt: a submit lease that ended by then held no try that could still create an attempt.
    const attemptReadAt = this.now();
    let attempt = verified(row.input, await port.attempt(task));
    if (cancelReason && !terminal) {
      // No attempt: conclude, but only when no submit try held the row at the read. K4 serializes this with every submit;
      // H uses the lease.
      if (!attempt) return this.conclude(scopeKey, key, cancelReason, undefined, attemptReadAt);
      await port.cancel(task, cancelReason);
      attempt = verified(row.input, await port.attempt(task));
      if (!attempt) throw new Error('Attempt disappeared after cancellation');
      terminal = await port.deviceTerminal(task);
    }
    if (attempt && await this.record(scopeKey, key, attempt)) started();
    // An attempt that cloud settled itself (device revoked or superseded, task abandoned) carries its `terminalCause` and gets
    // no device terminal, claimed or not (#2335). No device can report it any more, so it settles like an unclaimed cancel.
    // A device's own task.cancelled also sets `terminalCause`. Cloud stores its receipt before the attempt status, so read the
    // terminal again once the attempt reads cancelled: one that landed between the two reads is finished, not settled past.
    if (attempt?.status === 'cancelled' && !terminal) terminal = await port.deviceTerminal(task);
    if (attempt?.status === 'cancelled' && !terminal && (attempt.terminalCause !== undefined || (!attempt.claimedExecutor && !attempt.ownerDeviceId))) {
      return this.conclude(scopeKey, key, cancelReason === 'expired' ? 'expired' : 'cancelled', attempt);
    }
    if (terminal) {
      if (terminal.envelope.task_id !== task) throw new Error('Terminal identity conflict');
      // Read the cancellation again after the terminal. A late success must not apply an outcome.
      attempt = verified(row.input, await port.attempt(task));
      if (!attempt) throw new Error('Device terminal has no attempt');
      return (await this.store.finish(JSON.parse(scopeKey) as string, JSON.parse(key) as string, { terminal, attempt }, this.now)) !== undefined;
    }
    await this.later(scopeKey, key);
    return false;
  }

  /** Whether the K8 dream table of the scope has the routine row's occurrence open. */
  private async openDream(scopeKey: string, key: string): Promise<boolean> {
    const occurrence = occurrenceOfIntentKey(JSON.parse(key) as string);
    if (occurrence === undefined) return false;
    const found = await inSchema(this.pool, this.schema, client => client.query<{ open: boolean }>(
      `SELECT (body->'open'->$2) IS NOT NULL AS open FROM dream_state WHERE scope = $1`, [scopeKey, occurrence]), true);
    return found.rows[0]?.open === true;
  }

  private async read(scopeKey: string, key: string): Promise<Row | undefined> {
    const found = await inSchema(this.pool, this.schema, client => client.query<{ input: FrozenExecutionInput; wait_until: string;
      cancel_reason: Row['cancelReason']; concluded: boolean; started: boolean; delivered: boolean; routine: boolean }>(
      `SELECT input, wait_until::text, cancel_reason, conclusion IS NOT NULL AS concluded, started, submission = 'delivered' AS delivered,
        source = 'routine' AS routine FROM intent WHERE scope = $1 AND key = $2`,
      [scopeKey, key]), true);
    const row = found.rows[0];
    return row && { input: row.input, waitUntil: Number(row.wait_until), cancelReason: row.cancel_reason, concluded: row.concluded, started: row.started,
      delivered: row.delivered, routine: row.routine };
  }

  /**
   * Under the scope lock, sets `cancel_reason = 'expired'` on a row with no reason and no observed claim. Returns the stored
   * reason; `null` when another pass has seen the claim since this pass read the row, so the row keeps waiting; or
   * `concluded`.
   */
  private expire(scopeKey: string, key: string): Promise<'expired' | 'cancelled' | null | 'concluded'> {
    return this.locked(scopeKey, async client => {
      const found = await client.query<{ cancel_reason: 'expired' | 'cancelled' | null; concluded: boolean; started: boolean }>(
        'SELECT cancel_reason, conclusion IS NOT NULL AS concluded, started FROM intent WHERE scope = $1 AND key = $2 FOR UPDATE', [scopeKey, key]);
      const row = found.rows[0];
      if (!row || row.concluded) return 'concluded';
      if (row.cancel_reason || row.started) return row.cancel_reason;
      await client.query(`UPDATE intent SET cancel_reason = 'expired' WHERE scope = $1 AND key = $2`, [scopeKey, key]);
      return 'expired';
    });
  }

  /** Stores the attempt, and the first claim. Returns true when this write committed the first claim. */
  private record(scopeKey: string, key: string, attempt: TaskAttempt): Promise<boolean> {
    const claimed = !!(attempt.claimedExecutor || attempt.ownerDeviceId);
    return this.locked(scopeKey, async client => {
      const before = (await client.query<{ started: boolean }>('SELECT started FROM intent WHERE scope = $1 AND key = $2 AND conclusion IS NULL',
        [scopeKey, key])).rows[0];
      await client.query(`UPDATE intent SET attempt = $3::json, started = started OR $4 WHERE scope = $1 AND key = $2 AND conclusion IS NULL`,
        [scopeKey, key, JSON.stringify(attempt), claimed]);
      return !!before && !before.started && claimed;
    });
  }

  /**
   * Concludes a row with no device terminal. With `attemptReadAt`, the row's submit lease must have ended by the time that
   * the attempt was read as absent, because a try in flight then could still create an attempt. `attempt` is the one the
   * conclusion was decided on: it is written in the same UPDATE, so a stale `record` of another reconciler between this
   * reconciler's `record` and this conclusion cannot leave a stored attempt without the cancellation that K8 reads.
   */
  private conclude(scopeKey: string, key: string, conclusion: 'expired' | 'cancelled', attempt?: TaskAttempt,
    attemptReadAt?: number): Promise<boolean> {
    return this.locked(scopeKey, async (client, now) => {
      const done = await client.query(`UPDATE intent SET conclusion = $3, attempt = coalesce($5::json, attempt) WHERE scope = $1 AND key = $2
        AND conclusion IS NULL AND ($4::bigint IS NULL OR next_at <= $4)`,
      [scopeKey, key, conclusion, attemptReadAt ?? null, attempt === undefined ? null : JSON.stringify(attempt)]);
      if (done.rowCount) {
        await switchDueVersions(client, scopeKey, now);
        return true;
      }
      await this.delay(client, scopeKey, key, now);
      return false;
    });
  }

  private later(scopeKey: string, key: string): Promise<void> {
    return this.locked(scopeKey, (client, now) => this.delay(client, scopeKey, key, now));
  }
  private async delay(client: PoolClient, scopeKey: string, key: string, now: number): Promise<void> {
    await client.query('UPDATE intent SET reconcile_at = $3 WHERE scope = $1 AND key = $2 AND conclusion IS NULL',
      [scopeKey, key, now + (this.options.pollMs ?? 30_000)]);
  }
  /** Runs `work` under the scope lock. The clock is read after the lock is taken. */
  private locked<T>(scopeKey: string, work: (client: PoolClient, now: number) => Promise<T>): Promise<T> {
    return inSchema(this.pool, this.schema, async client => {
      await lockScope(client, scopeKey);
      return work(client, this.now());
    });
  }
}

function verified(input: FrozenExecutionInput, attempt: TaskAttempt | undefined): TaskAttempt | undefined {
  if (attempt && (attempt.taskId !== input.taskId || attempt.deviceId !== input.deviceId
    || canonical(attempt.agentRef) !== canonical(input.payload.agentRef))) throw new Error('Attempt identity conflict');
  return attempt;
}

/**
 * K4 `finish` in the store's terminal transaction, under the scope lock. A concluded row changes nothing. A completed
 * task commits the K8 `outcome` command under the command id `taskId`, as L does, so a replayed terminal gets the first
 * result from the command record. Returns the conclusion that this transaction wrote.
 * The store owns the routine ports: the outcome's routine actions run the K4 rules on the scope's routines before the
 * conclusion (#793 D2f). Then a staged version that is due switches.
 */
export async function decideFinish(client: PoolClient, scope: string, intentKey: string, state: CollaborationState,
  { terminal, attempt }: TaskEvidence, ports: StorePorts, channel: boolean,
  hostIntents: ReadonlyMap<string, HostedIntentHandler>, threadLink?: (threadId: string) => string): Promise<Decision<Conclusion | undefined>> {
  const scopeKey = storedKey(scope), key = storedKey(intentKey);
  const found = await client.query<{ task_id: string; handler: string | null; concluded: boolean; input: FrozenExecutionInput }>(
    'SELECT task_id, handler, input, conclusion IS NOT NULL AS concluded FROM intent WHERE scope = $1 AND key = $2', [scopeKey, key]);
  const row = found.rows[0];
  if (!row) throw new Error('Unknown intent');
  if (row.concluded) return { value: undefined, outbox: [] };
  const envelope = terminal.envelope;
  if (envelope.task_id !== row.task_id) throw new Error('Terminal identity conflict');
  let conclusion: Conclusion, outbox: OutboxIntent[] = [];
  const { manage, providerAvailable, rootBudget, ...given } = ports, now = given.now();
  const closeCancels: string[] = [];
  // The published values of this commit, so a conflict with a stored projection row is refused below as the outcome's own.
  // Each is a copy taken at the call, as the store stages it, so a later change to the caller's object cannot hide a conflict.
  const published = new Map<string, Json>();
  const base = { ...given, publish: (id: string, value: Json) => { given.publish(id, value); published.set(id, structuredClone(value)); } };
  if (attempt.cancellation || envelope.type === 'task.cancelled') conclusion = 'cancelled';
  else if (envelope.type === 'task.complete' && envelope.payload.sealed === undefined) {
    const document = envelope.payload.document;
    const turn = turnForIntent(state.turns, intentKey), turnId = turn?.id ?? intentKey;
    const route = routeTerminal(state, turnId, row.handler ?? undefined);
    if (route.kind === 'host_intent') {
      const handler = hostIntents.get(route.handler);
      runHostIntentHandler(turnId, route.handler, handler && (() => handler(document, { intent: { key: turnId, taskId: row.task_id }, terminal,
        publish: base.publish })));
      // Each value is a projection row of this commit.
      outbox = [...published.keys()].map(id => ({ kind: 'projection', id }));
      await refuseStoredConflicts(client, scopeKey, turnId, 'handler_failed', outbox, published);
    } else if (route.kind === 'bot_turn') {
      // commitStored reads the committed intents before this row concludes, as L reads its ledger before the terminal transaction writes.
      const slice = await loadSlice(client, scopeKey), head = revisionOf(state);
      const submitted = await submittedIntents(client, scope, state.turns, Object.keys(state.turns));
      let result;
      try {
        result = await commitStored(client, scope, state, { scope, commandId: row.task_id,
          command: { kind: 'outcome', turnId, taskId: row.task_id, document: document as Json } },
        { ...base, outcome: botOutcomePorts({ taskId: row.task_id, routines: hostedRoutineCommands(slice, now),
          manage: manage(row.task_id), submitted: id => submitted.has(id),
          onCloseCancel: ids => { closeCancels.push(...ids); },
          ...(providerAvailable ? { providerAvailable } : {}),
          ...(rootBudget ? { rootBudget } : {}) }) }, channel, threadLink);
      } catch (cause) {
        throw outcomeFailure(intentKey, cause);
      }
      await writeSlice(client, scopeKey, slice);
      outbox = result.revision === head + 1 ? result.outbox : [];
      await refuseStoredConflicts(client, scopeKey, intentKey, 'outcome_failed', outbox, published);
      // ADR-057 D4: record the executor thread's latest session ref for cross-Turn resume and session pinning.
      if (turn?.provider && turn.threadId !== undefined && !isMainThread(state, turn.botId, turn.threadId)) {
        const thread = state.threads[turn.threadId];
        const { executor, sessionRef } = envelope.payload;
        if (thread && thread.provider === turn.provider && sessionRef && executor?.id) {
          thread.session = { provider: turn.provider, runtimeId: executor.id,
            profileRevision: row.input.payload.agentRef.profileRevision, sessionRef };
        }
      }
    }
    conclusion = 'succeeded';
  } else {
    if (envelope.type === 'task.decline' && envelope.payload.code === 'agent_home_reader_busy') {
      state.audit.push(`Host reader capacity exceeded: ${turnForIntent(state.turns, intentKey)?.id ?? intentKey}`);
    }
    conclusion = envelope.type === 'task.decline' ? 'declined' : 'failed';
  }
  await client.query('UPDATE intent SET terminal = $3::json, attempt = $4::json, conclusion = $5 WHERE scope = $1 AND key = $2',
    [scopeKey, key, JSON.stringify(terminal), JSON.stringify(attempt), conclusion]);
  for (const id of closeCancels) await cancelIntent(client, scope, liveIntentKey(state.turns, id), now);
  await switchDueVersions(client, scopeKey, now);
  return { value: conclusion, outbox, now };
}

/**
 * The store writes the outbox after `decide` returns, so it would find a projection that conflicts with a stored row only
 * then, as a plain error. The terminal checks those rows first, so the conflict is a refused outcome that the reconciler
 * audits and the owner can fail.
 */
async function refuseStoredConflicts(client: PoolClient, scopeKey: string, key: string, code: IntentOutcomeError['code'],
  outbox: readonly OutboxIntent[], published: ReadonlyMap<string, Json>): Promise<void> {
  for (const intent of outbox) {
    const value = published.get(intent.id);
    if (intent.kind !== 'projection' || value === undefined) continue;
    const stored = (await client.query<{ kind: string; body: string | null }>('SELECT kind, body::text AS body FROM outbox WHERE scope = $1 AND key = $2',
      [scopeKey, storedKey(intent.id)])).rows[0];
    if (stored && (stored.kind !== 'projection' || canonical(JSON.parse(stored.body!) as Json) !== canonical(value))) {
      throw new IntentOutcomeError(key, code, 'Projection identity conflict');
    }
  }
}
