import { createHash } from 'node:crypto';
import {
  enqueue,
  hash,
  isOccurrenceIntentKey,
  project,
  settle,
  WakeDispatchError,
  type ApplicationRows,
  type Conclusion,
  type HostExecutionCore,
  type HostLedger,
  type HostRowTransaction,
  type Intent,
  type IntentInput,
  type Json,
  type LedgerState,
  type MessageTransaction,
  type OutcomeTransaction,
} from '@byok-sdk/server/execution-core';
import { inactive } from './rules/team.js';
import { turnForIntent } from './rules/turn.js';
import { intentFor, intentKeyFor, stateOf, type CollaborationState, type Thread } from './model.js';
import type { ThreadRuntimeFacts } from './rules/threads.js';
import { intentRows } from './intents.js';
import { settleRootBudget, type RootBudgetPolicy } from './rules/budget.js';
import { usageOfExecution } from './rules/terminal-facts.js';
import {
  hostIntentCancelAnswer,
  HostIntentError,
  turnCancelAnswer,
  type IntentCancelResult,
  type TurnCancelResult,
} from './rules/cancel.js';
import { commandBots, type Command, type CommandPorts } from './rules/commands.js';
import { recordAskUser, type OutcomePorts } from './rules/outcome.js';
import { hostMessageDisposition } from './rules/message.js';
import { CommitConflict, commitInLedger, type CommitResult } from './commit.js';
import {
  admitsDeviceSlotFromRows,
  admitsThreadSubmitFromRows,
  applyK8MessageInRows,
  applyK8OutcomeInRows,
  deviceRefusalFromRows,
  tryCommitK8RowCommand,
  usesK8RowStore,
} from './k8-row-ops.js';
import { botOutcomePorts, IntentOutcomeError, outcomeFailure, routeTerminal, runHostIntentHandler } from './adapter-steps.js';
import { admitDeviceSlot } from './rules/priority.js';
import { dispatchRow } from './thread-scheduling.js';
import { applyManagement, updateBot } from './team.js';
import { admitBot, admitDevice, deviceRefusal } from './topology.js';
import { refuseExported } from './switch.js';
import { admitUserInput, type CoalescePolicy } from './coalesce.js';
import type { ChannelOptions } from './channel.js';
import { enablePush, promoteStaged, queueDelivery, resendUnknown, revokePush, withholdTaskStaged } from './delivery-routing.js';
import type { BotExecutionTemplate, ThreadProviderSelection } from './providers.js';
import type {
  AgentMessageInput,
  BotOptions,
  HostIntentCancelResult,
  HostIntentHandler,
  HostIntentMessageHandler,
} from './host.js';

export function hostIntent(state: CollaborationState, key: string): { handler: string } | undefined {
  return state.hostIntents && Object.hasOwn(state.hostIntents, key) ? state.hostIntents[key] : undefined;
}

/** The open K4 intent of `key`. Refuses an unknown or settled key. */
export function openIntent(intents: LedgerState['intents'], key: string): Intent {
  const intent = intents[hash(key)];
  if (!intent) throw new HostIntentError(key, 'unknown_intent', `Unknown intent: ${key}`);
  if (intent.conclusion) throw new HostIntentError(key, 'already_settled', `Intent already settled: ${key}`);
  return intent;
}

/** #957: a new owner command refuses while a device it would create work on is frozen or owned by H (`commandBots`). */
export function admitCommand(state: CollaborationState, command: Command): void {
  for (const botId of commandBots(state, command)) admitBot(state, botId);
}

/** The value of an accepted disposition. Keyless commands refuse by throwing, so they always accept. */
export function valueOf<T>(result: CommitResult): T {
  if (result.disposition.outcome !== 'accepted') throw new Error('Unexpected refused command');
  return result.disposition.value as T;
}

/** The Turn or open input batch id of an input command. These commands never refuse; they throw. */
export function turnOf(result: CommitResult): string {
  if (result.disposition.outcome !== 'accepted' || typeof result.disposition.value !== 'string') throw new Error('Input command has no Turn id');
  return result.disposition.value;
}

export function inputCommandId(key: string, threadId: string): string {
  return hash(['input', threadId, key]);
}

export function deliverPortForHost(
  ledgerState: LedgerState,
  channel: ChannelOptions | undefined,
  now: () => number,
  state: CollaborationState,
  taskId: string,
): Pick<CommandPorts, 'deliver' | 'promote' | 'withholdStaged'> {
  if (!channel) return {};
  return {
    deliver: (turn, key, text, staged) => queueDelivery(ledgerState, state, turn, taskId, key, text, now(), staged, channel.threadLink)?.id,
    promote: id => promoteStaged(state, id),
    withholdStaged: id => withholdTaskStaged(state, id),
  };
}

export function commitOwnerCommand(
  ledger: HostLedger,
  now: () => number,
  coalesce: CoalescePolicy | undefined,
  models: () => Record<string, BotExecutionTemplate>,
  commandId: string,
  command: Command,
  extra?: (s: LedgerState, state: CollaborationState) => Partial<CommandPorts>,
): CommitResult {
  if (!extra || command.kind === 'receive') {
    const fast = tryCommitK8RowCommand(ledger, { scope: ledger.tenant, commandId, command }, (state, publish) => ({
      now,
      admit: next => admitCommand(state, next),
      publish,
      admitInput: (fields, options) => admitUserInput(state, fields, coalesce, now(), options),
      contentDigest: text => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
      updatePersona: (botId, persona) => updateBot(state, { botId, persona }, models()),
      routes: {
        enable: (conversation, channel, target, owner) => enablePush(state, conversation, channel, target, owner, now()).id,
        revoke: routeId => revokePush(state, routeId, now()),
        resend: deliveryId => resendUnknown(state, deliveryId, now()).id,
      },
      ...(extra ? extra(undefined as never, state) : {}),
    }));
    if (fast.handled) return fast.result;
  }
  return commitInLedger(ledger, { scope: ledger.tenant, commandId, command }, s => {
    const state = stateOf(s.application);
    return {
      now,
      admit: next => admitCommand(state, next),
      publish: (key, value) => project(s, key, value),
      intents: intentRows(s),
      admitInput: (fields, options) => admitUserInput(state, fields, coalesce, now(), options),
      contentDigest: text => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
      updatePersona: (botId, persona) => updateBot(state, { botId, persona }, models()),
      routes: {
        enable: (conversation, channel, target, owner) => enablePush(state, conversation, channel, target, owner, now()).id,
        revoke: routeId => revokePush(state, routeId, now()),
        resend: deliveryId => resendUnknown(state, deliveryId, now()).id,
      },
      ...extra?.(s, state),
    };
  });
}

export function applyHostOutcome(
  document: unknown,
  tx: OutcomeTransaction,
  hostIntentHandlers: ReadonlyMap<string, HostIntentHandler>,
  intentFailures: Map<string, IntentOutcomeError>,
  commitBotOutcome: (state: CollaborationState, key: string, taskId: string, document: unknown, tx: OutcomeTransaction) => void,
  ownerId = 'owner',
  channel = false,
): void {
  const taskId = tx.intent.taskId, key = tx.intent.key;
  const runOnState = (state: CollaborationState, activeTx: OutcomeTransaction) => {
    const turnId = turnForIntent(state.turns, key)?.id ?? key;
    refuseExported(state);
    try {
      const route = routeTerminal(state, turnId, hostIntent(state, key)?.handler);
      if (route.kind === 'host_intent') runHostIntentHandler(key, route.handler, hostIntentHandlers.get(route.handler)?.bind(null, document, activeTx));
      else if (route.kind === 'bot_turn') {
        try { commitBotOutcome(state, turnId, taskId, document, activeTx); } catch (cause) { throw outcomeFailure(key, cause); }
      }
    } catch (error) {
      if (error instanceof IntentOutcomeError) intentFailures.set(key, error);
      throw error;
    }
  };
  if (tx.rowTx) {
    const rowTx = tx.rowTx;
    applyK8OutcomeInRows(rowTx, key, taskId, document, ownerId, (state, isHostIntent) => {
      const application: Record<string, Json> = { collaboration: state as unknown as Json };
      let appBefore: Map<string, { revision: number; body: string }> | undefined;
      if (isHostIntent) {
        appBefore = new Map();
        const rows = rowTx.db.prepare(
          `SELECT key, revision, body FROM extension_rows WHERE tenant_id = ? AND area = 'k4.application' ORDER BY rowid ASC`,
        ).all(rowTx.tenant) as { key: string; revision: number; body: string }[];
        for (const row of rows) {
          if (row.key === 'collaboration') continue;
          appBefore.set(row.key, { revision: Number(row.revision), body: row.body });
          application[row.key] = JSON.parse(row.body) as Json;
        }
      }
      const ledgerState = tx.ledgerState ? { ...tx.ledgerState, application } : undefined;
      runOnState(state, { ...tx, application, ...(ledgerState === undefined ? {} : { ledgerState }) });
      if (appBefore !== undefined) {
        for (const [appKey, value] of Object.entries(application)) {
          if (appKey === 'collaboration' || value === undefined) continue;
          const encoded = JSON.stringify(value);
          const prev = appBefore.get(appKey);
          if (prev?.body !== encoded) {
            rowTx.putRow({
              area: 'k4.application',
              key: appKey,
              expected: prev === undefined ? null : prev.revision,
              wake: null,
              body: encoded,
              places: [],
            });
          }
        }
        for (const appKey of appBefore.keys()) {
          if (!Object.hasOwn(application, appKey) || application[appKey] === undefined) {
            rowTx.deleteRow('k4.application', appKey);
          }
        }
      }
    }, channel);
    return;
  }
  runOnState(stateOf(tx.application), tx);
}

export interface BotOutcomeContext {
  readonly ledger: HostLedger;
  readonly now: () => number;
  readonly owner: string;
  readonly rootBudget: RootBudgetPolicy;
  readonly connector: BotOptions['connector'];
  readonly matchStandingRule?: BotOptions['matchStandingRule'];
  readonly resolveCardContract?: OutcomePorts['resolveCardContract'];
  readonly pendingTurnCancels: Set<string>;
  readonly commitCallback: (
    state: CollaborationState,
    rows: ApplicationRows,
    commandId: string,
    command: Command,
    ports: Omit<CommandPorts, 'now'>,
  ) => CommitResult;
  readonly deliverPort: (ledger: LedgerState, state: CollaborationState, taskId: string) => Pick<CommandPorts, 'deliver' | 'promote' | 'withholdStaged'>;
  readonly selectProviders: (state: CollaborationState, botId: string, now?: number) => ThreadProviderSelection<{ readonly key: string }>;
  readonly schedulerFacts: (s: LedgerState, thread: Thread) => ThreadRuntimeFacts;
}

export function commitBotOutcomeInHost(
  ctx: BotOutcomeContext,
  state: CollaborationState,
  key: string,
  taskId: string,
  document: unknown,
  tx: OutcomeTransaction,
): void {
  const committed = tx.ledgerState ?? ctx.ledger.snapshot();
  // Settle this execution's observed duration/tokens before applying its outcome so root budget gates see this Turn's spend immediately (idempotent by taskId).
  const turn = state.turns[key];
  if (turn && turn.budgetSettledTaskId !== taskId) {
    const usage = usageOfExecution(taskId, true, committed.executions[taskId]?.attempt, tx.terminal.envelope);
    if (usage) {
      settleRootBudget(state, turn.root, usage.taskId, {
        ...(usage.durationMs === undefined ? {} : { durationMs: usage.durationMs }),
        ...(usage.tokens === undefined ? {} : { tokens: usage.tokens }),
        endedAt: usage.endedAt ?? ctx.now(),
        force: true,
      });
      turn.budgetSettledTaskId = taskId;
    }
  }
  ctx.commitCallback(state, tx.rows, taskId, { kind: 'outcome', turnId: key, taskId, document: document as Json }, {
    publish: tx.publish,
    ...ctx.deliverPort(committed, state, taskId),
    outcome: {
      ...botOutcomePorts({
        taskId,
        routines: tx.routines,
        manage: (turn, outcome, managed) => applyManagement(state, turn.botId, taskId, outcome, managed),
        resolveProvider: (botId, providerKey) => {
          const { providers, fallback } = ctx.selectProviders(state, botId, ctx.now());
          if (!providers.some(provider => provider.key === providerKey)) return undefined;
          return fallback ? { fallback } : {};
        },
        rootBudget: ctx.rootBudget,
      }),
      threadRuntime: threadId => state.threads[threadId] && ctx.schedulerFacts(committed, state.threads[threadId]!),
      validateDraft: (action, draft, botId) => {
        if (!ctx.connector.validateDraft) return undefined;
        const openCards: { readonly id: string; readonly botId: string; readonly action: string; readonly draft: Json }[] = [];
        for (const card of Object.values(state.cards)) {
          if (card.state !== 'pending' && !(card.state === 'confirmed' && card.conclusion === undefined)) continue;
          const ownerBotId = state.turns[card.turnId]?.botId;
          if (ownerBotId) openCards.push({ id: card.id, botId: ownerBotId, action: card.action.action, draft: card.action.draft });
        }
        for (const pending of Object.values(state.pendingCards ?? {})) {
          openCards.push({ id: pending.id, botId: pending.botId, action: pending.action.action, draft: pending.action.draft });
        }
        return ctx.connector.validateDraft(action, draft, botId, openCards);
      },
      ...(ctx.connector.needsPrepare ? { needsPrepare: (action, draft, botId) => ctx.connector.needsPrepare!(action, draft, botId) } : {}),
      ...(ctx.matchStandingRule ? { matchStandingRule: ctx.matchStandingRule } : {}),
      ...(ctx.resolveCardContract ? { resolveCardContract: ctx.resolveCardContract } : {}),
      owner: ctx.owner,
    },
  });
}

export function reportHostIntentFailures(
  intentFailures: Map<string, IntentOutcomeError>,
  auditedFailures: Map<string, string>,
  write: <T>(apply: (state: LedgerState, rows: ApplicationRows) => T) => T,
): IntentOutcomeError | undefined {
  const failures = [...intentFailures.values()], fresh = failures.filter(f => auditedFailures.get(f.key) !== f.message);
  if (fresh.length) {
    write(s => {
      const state = stateOf(s.application);
      for (const f of fresh) state.audit.push(`Intent outcome refused ${f.code}: ${f.key} ${f.message}`.slice(0, 1024));
    });
    for (const f of fresh) auditedFailures.set(f.key, f.message);
  }
  return failures[0];
}

export function applyHostMessage(
  input: AgentMessageInput,
  tx: MessageTransaction,
  hostIntentMessageHandlers: ReadonlyMap<string, HostIntentMessageHandler>,
  commitCallback: (
    state: CollaborationState,
    rows: ApplicationRows,
    commandId: string,
    command: Command,
    ports: Omit<CommandPorts, 'now'>,
  ) => CommitResult,
  deliverPort: (ledger: LedgerState, state: CollaborationState, taskId: string) => Pick<CommandPorts, 'deliver' | 'promote' | 'withholdStaged'>,
  ledger?: HostLedger,
  channel = false,
): { outcome: 'accepted' | 'refused'; reasonCode?: string } {
  const runOnState = (state: CollaborationState, activeTx: MessageTransaction): { outcome: 'accepted' | 'refused'; reasonCode?: string } => {
    refuseExported(state);
    const name = hostIntent(state, activeTx.intent.key)?.handler, handler = name === undefined ? undefined : hostIntentMessageHandlers.get(name);
    let disposition;
    try {
      const ledgerState = activeTx.ledgerState ?? ledger?.snapshot();
      ({ disposition } = commitCallback(
        state,
        activeTx.rows,
        `${input.taskId}:${input.payload.messageId}`,
        { kind: 'message', turnId: turnForIntent(state.turns, activeTx.intent.key)?.id ?? activeTx.intent.key, message: { taskId: input.taskId, payload: input.payload } },
        {
          publish: activeTx.publish,
          ...(ledgerState ? deliverPort(ledgerState, state, input.taskId) : {}),
          ...(handler ? { hostMessage: () => hostMessageDisposition(handler(input, activeTx)) } : {}),
        },
      ));
    } catch (cause) {
      // Other content for the id of a refused message: the same refusal that K4 gives for an accepted one.
      if (cause instanceof CommitConflict && cause.code === 'identity_conflict') return { outcome: 'refused', reasonCode: 'message_conflict' };
      throw cause;
    }
    return disposition.outcome === 'accepted' ? { outcome: 'accepted' } : { outcome: 'refused', reasonCode: disposition.reasonCode };
  };
  if (tx.rowTx) {
    const rowTx = tx.rowTx;
    return applyK8MessageInRows(rowTx, tx.intent.key, input.taskId, input.payload.messageId, channel, (state, isHostIntent) => {
      const application: Record<string, Json> = { collaboration: state as unknown as Json };
      let appBefore: Map<string, { revision: number; body: string }> | undefined;
      if (isHostIntent) {
        appBefore = new Map();
        const rows = rowTx.db.prepare(
          `SELECT key, revision, body FROM extension_rows WHERE tenant_id = ? AND area = 'k4.application' ORDER BY rowid ASC`,
        ).all(rowTx.tenant) as { key: string; revision: number; body: string }[];
        for (const row of rows) {
          if (row.key === 'collaboration') continue;
          appBefore.set(row.key, { revision: Number(row.revision), body: row.body });
          application[row.key] = JSON.parse(row.body) as Json;
        }
      }
      const ledgerState = tx.ledgerState ? { ...tx.ledgerState, application } : undefined;
      const result = runOnState(state, { ...tx, application, ...(ledgerState === undefined ? {} : { ledgerState }) });
      if (appBefore !== undefined) {
        for (const [appKey, value] of Object.entries(application)) {
          if (appKey === 'collaboration' || value === undefined) continue;
          const encoded = JSON.stringify(value);
          const prev = appBefore.get(appKey);
          if (prev?.body !== encoded) {
            rowTx.putRow({
              area: 'k4.application',
              key: appKey,
              expected: prev === undefined ? null : prev.revision,
              wake: null,
              body: encoded,
              places: [],
            });
          }
        }
        for (const appKey of appBefore.keys()) {
          if (!Object.hasOwn(application, appKey) || application[appKey] === undefined) {
            rowTx.deleteRow('k4.application', appKey);
          }
        }
      }
      return result;
    });
  }
  return runOnState(stateOf(tx.application), tx);
}

export async function enqueueHostIntentInHost(
  input: IntentInput,
  handler: string,
  hostIntentHandlers: ReadonlyMap<string, HostIntentHandler>,
  hostIntentMessageHandlers: ReadonlyMap<string, HostIntentMessageHandler>,
  ledger: HostLedger,
  core: HostExecutionCore,
  write: <T>(apply: (state: LedgerState, rows: ApplicationRows) => T) => T,
  process: () => Promise<void>,
): Promise<Intent> {
  if (!hostIntentHandlers.has(handler)) throw new Error(`Unknown Host intent handler: ${handler}`);
  // Only K8's own hooks promote an occurrence.
  if (isOccurrenceIntentKey(input.key)) throw new Error('Host intent identity conflict: the key is an occurrence');
  if (input.execution.payload.messageEgress && !hostIntentMessageHandlers.has(handler)) {
    throw new Error(`Host intent handler ${handler} has no message handler`);
  }
  write(s => {
    const state = stateOf(s.application), owner = hostIntent(state, input.key);
    if (Object.hasOwn(state.turns, input.key)) throw new Error('Host intent identity conflict: the key is a Bot Turn');
    if (owner ? owner.handler !== handler : s.intents[hash(input.key)]) throw new Error('Host intent identity conflict');
    // #957: a replay keeps its first answer; only a new intent is admitted.
    if (!owner) admitDevice(state, input.execution.deviceId);
    enqueue(s, ledger.tenant, input);
    // The key is the Host's string, so it is defined as an own property, never through a setter such as `__proto__`.
    Object.defineProperty(state.hostIntents ??= {}, input.key, { value: { handler }, enumerable: true, writable: true, configurable: true });
  });
  await process();
  return core.intent(input.key)!;
}

export async function cancelHostIntentInHost(
  key: string,
  ledger: HostLedger,
  core: HostExecutionCore,
  process: () => Promise<void>,
): Promise<HostIntentCancelResult> {
  const snapshot = ledger.snapshot(), state = stateOf(snapshot.application), intent = snapshot.intents[hash(key)];
  const settled = hostIntentCancelAnswer(key, Object.hasOwn(state.turns, key), hostIntent(state, key) && intent);
  if (settled) return { key, ...settled };
  const dispatch = await core.cancel(key);
  try { await process(); }
  catch (error) {
    if (error instanceof WakeDispatchError) dispatch.wakePending = true;
    else if (!('drainError' in dispatch)) dispatch.drainError = error;
  }
  if (intent!.phase === 'inflight') return { key, result: 'cancel_pending', ...dispatch };
  const conclusion = core.intent(key)?.conclusion;
  return { key, result: 'cancelled', ...(conclusion === undefined ? {} : { conclusion }), ...dispatch };
}

export function cancelHostIntentsInHost(
  keys: readonly string[],
  write: <T>(apply: (state: LedgerState, rows: ApplicationRows) => T) => T,
): (IntentCancelResult<Conclusion> & { result: 'cancelled' | 'already_settled'; conclusion: Conclusion })[] {
  const seen = new Set<string>();
  for (const key of keys) { if (seen.has(key)) throw new Error(`Duplicate Host intent key: ${key}`); seen.add(key); }
  return write(s => {
    const state = stateOf(s.application), rejected: { key: string; code: HostIntentError['code'] }[] = [];
    for (const key of keys) {
      const intent = s.intents[hash(key)];
      if (Object.hasOwn(state.turns, key)) rejected.push({ key, code: 'not_host_intent' });
      else if (!hostIntent(state, key) || !intent) rejected.push({ key, code: 'unknown_intent' });
      else if (!intent.conclusion && intent.phase === 'inflight') rejected.push({ key, code: 'inflight' });
    }
    if (rejected.length) {
      const first = rejected[0]!;
      const message = first.code === 'inflight' ? 'The intent is in flight: use cancelHostIntent'
        : first.code === 'not_host_intent' ? 'The key is a Bot Turn: use cancelTurn' : 'No Host intent has this key';
      throw new HostIntentError(first.key, first.code, message, rejected);
    }
    return keys.map(key => {
      const intent = s.intents[hash(key)]!;
      if (intent.conclusion) return { key, result: 'already_settled' as const, conclusion: intent.conclusion };
      intent.cancelReason = 'cancelled'; settle(s, intent, 'cancelled');
      return { key, result: 'cancelled' as const, conclusion: 'cancelled' as const };
    });
  });
}

export async function failStuckIntentInHost(
  key: string,
  ledger: HostLedger,
  core: HostExecutionCore,
  intentFailures: Map<string, IntentOutcomeError>,
  auditedFailures: Map<string, string>,
  write: <T>(apply: (state: LedgerState, rows: ApplicationRows) => T) => T,
  process: () => Promise<void>,
): Promise<void> {
  openIntent(ledger.snapshot().intents, key);
  intentFailures.clear();
  // A scan that stopped early may not have reached this key, so its error is the cause when the key has no refusal.
  const drained = await core.drain().then(() => undefined, (error: unknown) => ({ error }));
  const refused = intentFailures.get(key);
  write(s => {
    const intent = openIntent(s.intents, key);
    if (!refused) throw drained ? drained.error : new HostIntentError(key, 'not_stuck', `Intent is not stuck: ${key} has no refused terminal`);
    settle(s, intent, 'failed');
    // Only a Bot Turn's outcome commit refuses with `outcome_failed`, so the key is a Turn.
    if (refused.code === 'outcome_failed') stateOf(s.application).turns[key]!.settleCode = refused.code;
    stateOf(s.application).audit.push(`Intent failed by owner ${refused.code}: ${key} ${refused.message}`.slice(0, 1024));
  });
  intentFailures.delete(key);
  auditedFailures.delete(key);
  await process();
}

function readBareCollaboration(ledger: HostLedger, tx?: HostRowTransaction): CollaborationState {
  const raw = tx ? tx.loadRow('k4.application', 'collaboration') : ledger.readRows(r => r.loadRow('k4.application', 'collaboration'));
  return raw ? stateOf({ collaboration: JSON.parse(raw.value) as Json }) : stateOf({});
}

/** #957: O(1) device-refusal admission check without mutating an open K4 state's empty `application`. */
export function admitsDevice(intent: Intent, ledger: LedgerState, hostLedger?: HostLedger, tx?: HostRowTransaction): boolean {
  if (Object.hasOwn(ledger.application, 'collaboration')) {
    return !deviceRefusal(stateOf(ledger.application), intent.execution.deviceId);
  }
  if (hostLedger) {
    if (usesK8RowStore(hostLedger)) return !deviceRefusalFromRows(hostLedger, intent.execution.deviceId, tx);
    return !deviceRefusal(readBareCollaboration(hostLedger, tx), intent.execution.deviceId);
  }
  return true;
}

export function admitsThreadSubmit(intent: Intent, ledger: LedgerState, hostLedger?: HostLedger, tx?: HostRowTransaction): boolean {
  if (!Object.hasOwn(ledger.application, 'collaboration') && hostLedger) {
    if (usesK8RowStore(hostLedger)) return admitsThreadSubmitFromRows(hostLedger, intent, ledger, tx);
    const state = readBareCollaboration(hostLedger, tx), turn = turnForIntent(state.turns, intent.key);
    if (!turn?.threadId) return true;
    return !Object.values(state.turns).some(previous => previous.threadId === turn.threadId && !previous.conclusion
      && intentFor(ledger, previous.id)?.conclusion !== undefined);
  }
  const state = stateOf(ledger.application), turn = turnForIntent(state.turns, intent.key);
  if (!turn?.threadId) return true;
  // K4 can select the next writer as soon as it has the previous terminal. K8 still has to synchronize that terminal.
  return !Object.values(state.turns).some(previous => previous.threadId === turn.threadId && !previous.conclusion
    && intentFor(ledger, previous.id)?.conclusion !== undefined);
}

/** The slot admission of one device (#1229 item 1): user-source work may take the last slot, other work may not. */
export function admitsDeviceSlot(intent: Intent, state: LedgerState, deviceConcurrency: number, hostLedger?: HostLedger, tx?: HostRowTransaction): boolean {
  if (!Object.hasOwn(state.application, 'collaboration') && hostLedger) {
    if (usesK8RowStore(hostLedger)) return admitsDeviceSlotFromRows(hostLedger, intent, state, deviceConcurrency, tx);
    const collaboration = readBareCollaboration(hostLedger, tx);
    const rows = Object.values(state.intents).map(row => dispatchRow(state, collaboration, row));
    return admitDeviceSlot(dispatchRow(state, collaboration, intent), rows, deviceConcurrency);
  }
  const collaboration = stateOf(state.application);
  const rows = Object.values(state.intents).map(row => dispatchRow(state, collaboration, row));
  return admitDeviceSlot(dispatchRow(state, collaboration, intent), rows, deviceConcurrency);
}

export async function deliverPendingTurnCancels(
  ledger: HostLedger,
  core: HostExecutionCore,
  pendingTurnCancels: Set<string>,
): Promise<boolean> {
  if (pendingTurnCancels.size === 0) return false;
  const snapshot = ledger.snapshot();
  let cancelled = false;
  for (const key of [...pendingTurnCancels]) {
    const target = intentFor(snapshot, key);
    if (target && !target.conclusion) {
      await core.cancel(target.key);
      cancelled = true;
    }
    pendingTurnCancels.delete(key);
  }
  return cancelled;
}

export async function cancelOneTurnInHost(
  id: string,
  ledger: HostLedger,
  core: HostExecutionCore,
  commitKeyless: (command: { kind: 'cancel_turn'; turnId: string }) => CommitResult,
  process: () => Promise<void>,
): Promise<TurnCancelResult & { wakePending?: true; drainError?: unknown }> {
  // The read and the commit run in one synchronous step, so no K4 transaction lands between them.
  const snapshot = ledger.snapshot(), settled = turnCancelAnswer(stateOf(snapshot.application), intentRows(snapshot), id);
  if (settled) return { turnId: id, ...settled };
  const result = commitKeyless({ kind: 'cancel_turn', turnId: id });
  const value = valueOf<{ target: string; admitted: boolean }>(result);
  const dispatch = value.admitted ? await core.cancel(intentKeyFor(snapshot, value.target)) : {};
  try {
    await process();
  } catch (error) {
    if (error instanceof WakeDispatchError) dispatch.wakePending = true;
    else if (!('drainError' in dispatch)) dispatch.drainError = error;
  }
  return { turnId: id, result: 'cancelled', ...dispatch };
}

export function askFromTaskInHost(
  task: { taskId: string; turnId: string; botId: string; threadId: string },
  reason: string,
  now: () => number,
  write: <T>(apply: (state: LedgerState, rows: ApplicationRows) => T) => T,
  deliverPort: (ledger: LedgerState, state: CollaborationState, taskId: string) => Pick<CommandPorts, 'deliver' | 'promote' | 'withholdStaged'>,
  schedulePass: () => void,
): boolean {
  const asked = write(s => {
    const state = stateOf(s.application);
    const turn = state.turns[task.turnId];
    const thread = state.threads[task.threadId];
    const intent = intentFor(s, task.turnId);
    if (!turn || !thread || thread.state !== 'open' || turn.threadId !== thread.id
      || turn.botId !== task.botId || turn.conclusion !== undefined || inactive(state.team.bots[task.botId])
      || intent?.taskId !== task.taskId || intent.conclusion !== undefined || intent.cancelReason !== undefined) return false;
    const id = hash([task.taskId, 'host_ask_user', reason]);
    const previous = state.questions[id];
    if (previous) return previous.answer === undefined && !previous.closed;
    const { deliver } = deliverPort(s, state, task.taskId);
    recordAskUser(state, turn, id, { answerKind: 'text', question: reason }, {
      now,
      publish: (key, value) => project(s, key, value),
      ...(deliver ? { deliver: (owner, key, text) => deliver(owner, key, text, false) } : {}),
    });
    return true;
  });
  if (asked) schedulePass();
  return asked;
}
