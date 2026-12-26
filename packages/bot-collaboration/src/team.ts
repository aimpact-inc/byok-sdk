import type { AgentHomeProjectionReadback, BotTurnOutcome } from '@byok-sdk/wire';
import type { ExecutionTemplate } from '@byok-sdk/host';
import { canonical, hash } from '@byok-sdk/kernel';
import { json, type CollaborationState } from './model.js';
import type { BotProfile, HomeOperation, TeamState } from './team-model.js';
import type { BotExecutionTemplate } from './providers.js';
import type { Publish } from './rules/turn.js';

import { DEFAULT_AUTONOMY } from './rules/autonomy.js';
import { addMainThread } from './rules/threads.js';
import { activeBot, inactive, profileProjection, requireMain, withBotSkills, withBotToolsets, type TeamSnapshotBot } from './rules/team.js';

export { activeBot, inactive, requireMain };
export const TEAM_NOTE_LIMIT = 20;
export function projectionRequestId(value: unknown): string {
  const digest = hash(value);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}
/**
 * The Agent home flush rules (#793 S13), the pure part of L's `flushHomes`; each Host runs its own I/O around them.
 * `homeHead` gives the pending operation `sequence` when it is its Bot's oldest pending one and the Bot is free
 * (`busy(botId)`: the Bot has an intent with no conclusion). Only a head is flushed.
 */
export function homeHead(team: Pick<TeamState, 'homeOperations'>, sequence: number, busy: (botId: string) => boolean): HomeOperation | undefined {
  const op = team.homeOperations.find(row => row.sequence === sequence);
  if (!op || op.status !== 'pending') return undefined;
  const oldest = team.homeOperations.filter(row => row.botId === op.botId && row.status === 'pending').reduce((a, b) => a.sequence <= b.sequence ? a : b);
  return oldest === op && !busy(op.botId) ? op : undefined;
}
/** The requests of an operation in the order a flush reads them back: the first, then each retry. */
export const homeRequests = (op: HomeOperation) => [op.request, ...op.retries];
export type HomeReadback = Pick<AgentHomeProjectionReadback, 'deviceId' | 'agentRef' | 'requestId' | 'projectionHash' | 'status'>;
/**
 * Checks the readback of one request of the operation. A readback for another device, Agent, request or projection throws
 * `Home readback identity conflict`. Returns it when it is terminal (not `pending`); the flush reads no later request then.
 */
export function checkHomeReadback(request: HomeOperation['request'], read: HomeReadback | undefined): HomeReadback | undefined {
  if (!read) return undefined;
  const payload = request.payload;
  if (read.deviceId !== request.deviceId || !same(read.agentRef, payload.agentRef)
    || read.requestId !== payload.requestId || read.projectionHash !== payload.projectionHash) throw new Error('Home readback identity conflict');
  return read.status !== 'pending' ? read : undefined;
}
/**
 * No request is terminal. Once `retryAt` has passed, adds a retry of the same desired revision with the next durable request
 * id and a backoff (min(60 s, 1 s × 2^n)). Returns the request to enqueue: the latest.
 */
export function planHomeRetry(op: HomeOperation, now: number): HomeOperation['request'] {
  if (op.retryAt !== undefined && now >= op.retryAt) {
    const retry = structuredClone(op.request);
    retry.payload.requestId = projectionRequestId([op.request.payload.requestId, op.retries.length + 1]);
    op.retries.push(retry);
    op.retryAt = now + Math.min(60_000, 1000 * 2 ** Math.min(op.retries.length, 6));
  }
  return op.retries.at(-1) ?? op.request;
}
/** The enqueue of the latest request succeeded: the first retry is due a second later. */
export function homeEnqueued(op: HomeOperation, now: number): void {
  op.retryAt ??= now + 1000;
}
/**
 * Settles the operation with a terminal readback: `applied` or `idempotent` applies it and readies its Bot at that revision;
 * any other status fails it and publishes `persona-failed:<sequence>`.
 */
export function applyHomeTerminal(state: CollaborationState, op: HomeOperation, terminal: HomeReadback, publish: Publish): void {
  if (terminal.status === 'applied' || terminal.status === 'idempotent') {
    op.status = 'applied';
    const bot = state.team.bots[op.botId]!;
    if (bot.revision === op.request.payload.agentRef.profileRevision) bot.readyRevision = bot.revision;
  } else {
    op.status = 'failed'; op.error = terminal.status;
    publish(`persona-failed:${op.sequence}`, json({ owner: op.botId, revision: op.request.payload.agentRef.profileRevision, reason: op.error, recoverable: true }));
  }
}
/** A flush step threw: the operation keeps `pending` with the error. */
export function failHomeFlush(op: HomeOperation, error: unknown): void {
  op.error = String(error instanceof Error ? error.message : error);
}
function projection(state: CollaborationState, bot: BotProfile): void {
  const value = profileProjection(bot);
  const requestId = projectionRequestId([bot.id, bot.revision]);
  state.team.homeOperations.push({ sequence: ++state.sequence, botId: bot.id, status: 'pending', retries: [], request: {
    deviceId: bot.execution.deviceId, payload: { requestId,
      agentRef: { agentId: bot.id, profileRevision: bot.revision }, projectionHash: `sha256:${hash(value)}`, projection: value },
  } });
}
/** Every new Bot gets its `main` thread in the same write (ADR-057 D1, D9). */
export function addBot(state: CollaborationState, bot: BotProfile, now: number): BotProfile {
  state.team.bots[bot.id] = bot;
  addMainThread(state, bot.id, now);
  return bot;
}
export interface BotProfileUpdate {
  readonly botId: string;
  readonly name?: string;
  readonly role?: string;
  readonly persona?: string;
  readonly model?: string;
}
type BotSelections = Pick<BotProfile, 'skills' | 'toolsets'>;
export function composeBotExecution(base: BotExecutionTemplate | undefined, { skills, toolsets }: BotSelections,
  previous?: ExecutionTemplate): ExecutionTemplate {
  if (!base) {
    if (!previous) throw new Error('Unavailable model');
    // #1357: Turns stay blocked until the raw template returns. The stored execution still carries the old selections.
    return structuredClone(previous);
  }
  const { logicalModelId: _profile, modelProfile: _modelProfile, ...execution } = structuredClone(base);
  return withBotToolsets(withBotSkills(execution, skills), toolsets);
}
function applyBotUpdate(state: CollaborationState, action: BotProfileUpdate, models: Record<string, ExecutionTemplate>,
  selections?: BotSelections): void {
  const bot = activeBot(state.team, action.botId);
  const model = action.model ?? bot.model;
  const revision = (BigInt(bot.revision) + 1n).toString();
  if (BigInt(revision) > 9223372036854775807n) throw new Error('Profile revision limit');
  const { skills, toolsets } = selections ?? bot;
  const execution = composeBotExecution(models[model], { skills, toolsets }, bot.execution);
  // Model selection cannot move the Bot home to another device.
  execution.deviceId = bot.execution.deviceId;
  execution.payload.agentRef = { agentId: bot.id, profileRevision: revision };
  Object.assign(bot, { name: action.name ?? bot.name, role: action.role ?? bot.role, persona: action.persona ?? bot.persona,
    model, revision, readyRevision: null, execution });
  if (skills?.length) bot.skills = [...skills];
  else delete bot.skills;
  if (toolsets?.length) bot.toolsets = [...toolsets];
  else delete bot.toolsets;
  projection(state, bot);
}
export function updateBot(state: CollaborationState, action: BotProfileUpdate, models: Record<string, ExecutionTemplate>): void {
  applyBotUpdate(state, action, models);
}
/**
 * The `teamBot` port of a team snapshot (#739 Q4c). A new Bot gets the snapshot id and its first projection.
 * A profile change takes `applyBotUpdate`, so it queues the same persona projection (T4).
 * Host persona mode (#879): the Bot takes the Host's profile revision and no projection is queued.
 */
export function writeSnapshotBot(state: CollaborationState, row: TeamSnapshotBot, models: Record<string, ExecutionTemplate>, now: number): void {
  const write = state.team.external?.persona ? writeHostProfile : writeOwnProfile;
  write(state, state.team.bots[row.id], row, models, now);
  // Not in the persona projection, so a change of it is no profile change.
  const bot = state.team.bots[row.id]!;
  if (row.dreaming === false) bot.dreaming = false;
  else delete bot.dreaming;
}
function writeOwnProfile(state: CollaborationState, bot: BotProfile | undefined, row: TeamSnapshotBot, models: Record<string, ExecutionTemplate>,
  now: number): void {
  const { skills, toolsets } = row;
  if (bot) {
    if (bot.name !== row.name || bot.role !== row.role || bot.persona !== row.persona || bot.model !== row.model
      || !same(bot.skills ?? [], skills ?? []) || !same(bot.toolsets ?? [], toolsets ?? [])) {
      applyBotUpdate(state, { botId: row.id, name: row.name, role: row.role, persona: row.persona, model: row.model }, models, row);
    }
    return;
  }
  const execution = composeBotExecution(models[row.model], row);
  execution.payload.agentRef = { agentId: row.id, profileRevision: '1' };
  const created: BotProfile = { id: row.id, name: row.name, role: row.role, persona: row.persona, model: row.model,
    mainBot: false, archived: false, revision: '1', readyRevision: null, autonomy: DEFAULT_AUTONOMY,
    ...(skills?.length ? { skills: [...skills] } : {}), ...(toolsets?.length ? { toolsets: [...toolsets] } : {}), execution };
  addBot(state, created, now);
  projection(state, created);
}
/**
 * Re-projects the Host's execution templates onto each unarchived Bot, a suspended one too (#1357). A Bot keeps its device,
 * and its agentRef follows its profile. A Bot whose model has no template keeps its stored one, and the freeze holds its Turns
 * with `Unavailable model` until the Host provides it. No profile field changes and no persona projection is queued.
 * A template whose merged skills or toolsets fail validation refuses the whole call before any write.
 */
export function applyModels(state: CollaborationState, models: Readonly<Record<string, ExecutionTemplate>>): void {
  const updates: Array<[BotProfile, ExecutionTemplate]> = [];
  for (const bot of Object.values(state.team.bots)) {
    const base = models[bot.model];
    if (bot.archived || !base) continue;
    const execution = composeBotExecution(base, bot);
    execution.deviceId = bot.execution.deviceId;
    execution.payload.agentRef = { agentId: bot.id, profileRevision: bot.revision };
    updates.push([bot, execution]);
  }
  for (const [bot, execution] of updates) bot.execution = execution;
}
/**
 * Host persona mode (#879). The revision never goes back, and a profile change needs a newer revision. A newer revision
 * keeps `readyRevision` at the last revision that the Host reported ready: its Turns wait for `persona_ready` of the new revision.
 */
function writeHostProfile(state: CollaborationState, bot: BotProfile | undefined, row: TeamSnapshotBot, models: Record<string, ExecutionTemplate>,
  now: number): void {
  const revision = row.profileRevision!;
  const { skills, toolsets } = row;
  if (bot) {
    const changed = bot.name !== row.name || bot.role !== row.role || bot.persona !== row.persona || bot.model !== row.model
      || !same(bot.skills ?? [], skills ?? []) || !same(bot.toolsets ?? [], toolsets ?? []);
    if (BigInt(revision) < BigInt(bot.revision)) throw new Error(`Profile revision ${revision} of ${row.id} is older than ${bot.revision}`);
    if (revision === bot.revision) {
      if (changed) throw new Error(`A profile change of ${row.id} needs a newer profile revision`);
      return;
    }
  }
  const execution = composeBotExecution(models[row.model], row, bot?.execution);
  // Model selection cannot move the Bot home to another device.
  if (bot) execution.deviceId = bot.execution.deviceId;
  execution.payload.agentRef = { agentId: row.id, profileRevision: revision };
  const fields = { name: row.name, role: row.role, persona: row.persona, model: row.model, revision, execution };
  if (bot) {
    Object.assign(bot, fields);
    if (skills?.length) bot.skills = [...skills];
    else delete bot.skills;
    if (toolsets?.length) bot.toolsets = [...toolsets];
    else delete bot.toolsets;
  } else {
    addBot(state, { id: row.id, ...fields, mainBot: false, archived: false, readyRevision: null, autonomy: DEFAULT_AUTONOMY,
      ...(skills?.length ? { skills: [...skills] } : {}), ...(toolsets?.length ? { toolsets: [...toolsets] } : {}) }, now);
  }
}
export function applyManagement(state: CollaborationState, actor: string, taskId: string, outcome: BotTurnOutcome,
  accept: (action: string, work: () => void) => void): void {
  const team = state.team;
  const managed = (kind: string, work: () => void) => accept(kind, () => { requireMain(team, actor); work(); });
  if (outcome.team_note) managed('team_note', () => {
    if (team.notes.length >= TEAM_NOTE_LIMIT) throw new Error('Team note limit is 20');
    team.notes.push({ id: hash([taskId, 'team_note']), text: outcome.team_note!.text });
  });
}
export function same(value: unknown, other: unknown): boolean { return canonical(value) === canonical(other); }
