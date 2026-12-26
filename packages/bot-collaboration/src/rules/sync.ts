import { BOT_TURN_OUTCOME_CONTRACT, BotTurnOutcomeSchemaError, type AgentMemorySelection, type AgentRef, type HostOfferPlainPayload, type ResultSchema, type SessionSelection,
  type TaskOfferSealedPayload, type TaskSealing } from '@byok-sdk/protocol';
import { hash } from '@byok-sdk/server/execution-core/canonical';
import { isOwnerAnswer, json, stampTurnEnded, turnIntentKey, type Budget, type IntentRows, type Json, type Publish, type SealedRoutineRef, type Turn, type TurnFailure } from './turn.js';
import { releaseRootBudget, reserveRootBudget, rootBudgetExhausted, settleRootBudget, type RootBudgetPolicy } from './budget.js';
import { CurrentRequestTooLargeError } from './history.js';
import { outcomeOffer, outcomeSchema, promptActions, type ConfirmableSpec, type ContextBot, type ContextRoutine, type ContextState, type CheckedOffer, type DraftChoices, type ProviderSummary } from './schema.js';
import { botTurnInstruction, type BotHistoryState, type ContextTurn, type InstructionLimits } from './context.js';
import { botStoppedSince, inactive } from './team.js';
import { isAutonomous } from './priority.js';
import { isMainThread, type SessionResetReason, type ThreadOverviewMeta } from './threads.js';

/**
 * The per-Turn step of a Host sync as a pure rule (#793 D2b Q2). L and H run the same step, so a frozen offer is the same in both.
 * The rule changes the state and publishes projections. The store writes what the returned step asks for in the same transaction.
 */

/** A new offer waits this long for a device. */
export const OFFER_WAIT_MS = 300_000;
/**
 * The execution fields that a freeze reads. `E` is the Host's execution template type, so the rule keeps every other field.
 * Rules do not import K4 types.
 */
export interface FreezeExecution {
  readonly agentMessageContext?: { readonly freshnessCursor?: string };
  readonly payload: { readonly requiredToolsets?: readonly string[]; readonly messageEgress?: { readonly maxBytes: number };
    readonly agentMemory?: AgentMemorySelection;
    readonly agentMemoryCommit?: HostOfferPlainPayload['agentMemoryCommit'];
    readonly coordinator?: true;
    readonly preparation?: unknown;
    /**
     * The Host's base instruction, which follows K8's role prompt in every frozen Bot Turn instruction (`withHostInstruction`).
     * The Host admits only text here (`checkHostInstructions`).
     */
    readonly instruction?: unknown;
    /** Read only by a sealed routine freeze, which needs the Agent its template is sealed for. */
    readonly agentRef?: { readonly agentId: string; readonly profileRevision: string } };
}
/**
 * The template of a sealed Bot routine version (#953, #654 E3d-4): the member sealed the whole Turn instruction, so the
 * Host keeps only ciphertext. `agentRef` and `notAfter` are plaintext copies of what the template's AAD binds.
 */
export interface SealedRoutineTemplate {
  sealing: TaskSealing;
  template: NonNullable<TaskOfferSealedPayload['sealed']>;
  agentRef: AgentRef;
  notAfter: string;
}
/** A sealed routine Turn that cannot freeze ends `failed` with one of these reasons (#953). */
export const SEALED_ROUTINE_TEMPLATE_MISSING = 'sealed_routine_template_missing';
export const SEALED_ROUTINE_AGENT_CHANGED = 'sealed_routine_agent_changed';
export interface SyncBot<E extends FreezeExecution> extends ContextBot { readonly revision: string; readonly model: string; readonly execution: E }
/** The rows that the sync step reads and changes. */
export interface SyncState<E extends FreezeExecution> extends ContextState, BotHistoryState {
  readonly turns: Readonly<Record<string, Turn>>;
  team: Omit<ContextState['team'], 'bots' | 'homeOperations'> & {
    bots: Readonly<Record<string, SyncBot<E>>>;
    homeOperations: ReadonlyArray<{ readonly sequence: number; readonly botId: string; readonly status: string; readonly error?: string;
      readonly request: { readonly payload: { readonly agentRef: { readonly profileRevision: string } } } }>;
  };
  schemas: Record<string, ResultSchema>; audit: string[];
  /** Per-root budgets (ADR-0083), updated on execution reserve/settle when present. */
  budgets?: Record<string, Budget>;
  /** The K8 `sequence` counter. Every terminal path stamps `endSeq` from it (ADR-057 D9). */
  sequence: number;
}
/** Observed execution timing/tokens of one generation of a Turn's K4 intent (ADR-0083, ADR-0085). */
export interface ExecutionUsageFact {
  readonly taskId: string;
  readonly durationMs?: number;
  readonly tokens?: number;
  readonly startedAt?: number;
  readonly endedAt?: number;
}
/** Store facts by Turn id. */
/**
 * The code of a Turn that the sync holds because its Bot's device has no active binding (#956, §55a). It is the code of H's
 * `DeviceBindingError`, so a reader matches one string.
 */
export const DEVICE_NOT_BOUND = 'device_not_bound';
/** The code of a Turn that the sync holds because its Bot's device is frozen for an owner switch (#957, §4.1). */
export const DEVICE_SWITCHING = 'device_switching';
/** Why a Host refuses a Bot's device binding: never bound, revoked, or bound to another mode. */
export type DeviceRefusal = 'unbound' | 'revoked' | 'mode';
/** A sync refusal: a binding refusal, or `switching` while the device is frozen for an owner switch (#957). */
export type SyncRefusal = DeviceRefusal | 'switching';
/** The hold code of each refusal, and the projection id prefix of each hold code. */
const HOLD_CODE = { unbound: DEVICE_NOT_BOUND, revoked: DEVICE_NOT_BOUND, mode: DEVICE_NOT_BOUND, switching: DEVICE_SWITCHING } as const;
const HOLD_PROJECTION = { [DEVICE_NOT_BOUND]: 'held', [DEVICE_SWITCHING]: 'held-switching' } as const;
export interface SyncFacts extends IntentRows {
  /**
   * The current execution of the Turn's intent started.
   * The store writes the execution row with the intent, so an intent always has one.
   */
  executionStarted(turnId: string): boolean;
  /** Typed decline code of the current execution, when it ended before claim. */
  declineCode?(turnId: string): string | undefined;
  /** Preparation error from the K4 intent, when the store exposes it. */
  preparationError?(turnId: string): string | undefined;
  /**
   * The Turn's identity can never run again. `result_retired`: the store compacted the intent before this sync saw its result,
   * or the occurrence of a routine Turn. `turn_retired`: retention retired the Turn id.
   */
  retired(turnId: string): 'result_retired' | 'turn_retired' | undefined;
  /**
   * The Host's binding check of the device of the Bot's current execution template, which a freeze would use (#956).
   * A refusal holds that Bot's Turns that have no intent, and the rest of the scope syncs. Absent: no check.
   */
  deviceRefusal?(botId: string): SyncRefusal | undefined;
  /**
   * The `limits.maxDurationMs` of the offer of the Bot's submitted dream (#2334), or `undefined` when the Bot has none. A
   * claimed dream is not interrupted, so a Turn that is not autonomous and freezes behind it waits that much longer.
   * Absent: no Bot has a submitted dream.
   */
  dreamHold?(botId: string): number | undefined;
  /** Host clock timestamp when the current execution generation started, for live root-budget duration reserve. */
  executionStartedAt?(turnId: string): number | undefined;
  /** Observed duration/cost across all started execution generations of this Turn's intent (ADR-0083). */
  executionUsages?(turnId: string): readonly ExecutionUsageFact[];
  /** Structured failure fact from a terminal `task.fail` envelope (ADR-057 D9). */
  failure?(turnId: string): TurnFailure | undefined;
  /** Reader-attributed agent home memory paths from the terminal envelope (ADR-057 D9). */
  memoryWarning?(turnId: string): readonly string[] | undefined;
  /** Terminal summary text (`task.complete` finalMessage/summary or `task.fail` reason) for render-on-read reports. */
  terminalText?(turnId: string): string | undefined;
}
export interface SyncOptions<R extends ContextRoutine> {
  now: number;
  /** The model names of the Host's execution templates. */
  models: readonly string[];
  /** ADR-057 D5 / ADR-064 D4: available provider template keys (<= PROVIDER_ENUM_MAX). Empty omits `open_thread`/`retarget_thread`. */
  providers?: readonly string[];
  /** ADR-057 D2 / ADR-064 D4: Host-supplied provider summaries included in coordinator `main` ContextPack. */
  providerSummaries?: readonly ProviderSummary[];
  /** ADR-057 D7: per-thread status and summary facts for `main`'s `threads` overview. */
  threadOverviewMeta?: Readonly<Record<string, ThreadOverviewMeta>>;
  limits: InstructionLimits;
  /** History mode: a Bot Turn freezes only with its history from the external authority, read before this transaction. */
  historyMode: boolean;
  /**
   * Capability: the history rows of this Turn's thread, in history mode, and the rows of its background thread when it has one
   * (ADR-057 D4, `backgroundThread`). `digest` covers both. Absent: skipped, in history mode the Turn does not freeze in this sync.
   */
  history?: { readonly rows: readonly ContextTurn[]; readonly background?: readonly ContextTurn[]; readonly digest: string };
  routines: readonly R[];
  /** Policy: the Host's outcome offer (#881), checked by `outcomeOffer`. Absent: default, every action, the default time zones and `send_message`. */
  offer?: CheckedOffer;
  /**
   * Policy: the Bot's draft choices (ADR-058 D2), read when one of its Turns freezes and checked by `applyDraftChoices`.
   * Synchronous; a throw or a bad value fails the sync. Absent: each draft keeps its static enums.
   */
  draftChoices?(botId: string): DraftChoices;
  /**
   * Policy: optional per-Bot confirmable branch resolver evaluated on Turn freeze (e.g. plugin branches scoped strictly
   * to an enabled Bot and its own resource IDs). Validated via `outcomeOffer` fail-closed.
   */
  confirmableForBot?(botId: string, base: readonly ConfirmableSpec[]): readonly ConfirmableSpec[];
  /**
   * Optional plugin-neutral extra top-level JSON sections merged into this Turn's `ContextPack`
   * (non-reserved keys only; reserved core keys throw fail-closed). Pass a function to evaluate lazily only when freezing.
   */
  extraContext?: Readonly<Record<string, Json>> | ((botId: string) => Readonly<Record<string, Json>> | undefined);
  /**
   * Optional plugin-neutral per-Bot guidance text appended to the Host base instruction only when freezing a Turn.
   */
  extraInstruction?(botId: string): string | undefined;
  /** Capability: the template of a sealed routine version (#953). Absent: refused, the Host keeps no sealed routine, so a sealed Turn fails. */
  sealedTemplate?(routine: SealedRoutineRef): SealedRoutineTemplate | undefined;
  /**
   * Capability (ADR-066 D4): whether the Turn's provider can still run on another account of the same AI after its
   * account ran out of quota. Absent: a quota failure ends the Turn.
   */
  anotherAccount?(turn: Turn): boolean;
  /** User-adjustable per-root duration/cost/token budget policy (ADR-0083, ADR-0085). Absent uses `DEFAULT_ROOT_BUDGET`. */
  rootBudget?: RootBudgetPolicy;
}
/**
 * What the store writes for one Turn:
 * - `freeze`: store this intent input.
 * - `routine`: a routine Turn joins the FIFO as its occurrence intent, with this execution. Its wait counts from the occurrence record.
 * - `cancel`: the Bot is archived or suspended, so cancel the intent, which has not started.
 * - `ended`: the Turn has no intent and is concluded. A routine Turn concludes its open occurrence.
 */
export type SyncStep<E> =
  | { kind: 'freeze'; input: { key: string; source: 'user' | 'bot'; waitUntil: number; execution: E } }
  | { kind: 'routine'; execution: E }
  | { kind: 'cancel' }
  | { kind: 'ended' };

/** Why a Turn is blocked: the class of its reason. */
type BlockedCode = 'unavailable_model' | 'schema_over_budget' | 'current_request_too_large' | 'budget_exhausted';
/**
 * Blocks a Turn that cannot freeze.
 * The reason carries details that change while the Turn stays blocked, such as a schema size or a model name, so each
 * reason has its own projection id from a fingerprint of the code and the reason (#2245). A projection id never changes
 * value, and a reason that comes back republishes the same row.
 */
function blockTurn(turn: Turn, code: BlockedCode, reason: string, publish: Publish): void {
  if (turn.blockedReason !== reason) {
    publish(`blocked:${turn.id}:${code}:${hash({ code, reason }).slice(0, 12)}`, { owner: turn.botId, turnId: turn.id, code, reason });
  }
  turn.status = 'blocked'; turn.blockedReason = reason;
}

/** Host-resolved execution after provider and coordinator admission. */
export type ResolveTurnExecution<E extends FreezeExecution> = (turn: Turn) => {
  execution: E; provider?: string; session?: SessionSelection; sessionReset?: SessionResetReason;
  /** ADR-066 D4: the account the thread's offer runs on (null: the runtime's default sign-in). */
  account?: string | null;
} | { reason: string };

/** Syncs one Turn with its intent: freezes the offer of a Turn without an intent, or settles the Turn of a concluded intent. */
export function syncTurn<E extends FreezeExecution, R extends ContextRoutine>(state: SyncState<E>, turn: Turn, facts: SyncFacts,
  options: SyncOptions<R>, publish: Publish, resolveExecution?: ResolveTurnExecution<NoInfer<E>>): SyncStep<E> | undefined {
  const intent = facts.intent(turn.id), bot = state.team.bots[turn.botId];
  // A missing Bot is not archived here: its Turn stays unadmitted, as before #1319.
  const stopped = bot && inactive(bot);
  const preStopTurn = botStoppedSince(bot, turn.createdAt ?? (intent ? facts.executionStartedAt?.(turn.id) : undefined), turn.botEpoch);
  if (intent) {
    if (!intent.conclusion) {
      if (state.budgets && facts.executionStarted(turn.id)) {
        reserveRootBudget(state as { budgets: Record<string, Budget> }, turn.root, intent.taskId, facts.executionStartedAt?.(turn.id) ?? options.now);
      }
      // Settled #14 / GK4B2-010: suspended/archived Bot interrupts RUNNING runs too, and pre-stop runs stay cancelled even after resume!
      return stopped || preStopTurn || (turn.conclusion === 'cancelled' && !facts.executionStarted(turn.id)) ? { kind: 'cancel' } : undefined;
    }
    // Work that never started did not consume its rejected actions.
    if (intent.conclusion !== 'succeeded' && !facts.executionStarted(turn.id)) {
      for (const rejection of state.rejected) if (rejection.consumedBy === turn.id) delete rejection.consumedBy;
    }
    if (intent.conclusion === 'declined' && facts.declineCode?.(turn.id) === 'coordinator_unsupported') {
      blockTurn(turn, 'unavailable_model', 'Unavailable coordinator runtime', publish);
    } else {
      turn.status = intent.conclusion === 'succeeded' ? 'succeeded' : 'failed';
    }
    const newlyConcluded = turn.conclusion === undefined;
    turn.conclusion = intent.conclusion;
    if (newlyConcluded) {
      if (intent.conclusion === 'cancelled' && intent.cancelReason !== undefined) turn.cancelReason = intent.cancelReason;
      if (intent.conclusion === 'failed') {
        const failure = facts.failure?.(turn.id);
        if (failure) turn.failure = failure;
      }
      const warning = facts.memoryWarning?.(turn.id);
      if (warning?.length) turn.memoryWarning = [...warning];
      stampTurnEnded(state, turn, options.now);
    }
    if (state.budgets) {
      const budgetState = state as { budgets: Record<string, Budget> };
      const usages = facts.executionUsages?.(turn.id);
      if (usages?.length) {
        for (const usage of usages) {
          if (turn.budgetSettledTaskId === usage.taskId) continue;
          const force = newlyConcluded && usage.taskId === intent.taskId;
          settleRootBudget(budgetState, turn.root, usage.taskId, {
            ...(usage.durationMs === undefined ? {} : { durationMs: usage.durationMs }),
            ...(usage.tokens === undefined ? {} : { tokens: usage.tokens }),
            endedAt: usage.endedAt ?? turn.endedAt ?? options.now,
            ...(force ? { force: true } : {}),
          });
          if (usage.taskId === intent.taskId) turn.budgetSettledTaskId = usage.taskId;
        }
      } else if (facts.executionStarted(turn.id)) {
        if (turn.budgetSettledTaskId !== intent.taskId) {
          settleRootBudget(budgetState, turn.root, intent.taskId, { endedAt: turn.endedAt ?? options.now });
          turn.budgetSettledTaskId = intent.taskId;
        }
      } else {
        releaseRootBudget(budgetState, turn.root, intent.taskId);
      }
    }
    const preparationError = facts.preparationError?.(turn.id);
    if (intent.conclusion === 'failed' && preparationError === 'coordination_input_invalid') turn.settleCode = preparationError;
    if (!turn.reported) {
      publish(`bot-turn:${turn.id}`, json({ owner: turn.botId, ...turn }));
      turn.reported = true;
    }
    return undefined;
  }
  // #816: the store compacted the intent before this sync saw its result. #798: retention retired this Turn id.
  // Either identity can never run again. The rule does not know the intent's conclusion, so the Turn fails, and every reader of
  // `turn.conclusion` can settle. This runs before the archive check: the work may have run, so the Turn is not `cancelled`.
  const retired = turn.conclusion ? undefined : facts.retired(turn.id);
  if (retired) {
    turn.status = 'failed'; turn.conclusion = 'failed';
    stampTurnEnded(state, turn, options.now);
    if (state.budgets) releaseRootBudget(state as { budgets: Record<string, Budget> }, turn.root, turn.id);
    state.audit.push(`Turn ${retired === 'result_retired' ? 'result retired before sync' : 'identity retired'}: ${turn.id}`);
    publish(`bot-turn:${turn.id}`, json({ owner: turn.botId, ...turn, reason: retired }));
    turn.reported = true;
    return undefined;
  }
  // An archived or suspended Bot never starts this Turn; a pre-stop queued Turn never revives after resume (GK4B2-010).
  // Settled #4: draining unstarted queue on Bot stop does NOT overwrite `thread.last`.
  if (!turn.conclusion && (stopped || preStopTurn)) {
    turn.status = 'failed'; turn.conclusion = 'cancelled'; turn.cancelReason = 'cancelled';
    turn.ending = { kind: 'cancelled', reason: 'bot_stopped' };
    stampTurnEnded(state, turn, options.now, { unstartedCancel: true });
    if (state.budgets) releaseRootBudget(state as { budgets: Record<string, Budget> }, turn.root, turn.id);
  }
  if (turn.conclusion) return { kind: 'ended' };
  // #956: a Turn whose Bot's device is refused waits, before the profile check, since a refused device may never apply a
  // profile. Each hold code has its own projection id with a fixed body, so a projection id never changes value (#957: a
  // switch hold is `held-switching:<turnId>`). It is published when the code changes. The reason is audited.
  const refusal = bot && facts.deviceRefusal?.(turn.botId);
  if (refusal) {
    const code = HOLD_CODE[refusal];
    if (turn.held !== code) {
      turn.held = code;
      state.audit.push(`Turn held ${code} ${refusal}: ${turn.id}`);
      publish(`${HOLD_PROJECTION[code]}:${turn.id}`, { owner: turn.botId, turnId: turn.id, code });
    }
    return undefined;
  }
  delete turn.held;
  if (!bot || bot.readyRevision !== bot.revision) {
    const failed = state.team.homeOperations.find(op => op.botId === turn.botId
      && op.request.payload.agentRef.profileRevision === bot?.revision && op.status === 'failed');
    if (failed) {
      turn.profileFailure = { sequence: failed.sequence, revision: failed.request.payload.agentRef.profileRevision,
        reason: failed.error ?? 'Persona delivery failed' };
      publish(`persona-turn-failed:${turn.id}:${failed.sequence}`, json({ owner: turn.botId, turnId: turn.id,
        status: 'blocked', recoverable: true, ...turn.profileFailure }));
    }
    return undefined;
  }
  delete turn.profileFailure;
  // ADR-0085: an exhausted root blocks new Turns before freezing.
  if (state.budgets
    && rootBudgetExhausted(state as { budgets: Record<string, Budget> }, turn.root, options.rootBudget, options.now)) {
    blockTurn(turn, 'budget_exhausted', 'Root budget exhausted', publish);
    return undefined;
  }
  const selected = resolveExecution?.(turn);
  if (selected && 'reason' in selected) {
    blockTurn(turn, 'unavailable_model', selected.reason, publish);
    return undefined;
  }
  // #1357: the Host has no template of the Bot's model, for example after a device key was removed. Every Turn of the Bot,
  // a sealed routine Turn too, waits here and freezes once the Host provides the template.
  if (!selected && !options.models.includes(bot.model)) {
    blockTurn(turn, 'unavailable_model', `Unavailable model: ${bot.model}`, publish);
    return undefined;
  }
  const selectedExecution = selected?.execution ?? bot.execution;
  const executionBot = { ...bot, execution: selectedExecution };
  if (turn.sealedRoutine) return freezeSealed(state, turn, turn.sealedRoutine, executionBot, options, publish);
  // ADR-057 D4: an occurrence settles with its K4 intent, whose routine template is frozen per version.
  const routineThread = turn.source === 'routine' || (turn.threadId !== undefined && state.threads[turn.threadId]?.origin === 'routine');
  const session = routineThread ? { mode: 'fresh' as const } : selected?.session;
  // Phase 2 of a history-mode sync: a Bot Turn freezes only with the history read before this transaction.
  const history = options.historyMode ? options.history : undefined;
  if (options.historyMode && !history) return undefined;
  const historyTurnIds = history ? new Set(history.rows.map(row => row.id)) : undefined;
  const providers = options.providers ?? [];
  const coordinator = options.providerSummaries || options.threadOverviewMeta || facts.terminalText
    ? { ...(options.providerSummaries ? { providers: options.providerSummaries } : {}),
      ...(options.threadOverviewMeta ? { threadMeta: options.threadOverviewMeta } : {}),
      ...(facts.terminalText ? { resolveReportText: facts.terminalText } : {}) } : undefined;
  let schema: ResultSchema, frozen: ReturnType<typeof botTurnInstruction>;
  try {
    const effectiveOffer = options.confirmableForBot
      ? outcomeOffer({
        ...(options.offer?.actions ? { actions: options.offer.actions } : {}),
        ...(options.offer?.timeZones ? { timeZones: options.offer.timeZones } : {}),
        confirmable: options.confirmableForBot(turn.botId, options.offer?.confirmable ?? []),
      })
      : options.offer;
    schema = outcomeSchema(turn.botId, state, turn, options.models, options.routines, effectiveOffer, options.draftChoices?.(turn.botId), historyTurnIds, providers, options.threadOverviewMeta);
    const baseHostInstruction = hostInstructionOf(executionBot.execution);
    const botExtraInstruction = options.extraInstruction?.(turn.botId)?.trim();
    const effectiveHostInstruction = botExtraInstruction
      ? [baseHostInstruction, botExtraInstruction].filter(Boolean).join('\n\n')
      : baseHostInstruction;
    const extraContext = typeof options.extraContext === 'function' ? options.extraContext(turn.botId) : options.extraContext;
    frozen = botTurnInstruction(state, turn, options.limits, options.routines, history?.rows, promptActions(schema, effectiveOffer),
      history?.background, undefined, coordinator, session?.mode,
      effectiveHostInstruction, extraContext);
  } catch (error) {
    if (error instanceof BotTurnOutcomeSchemaError && error.code === 'schema-over-budget') {
      blockTurn(turn, 'schema_over_budget', `Outcome schema over budget: ${error.message}`, publish);
    } else if (error instanceof CurrentRequestTooLargeError) blockTurn(turn, 'current_request_too_large', error.message, publish);
    else throw error;
    return undefined;
  }
  state.schemas[turn.id] = schema;
  if (selected?.provider !== undefined) turn.provider = selected.provider;
  if (selected?.account !== undefined && turn.threadId !== undefined && state.threads[turn.threadId]) {
    state.threads[turn.threadId]!.account = selected.account;
  }
  if (!routineThread && selected?.sessionReset !== undefined) turn.sessionReset = selected.sessionReset;
  // ADR-057 D4: only the first offer after a reopen carries `sessionReset: 'reopen'`.
  if (turn.threadId !== undefined) delete state.threads[turn.threadId]?.reopened;
  const base = executionBot.execution;
  const { coordinator: _templateCoordinator, ...payload } = base.payload;
  const execution = { ...base, payload };
  // SAFETY: The offer preserves the full template E and adds only protocol payload fields for this Turn.
  const offer = { ...execution, payload: { ...execution.payload, instruction: frozen.instruction,
    ...(isMainThread(state, turn.botId, turn.threadId) && payload.preparation === undefined ? { coordinator: true as const } : {}),
    ...(session === undefined ? {} : { session }),
    ...(turn.source === 'user' && turn.images !== undefined ? { images: turn.images } : {}),
    terminalProjection: { mode: 'result-document' as const, contract: BOT_TURN_OUTCOME_CONTRACT, schema } } } as unknown as E;
  for (const rejection of frozen.context.rejectedActions) rejection.consumedBy = turn.id;
  if (history) turn.historyDigest = history.digest;
  delete turn.blockedReason;
  turn.status = 'processing';
  if (turn.source === 'routine') return { kind: 'routine', execution: offer };
  // The wait is frozen with the intent, so the hold counts only for a dream submitted when the Turn freezes.
  const hold = isAutonomous(turn) ? 0 : facts.dreamHold?.(turn.botId) ?? 0;
  return { kind: 'freeze', input: { key: turnIntentKey(turn), source: !isAutonomous(turn) && (turn.source === 'user' || isOwnerAnswer(turn)) ? 'user' : 'bot',
    waitUntil: options.now + hold + OFFER_WAIT_MS, execution: offer } };
}

/**
 * A sealed routine Turn (#953): the offer carries the member's template byte for byte in place of an instruction, with no
 * ContextPack and no history, and the plaintext `bot-turn-outcome.v4` result contract. Only a reseal fixes a missing
 * template or a Bot Agent that the template is not sealed for, so those end the Turn `failed`: a blocked routine Turn keeps
 * its occurrence open, and an open occurrence stops the version switch that the reseal needs. An outcome schema over
 * budget depends on the state, not on the version, so it blocks the Turn as for a plain one until the state shrinks.
 * A missing execution template of the Bot's model (#1357) is a device state that a reseal cannot fix, so `syncTurn` blocks
 * the Turn before this, until the Host provides the template.
 */
/** The text of a Bot template's `instruction`. A blob reference is refused when the Host admits the template. */
export function hostInstructionOf(execution: { readonly payload: { readonly instruction?: unknown } }): string | undefined {
  const { instruction } = execution.payload;
  return typeof instruction === 'string' ? instruction : undefined;
}
function freezeSealed<E extends FreezeExecution, R extends ContextRoutine>(state: SyncState<E>, turn: Turn, routine: SealedRoutineRef,
  bot: SyncBot<E>, options: SyncOptions<R>, publish: Publish): SyncStep<E> | undefined {
  const template = options.sealedTemplate?.(routine), current = bot.execution.payload.agentRef;
  const fail = (reason: string): SyncStep<E> => {
    turn.status = 'failed'; turn.conclusion = 'failed';
    stampTurnEnded(state, turn, options.now);
    state.audit.push(`Sealed routine Turn failed ${reason}: ${turn.id}`);
    publish(`sealed-routine-failed:${turn.id}`, json({ owner: turn.botId, turnId: turn.id, ...routine, reason,
      ...(template ? { sealedAgentRef: template.agentRef } : {}), ...(current ? { agentRef: { agentId: current.agentId, profileRevision: current.profileRevision } } : {}) }));
    return { kind: 'ended' };
  };
  if (!template) return fail(SEALED_ROUTINE_TEMPLATE_MISSING);
  if (template.agentRef.agentId !== current?.agentId || template.agentRef.profileRevision !== current.profileRevision) return fail(SEALED_ROUTINE_AGENT_CHANGED);
  let schema: ResultSchema;
  try { schema = outcomeSchema(turn.botId, state, turn, options.models, options.routines, options.offer, options.draftChoices?.(turn.botId), undefined, options.providers ?? [], options.threadOverviewMeta); }
  catch (error) {
    if (!(error instanceof BotTurnOutcomeSchemaError) || error.code !== 'schema-over-budget') throw error;
    blockTurn(turn, 'schema_over_budget', `Outcome schema over budget: ${error.message}`, publish);
    return undefined;
  }
  state.schemas[turn.id] = schema;
  const { instruction: _, coordinator: _templateCoordinator, ...payload } = bot.execution.payload as FreezeExecution['payload'] & { instruction?: unknown };
  const offer = { ...bot.execution, payload: { ...payload, session: { mode: 'fresh' }, sealing: template.sealing, sealed: template.template,
    routineRef: { ...routine, notAfter: template.notAfter },
    terminalProjection: { mode: 'result-document' as const, contract: BOT_TURN_OUTCOME_CONTRACT, schema } } } as unknown as E;
  delete turn.blockedReason;
  turn.status = 'processing';
  return { kind: 'routine', execution: offer };
}
