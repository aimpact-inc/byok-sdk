import { buildHandoffPack, type HandoffPackBudgets, type HandoffTurn } from '@byok-sdk/protocol';
import { TURN_SOURCES, type Card, type Json, type MessageRef, type Question, type Rejection, type Turn } from './turn.js';
import { HISTORY_MAX_ITEMS, HISTORY_MAX_BYTES, HISTORY_OMITTED_NOTICE, historyWindow, fitHistory } from './history.js';
import { systemPrompt, turnRole, type ContextRoutine, type ContextState, type ProviderSummary } from './schema.js';
import { autonomyOf } from './autonomy.js';
import { forwardRefs, isMainThread, reactionMessageKey, THREAD_BACKGROUND_TURNS, threadOverview, threadRemembers, type ThreadOverviewEntry, type ThreadOverviewMeta, type ThreadsState } from './threads.js';
import { consumedThreadReports, latestThreadReport, renderThreadReportSummary } from './mailbox.js';
import { assertCrossBotResourcePolicy, DEFAULT_CROSS_BOT_RESOURCE_POLICY, projectRosterEntry, type CrossBotResourcePolicy } from './context-scope.js';

export const DEFAULT_INSTRUCTION_MAX_BYTES = 65_536;
/** Roster entry: 64-byte id, name <= 40 and role <= 80 code points at 6 bytes each, keys. */
export const ROSTER_ENTRY_MAX_BYTES = 848;
/** historyWindow with its notice, and the keys of truncated arrays. */
export const CONTEXT_FIXED_MAX_BYTES = 1024;
const TEAM_BOT_LIMIT = 24;

/** UTF-8 bytes of the instruction parts around the Request and ContextPack sections. */
export function instructionOverhead(prompt: string): number {
  return Buffer.byteLength(`${prompt}\n\nRequest:\n\n\nContextPack:\n`, 'utf8');
}
/** Construction floor: prompt overhead plus fixed ContextPack roster and window framing. */
export function minimumInstructionBytes(prompt: string): number {
  return instructionOverhead(prompt) + TEAM_BOT_LIMIT * ROSTER_ENTRY_MAX_BYTES + CONTEXT_FIXED_MAX_BYTES;
}

/**
 * The frozen ContextPack and instruction as pure rules (#739 D1). The caller gives the history; no function
 * here reads stored Turn rows. A Host can read the history from the device ledger or from an external authority.
 */
/**
 * One Bot's history, oldest first. `turns` holds the current Turn; the Turn id selects it.
 * For a frozen Bot Turn, give only this Bot's rows: its Turns, the cards and questions of its Turns,
 * and its rejected actions that no Turn consumed.
 */
export interface ContextHistory {
  readonly turns: readonly (Turn | ContextTurn)[]; readonly cards: readonly Card[]; readonly questions: readonly Question[];
  readonly rejected: readonly Rejection[];
  /**
   * ADR-057 D4: the background of a thread's first Turn, trimmed first when the budget is short. A `bot` thread gets the
   * last THREAD_BACKGROUND_TURNS Turns of the thread that opened it, from the same history source.
   */
  readonly background?: readonly unknown[];
  /**
   * #2751: brief suffix showing the Bot's own past reactions on human input Turns in this thread, keyed by Turn id.
   * Appended to the message line in `handoffTurn` so the Bot sees what it already reacted to without a separate section.
   */
  readonly turnReactions?: Readonly<Record<string, string>>;
  readonly threadDigest?: {
    readonly conclusions: { turnId: string; conclusion: string; summary?: string }[];
    readonly openItems: { kind: 'question' | 'card'; id: string; summary: string }[];
    readonly forwards?: { turnId: string; request: string }[];
  };
}
/**
 * One history row of a ContextPack. An external history authority gives its rows in this shape (#739 Q4a).
 * `reply` is the reply text that the user saw for this Turn (#1318). Only an external authority gives it; K8 stores no reply text.
 */
export interface ContextTurn {
  id: string; root: string;
  /** ADR-057 D4: the row's thread. A row of another thread refuses the whole history. */
  threadId: string;
  source: Turn['source']; request: string; status: Turn['status'];
  conclusion?: string; outcomeSummary: string[]; reply?: string;
  forwardedFrom?: MessageRef;
  /** Host clock epoch milliseconds when the Turn concluded, as `Turn.endedAt`. A dream dates the Turn's facts by it. */
  endedAt?: number;
  /** Authoritative per-thread Turn ordinal (Settled #16 / GK4B2-014 ClearContext filtering on injected history). */
  ordinal?: number;
}
const SOURCES = new Set<string>(TURN_SOURCES);
const STATUSES = new Set<string>(['queued', 'processing', 'succeeded', 'failed', 'blocked', 'delivered']);
const MAX_DATE_MS = 8.64e15;
/**
 * Checks rows from an external authority. A row in another shape, or of another thread than `threadId`, refuses the whole
 * history. `threadId: null` admits any thread: a dream reads every thread of its Bot.
 */
export function contextTurns(value: unknown, threadId: string | null): ContextTurn[] {
  const fail = (): never => { throw new Error('Invalid injected history'); };
  if (!Array.isArray(value)) fail();
  return (value as unknown[]).map(row => {
    const r = (row ?? fail()) as Record<string, unknown>;
    const text = (key: string) => typeof r[key] === 'string' ? r[key] as string : fail();
    if (!SOURCES.has(text('source')) || !STATUSES.has(text('status'))
      || r.conclusion !== undefined && typeof r.conclusion !== 'string' || r.reply !== undefined && typeof r.reply !== 'string'
      || !Array.isArray(r.outcomeSummary) || r.outcomeSummary.some(key => typeof key !== 'string')
      || r.endedAt !== undefined && !(Number.isSafeInteger(r.endedAt) && (r.endedAt as number) >= 0 && (r.endedAt as number) <= MAX_DATE_MS)
      || r.ordinal !== undefined && !(Number.isSafeInteger(r.ordinal) && (r.ordinal as number) >= 0)) fail();
    let forwardedFrom: MessageRef | undefined;
    if (r.forwardedFrom !== undefined) {
      if (r.forwardedFrom === null || typeof r.forwardedFrom !== 'object' || Array.isArray(r.forwardedFrom)) fail();
      const ref = r.forwardedFrom as Record<string, unknown>;
      if (typeof ref.turnId !== 'string' || (ref.inputId !== undefined && typeof ref.inputId !== 'string')) fail();
      forwardedFrom = { turnId: ref.turnId as string, ...(ref.inputId === undefined ? {} : { inputId: ref.inputId as string }) };
    }
    if (threadId !== null && text('threadId') !== threadId) fail();
    return { id: text('id'), root: text('root'), threadId: text('threadId'), source: r.source as Turn['source'], request: text('request'),
      status: r.status as Turn['status'], ...(r.conclusion === undefined ? {} : { conclusion: r.conclusion as string }),
      outcomeSummary: [...r.outcomeSummary as string[]], ...(r.reply === undefined ? {} : { reply: r.reply as string }),
      ...(forwardedFrom === undefined ? {} : { forwardedFrom }), ...(r.endedAt === undefined ? {} : { endedAt: r.endedAt as number }),
      ...(r.ordinal === undefined ? {} : { ordinal: r.ordinal as number }) };
  });
}
/**
 * One history row from a `bot-turn:<id>` projection value and the reply text that the user saw, for an external authority.
 * The row passes `contextTurns`.
 */
export function historyRowFromTurn(projection: Turn & { readonly owner: string; readonly reply?: string }): ContextTurn {
  const { conclusion, ...row } = contextTurn(projection);
  return { ...row, ...(conclusion === undefined ? {} : { conclusion }) };
}
function contextTurn(turn: Turn | ContextTurn): ContextTurn & { conclusion: string | undefined } {
  return { id: turn.id, root: turn.root, threadId: turn.threadId, source: turn.source, request: turn.request, status: turn.status, conclusion: turn.conclusion,
    outcomeSummary: 'outcomeSummary' in turn ? [...turn.outcomeSummary]
      : turn.outcome && typeof turn.outcome === 'object' && !Array.isArray(turn.outcome) ? Object.keys(turn.outcome) : [],
    ...('reply' in turn && turn.reply !== undefined ? { reply: turn.reply } : {}),
    ...(turn.forwardedFrom === undefined ? {} : {
      forwardedFrom: { turnId: turn.forwardedFrom.turnId, ...(turn.forwardedFrom.inputId === undefined ? {} : { inputId: turn.forwardedFrom.inputId }) },
    }),
    ...(turn.endedAt === undefined ? {} : { endedAt: turn.endedAt }),
    ...(turn.ordinal === undefined ? {} : { ordinal: turn.ordinal }) };
}

/** Settled #16 / GK4B2-014: enforces ClearContext consistently on stored turns, injected history, and fresh-session digest. */
function threadRemembersContextRow(
  thread: ThreadsState['threads'][string] | undefined,
  row: Pick<Turn | ContextTurn, 'id' | 'endedAt' | 'ordinal'>,
  storedTurns: Readonly<Record<string, Turn>>,
): boolean {
  if (!thread?.cleared) return true;
  if (thread.cleared.waitingTurnIds.includes(row.id)) return true;
  const ordinal = row.ordinal ?? storedTurns[row.id]?.ordinal;
  if (ordinal !== undefined) return ordinal > thread.cleared.afterOrdinal;
  if (row.endedAt !== undefined) return row.endedAt > thread.cleared.at;
  return false;
}
/** Brief inline suffix of the Bot's own past reactions on a human input Turn, or undefined when none exist (#2751). */
export function turnReactionNote(
  turn: Pick<Turn, 'id' | 'source' | 'inputIds'>,
  reactions: Readonly<ThreadsState['reactions']> | undefined,
): string | undefined {
  if (!reactions || turn.source !== 'user') return undefined;
  if (turn.inputIds) {
    const parts = turn.inputIds.flatMap(inputId => {
      const key = reactionMessageKey({ turnId: turn.id, inputId });
      const emoji = Object.hasOwn(reactions, key) ? reactions[key] : undefined;
      return emoji?.length ? [`${inputId}=${emoji.join(' ')}`] : [];
    });
    return parts.length ? `[reacted: ${parts.join(', ')}]` : undefined;
  }
  const key = reactionMessageKey({ turnId: turn.id, inputId: turn.id });
  const emoji = Object.hasOwn(reactions, key) ? reactions[key] : undefined;
  return emoji?.length ? `[reacted: ${emoji.join(' ')}]` : undefined;
}
/**
 * One history row as a turn of the handoff pack. Its text goes in `lines`, and the rest stays whole in `meta`. `dated` adds
 * `endedAt` as an ISO time when the row has one: a dream dates facts by it, and a row without it stays undated.
 */
export function handoffTurn(turn: Turn | ContextTurn, reactions?: string, dated = false): HandoffTurn {
  const { id, root, threadId: _thread, source, request, status, conclusion, outcomeSummary, reply, endedAt } = contextTurn(turn);
  const text = reactions ? `${request} ${reactions}` : request;
  return { lines: [{ speaker: source, text }, ...(reply === undefined ? [] : [{ speaker: 'bot', text: reply }])],
    meta: { id, root, status, ...(conclusion === undefined ? {} : { conclusion }), outcomeSummary,
      ...(dated && endedAt !== undefined ? { endedAt: new Date(endedAt).toISOString() } : {}) } };
}
/** The bytes of a pack of `turns` turns with nothing in it. */
export function handoffFrameBytes(turns: number): number {
  return Buffer.byteLength(JSON.stringify({ omittedTurns: turns, earlier: [], recent: [] }), 'utf8');
}
const RESERVED_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  'teamNotes', 'roster', 'rejectedActions', 'thread', 'threads', 'providers', 'reports', 'routines',
  'history', 'historyWindow', 'questions', 'cards', 'threadBackground', 'threadDigest', 'messageRefs',
  'omittedTurns', 'earlier', 'recent',
]);

function validatedExtraContext(extra: Readonly<Record<string, Json>>): Record<string, Json> {
  const checked: Record<string, Json> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (RESERVED_CONTEXT_KEYS.has(key)) {
      throw new Error(`Host contextSection key ${JSON.stringify(key)} collides with a reserved ContextPack field`);
    }
    checked[key] = value;
  }
  return checked;
}

/** Optional Host-supplied coordinator ContextPack inputs for `main` Turns (ADR-057 D2, D7; ADR-064 D4). */
export interface CoordinatorContext {
  readonly providers?: readonly ProviderSummary[];
  readonly threadMeta?: Readonly<Record<string, ThreadOverviewMeta>>;
  /** Resolves authoritative terminal text (`task.complete` finalMessage/summary or `task.fail` reason) for render-on-read reports. */
  readonly resolveReportText?: (turnId: string) => string | undefined;
}
export function turnContext<R extends ContextRoutine>(state: ContextState, history: ContextHistory, turn: Turn, turnLimit = HISTORY_MAX_ITEMS,
  maxBytes = HISTORY_MAX_BYTES, routines: readonly R[] = [], handoff = DEFAULT_HANDOFF_BUDGETS,
  crossBotResourcePolicy: CrossBotResourcePolicy = DEFAULT_CROSS_BOT_RESOURCE_POLICY, coordinator?: CoordinatorContext,
  extraContext?: Readonly<Record<string, Json>>) {
  const peerPolicy = assertCrossBotResourcePolicy(crossBotResourcePolicy);
  const team = state.team;
  const ownRejections = history.rejected;
  const { fields: threadFields, overview } = threadContext(state, turn, coordinator);
  const shared = { teamNotes: team.notes,
    roster: Object.values(team.bots).filter(b => !b.archived).map(b => projectRosterEntry(b, turn.botId, peerPolicy)),
    rejectedActions: ownRejections.slice(-turnLimit),
    ...threadFields,
    ...(extraContext ? validatedExtraContext(extraContext) : {}) };
  // ADR-057 D7: when over budget, trim `main` thread-overview summaries first (latestOwnerInput, latestReportSummary, then
  // openingRequest, least-urgent entries first), keeping thread id/title/status/reason/provider intact.
  const trimFirst: Array<() => boolean> = [];
  if (overview.length) {
    for (let i = overview.length - 1; i >= 0; i--) {
      trimFirst.push(() => {
        if (overview[i]!.latestOwnerInput === undefined) return false;
        delete overview[i]!.latestOwnerInput;
        return true;
      });
    }
    for (let i = overview.length - 1; i >= 0; i--) {
      trimFirst.push(() => {
        if (overview[i]!.latestReportSummary === undefined) return false;
        delete overview[i]!.latestReportSummary;
        return true;
      });
    }
    for (let i = overview.length - 1; i >= 0; i--) {
      trimFirst.push(() => {
        if (overview[i]!.openingRequest === undefined) return false;
        delete overview[i]!.openingRequest;
        return true;
      });
    }
  }
  const background = history.background ? [...history.background] : undefined;
  const digest = history.threadDigest
    ? {
      conclusions: [...history.threadDigest.conclusions],
      openItems: [...history.threadDigest.openItems],
      ...(history.threadDigest.forwards ? { forwards: [...history.threadDigest.forwards] } : {}),
    }
    : undefined;
  const leading = [
    ...(background ? [background] : []),
    ...(digest ? [digest.conclusions, digest.openItems, ...(digest.forwards ? [digest.forwards] : [])] : []),
  ];
  return contextPack(history, turnLimit, turn.id, maxBytes, true, { ...shared,
    ...(background ? { threadBackground: background } : {}), ...(digest ? { threadDigest: digest } : {}) },
    { leading, ...(trimFirst.length ? { trimFirst } : {}) },
    routines.filter(row => row.owner === turn.botId), handoff);
}
/**
 * ADR-057 D2 / D7: the Turn's own thread, plus on coordinator (`main`) Turns the shared `threads` overview and Host-supplied
 * `providers` summaries. The thread record is the only source of its title.
 */
function threadContext(state: ContextState, turn: Turn, coordinator?: CoordinatorContext): {
  fields: Record<string, unknown>;
  overview: ThreadOverviewEntry[];
} {
  const thread = state.threads[turn.threadId];
  if (!thread) return { fields: {}, overview: [] };
  const refs = forwardRefs(turn);
  const main = isMainThread(state, turn.botId, turn.threadId);
  let mergedMeta = coordinator?.threadMeta;
  if (main && state.mailbox) {
    const augmented: Record<string, ThreadOverviewMeta> = { ...coordinator?.threadMeta };
    for (const row of Object.values(state.threads)) {
      if (row.botId !== turn.botId || row.state !== 'open' || row.origin === 'main') continue;
      if (augmented[row.id]?.latestReportSummary !== undefined) continue;
      const latest = latestThreadReport(state, row.id);
      if (latest) augmented[row.id] = { ...augmented[row.id], latestReportSummary: renderThreadReportSummary(state, latest, coordinator?.resolveReportText) };
    }
    mergedMeta = augmented;
  }
  const overview = main ? threadOverview(state, turn.botId, mergedMeta).map(entry => ({ ...entry })) : [];
  const providers = main && coordinator?.providers?.length ? coordinator.providers.map(entry => ({ ...entry })) : [];
  const consumed = main && turn.source !== 'thread_report' ? consumedThreadReports(state, turn.id) : [];
  const reports = consumed.map(report => ({
    threadId: report.threadId,
    title: state.threads[report.threadId]?.title ?? report.threadId,
    status: report.status,
    ...(report.reason === undefined ? {} : { reason: report.reason }),
    turnId: report.turnId,
    summary: renderThreadReportSummary(state, report, coordinator?.resolveReportText),
    ...(report.memoryWarning === undefined ? {} : { memoryWarning: report.memoryWarning }),
  }));
  return {
    overview,
    fields: {
      thread: { id: thread.id, title: thread.title, origin: thread.origin, ...(thread.provider === undefined ? {} : { provider: thread.provider }) },
      ...(refs.length ? { messageRefs: refs } : {}),
      ...(overview.length ? { threads: overview } : {}),
      ...(providers.length ? { providers } : {}),
      ...(reports.length ? { reports } : {}),
    },
  };
}
export interface InstructionLimits {
  turnLimit: number;
  /** The Request and the ContextPack without its Bot `history`. */
  contextMaxBytes: number;
  instructionMaxBytes: number;
  /** The Bot `history`. Default: `DEFAULT_HANDOFF_BUDGETS`. */
  handoff?: HandoffPackBudgets;
}
/**
 * The frozen instruction.
 * `actions` narrows the Bot Turn prompt to those actions (`promptActions`). Absent: `SYSTEM_PROMPT`.
 */
export function turnInstruction<R extends ContextRoutine>(state: ContextState, history: ContextHistory, turn: Turn, limits: InstructionLimits,
  routines: readonly R[] = [], actions?: readonly string[],
  crossBotResourcePolicy: CrossBotResourcePolicy = DEFAULT_CROSS_BOT_RESOURCE_POLICY, coordinator?: CoordinatorContext, hostInstruction?: string,
  extraContext?: Readonly<Record<string, Json>>) {
  const role = turnRole(state, turn.botId, turn);
  const basePrompt = systemPrompt(actions, role);
  const modePrompt = autonomyOf(state.team.bots[turn.botId]) === 'observe'
    ? `${basePrompt}\n\nYou are in observe mode. Autonomous actions (autonomous open_thread, create_routine) are recorded as observations instead of executed; owner-input open_thread runs directly.`
    : basePrompt;
  const prompt = withHostInstruction(modePrompt, hostInstruction);
  const request = turn.request;
  const context = turnContext(state, history, turn, limits.turnLimit, limits.contextMaxBytes, routines, limits.handoff, crossBotResourcePolicy, coordinator, extraContext);
  return { context, instruction: `${prompt}\n\nRequest:\n${request}\n\nContextPack:\n${JSON.stringify(context)}` };
}
/**
 * The Host's base instruction (the `instruction` of the Bot's execution template) follows K8's role prompt on every Bot
 * Turn, on every runtime: it is where a Host says how its product presents answers, such as its widgets. Blank: none.
 */
export function withHostInstruction(prompt: string, hostInstruction: string | undefined): string {
  const host = hostInstruction?.trim();
  return host ? `${prompt}\n\n${host}` : prompt;
}
/** The stored Turn and row tables that a Bot's history selects from. */
export interface BotHistoryState {
  readonly threads: Readonly<ThreadsState['threads']>; readonly turns: Readonly<Record<string, Turn>>; readonly cards: Readonly<Record<string, Card>>;
  readonly questions: Readonly<Record<string, Question>>; readonly rejected: readonly Rejection[];
  readonly reactions?: Readonly<ThreadsState['reactions']>;
}
/**
 * The thread that a Turn's background reads (D4): the parent thread of a `bot` thread's first Turn. Any other Turn reads none.
 */
export function backgroundThread(state: Pick<ThreadsState, 'threads'>, turn: Pick<Turn, 'source' | 'threadId'>): string | undefined {
  return turn.source === 'thread_open' && turn.threadId !== undefined ? state.threads[turn.threadId]?.parentThreadId : undefined;
}
/**
 * One thread's history in ledger order (ADR-057 D4): the Turns, cards, questions and unconsumed rejected actions of the
 * Turn's own Bot and thread. `turn` takes its stored
 * position, or comes last when it is not stored. Select within the thread boundary before applying any count or byte window.
 * `injected` and `injectedBackground` are rows from an external authority; a row of another thread refuses the history.
 */
export function botHistory(state: BotHistoryState, turn: Turn, injected?: readonly ContextTurn[],
  injectedBackground?: readonly ContextTurn[]): ContextHistory {
  const mine = (row: Pick<Turn, 'botId' | 'threadId'> | undefined) => row?.botId === turn.botId && row.threadId === turn.threadId;
  const own = <T extends { turnId: string }>(rows: Readonly<Record<string, T>>) => Object.values(rows).filter(row => mine(state.turns[row.turnId]));
  if (injected?.some(row => row.threadId !== turn.threadId)) throw new Error('Invalid injected history');
  const parent = backgroundThread(state, turn);
  if (injectedBackground?.some(row => row.threadId !== parent)) throw new Error('Invalid injected history');
  const threadRow = state.threads[turn.threadId];
  const threadTurns = Object.values({ ...Object.fromEntries(Object.entries(state.turns).filter(([, row]) => mine(row) && threadRemembers(threadRow, row))), [turn.id]: turn });
  const parentThread = parent === undefined ? undefined : state.threads[parent];
  const background = parent === undefined ? undefined
    : (injectedBackground ?? Object.values(state.turns).filter(row => row.botId === turn.botId && row.threadId === parent))
      .filter(row => threadRemembersContextRow(parentThread, row, state.turns))
      .slice(-THREAD_BACKGROUND_TURNS).map(row => handoffTurn(row));
  const turnReactions: Record<string, string> = {};
  if (state.reactions) {
    for (const row of threadTurns) {
      const note = turnReactionNote(row, state.reactions);
      if (note) turnReactions[row.id] = note;
    }
  }
  const cardRemembered = (card: Card): boolean => {
    const isOpen = card.state === 'pending' || (card.state === 'confirmed' && card.result === undefined && card.error === undefined && card.outcome === undefined);
    if (isOpen) return true;
    const origin = state.turns[card.turnId];
    return origin ? threadRemembers(threadRow, origin) : !threadRow?.cleared;
  };
  const questionRemembered = (question: Question): boolean => {
    if (question.answer === undefined && !question.closed) return true;
    const origin = state.turns[question.turnId];
    return origin ? threadRemembers(threadRow, origin) : !threadRow?.cleared;
  };
  return {
    // Injected rows replace the stored Turns, honoring the same ClearContext boundary (GK4B2-014). The current Turn always comes from this ledger.
    turns: injected
      ? [...injected.filter(row => row.id !== turn.id && threadRemembersContextRow(threadRow, row, state.turns)), turn]
      : threadTurns,
    cards: own(state.cards).filter(cardRemembered),
    questions: own(state.questions).filter(questionRemembered),
    rejected: state.rejected.filter(rejection => rejection.botId === turn.botId && rejection.threadId === turn.threadId && !rejection.consumedBy),
    ...(background ? { background } : {}), ...(Object.keys(turnReactions).length ? { turnReactions } : {}),
  };
}
const FORWARD_DIGEST_MAX_BYTES = 2048;

function cutUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '…';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  return out + suffix;
}
/**
 * The frozen instruction of a Bot Turn, from its own history.
 * `injected` is the Bot's earlier history from an external authority. Cards, questions and rejected actions stay Host state.
 * `actions` narrows the prompt, as in `turnInstruction`.
 */
export function botTurnInstruction<R extends ContextRoutine>(state: ContextState & BotHistoryState, turn: Turn, limits: InstructionLimits,
  routines: readonly R[] = [], injected?: readonly ContextTurn[], actions?: readonly string[],
  injectedBackground?: readonly ContextTurn[],
  crossBotResourcePolicy: CrossBotResourcePolicy = DEFAULT_CROSS_BOT_RESOURCE_POLICY, coordinator?: CoordinatorContext,
  sessionMode?: 'fresh' | 'resume', hostInstruction?: string, extraContext?: Readonly<Record<string, Json>>) {
  let history = botHistory(state, turn, injected, injectedBackground);
  if (sessionMode && turn.threadId !== undefined) {
    const threadRow = state.threads[turn.threadId];
    const previous = Object.values(state.turns)
      .filter(row => row.id !== turn.id && row.threadId === turn.threadId && row.endSeq !== undefined && threadRemembers(threadRow, row))
      .sort((a, b) => a.endSeq! - b.endSeq!);
    const last = previous.at(-1);
    if (sessionMode === 'resume') {
      const checkpoint = history.turns.findIndex(row => row.id === last?.id);
      const delta = checkpoint < 0 ? [] : history.turns.slice(checkpoint + 1).filter(row => row.id !== turn.id);
      const recent = new Set(delta.map(row => row.id));
      if (last) recent.add(last.id);
      history = { ...history, turns: [...delta, turn],
        cards: history.cards.filter(row => recent.has(row.turnId)), questions: history.questions.filter(row => recent.has(row.turnId)) };
    } else if (
      last
      || injected?.some(row => row.id !== turn.id && threadRemembersContextRow(threadRow, row, state.turns))
      || threadRow?.session
      || turn.sessionReset === 'resume_failed'
    ) {
      const reports = new Map(Object.values(state.mailbox?.reports ?? {}).map(report => [report.turnId, renderThreadReportSummary(state, report, coordinator?.resolveReportText)]));
      const completed = (injected ?? previous).filter(
        row => row.id !== turn.id && row.conclusion !== undefined && threadRemembersContextRow(threadRow, row, state.turns),
      );
      const bounded = completed.slice(-limits.turnLimit);
      const conclusions = bounded.map(row => {
        const summary = ('reply' in row ? row.reply : undefined) ?? reports.get(row.id);
        return { turnId: row.id, conclusion: row.conclusion!, ...(summary ? { summary } : {}) };
      });
      const forwards = bounded
        .filter(row => row.forwardedFrom !== undefined)
        .map(row => ({ turnId: row.id, request: cutUtf8(row.request, FORWARD_DIGEST_MAX_BYTES) }));
      const openItems: NonNullable<ContextHistory['threadDigest']>['openItems'] = [];
      for (const row of history.questions) if (row.answer === undefined && !row.closed) {
        openItems.push({ kind: 'question', id: row.id, summary: row.value.question });
      }
      for (const row of history.cards) if (row.state === 'pending' || row.state === 'confirmed' && row.conclusion === undefined) {
        openItems.push({ kind: 'card', id: row.id, summary: row.action.summary });
      }
      history = {
        ...history, turns: [turn], cards: [], questions: [],
        threadDigest: { conclusions, openItems, ...(forwards.length ? { forwards } : {}) },
      };
    }
  }
  return turnInstruction(state, history, turn, limits, routines, actions, crossBotResourcePolicy, coordinator, hostInstruction, extraContext);
}
export const DEFAULT_CONTEXT_MAX_BYTES = HISTORY_MAX_BYTES;
export const DEFAULT_CONTEXT_TURN_LIMIT = 12;
export const DEFAULT_HANDOFF_BUDGETS: HandoffPackBudgets = { recentBytes: 40 * 1024, earlyBytes: 6 * 1024, totalBytes: 46 * 1024 };

/**
 * Snapshot views include the candidate as the newest turn of `history.recent`; an empty `recent` means it did not fit.
 * Frozen turn views keep it in Request. `maxBytes` bounds everything but `history`, which `handoff` bounds.
 */
export function contextPack<T extends object = Record<never, never>, R = ContextRoutine>(history: ContextHistory, turnLimit = DEFAULT_CONTEXT_TURN_LIMIT,
  currentTurnId?: string, maxBytes = DEFAULT_CONTEXT_MAX_BYTES, separateRequest = false, shared: T = {} as T,
  fit: { leading?: unknown[][]; trimFirst?: readonly (() => boolean)[] } = {}, routines: readonly R[] = [], handoff = DEFAULT_HANDOFF_BUDGETS) {
  if (!Number.isSafeInteger(turnLimit) || turnLimit < 1) throw new Error('Invalid ContextPack turn limit');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid ContextPack byte budget');
  const turns = history.turns;
  const current = currentTurnId === undefined ? turns.at(-1) : turns.find(turn => turn.id === currentTurnId);
  if (currentTurnId !== undefined && !current) throw new Error('Missing ContextPack candidate');
  const earlier = turns.filter(turn => turn.id !== current?.id);
  const rows = (separateRequest || !current ? earlier : [...earlier, current])
    .map(row => handoffTurn(row, history.turnReactions?.[row.id]));
  const cards = [...history.cards], questions = [...history.questions];
  const pendingCard = (card: typeof cards[number]) => card.state === 'pending';
  const pendingQuestion = (question: typeof questions[number]) => question.answer === undefined && !question.closed;
  // Pending work has priority. Each category retains the K8a recent-12 bound.
  const recent = <T>(rows: T[], pending: (row: T) => boolean) => [
    ...rows.filter(row => !pending(row)), ...rows.filter(pending),
  ].slice(-Math.min(turnLimit, DEFAULT_CONTEXT_TURN_LIMIT));
  const selectedCards = recent(cards, pendingCard), selectedQuestions = recent(questions, pendingQuestion);
  const context = {
    ...shared,
    historyWindow: { ...historyWindow(turnLimit, maxBytes),
      omittedCards: cards.length - selectedCards.length, omittedQuestions: questions.length - selectedQuestions.length,
      omittedPendingCards: cards.filter(pendingCard).length - selectedCards.filter(pendingCard).length,
      omittedPendingQuestions: questions.filter(pendingQuestion).length - selectedQuestions.filter(pendingQuestion).length,
      omittedRejections: history.rejected.filter(row => !row.consumedBy).length - Math.min(turnLimit, history.rejected.filter(row => !row.consumedBy).length),
    },
    rejectedActions: history.rejected.filter(row => !row.consumedBy).slice(-turnLimit),
    questions: selectedQuestions, cards: selectedCards,
    routines: [...routines],
  };
  const notice = Buffer.byteLength(`${HISTORY_OMITTED_NOTICE} `, 'utf8');
  const fitted = fitHistory(context, separateRequest ? current!.request : '', [], notice, fit.leading, fit.trimFirst);
  const window = fitted.historyWindow;
  const pack = buildHandoffPack(rows, handoff);
  if (pack.omittedTurns > 0 && !window.notice?.startsWith(HISTORY_OMITTED_NOTICE)) {
    window.notice = [HISTORY_OMITTED_NOTICE, window.notice].filter(Boolean).join(' ');
  }
  return { ...fitted, history: pack };
}
