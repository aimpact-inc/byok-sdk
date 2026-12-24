import { randomUUID } from 'node:crypto';
import { PROVIDER_ENUM_MAX, type AgentRef, type UpdateRoutineAction } from '@byok-sdk/protocol';
import {
  canonical,
  hash,
  project,
  setLifecycle,
  type ApplicationRows,
  type HostExecutionCore,
  type HostLedger,
  type LedgerState,
  type Routine,
} from '@byok-sdk/server/execution-core';
import type { WatchInboxHit } from '@byok-sdk/protocol/watch';
import { turnForIntent } from './rules/turn.js';
import { intentFor, intentKeyFor, stateOf, type CollaborationState } from './model.js';
import { routineThreadId } from './rules/threads.js';
import { outcomeSchema, type CheckedOffer } from './schema.js';
import type { Command, CommandPorts } from './rules/commands.js';
import type { CommandRecord } from './rules/commit.js';
import { CommitConflict, type CommitResult } from './commit.js';
import { botRoutines, endable, owned, ownerRoutineUpdate, routineCalendar, updateDefinition, type RoutineSummary } from './routines.js';
import { executorTurn } from './thread-scheduling.js';
import { applyModels, writeSnapshotBot } from './team.js';
import { teamSnapshot, TeamModeError, type TeamSnapshot } from './rules/team.js';
import { refuseExported } from './switch.js';
import { deviceRefusal } from './topology.js';
import { recoverDelivery } from './delivery.js';
import type { WatchOptions } from './watches.js';
import { recordWatchHits, type Watch } from './rules/watches.js';
import { threadWithheld, validateProviderConfiguration, type BotExecutionTemplate, type ProviderConfiguration, type ThreadProviderSelection } from './providers.js';
import { inputCommandId, turnOf, valueOf } from './host-intents.js';
import type { BotOptions } from './host.js';

export interface HostCommandContext {
  readonly ledger: HostLedger;
  readonly core: HostExecutionCore;
  readonly options: BotOptions;
  readonly now: () => number;
  readonly models: () => Record<string, BotExecutionTemplate>;
  readonly offer: () => CheckedOffer;
  readonly snapshot: () => CollaborationState;
  readonly write: <T>(apply: (state: LedgerState, rows: ApplicationRows) => T) => T;
  readonly checkHostInstructions: (models: Readonly<Record<string, BotExecutionTemplate>>) => void;
  readonly selectProviders: (
    state: CollaborationState,
    botId: string,
    now?: number,
  ) => ThreadProviderSelection<{ readonly key: string }>;
  readonly commitOwner: (
    commandId: string,
    command: Command,
    extra?: (s: LedgerState, state: CollaborationState) => Partial<CommandPorts>,
  ) => CommitResult;
  readonly watchOrThrow: () => WatchOptions;
  readonly refreshQuota: () => Promise<void>;
  readonly pinThreadSessions: () => void;
  readonly schedulePass: () => void;
  readonly sync: (s: LedgerState, rows: ApplicationRows) => boolean;
  readonly process: () => Promise<void>;
}

export async function setHostModels(
  ctx: HostCommandContext,
  models: Readonly<Record<string, BotExecutionTemplate>>,
): Promise<void> {
  const next = structuredClone(models);
  ctx.checkHostInstructions(next);
  const keys = Object.keys(next);
  // The model/provider names enter the coordinator schema, as at construction.
  outcomeSchema(ctx.options.botId, stateOf({}), undefined, keys, [], ctx.offer(), undefined, undefined, undefined, keys.slice(0, PROVIDER_ENUM_MAX));
  ctx.write(s => applyModels(stateOf(s.application), next));
  ctx.options.models = next;
  await ctx.process();
}

export async function setHostProviderConfiguration(
  ctx: HostCommandContext,
  configuration: ProviderConfiguration,
): Promise<void> {
  const next = structuredClone(configuration);
  const team = ctx.snapshot().team;
  validateProviderConfiguration(next, ctx.models(), ctx.options.runtime, botId => (Object.hasOwn(team.bots, botId) ? team.bots[botId]?.model : undefined));
  ctx.write(s => { (stateOf(s.application).providers ??= {}).configuration = next; });
  await ctx.process();
}

export function resolveHostOfferOptions(
  ledger: HostLedger,
  options: BotOptions,
  input: { readonly taskId: string; readonly agentRef: AgentRef },
): { readonly resourceFolders?: readonly { readonly path: string; readonly access: 'read' | 'write' }[] } | undefined {
  const snapshot = ledger.snapshot(), state = stateOf(snapshot.application);
  const intent = Object.values(snapshot.intents).find(row => row.taskId === input.taskId);
  const turn = intent && turnForIntent(state.turns, intent.key);
  if (!intent || !turn || canonical(intent.execution.payload.agentRef) !== canonical(input.agentRef)) return undefined;
  const resourceFolders = executorTurn(turn) ? options.resourceFolders?.(turn.botId) : undefined;
  return resourceFolders?.length ? { resourceFolders } : undefined;
}

export async function openHostThread(
  ctx: HostCommandContext,
  botId: string,
  input: { requestId: string; title: string; provider?: string },
): Promise<string> {
  await ctx.refreshQuota();
  const result = ctx.commitOwner(
    hash(['open_thread', botId, input.requestId]),
    {
      kind: 'open_thread',
      botId,
      requestId: input.requestId,
      title: input.title,
      ...(input.provider === undefined ? {} : { provider: input.provider }),
    },
    (_ledger, state) => ({
      threadProviders: id => {
        const { providers, fallback } = ctx.selectProviders(state, id, ctx.now());
        return { providers: providers.map(provider => provider.key), withheld: key => threadWithheld(state, id, key, ctx.models(), ctx.options.runtime,
          deviceId => deviceRefusal(state, deviceId) === undefined), ...(fallback ? { fallback } : {}) };
      },
    }),
  );
  ctx.pinThreadSessions();
  return valueOf<string>(result);
}

export async function closeHostThread(
  ctx: HostCommandContext, command: Extract<Command, { kind: 'close_thread' | 'review_thread' }>,
): Promise<boolean> {
  const result = ctx.commitOwner(randomUUID(), command, s => ({
    submitted: turnId => { const intent = intentFor(s, turnId); return !!intent && !(intent.phase === 'queued' && intent.attempts === 0); },
    routineOpen: id => botRoutines(Object.values(s.routines)).some(r => r.lifecycle !== 'completed' && routineThreadId(r.owner, r.id) === id),
  }));
  const { cancel, applied } = valueOf<{ cancel: string[]; applied?: boolean }>(result);
  for (const id of cancel) await ctx.core.cancel(intentKeyFor(ctx.ledger.snapshot(), id));
  await ctx.process();
  return applied !== false;
}

export function recordHostWatchHits(ctx: HostCommandContext, bindingId: string, hits: readonly WatchInboxHit[]): number {
  const options = ctx.watchOrThrow();
  const added = ctx.write(s => recordWatchHits(
    stateOf(s.application),
    bindingId,
    hits,
    { hasIntent: turnId => !!intentFor(s, turnId), catalog: options.catalog },
    (key, value) => project(s, key, value),
  ));
  if (added) ctx.schedulePass();
  return added;
}

export async function setHostWatchState(ctx: HostCommandContext, watchId: string, state: Watch['state']): Promise<void> {
  const result = ctx.commitOwner(randomUUID(), { kind: 'set_watch_state', watchId, state }, s => ({
    submitted: turnId => { const intent = intentFor(s, turnId); return !!intent && !(intent.phase === 'queued' && intent.attempts === 0); },
  }));
  const { cancel } = valueOf<{ cancel: string[] }>(result);
  for (const id of cancel) await ctx.core.cancel(intentKeyFor(ctx.ledger.snapshot(), id));
  await ctx.process();
}

export function readInputRoot(ledger: HostLedger, key: string, threadId: string): string | undefined {
  const id = inputCommandId(key, threadId), commands = stateOf(ledger.snapshot().application).commands;
  const record = commands && Object.hasOwn(commands, id) ? commands[id]
    : ledger.transaction((_, rows) => rows.get('commands', id) as CommandRecord | undefined);
  return record && turnOf(record.result);
}

export async function applyHostTeam(ctx: HostCommandContext, snapshot: TeamSnapshot): Promise<void> {
  const valid = teamSnapshot(snapshot);
  const { disposition } = ctx.commitOwner(
    hash(['team', valid.revision]),
    { kind: 'team_snapshot', snapshot: valid },
    (_s, state) => ({ teamBot: row => writeSnapshotBot(state, row, ctx.models(), ctx.now()) }),
  );
  await ctx.process();
  if (disposition.outcome === 'refused') throw new TeamModeError('stale_team', disposition.reason ?? 'stale_team');
}

export async function answerHostQuestion(ctx: HostCommandContext, id: string, answer: string): Promise<void> {
  let error: string | undefined;
  try {
    const { disposition } = ctx.commitOwner(hash(['answer', id]), { kind: 'answer', questionId: id, answer });
    if (disposition.outcome === 'refused') error = disposition.reason ?? 'Answer identity conflict';
  } catch (cause) {
    if (!(cause instanceof CommitConflict) || cause.code !== 'identity_conflict') throw cause;
    error = cause.message;
  }
  await ctx.process();
  if (error) throw new Error(error);
}

export async function decideHostCard(ctx: HostCommandContext, id: string, decision: 'confirmed' | 'rejected'): Promise<void> {
  let error: string | undefined;
  try {
    const { disposition } = ctx.commitOwner(hash(['decide', id]), { kind: 'decide', cardId: id, decision });
    if (disposition.outcome === 'refused') error = disposition.reason;
  } catch (cause) {
    // A different decision for a decided card throws after the process pass, as a refused decision does.
    if (!(cause instanceof CommitConflict) || cause.code !== 'identity_conflict') throw cause;
    error = cause.message;
  }
  await ctx.process();
  if (error) throw new Error(error);
}

export function listHostRoutines(ledger: HostLedger, botId?: string): RoutineSummary[] {
  const rows = ledger.snapshot().routines;
  return botRoutines(Object.values(rows)).filter(routine => botId === undefined || routine.owner === botId).map(routine => {
    const next = routine.lifecycle === 'completed' ? undefined : rows[hash(routine.id)]?.next?.availableAt;
    return { ...routine, threadId: routineThreadId(routine.owner, routine.id), ...(typeof next === 'number' ? { nextRunAt: next } : {}) };
  });
}

export async function setHostRoutineLifecycle(
  ctx: HostCommandContext,
  routineRows: () => Routine[],
  botId: string,
  id: string,
  value: Routine['lifecycle'],
): Promise<void> {
  // #975: the K4 core writes this itself, outside the K8 write fence.
  refuseExported(ctx.snapshot());
  try { await ctx.core.lifecycle(owned(routineRows(), botId, id).definition.id, value); }
  finally { await ctx.process(); }
}

export async function endHostRoutine(ctx: HostCommandContext, id: string): Promise<void> {
  try {
    ctx.commitOwner(randomUUID(), { kind: 'end_routine', botId: ctx.options.botId, routineId: id }, s => ({
      routines: { end: routineId => setLifecycle(s, endable(Object.values(s.routines), routineId).definition.id, 'completed', ctx.now(), routineCalendar) },
    }));
  } finally { await ctx.process(); }
}

export async function updateHostRoutine(
  ctx: HostCommandContext,
  routineRows: () => Routine[],
  botId: string,
  action: UpdateRoutineAction,
): Promise<void> {
  refuseExported(ctx.snapshot());
  try { await ctx.core.updateRoutine(updateDefinition(routineRows(), botId, ownerRoutineUpdate(action))); }
  finally { await ctx.process(); }
}

export async function recoverHost(ctx: HostCommandContext): Promise<void> {
  ctx.write((s, rows) => {
    for (const row of Object.values(stateOf(s.application).channel?.deliveries ?? {})) recoverDelivery(row);
    ctx.sync(s, rows);
  });
  try { await ctx.core.recover(); } finally { await ctx.process(); }
}
