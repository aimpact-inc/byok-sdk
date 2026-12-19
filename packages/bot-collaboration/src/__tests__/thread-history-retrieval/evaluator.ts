/**
 * Deterministic evaluation helpers for #3327 (R7a): multi-turn thread scenarios,
 * UTF-8/token measurement, prefix/suffix cache-boundary accounting, and a test-local
 * single-thread read-only retrieval function bound to `botHistory`.
 *
 * No product code or storage format is modified here.
 */
import { createHash } from 'node:crypto';
import type { HandoffPackBudgets } from '@byok-sdk/protocol';
import {
  DEFAULT_CONTEXT_MAX_BYTES,
  DEFAULT_HANDOFF_BUDGETS,
  DEFAULT_INSTRUCTION_MAX_BYTES,
  botHistory,
  botTurnInstruction,
  contextTurns,
  type BotHistoryState,
  type ContextTurn,
  type CoordinatorContext,
} from '../../rules/context.js';
import { HISTORY_MAX_ITEMS } from '../../rules/history.js';
import { addMainThread, mainThreadId, ownerThreadId } from '../../rules/threads.js';
import type { Card, Question, Turn } from '../../rules/turn.js';
import { stateOf, type CollaborationState } from '../../model.js';
import { DEFAULT_PLAN, text as fixtureText } from '../ledger-history-benchmark/fixture.js';

export type RetrievalMode = 'full_pack' | 'fresh_digest' | 'resume_delta' | 'resume_failed';

export interface PlantedFact {
  readonly turnIndex: number;
  readonly turnId: string;
  readonly reqToken: string;
  readonly replyToken: string;
  readonly label: string;
}

export interface EvalScenario {
  readonly name: string;
  readonly turnCount: number;
  readonly state: CollaborationState;
  readonly mainThread: string;
  readonly currentTurn: Turn;
  readonly injectedRows: readonly ContextTurn[];
  readonly planted: readonly PlantedFact[];
  readonly pendingCardIds: readonly string[];
  readonly pendingQuestionIds: readonly string[];
  readonly earlyPendingCardId: string;
  readonly earlyPendingQuestionId: string;
  readonly forwardedTurnId: string;
  readonly forwardedSecretMarker: string;
  readonly siblingThreadId: string;
  readonly siblingSecretToken: string;
  readonly peerBotId: string;
  readonly peerSecretToken: string;
  readonly coordinator: CoordinatorContext;
}

export interface ScenarioOptions {
  readonly name: string;
  readonly turnCount: number;
  readonly requestBytes?: number;
  readonly replyBytes?: number;
  readonly plantedIndices?: readonly number[];
  readonly settledCardPairs?: number;
  readonly extraPendingCards?: number;
  readonly extraPendingQuestions?: number;
  readonly includeForward?: boolean;
  readonly forwardBytes?: number;
  readonly botId?: string;
}

export interface InstructionSplit {
  readonly stablePrefix: string;
  readonly dynamicSuffix: string;
  readonly stablePrefixBytes: number;
  readonly dynamicSuffixBytes: number;
  readonly totalBytes: number;
}

export interface ModeMetrics {
  readonly mode: RetrievalMode;
  readonly source: 'local_ledger' | 'external_history';
  readonly stablePrefixBytes: number;
  readonly dynamicSuffixBytes: number;
  readonly totalInputBytes: number;
  readonly estTokens: number;
  readonly cacheablePrefixRatio: number;
  readonly exactCrossTurnPrefixBytes: number;
  readonly exactCrossTurnPrefixRatio: number;
  readonly retrievalRoundTrips: number;
  readonly cumulativeInputBytes: number;
  readonly cumulativeEstTokens: number;
  readonly uncachedDeltaEstTokens: number;
  readonly turnaroundMs: number;
  readonly reqRecallHits: number;
  readonly replyRecallHits: number;
  readonly plantedTotal: number;
  readonly citationAccuracy: number;
  readonly omittedTurns: number;
  readonly omittedPendingCards: number;
  readonly omittedPendingQuestions: number;
  readonly droppedPendingCardsObserved: number;
  readonly droppedPendingQuestionsObserved: number;
  readonly omittedBackground: number;
  readonly metadataOverBudget: boolean;
  readonly notice: string | null;
}

export interface RetrievalMatch {
  readonly turnId: string;
  readonly source: Turn['source'];
  readonly status: Turn['status'];
  readonly field: 'request' | 'reply' | 'conclusion' | 'background';
  readonly snippet: string;
  readonly truncated: boolean;
}

export type RetrievalResult =
  | {
    readonly status: 'ok';
    readonly matches: readonly RetrievalMatch[];
    readonly pendingCards: readonly { readonly id: string; readonly turnId: string; readonly summary: string }[];
    readonly pendingQuestions: readonly { readonly id: string; readonly turnId: string; readonly summary: string }[];
    readonly missingTurns: readonly string[];
    readonly omittedTurnsNotice: string | null;
    readonly resultBytes: number;
    readonly totalMatchesInScope: number;
    readonly truncatedByBudget: boolean;
  }
  | {
    readonly status: 'unavailable';
    readonly reason: 'external_history_unavailable' | 'grant_revoked' | 'invalid_injected_history';
    readonly matches: readonly [];
    readonly pendingCards: readonly [];
    readonly pendingQuestions: readonly [];
    readonly missingTurns: readonly [];
    readonly omittedTurnsNotice: string;
    readonly resultBytes: number;
    readonly totalMatchesInScope: 0;
    readonly truncatedByBudget: false;
  };

export interface RetrievalRequest {
  readonly state: BotHistoryState;
  readonly turn: Turn;
  readonly query: string;
  readonly injected?: readonly ContextTurn[];
  readonly injectedBackground?: readonly ContextTurn[];
  readonly maxResults?: number;
  readonly maxBytes?: number;
  readonly snippetMaxBytes?: number;
  /** Test-only authority simulation switches; caller identity always comes from `turn`. */
  readonly authorityAvailable?: boolean;
  readonly grantRevoked?: boolean;
  readonly expectedTurnIds?: readonly string[];
  readonly checkPending?: boolean;
}

const REQUEST_SPLIT_MARKER = '\n\nRequest:\n';
const DEFAULT_RETRIEVAL_SNIPPET_BYTES = 240;
const DEFAULT_RETRIEVAL_MAX_BYTES = 4 * 1024;
const DEFAULT_RETRIEVAL_MAX_RESULTS = 6;

export const TRIAL_RETRIEVAL_TOOL_SPEC = [
  'HistoryRetrieval:',
  'You may call retrieve_thread_history(query) to search earlier turns inside your own current thread.',
  'Cross-thread, cross-bot, and ungranted references are denied. Missing or expired external history returns explicit unavailability.',
].join('\n');

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Coarse heuristic: `ceil(utf8Bytes / 4)` matches typical English/ASCII JSON within ~10-20%.
 * CJK text compresses differently per tokenizer (often ~1.5-2.5 UTF-8 bytes/token).
 * No live provider tokenizer or prompt-cache telemetry is available in unit benchmarks.
 */
export function estimateTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

/** Exact byte-length of the longest common UTF-8 prefix between two strings. */
export function commonPrefixBytes(a: string, b: string): number {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  const len = Math.min(bufA.length, bufB.length);
  let i = 0;
  while (i < len && bufA[i] === bufB[i]) i += 1;
  return i;
}

/** Splits a frozen instruction into its static prompt prefix and dynamic Request/ContextPack suffix. */
export function splitInstruction(instruction: string): InstructionSplit {
  const idx = instruction.indexOf(REQUEST_SPLIT_MARKER);
  if (idx < 0) {
    const totalBytes = utf8Bytes(instruction);
    return { stablePrefix: '', dynamicSuffix: instruction, stablePrefixBytes: 0, dynamicSuffixBytes: totalBytes, totalBytes };
  }
  const stablePrefix = instruction.slice(0, idx);
  const dynamicSuffix = instruction.slice(idx);
  const stablePrefixBytes = utf8Bytes(stablePrefix);
  const dynamicSuffixBytes = utf8Bytes(dynamicSuffix);
  return { stablePrefix, dynamicSuffix, stablePrefixBytes, dynamicSuffixBytes, totalBytes: stablePrefixBytes + dynamicSuffixBytes };
}

function makeBot(id: string, name: string, mainBot: boolean) {
  return {
    id,
    name,
    role: mainBot ? 'Coordinator' : 'Analyst',
    mainBot,
    archived: false,
    persona: '',
    model: 'default',
    revision: 'rev-1',
    readyRevision: 'rev-1',
    execution: { deviceId: 'device', payload: { agentRef: { agentId: id, profileRevision: 'rev-1' } } } as never,
    workspace: {
      resources: [{
        id: `res-${id}`,
        name: `${name} Vault`,
        kind: 'folder' as const,
        path: `/private/host/${id}/secret-path`,
        access: 'write' as const,
        available: true,
      }],
      confirmableActions: ['send_message'],
      watchSecrets: { [`${id.toUpperCase()}_API_TOKEN`]: 'in_worker' as const },
    },
  };
}

function paddedText(seed: string, prefix: string, totalBytes: number): string {
  const padBytes = Math.max(0, totalBytes - utf8Bytes(prefix));
  return padBytes > 0 ? `${prefix}${fixtureText(seed, padBytes)}` : prefix.slice(0, totalBytes);
}

function cutUtf8Simple(input: string, maxBytes: number): { text: string; truncated: boolean } {
  if (utf8Bytes(input) <= maxBytes) return { text: input, truncated: false };
  const suffix = '…';
  const budget = Math.max(0, maxBytes - utf8Bytes(suffix));
  let out = '';
  let used = 0;
  for (const ch of input) {
    const size = utf8Bytes(ch);
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  return { text: out + suffix, truncated: true };
}

function snippetAround(input: string, needle: string, maxBytes: number): { text: string; truncated: boolean } {
  const lower = input.toLowerCase();
  const pos = needle ? lower.indexOf(needle.toLowerCase()) : -1;
  if (pos < 0 || utf8Bytes(input) <= maxBytes) return cutUtf8Simple(input, maxBytes);
  const start = Math.max(0, pos - Math.floor(maxBytes / 3));
  const slice = input.slice(start);
  const cut = cutUtf8Simple(slice, maxBytes);
  return { text: start > 0 ? `…${cut.text}` : cut.text, truncated: true };
}

/**
 * Builds a deterministic multi-turn scenario reusing #3324 `DEFAULT_PLAN` byte shapes
 * (`requestBytes = 600`, `replyBytes = 2500`) without writing large SQLite files.
 */
export function buildEvalScenario(options: ScenarioOptions): EvalScenario {
  const botId = options.botId ?? 'main';
  const peerBotId = 'peer-bot';
  const requestBytes = options.requestBytes ?? DEFAULT_PLAN.requestBytes;
  const replyBytes = options.replyBytes ?? DEFAULT_PLAN.replyBytes;
  const plantedIndices = options.plantedIndices ?? [1, 3, 6, 12, Math.max(1, options.turnCount - 4)];
  const settledCardPairs = options.settledCardPairs ?? 12;
  const extraPendingCards = options.extraPendingCards ?? 0;
  const extraPendingQuestions = options.extraPendingQuestions ?? 0;
  const includeForward = options.includeForward ?? true;
  const forwardBytes = options.forwardBytes ?? 2_600;

  const state = stateOf({});
  state.team.bots = {
    [botId]: makeBot(botId, 'Captain', true),
    [peerBotId]: makeBot(peerBotId, 'PeerAnalyst', false),
  };
  state.team.notes = [{ id: 'note-1', text: 'Shared workspace note: keep citations exact.' }];

  const mainThread = addMainThread(state, botId, 1_000).id;
  const siblingThreadId = ownerThreadId(botId, 'sibling-exec-1');
  state.threads[siblingThreadId] = {
    id: siblingThreadId,
    botId,
    title: 'Sibling executor thread',
    origin: 'owner',
    state: 'open',
    provider: 'default',
    createdAt: 2_000,
    lastTurnOrdinal: 0,
    session: { provider: 'default', runtimeId: 'pi', profileRevision: 'rev-1', sessionRef: 'sess-main-exec-1' },
  };
  addMainThread(state, peerBotId, 1_000);
  const peerThread = mainThreadId(peerBotId);

  const mainRec = state.threads[mainThread]!;
  mainRec.session = { provider: 'default', runtimeId: 'pi', profileRevision: 'rev-1', sessionRef: 'sess-main-1' };

  const plantedByIndex = new Map<number, PlantedFact>();
  const planted: PlantedFact[] = [];
  for (const idx of plantedIndices) {
    if (idx < 1 || idx > options.turnCount) continue;
    const digest = createHash('sha256').update(`${options.name}:${idx}`).digest('hex').slice(0, 6).toUpperCase();
    const fact: PlantedFact = {
      turnIndex: idx,
      turnId: `t-${String(idx).padStart(2, '0')}`,
      reqToken: `EV_REQ_T${String(idx).padStart(2, '0')}=${digest}-R`,
      replyToken: `EV_REP_T${String(idx).padStart(2, '0')}=${digest}-B`,
      label: `evidence-${idx}`,
    };
    plantedByIndex.set(idx, fact);
    planted.push(fact);
  }

  const injectedRows: ContextTurn[] = [];
  const baseMs = Date.UTC(2026, 11, 19, 0, 0, 0);
  const forwardedTurnId = 't-02';
  const forwardedSecretMarker = 'FWD_TAIL_TRUNCATION_MARKER_9981';

  for (let i = 1; i <= options.turnCount; i += 1) {
    const id = `t-${String(i).padStart(2, '0')}`;
    const fact = plantedByIndex.get(i);
    const isForward = includeForward && i === 2;
    let reqText: string;
    if (isForward) {
      const head = `Forwarded brief from PeerAnalyst: `;
      const tail = ` ${forwardedSecretMarker}`;
      const bodyBytes = Math.max(64, forwardBytes - utf8Bytes(head) - utf8Bytes(tail));
      reqText = `${head}${fixtureText(`fwd-${options.name}`, bodyBytes)}${tail}`;
    } else {
      const prefix = fact ? `[fact ${fact.label}: ${fact.reqToken}] ` : '';
      reqText = paddedText(`req-${options.name}-${i}`, prefix, requestBytes);
    }
    const replyPrefix = fact ? `[verified ${fact.label}: ${fact.replyToken}] ` : '';
    const replyText = paddedText(`rep-${options.name}-${i}`, replyPrefix, replyBytes);
    const conclusion = `Concluded turn ${i}${fact ? ` (${fact.label})` : ''}`;

    const turn: Turn = {
      id,
      root: `root-${i}`,
      botId,
      threadId: mainThread,
      ordinal: ++mainRec.lastTurnOrdinal,
      source: 'user',
      request: reqText,
      status: 'succeeded',
      authority: isForward ? 'bot' : 'owner',
      conclusion,
      endSeq: i,
      endedAt: baseMs + i * 60_000,
      ...(isForward ? { forwardedFrom: { turnId: 'sib-t1', inputId: 'sib-in1' } } : {}),
    };
    state.turns[id] = turn;
    injectedRows.push({
      id: turn.id,
      root: turn.root,
      threadId: turn.threadId!,
      source: turn.source,
      request: turn.request,
      status: turn.status,
      conclusion: turn.conclusion,
      outcomeSummary: [],
      reply: replyText,
      ...(turn.forwardedFrom ? { forwardedFrom: turn.forwardedFrom } : {}),
      endedAt: turn.endedAt,
    });
  }

  // Sibling thread sharing root-1 to prove same-root + main coordinator sees only overview summaries,
  // never non-opening raw Turn text, conclusions, replies, cards, or questions.
  const siblingSecretToken = 'SIBLING_RAW_SECRET_4402';
  const siblingOpenTurn: Turn = {
    id: 'sib-t1',
    root: 'root-1',
    botId,
    threadId: siblingThreadId,
    ordinal: ++state.threads[siblingThreadId]!.lastTurnOrdinal,
    source: 'user',
    request: 'Launch executor assignment',
    status: 'succeeded',
    authority: 'owner',
    conclusion: `Sibling private conclusion ${siblingSecretToken}`,
    endSeq: 1001,
    endedAt: baseMs + 500,
  };
  const siblingTurn: Turn = {
    id: 'sib-t2',
    root: 'root-1',
    botId,
    threadId: siblingThreadId,
    ordinal: ++state.threads[siblingThreadId]!.lastTurnOrdinal,
    source: 'continuation',
    request: `Sibling continuation raw request containing ${siblingSecretToken}`,
    status: 'succeeded',
    authority: 'bot',
    conclusion: `Sibling private conclusion ${siblingSecretToken}`,
    endSeq: 1002,
    endedAt: baseMs + 600,
  };
  state.turns[siblingOpenTurn.id] = siblingOpenTurn;
  state.turns[siblingTurn.id] = siblingTurn;
  state.cards['sib-card'] = {
    id: 'sib-card',
    turnId: siblingTurn.id,
    state: 'pending',
    expiresAt: baseMs + 86_400_000,
    action: { action: 'send_message', summary: `Sibling card ${siblingSecretToken}`, draft: { text: siblingSecretToken } },
  };
  state.questions['sib-q'] = {
    id: 'sib-q',
    turnId: siblingTurn.id,
    value: { question: `Sibling question ${siblingSecretToken}`, answerKind: 'text' },
  };

  // Peer Bot secret turn.
  const peerSecretToken = 'PEER_BOT_RAW_SECRET_8817';
  state.turns['peer-t1'] = {
    id: 'peer-t1',
    root: 'root-1',
    botId: peerBotId,
    threadId: peerThread,
    ordinal: ++state.threads[peerThread]!.lastTurnOrdinal,
    source: 'user',
    request: `Peer raw request ${peerSecretToken}`,
    status: 'succeeded',
    authority: 'owner',
    conclusion: `Peer conclusion ${peerSecretToken}`,
    endSeq: 1002,
    endedAt: baseMs + 700,
  };

  // Pending & settled cards/questions on the main thread.
  const pendingCardIds: string[] = [];
  const pendingQuestionIds: string[] = [];
  const earlyPendingCardId = 'card-pending-early';
  const earlyPendingQuestionId = 'q-pending-early';
  const lateTurnId = `t-${String(Math.max(1, options.turnCount - 1)).padStart(2, '0')}`;

  state.cards[earlyPendingCardId] = {
    id: earlyPendingCardId,
    turnId: 't-01',
    state: 'pending',
    expiresAt: baseMs + 86_400_000,
    action: { action: 'send_message', summary: 'Approve early wire summary (T01)', draft: { text: 'EARLY_CARD_DRAFT_TOKEN_5510' } },
  };
  pendingCardIds.push(earlyPendingCardId);

  state.questions[earlyPendingQuestionId] = {
    id: earlyPendingQuestionId,
    turnId: 't-03',
    value: { question: 'Confirm early benchmark baseline? (T03)', answerKind: 'text' },
  };
  pendingQuestionIds.push(earlyPendingQuestionId);

  for (let i = 0; i < settledCardPairs; i += 1) {
    const turnIdx = ((i % options.turnCount) + 1);
    const turnId = `t-${String(turnIdx).padStart(2, '0')}`;
    const cid = `card-settled-${String(i).padStart(2, '0')}`;
    const qid = `q-settled-${String(i).padStart(2, '0')}`;
    state.cards[cid] = {
      id: cid,
      turnId,
      state: 'confirmed',
      expiresAt: baseMs + 86_400_000,
      action: { action: 'send_message', summary: `Settled card ${i}`, draft: { text: `settled-draft-${i}` } },
      result: { sent: true },
      decisionReported: true,
    };
    state.questions[qid] = {
      id: qid,
      turnId,
      value: { question: `Settled question ${i}`, answerKind: 'text' },
      answer: `Settled answer ${i}`,
    };
  }

  for (let i = 0; i < extraPendingCards; i += 1) {
    const id = `card-pending-extra-${String(i).padStart(2, '0')}`;
    state.cards[id] = {
      id,
      turnId: lateTurnId,
      state: 'pending',
      expiresAt: baseMs + 86_400_000,
      action: { action: 'send_message', summary: `Pending card extra ${i}`, draft: { text: fixtureText(`pc-${i}`, 120) } },
    };
    pendingCardIds.push(id);
  }
  for (let i = 0; i < extraPendingQuestions; i += 1) {
    const id = `q-pending-extra-${String(i).padStart(2, '0')}`;
    state.questions[id] = {
      id,
      turnId: lateTurnId,
      value: { question: `Pending question extra ${i}`, answerKind: 'text' },
    };
    pendingQuestionIds.push(id);
  }

  const latestPendingCardId = 'card-pending-late';
  state.cards[latestPendingCardId] = {
    id: latestPendingCardId,
    turnId: `t-${String(options.turnCount).padStart(2, '0')}`,
    state: 'pending',
    expiresAt: baseMs + 86_400_000,
    action: { action: 'send_message', summary: 'Approve latest dispatch', draft: { text: 'LATE_CARD_DRAFT_TOKEN_6621' } },
  };
  pendingCardIds.push(latestPendingCardId);

  const latestPendingQuestionId = 'q-pending-late';
  state.questions[latestPendingQuestionId] = {
    id: latestPendingQuestionId,
    turnId: `t-${String(options.turnCount).padStart(2, '0')}`,
    value: { question: 'Pick rollout window?', answerKind: 'text' },
  };
  pendingQuestionIds.push(latestPendingQuestionId);

  const currentTurn: Turn = {
    id: 't-current',
    root: 'root-current',
    botId,
    threadId: mainThread,
    ordinal: ++mainRec.lastTurnOrdinal,
    source: 'user',
    request: `Recall planted evidence (${planted.map(p => p.label).join(', ')}) and list pending cards/questions.`,
    status: 'queued',
    authority: 'owner',
  };
  state.turns[currentTurn.id] = currentTurn;

  const coordinator: CoordinatorContext = {
    providers: [{ key: 'default', tier: 'balanced', bestFor: 'general', quota: 'available' }],
    threadMeta: {
      [siblingThreadId]: {
        status: 'ready_for_review',
        latestReportSummary: 'Executor completed task (summary only).',
      },
    },
  };

  return {
    name: options.name,
    turnCount: options.turnCount,
    state,
    mainThread,
    currentTurn,
    injectedRows,
    planted,
    pendingCardIds,
    pendingQuestionIds,
    earlyPendingCardId,
    earlyPendingQuestionId,
    forwardedTurnId,
    forwardedSecretMarker,
    siblingThreadId,
    siblingSecretToken,
    peerBotId,
    peerSecretToken,
    coordinator,
  };
}

/**
 * Test-local single-thread read-only history retrieval function (#3327).
 *
 * Security boundary: strictly reuses `botHistory(state, turn, injected, injectedBackground)`.
 * Caller identity is taken exclusively from `turn.botId` and `turn.threadId`; query strings
 * never widen scope or reveal existence of other threads, Bots, or tenants.
 */
export function retrieveThreadHistory(req: RetrievalRequest): RetrievalResult {
  if (req.grantRevoked) {
    const payload = {
      status: 'unavailable' as const,
      reason: 'grant_revoked' as const,
      matches: [] as const,
      pendingCards: [] as const,
      pendingQuestions: [] as const,
      missingTurns: [] as const,
      omittedTurnsNotice: 'External history grant revoked; no history returned.',
      totalMatchesInScope: 0 as const,
      truncatedByBudget: false as const,
    };
    return { ...payload, resultBytes: utf8Bytes(JSON.stringify(payload)) };
  }
  if (req.authorityAvailable === false) {
    const payload = {
      status: 'unavailable' as const,
      reason: 'external_history_unavailable' as const,
      matches: [] as const,
      pendingCards: [] as const,
      pendingQuestions: [] as const,
      missingTurns: [] as const,
      omittedTurnsNotice: 'External history authority unavailable or timed out.',
      totalMatchesInScope: 0 as const,
      truncatedByBudget: false as const,
    };
    return { ...payload, resultBytes: utf8Bytes(JSON.stringify(payload)) };
  }

  let history;
  try {
    const checkedInjected = req.injected === undefined ? undefined : contextTurns(req.injected, req.turn.threadId ?? null);
    history = botHistory(req.state, req.turn, checkedInjected, req.injectedBackground);
  } catch {
    const payload = {
      status: 'unavailable' as const,
      reason: 'invalid_injected_history' as const,
      matches: [] as const,
      pendingCards: [] as const,
      pendingQuestions: [] as const,
      missingTurns: [] as const,
      omittedTurnsNotice: 'Injected history failed validation; entire history rejected.',
      totalMatchesInScope: 0 as const,
      truncatedByBudget: false as const,
    };
    return { ...payload, resultBytes: utf8Bytes(JSON.stringify(payload)) };
  }

  const maxResults = req.maxResults ?? DEFAULT_RETRIEVAL_MAX_RESULTS;
  const maxBytes = req.maxBytes ?? DEFAULT_RETRIEVAL_MAX_BYTES;
  const snippetMaxBytes = req.snippetMaxBytes ?? DEFAULT_RETRIEVAL_SNIPPET_BYTES;
  const q = req.query.trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const matchesTerm = (text: string) => terms.length === 0 || terms.some(t => text.toLowerCase().includes(t));

  const allMatches: RetrievalMatch[] = [];
  const presentIds = new Set<string>();
  const shouldScanText = terms.length > 0 || !req.checkPending;
  for (const row of history.turns) {
    if (row.id === req.turn.id) continue;
    presentIds.add(row.id);
    if (!shouldScanText) continue;
    const fields: Array<['request' | 'reply' | 'conclusion', string | undefined]> = [
      ['request', row.request],
      ['reply', 'reply' in row ? row.reply : undefined],
      ['conclusion', row.conclusion],
    ];
    for (const [field, value] of fields) {
      if (!value || !matchesTerm(value)) continue;
      const snip = snippetAround(value, terms[0] ?? '', snippetMaxBytes);
      allMatches.push({ turnId: row.id, source: row.source, status: row.status, field, snippet: snip.text, truncated: snip.truncated });
    }
  }
  if (history.background && shouldScanText) {
    for (const entry of history.background) {
      const encoded = JSON.stringify(entry);
      if (!matchesTerm(encoded)) continue;
      const turnId = typeof (entry as { meta?: { id?: unknown } }).meta?.id === 'string'
        ? (entry as { meta: { id: string } }).meta.id
        : 'background';
      const snip = snippetAround(encoded, terms[0] ?? '', snippetMaxBytes);
      allMatches.push({ turnId, source: 'thread_open', status: 'succeeded', field: 'background', snippet: snip.text, truncated: snip.truncated });
    }
  }

  const matches: RetrievalMatch[] = [];
  let usedBytes = 0;
  let truncatedByBudget = false;
  for (const candidate of allMatches) {
    if (matches.length >= maxResults) { truncatedByBudget = true; break; }
    const size = utf8Bytes(JSON.stringify(candidate));
    if (usedBytes + size > maxBytes) { truncatedByBudget = true; break; }
    matches.push(candidate);
    usedBytes += size;
  }

  const pendingCards = req.checkPending
    ? history.cards
      .filter((c: Card) => c.state === 'pending')
      .map(c => ({ id: c.id, turnId: c.turnId, summary: c.action.summary }))
    : [];
  const pendingQuestions = req.checkPending
    ? history.questions
      .filter((item: Question) => item.answer === undefined && !item.closed)
      .map(item => ({ id: item.id, turnId: item.turnId, summary: item.value.question }))
    : [];
  const missingTurns = (req.expectedTurnIds ?? []).filter(id => !presentIds.has(id));
  const omittedTurnsNotice = missingTurns.length > 0
    ? `${missingTurns.length} requested turn(s) missing, retained, or expired in current thread.`
    : null;

  const base = {
    status: 'ok' as const,
    matches,
    pendingCards,
    pendingQuestions,
    missingTurns,
    omittedTurnsNotice,
    totalMatchesInScope: allMatches.length,
    truncatedByBudget,
  };
  return { ...base, resultBytes: utf8Bytes(JSON.stringify(base)) };
}

function runInstructionForMode(
  scenario: EvalScenario,
  mode: RetrievalMode,
  source: 'local_ledger' | 'external_history',
  turnLimit: number,
  handoff: HandoffPackBudgets,
) {
  const injected = source === 'external_history' ? scenario.injectedRows : undefined;
  const turn: Turn = mode === 'resume_failed'
    ? { ...scenario.currentTurn, sessionReset: 'resume_failed' }
    : scenario.currentTurn;
  const state: CollaborationState = mode === 'resume_failed'
    ? {
      ...scenario.state,
      threads: {
        ...scenario.state.threads,
        [scenario.mainThread]: { ...scenario.state.threads[scenario.mainThread]!, session: undefined },
      },
    }
    : scenario.state;
  const sessionMode: 'fresh' | 'resume' | undefined = mode === 'full_pack'
    ? undefined
    : mode === 'resume_delta'
      ? 'resume'
      : 'fresh';
  return botTurnInstruction(
    state,
    turn,
    {
      turnLimit,
      contextMaxBytes: DEFAULT_CONTEXT_MAX_BYTES,
      instructionMaxBytes: DEFAULT_INSTRUCTION_MAX_BYTES,
      handoff,
    },
    [],
    injected,
    undefined,
    undefined,
    undefined,
    undefined,
    scenario.coordinator,
    sessionMode,
  );
}

function countPendingDropped(
  expectedIds: readonly string[],
  contextText: string,
): number {
  let dropped = 0;
  for (const id of expectedIds) if (!contextText.includes(`"${id}"`)) dropped += 1;
  return dropped;
}

export function measureBaselineMode(
  scenario: EvalScenario,
  mode: RetrievalMode,
  source: 'local_ledger' | 'external_history',
  options?: { readonly turnLimit?: number; readonly handoff?: HandoffPackBudgets; readonly iterations?: number },
): ModeMetrics {
  const turnLimit = options?.turnLimit ?? HISTORY_MAX_ITEMS;
  const handoff = options?.handoff ?? DEFAULT_HANDOFF_BUDGETS;
  const iterations = options?.iterations ?? 15;

  // Warmup once, then measure median local turnaround time.
  const first = runInstructionForMode(scenario, mode, source, turnLimit, handoff);
  const timings: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    runInstructionForMode(scenario, mode, source, turnLimit, handoff);
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  const turnaroundMs = Number(timings[Math.floor(timings.length / 2)]!.toFixed(3));

  const split = splitInstruction(first.instruction);
  // Consecutive-turn prefix comparison: replace Request text to measure true exact common byte prefix.
  const nextTurnScenario: EvalScenario = {
    ...scenario,
    currentTurn: { ...scenario.currentTurn, id: 't-current-next', request: 'Follow-up turn asking for summary.' },
  };
  const next = runInstructionForMode(nextTurnScenario, mode, source, turnLimit, handoff);
  const exactCrossTurnPrefixBytes = commonPrefixBytes(first.instruction, next.instruction);

  const ctx = first.context as {
    history?: { omittedTurns?: number };
    historyWindow?: {
      omittedPendingCards?: number;
      omittedPendingQuestions?: number;
      omittedBackground?: number;
      metadataOverBudget?: boolean;
      notice?: string | null;
    };
    cards?: readonly { id: string }[];
    questions?: readonly { id: string }[];
    threadDigest?: { openItems?: readonly { kind: 'card' | 'question'; id: string }[] };
  };
  const ctxJson = JSON.stringify(first.context);

  const reqRecallHits = scenario.planted.filter(p => first.instruction.includes(p.reqToken)).length;
  const replyRecallHits = scenario.planted.filter(p => first.instruction.includes(p.replyToken)).length;
  const totalRecallTargets = source === 'external_history' ? scenario.planted.length * 2 : scenario.planted.length;
  const citationAccuracy = totalRecallTargets === 0
    ? 1
    : Number((((source === 'external_history' ? reqRecallHits + replyRecallHits : reqRecallHits) / totalRecallTargets)).toFixed(3));

  const droppedPendingCardsObserved = countPendingDropped(scenario.pendingCardIds, ctxJson);
  const droppedPendingQuestionsObserved = countPendingDropped(scenario.pendingQuestionIds, ctxJson);
  const estTokens = estimateTokens(split.totalBytes);

  return {
    mode,
    source,
    stablePrefixBytes: split.stablePrefixBytes,
    dynamicSuffixBytes: split.dynamicSuffixBytes,
    totalInputBytes: split.totalBytes,
    estTokens,
    cacheablePrefixRatio: Number((split.stablePrefixBytes / split.totalBytes).toFixed(3)),
    exactCrossTurnPrefixBytes,
    exactCrossTurnPrefixRatio: Number((exactCrossTurnPrefixBytes / split.totalBytes).toFixed(3)),
    retrievalRoundTrips: 0,
    cumulativeInputBytes: split.totalBytes,
    cumulativeEstTokens: estTokens,
    uncachedDeltaEstTokens: estTokens,
    turnaroundMs,
    reqRecallHits,
    replyRecallHits,
    plantedTotal: scenario.planted.length,
    citationAccuracy,
    omittedTurns: ctx.history?.omittedTurns ?? 0,
    omittedPendingCards: ctx.historyWindow?.omittedPendingCards ?? 0,
    omittedPendingQuestions: ctx.historyWindow?.omittedPendingQuestions ?? 0,
    droppedPendingCardsObserved,
    droppedPendingQuestionsObserved,
    omittedBackground: ctx.historyWindow?.omittedBackground ?? 0,
    metadataOverBudget: ctx.historyWindow?.metadataOverBudget ?? false,
    notice: ctx.historyWindow?.notice ?? null,
  };
}

/**
 * Measures the same task with baseline ContextPack plus trial single-thread read-only
 * `retrieveThreadHistory` calls for any planted evidence / pending items absent from the
 * initial ContextPack.
 */
export function measureTrialWithRetrieval(
  scenario: EvalScenario,
  mode: RetrievalMode,
  source: 'local_ledger' | 'external_history',
  options?: { readonly turnLimit?: number; readonly handoff?: HandoffPackBudgets },
): ModeMetrics {
  const baseline = measureBaselineMode(scenario, mode, source, options);
  const initial = runInstructionForMode(
    scenario,
    mode,
    source,
    options?.turnLimit ?? HISTORY_MAX_ITEMS,
    options?.handoff ?? DEFAULT_HANDOFF_BUDGETS,
  );
  const initialCtxJson = JSON.stringify(initial.context);
  const injected = source === 'external_history' ? scenario.injectedRows : undefined;

  const missingFacts = scenario.planted.filter(p =>
    !initial.instruction.includes(p.reqToken) || (source === 'external_history' && !initial.instruction.includes(p.replyToken)));
  const missingPending = countPendingDropped(scenario.pendingCardIds, initialCtxJson) > 0
    || countPendingDropped(scenario.pendingQuestionIds, initialCtxJson) > 0;

  // One query per missing fact label (plus one pending check if any pending item was dropped/omitted).
  const queries: Array<{ query: string; checkPending: boolean; fact?: PlantedFact }> = missingFacts.map(fact => ({
    query: fact.label,
    checkPending: false,
    fact,
  }));
  if (missingPending) queries.push({ query: '', checkPending: true });

  const start = performance.now();
  const toolResponses: RetrievalResult[] = [];
  for (const item of queries) {
    toolResponses.push(retrieveThreadHistory({
      state: scenario.state,
      turn: scenario.currentTurn,
      query: item.query,
      injected,
      checkPending: item.checkPending,
    }));
  }
  const retrievalMs = performance.now() - start;

  const combinedText = [initial.instruction, ...toolResponses.map(r => JSON.stringify(r))].join('\n');
  let reqRecallHits = 0;
  let replyRecallHits = 0;
  let exactCitations = 0;
  const toolHasToken = (turnId: string, token: string) => toolResponses.some(r =>
    r.status === 'ok' && r.matches.some(m => m.turnId === turnId && m.snippet.includes(token)));
  for (const p of scenario.planted) {
    const reqInInit = initial.instruction.includes(p.reqToken);
    const replyInInit = initial.instruction.includes(p.replyToken);
    const reqFound = reqInInit || toolHasToken(p.turnId, p.reqToken);
    const replyFound = replyInInit || toolHasToken(p.turnId, p.replyToken);
    if (reqFound) reqRecallHits += 1;
    if (replyFound) replyRecallHits += 1;
    if (source === 'external_history') {
      if (reqFound && replyFound) exactCitations += 1;
    } else if (reqFound) {
      exactCitations += 1;
    }
  }

  // Framing with a stable retrieval-spec prefix separated from dynamic suffix.
  const toolSpecBytes = utf8Bytes(`\n\n${TRIAL_RETRIEVAL_TOOL_SPEC}`);
  const stablePrefixBytes = baseline.stablePrefixBytes + toolSpecBytes;
  const exactCrossTurnPrefixBytes = baseline.exactCrossTurnPrefixBytes + toolSpecBytes;
  const retrievalPayloadBytes = toolResponses.reduce((sum, r) => sum + r.resultBytes, 0);
  // Cumulative uncached input models each round-trip re-sending prompt + context + accumulated tool payloads.
  let runningBytes = stablePrefixBytes + baseline.dynamicSuffixBytes;
  let cumulativeInputBytes = runningBytes;
  for (const r of toolResponses) {
    runningBytes += r.resultBytes;
    cumulativeInputBytes += runningBytes;
  }
  // Upper-bound hypothetical cache model: stablePrefix paid once, dynamic suffix + each tool result paid incrementally.
  const uncachedDeltaBytes = stablePrefixBytes + baseline.dynamicSuffixBytes + retrievalPayloadBytes;

  return {
    ...baseline,
    stablePrefixBytes,
    dynamicSuffixBytes: baseline.dynamicSuffixBytes + retrievalPayloadBytes,
    totalInputBytes: stablePrefixBytes + baseline.dynamicSuffixBytes + retrievalPayloadBytes,
    estTokens: estimateTokens(stablePrefixBytes + baseline.dynamicSuffixBytes + retrievalPayloadBytes),
    cacheablePrefixRatio: Number((stablePrefixBytes / (stablePrefixBytes + baseline.dynamicSuffixBytes)).toFixed(3)),
    exactCrossTurnPrefixBytes,
    exactCrossTurnPrefixRatio: Number((exactCrossTurnPrefixBytes / (stablePrefixBytes + baseline.dynamicSuffixBytes)).toFixed(3)),
    retrievalRoundTrips: toolResponses.length,
    cumulativeInputBytes,
    cumulativeEstTokens: estimateTokens(cumulativeInputBytes),
    uncachedDeltaEstTokens: estimateTokens(uncachedDeltaBytes),
    turnaroundMs: Number((baseline.turnaroundMs + retrievalMs).toFixed(3)),
    reqRecallHits,
    replyRecallHits,
    citationAccuracy: Number((exactCitations / scenario.planted.length).toFixed(3)),
    droppedPendingCardsObserved: countPendingDropped(scenario.pendingCardIds, combinedText),
    droppedPendingQuestionsObserved: countPendingDropped(scenario.pendingQuestionIds, combinedText),
  };
}
