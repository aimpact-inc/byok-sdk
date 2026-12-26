import { hash } from '@byok-sdk/server/execution-core/canonical';
import { addBatchTurns, json, stampTurnEnded, type IntentRows, type Json, type Publish, type Turn } from './turn.js';
import { activeBot, archiveBot, botStoppedSince, profileRevision, refuseExternalTeam, refuseSuspended, requireMain, teamSnapshot, TeamModeError,
  type ExternalTeam, type TeamSnapshot, type TeamSnapshotBot } from './team.js';
import { sealBatchForCancel, validateInputImages, type InputFields } from './coalesce.js';
import { releaseRootBudget } from './budget.js';
import { applyTurnOutcomeWithDisposition, type OutcomePorts, type OutcomeState } from './outcome.js';
import { acceptMessage, type MessageDisposition, type MessageFields } from './message.js';
import { cancelCardRun, expireCard, recordCardResultTurn, settleCardCall } from './cards.js';
import { questionDue, recordQuestionAnswer, withdrawStoppedQuestion } from './questions.js';
import {
  allowStoredStandingRule,
  isValidStandingRuleTarget,
  PROPOSE_RULE_ACTION,
  revokeStoredStandingRule,
  type ProposeRuleDraft,
  type StandingRuleScope,
  type StandingRuleTarget,
} from './standing-rules.js';
import type { Autonomy } from './autonomy.js';
import { mainThreadId, openThreadOf, ThreadError, type ThreadProviderFallback } from './threads.js';
import { applyThreadReview, clearMainThreadContext, closeThread, markThreadViewed, openOwnerThread, ownerForward, renameThread, reopenThread } from './thread-actions.js';
import type { MessageRef } from './turn.js';
import { commit, revisionOf, type CommandRecord, type CommitRequest, type CommitResult, type CommitState, type Disposition, type OutboxIntent } from './commit.js';

// The collaboration commands and their decisions as pure rules (#739 D1). `commitCommand` runs one command
// through the commit contract. Owner commands and the K4 callbacks use the same function.
// The Host gives ports for its own helpers. A port that a command needs and that is absent is a Host error.
// The sync step runs beside the commands, so it is part of this entry. A store runs it under the same scope lock as a commit.
export { DEVICE_NOT_BOUND, DEVICE_SWITCHING, OFFER_WAIT_MS, SEALED_ROUTINE_AGENT_CHANGED, SEALED_ROUTINE_TEMPLATE_MISSING, syncTurn, type DeviceRefusal,
  type FreezeExecution, type SealedRoutineTemplate, type SyncBot, type SyncFacts, type SyncOptions, type SyncRefusal, type SyncState, type SyncStep } from './sync.js';
export { collaborationDue } from './due.js';
export { compactVeto, type CompactFacts, type CompactState } from './compaction.js';
export { cancelCardRun, cardCallDue, cardRunning, CONNECTOR_OUTCOME_UNKNOWN, endCardRun, expireCardRuns, expireCards, expireUnknownCards, recordCardLaterOutcome, recordCardResultTurn, settleCardCall, settleCardRun,
  startCardRun } from './cards.js';
export { expireQuestions, questionDue, recordQuestionAnswer } from './questions.js';

/** Commands with a caller key or a K4 key. The store records them, so a retry replays the first result. */
export type KeyedCommand =
  /**
   * Input to a thread (ADR-057 D7). The thread names its Bot. The Turn id comes from the thread and the caller key.
   * It is the owner's input unless `authority` is `bot`: text that the Host wrote itself. Pass `coalesce: false` to
   * bypass input coalescing and guarantee an independent durable Turn immediately.
   */
  | ({ kind: 'input'; authority?: 'bot'; coalesce?: false } & Pick<InputFields, 'threadId' | 'key' | 'request' | 'images' | 'sender'>)
  /** A received IM message that the Host classified (docs/host-im-adapter.md §3). `key` is its inbound key. */
  | { kind: 'receive'; inbound: 'owner_input'; key: string; botId: string; request: string; sender: string }
  | { kind: 'answer'; questionId: string; answer: string }
  | {
      kind: 'decide';
      cardId: string;
      decision: 'confirmed' | 'rejected';
      /** Improvement #15: single-commit ApproveAlways writes card confirmation + Rule row atomically! */
      always?: boolean;
      owner?: string;
    }
  /** K4 callback: the outcome document of a success terminal. `turnId` is the intent key. */
  | { kind: 'outcome'; turnId: string; taskId: string; document: Json }
  /** K4 callback: the first acceptance of an Agent message. */
  | { kind: 'message'; turnId: string; message: MessageFields }
  /** K4 callback: the Bot routine occurrence hook. */
  | { kind: 'occurrence'; key: string }
  /** External team mode (#739 Q4c): the authority's team snapshot. The command id comes from its team revision. */
  | { kind: 'team_snapshot'; snapshot: TeamSnapshot }
  /** ADR-057 D7: an owner thread of `botId` and its first Turn. `requestId` is the idempotency key. */
  | { kind: 'open_thread'; botId: string; requestId: string; title: string; provider?: string }
  /**
   * ADR-057 D4b + Improvement #17: owner forward of `ref` to `threadId` of `botId`, optionally keyed by `requestId`
   * so repeated forwards with a new note create new Turns instead of silently dropping the note.
   */
  | { kind: 'forward'; ref: MessageRef; botId: string; threadId: string; note?: string; body?: string; requestId?: string };
/** The same shape as the channel `Conversation`. */
export interface Conversation { kind: 'direct' | 'group'; id: string }
/**
 * Owner commands without a caller key (#739 6a). The store keeps no record: each call applies and adds 1 to the revision.
 * Only an explicit expected revision protects a retry. The first commit moves the head, so the retry is `stale_revision`.
 */
export type KeylessCommand =
  | { kind: 'set_main_bot'; botId: string; mainBot: boolean }
  | { kind: 'retry_persona'; botId: string }
  /** Host persona mode (#879): the Host applied this profile revision of the Bot's Agent home. */
  | { kind: 'persona_ready'; botId: string; revision: string }
  | { kind: 'enable_push_route'; conversation: Conversation; channel: string; target: string; owner: string }
  | { kind: 'revoke_push_route'; routeId: string }
  | { kind: 'resend_delivery'; deliveryId: string }
  | { kind: 'cancel_turn'; turnId: string }
  /** ADR-058 D4: the owner ends a running card, or a confirmed card before its start. A card that is neither throws. */
  | { kind: 'cancel_card'; cardId: string }
  /** Main Bot `botId` completes any open Bot routine, an archived owner's too (§55c). */
  | { kind: 'end_routine'; botId: string; routineId: string }
  /** Owner switch of one Bot's autonomy (#1229). It applies to outcomes recorded after it; nothing replays. */
  | { kind: 'set_autonomy'; botId: string; autonomy: Autonomy }
  /** ADR-057 D4a: closes a thread and disposes of what is open in it. `main` refuses. */
  | { kind: 'close_thread'; threadId: string }
  | { kind: 'reopen_thread'; threadId: string }
  | { kind: 'review_thread'; threadId: string; viewer: string; endSeq: number; action: 'close' | 'park' | 'later' | 'resume' }
  /** ADR-057 D9 / D11: renames a non-`main` thread. */
  | { kind: 'rename_thread'; threadId: string; title: string }
  /** ADR-057 D6 + Improvement #9: `viewer`'s last viewed position moves up to `turnId` (or current `sequence` when omitted). */
  | { kind: 'mark_thread_viewed'; threadId: string; viewer: string; turnId?: string }
  /** Settled #16: clears main-thread context while preserving messages, cards, and side threads. */
  | { kind: 'clear_context'; threadId: string }
  /** Standing-rule management directly inside the Bot row store (ADR-0084 + Improvements #14/#15). */
  | { kind: 'allow_rule'; owner: string; scope: StandingRuleScope; action: string; actionDigest?: string; target?: StandingRuleTarget }
  | { kind: 'revoke_rule'; ruleId: string };
export type Command = KeyedCommand | KeylessCommand;
/** The Bot and home rows that the team commands read and change. */
interface TeamRows {
  team: {
    external?: ExternalTeam;
    bots: Readonly<Record<string, { mainBot: boolean; archived: boolean; participation?: 'suspended'; stoppedAt?: number; stopEpoch?: number;
      readonly revision: string; readyRevision: string | null; readonly persona: string; autonomy?: Autonomy }>>;
    homeOperations: ReadonlyArray<{ readonly botId: string; readonly status: string;
      readonly request: { readonly payload: { readonly agentRef: { readonly profileRevision: string } } } }>;
  };
}
export type CommandState = OutcomeState & CommitState & TeamRows;
/** The state `commandBots` reads. */
export type CommandScopeState = Pick<CommandState, 'turns' | 'questions' | 'cards' | 'team' | 'threads'>;
/**
 * The Bots on whose devices a new command would create work (#957, #975). A Host refuses the command in `CommandPorts.admit`
 * while one of their devices is frozen for an owner switch or owned by the other Host, so both Hosts refuse the same commands.
 * `input` and an owner `receive` name their Bot. An answer adds a Turn for
 * the question's Bot, and a decided card adds an `action_result` Turn for the card's Bot and can start its connector call.
 * Any other command, and an unknown Bot, question or card, names none: the command refuses an unknown id itself.
 */
export function commandBots(state: CommandScopeState, command: Command): string[] {
  const own = <T>(rows: Readonly<Record<string, T>>, id: string): T | undefined => Object.hasOwn(rows, id) ? rows[id] : undefined;
  const bots = (ids: readonly (string | undefined)[]) => ids.filter((id): id is string => id !== undefined && Object.hasOwn(state.team.bots, id));
  const turnBot = (turnId: string | undefined) => bots([turnId === undefined ? undefined : own(state.turns, turnId)?.botId]);
  switch (command.kind) {
    case 'input': return bots([own(state.threads, command.threadId)?.botId]);
    case 'open_thread': case 'forward': return bots([command.botId]);
    case 'receive': return bots([command.botId]);
    case 'answer': return turnBot(own(state.questions, command.questionId)?.turnId);
    case 'decide': case 'cancel_card': return turnBot(own(state.cards, command.cardId)?.turnId);
    default: return [];
  }
}
export interface CommandPorts {
  threadProviders?(botId: string): { readonly providers: readonly string[]; readonly fallback?: ThreadProviderFallback;
    /** Whether a model waits only for the user of the device to let agents run without asking. */
    readonly withheld?: (provider: string) => boolean };
  /** The Host clock. A command reads it when it needs a time. */
  now(): number;
  /**
   * Policy: the Host's admission of a new command (#957). It runs after the replay lookup, so an exact replay still returns
   * its first result. It throws to refuse, and the commit writes nothing. A Host that implements the owner switch must
   * pass it. Absent: every command is accepted.
   */
  admit?(command: Command): void;
  publish: Publish;
  /**
   * Capability: input admission with the Host coalescing policy. Returns the id of the Turn that answers the input.
   * Absent: an owner input is refused with `MissingPortError`.
   */
  admitInput?(fields: InputFields, options?: { readonly coalesce?: false }): string;
  /** Capability: saves the inbound route of a received message. Absent: skipped, the Host has no channel. */
  remember?(root: string): void;
  /**
   * Capability: queues one channel message and returns the delivery id. A `staged` one waits for `promote` (#1762).
   * Absent: skipped, the Host has no channel.
   */
  deliver?(turn: Turn, key: string, text: string, staged: boolean): string | undefined;
  /** Capability: promotes the staged deliveries of a task and returns their ids. Absent: skipped, the Host has no channel. */
  promote?(taskId: string): readonly string[];
  /** Capability: withholds staged deliveries of a task whose outcome was not applied (`GK4B4-003`). Absent: skipped. */
  withholdStaged?(taskId: string): void;
  /**
   * Capability: decides the Agent message of a Host intent whose handler has a message handler (#1356).
   * Absent: the message is refused as `binding_mismatch`.
   */
  hostMessage?(): MessageDisposition;
  /** Capability: the Host stores of a Turn outcome. Absent: an outcome is refused with `MissingPortError`. */
  outcome?: Omit<OutcomePorts, 'now' | 'publish' | 'deliver'>;
  /** Capability: writes the routine Turn of the occurrence. Absent: an occurrence is refused with `MissingPortError`. */
  occurrence?(): void;
  /** Capability: the K4 intent rows by Turn id, read in the commit transaction. Absent: refused with `MissingPortError`. */
  intents?: IntentRows;
  /**
   * Capability: the K4 intent of this Turn was submitted or has attempt evidence, so `close_thread` lets it run to its end
   * (ADR-057 D4a). Absent: `close_thread` is refused with `MissingPortError`.
   */
  submitted?(turnId: string): boolean;
  /** Capability: the Bot routine whose thread is `threadId` is open (D8). Absent: `close_thread` of a routine thread is refused with `MissingPortError`. */
  routineOpen?(threadId: string): boolean;
  /** Capability: `sha256:` plus the hex SHA-256 of the UTF-8 bytes of `text`, the digest of an accepted reply. An owner forward of a Bot reply checks its body with it. */
  contentDigest?(text: string): string;
  /**
   * Capability: advances the desired persona revision of a Bot with the Host models and toolset policy.
   * Absent: refused with `MissingPortError`.
   */
  updatePersona?(botId: string, persona: string): void;
  /**
   * Capability: writes one snapshot Bot's profile with the Host template, and queues its persona projection when the
   * profile changed. Absent: a team snapshot is refused with `MissingPortError`.
   */
  teamBot?(bot: TeamSnapshotBot): void;
  /**
   * Capability: the channel route rows. Each function returns the id of the row that it wrote.
   * Absent: a route command is refused with `MissingPortError`.
   */
  routes?: {
    enable(conversation: Conversation, channel: string, target: string, owner: string): string;
    revoke(routeId: string): void;
    resend(deliveryId: string): string;
  };
  /**
   * Capability: the K4 routine rows. `end` completes one open Bot routine, as K4 `setLifecycle('completed')`.
   * Absent: `end_routine` is refused with `MissingPortError`.
   */
  routines?: { end(routineId: string): void };
}
/**
 * `recordCallbacks` is false when the caller deduplicates the K4 callbacks durably, as K4 does in L.
 * K4 dedups terminals and occurrences, and accepted messages by their receipt. A refused message still gets a record.
 */
/** The identities that retention retires for good (#798). An owner command can bring one back, so each commit checks them. */
export type RetiredNamespace = 'turn' | 'input';
/** The ids that one `decide` added, by namespace. */
export type AdmittedIds = Record<RetiredNamespace, string[]>;
/** A commit would admit an identity that retention retired. The store rolls the commit back. */
export class RetiredIdentityError extends Error {
  readonly code = 'retired_identity' as const;
  constructor(readonly namespace: RetiredNamespace, readonly id: string) {
    super(`Retired ${namespace} identity cannot be reused`); this.name = 'RetiredIdentityError';
  }
}
/**
 * The admission check (#798). Each store calls it inside its commit transaction, before the commit, with the ids from
 * `CommandStore.admitted`. A sync store passes its lookup; an async store loads the tombstones of these ids first.
 */
export function refuseRetired(ids: AdmittedIds | undefined, isRetired: (namespace: RetiredNamespace, id: string) => boolean): void {
  if (!ids) return;
  for (const namespace of ['turn', 'input'] as const) {
    for (const id of ids[namespace]) if (retiredIdentity(id, isRetired)) throw new RetiredIdentityError(namespace, id);
  }
}
/**
 * A user input that does not coalesce becomes a Turn with the input's id, and a batch Turn takes its first input's id.
 * The coalescing policy can change between retention and a retry, so a Turn id and an input id are one identity space:
 * each is checked against both namespaces.
 */
export function retiredIdentity(id: string, isRetired: (namespace: RetiredNamespace, id: string) => boolean): boolean {
  return isRetired('turn', id) || isRetired('input', id);
}
export interface CommandStore {
  scope: string; recordCallbacks: boolean;
  /**
   * A command record that retention moved out of the state (#798). The replay check reads it after the state. A commit
   * that has no command record (a keyless command, or a callback that the caller deduplicates durably) does not read it.
   */
  archived: (commandId: string) => CommandRecord | undefined;
  /** Receives the ids that `decide` added. Not called for a replay. The store passes them to `refuseRetired`. */
  admitted: (ids: AdmittedIds) => void;
}

const CALLBACKS = new Set<Command['kind']>(['outcome', 'message', 'occurrence']);
const KEYLESS = new Set<Command['kind']>(['set_main_bot', 'retry_persona', 'persona_ready', 'enable_push_route', 'revoke_push_route',
  'resend_delivery', 'cancel_turn', 'cancel_card', 'end_routine', 'set_autonomy', 'close_thread', 'reopen_thread', 'review_thread',
  'rename_thread', 'mark_thread_viewed', 'clear_context', 'allow_rule', 'revoke_rule']);
export function isKeyless(command: Command): command is KeylessCommand { return KEYLESS.has(command.kind); }
/** The fields that decide each command's effect: the fields that the existing identity checks compare. */
export function commandEvidence(command: KeyedCommand): Json {
  switch (command.kind) {
    case 'input': return { kind: command.kind, threadId: command.threadId, key: command.key, request: command.request,
      ...(command.authority === undefined ? {} : { authority: command.authority }),
      ...(command.coalesce === false ? { coalesce: false } : {}),
      ...(command.images === undefined ? {} : { images: json(command.images) }) };
    case 'receive': return { kind: command.kind, inbound: command.inbound, botId: command.botId, key: command.key, request: command.request };
    case 'answer': return { kind: command.kind, questionId: command.questionId, answer: command.answer };
    case 'decide': return {
      kind: command.kind,
      cardId: command.cardId,
      decision: command.decision,
      ...(command.always ? { always: true } : {}),
    };
    case 'outcome': return { kind: command.kind, taskId: command.taskId, document: command.document };
    case 'message': return { kind: command.kind, taskId: command.message.taskId, messageId: command.message.payload.messageId,
      contentHash: command.message.payload.contentHash };
    case 'occurrence': return { kind: command.kind, key: command.key };
    case 'team_snapshot': return { kind: command.kind, snapshot: json(teamSnapshot(command.snapshot)) };
    case 'open_thread': return { kind: command.kind, botId: command.botId, requestId: command.requestId, title: command.title,
      ...(command.provider === undefined ? {} : { provider: command.provider }) };
    case 'forward': return { kind: command.kind, ref: { turnId: command.ref.turnId, inputId: command.ref.inputId ?? null }, botId: command.botId,
      threadId: command.threadId, note: command.note ?? null, body: command.body ?? null, ...(command.requestId === undefined ? {} : { requestId: command.requestId }) };
  }
}
/** Keeps the error text of each existing identity check. */
function conflictMessage(state: CommandState, command: KeyedCommand): string {
  switch (command.kind) {
    case 'input': return 'Input identity conflict';
    case 'receive': return 'Input identity conflict';
    case 'answer': return 'Answer identity conflict';
    case 'decide': {
      const card = state.cards[command.cardId];
      return !card || card.state === 'expired' ? 'Card expired' : `Card already ${card.state}`;
    }
    case 'outcome': return 'Outcome identity conflict';
    case 'message': return 'message_conflict';
    case 'occurrence': return 'Occurrence identity conflict';
    case 'team_snapshot': return 'Team snapshot identity conflict';
    case 'open_thread': return 'Thread identity conflict';
    case 'forward': return 'Forward identity conflict';
  }
}
/** A command needs a capability port that the Host did not pass. The commit writes nothing. */
export class MissingPortError extends Error {
  readonly code = 'missing_port' as const;
  constructor(readonly kind: string) { super(`The Host has no port for ${kind}`); this.name = 'MissingPortError'; }
}
function need<T>(port: T | undefined, kind: string): T {
  if (port === undefined) throw new MissingPortError(kind);
  return port;
}
const accepted = (value?: Json): Disposition => value === undefined ? { outcome: 'accepted' } : { outcome: 'accepted', value };
/** Decides one command and changes `state`. Each outbox row that it writes goes to `out`. */
export function decideCommand(state: CommandState, command: Command, ports: CommandPorts, out: (intent: OutboxIntent) => void): Disposition {
  const publish: Publish = (id, value) => { ports.publish(id, value); out({ kind: 'projection', id }); };
  const deliver = ports.deliver && ((turn: Turn, key: string, text: string) => {
    const id = ports.deliver!(turn, key, text, false);
    if (id !== undefined) out({ kind: 'delivery', id });
  });
  // An accepted reply is visible only once its Turn outcome commits (#1762): the outcome below promotes it.
  const stage = ports.deliver && ((turn: Turn, key: string, text: string) => { ports.deliver!(turn, key, text, true); });
  switch (command.kind) {
    case 'input': {
      // D4: admission records the target thread. A closed thread refuses; nothing moves to `main`.
      const thread = openThreadOf(state, command.threadId);
      const { botId } = thread;
      activeBot(state.team, botId);
      refuseSuspended(state.team, botId);
      const input = need(ports.admitInput, command.kind)({ id: hash(['user', command.threadId, command.key]), key: command.key,
        botId, threadId: command.threadId, request: command.request, sender: command.sender, authority: command.authority ?? 'owner',
        ...(command.images === undefined ? {} : { images: command.images }) },
        command.coalesce === false ? { coalesce: false } : undefined);
      delete thread.review;
      return accepted(input);
    }
    case 'receive': {
      activeBot(state.team, command.botId);
      refuseSuspended(state.team, command.botId);
      // D4a: the IM channel carries only the Bot's `main` thread.
      const threadId = mainThreadId(command.botId);
      const root = need(ports.admitInput, command.kind)({ id: hash(['user', threadId, command.key]), key: command.key,
        botId: command.botId, threadId, request: command.request, sender: command.sender, authority: 'owner' });
      ports.remember?.(root);
      return accepted(root);
    }
    case 'answer': {
      const question = state.questions[command.questionId];
      if (!question) throw new Error('Question not found');
      const now = ports.now();
      const [dueAt] = questionDue({ ...state, questions: { [question.id]: question } });
      const defaultOption = question.value.answerKind === 'single_choice' ? question.value.expires?.default : undefined;
      const expiredNow = dueAt !== undefined && defaultOption !== undefined && now >= dueAt
        && recordQuestionAnswer(state, question, defaultOption, 'expiry', now, publish);
      if (question.answer !== undefined) {
        if (question.answer === command.answer) return accepted();
        if (expiredNow) return { outcome: 'refused', reasonCode: 'answer_conflict', reason: 'Answer identity conflict' };
        throw new Error('Answer identity conflict');
      }
      const answer = command.answer;
      if (!answer.trim() || question.value.answerKind === 'single_choice' && !question.value.options.some(o => o.id === answer)) throw new Error('Invalid answer');
      // D4a / GK4B3-004: a question closed with its thread or withdrawn by Bot stop takes no answer.
      if (question.closed) {
        if (question.closedReason === 'bot_stopped') {
          return { outcome: 'refused', reasonCode: 'bot_stopped', reason: 'Bot stopped after question was asked' };
        }
        throw new ThreadError('thread_closed', 'The question\'s thread is closed');
      }
      const { botId } = state.turns[question.turnId]!;
      refuseSuspended(state.team, botId);
      if (withdrawStoppedQuestion(state, question, publish)) {
        return { outcome: 'refused', reasonCode: 'bot_stopped', reason: 'Bot stopped after question was asked' };
      }
      recordQuestionAnswer(state, question, answer, 'owner', now, publish);
      return accepted();
    }
    case 'decide': {
      const card = state.cards[command.cardId];
      if (!card) throw new Error('Card not found');
      const now = ports.now();
      expireCard(card, now);
      // The Host throws a refused decision after its process pass, so an expiry still commits.
      if (card.state === 'expired') return { outcome: 'refused', reasonCode: 'card_expired', reason: 'Card expired' };
      if (card.state !== 'pending') {
        if (command.always) return { outcome: 'refused', reasonCode: 'card_decided', reason: `Card already ${card.state}` };
        return card.state === command.decision ? accepted() : { outcome: 'refused', reasonCode: 'card_decided', reason: `Card already ${card.state}` };
      }
      const origin = state.turns[card.turnId]!;
      const ownerBotId = origin.botId;
      refuseSuspended(state.team, ownerBotId);
      const ownerBot = state.team.bots[ownerBotId];
      if (command.decision === 'confirmed' && botStoppedSince(ownerBot, origin.createdAt, card.botEpoch ?? origin.botEpoch)) {
        return { outcome: 'refused', reasonCode: 'bot_stopped', reason: 'Bot stopped after card was proposed' };
      }
      const ruleOwner = command.owner ?? 'owner';
      // GK4B4-004: validate frozen approval contract (digest + target) BEFORE mutating the card or writing any standing rule.
      if (command.decision === 'confirmed' && card.action.action === PROPOSE_RULE_ACTION) {
        if (command.always) throw new Error('Cannot approve_always a propose_rule card');
        const draft = card.action.draft as Partial<ProposeRuleDraft> | undefined;
        const validAction = typeof draft?.action === 'string' && draft.action.length > 0 && draft.action !== PROPOSE_RULE_ACTION;
        const validDigest = typeof card.actionDigest === 'string' && card.actionDigest.length > 0;
        if (!validAction || !validDigest || !isValidStandingRuleTarget(card.target)) {
          return { outcome: 'refused', reasonCode: 'contract_changed', reason: 'Card approval contract is incomplete or invalid' };
        }
      } else if (command.decision === 'confirmed' && command.always) {
        const validDigest = typeof card.actionDigest === 'string' && card.actionDigest.length > 0;
        if (!validDigest || !isValidStandingRuleTarget(card.target)) {
          return { outcome: 'refused', reasonCode: 'contract_changed', reason: 'Card approval contract is incomplete or invalid' };
        }
      }
      card.state = command.decision;
      card.decidedAt = now;
      if (ownerBot?.stopEpoch !== undefined) card.botEpoch = ownerBot.stopEpoch;
      if (command.decision === 'confirmed') {
        card.confirmedBy = 'owner';
        if (card.action.action === PROPOSE_RULE_ACTION) {
          // Improvement #14: single-commit propose_rule writes Rule + Card done + action_result Turn in ONE commit!
          const draft = card.action.draft as unknown as ProposeRuleDraft;
          const rule = allowStoredStandingRule(state, {
            owner: ruleOwner,
            scope: { scope: 'bot', botId: ownerBotId },
            action: draft.action,
            actionDigest: card.actionDigest!,
            target: card.target!,
            now,
          });
          settleCardCall(card, { result: { rule } });
          recordCardResultTurn(state, card, publish);
        } else if (command.always) {
          // Improvement #15: single-commit ApproveAlways writes card confirmation + Rule row atomically!
          allowStoredStandingRule(state, {
            owner: ruleOwner,
            scope: { scope: 'bot', botId: ownerBotId },
            action: card.action.action,
            actionDigest: card.actionDigest!,
            target: card.target!,
            now,
          });
        }
      } else {
        // Correction #13: rejecting a card emits its projection AND creates its action_result Turn in ONE commit!
        recordCardResultTurn(state, card, publish);
      }
      return accepted();
    }
    case 'cancel_card': {
      const card = state.cards[command.cardId];
      if (!card) throw new Error('Card not found');
      if (!cancelCardRun(card, ports.now(), state, publish)) throw new Error(`Card ${command.cardId} is not running`);
      return accepted();
    }
    case 'outcome': {
      const applied = applyTurnOutcomeWithDisposition(state, command.turnId, command.taskId, command.document, { ...need(ports.outcome, command.kind),
        now: ports.now, publish, ...(deliver ? { deliver } : {}) });
      if (applied === 'applied') {
        for (const id of ports.promote?.(command.taskId) ?? []) out({ kind: 'delivery', id });
      } else {
        ports.withholdStaged?.(command.taskId);
      }
      return accepted();
    }
    case 'message': return acceptMessage(state, command.turnId, command.message, ports.now, stage, ports.hostMessage);
    case 'occurrence':
      need(ports.occurrence, command.kind)();
      return accepted();
    case 'team_snapshot': return applyTeamSnapshot(state, teamSnapshot(command.snapshot), ports);
    case 'set_main_bot':
      refuseExternalTeam(state.team, 'setMainBot');
      activeBot(state.team, command.botId).mainBot = command.mainBot;
      return accepted();
    case 'retry_persona': {
      if (state.team.external?.persona) throw new TeamModeError('external_persona', 'external_persona: the Host owns persona projections');
      const bot = activeBot(state.team, command.botId);
      const failed = state.team.homeOperations.find(op => op.botId === command.botId
        && op.request.payload.agentRef.profileRevision === bot.revision && op.status === 'failed');
      if (!failed) throw new Error('No failed persona delivery for the current revision');
      need(ports.updatePersona, command.kind)(command.botId, bot.persona);
      const intents = need(ports.intents, command.kind);
      for (const turn of Object.values(state.turns)) {
        if (turn.botId === command.botId && !intents.intent(turn.id)) delete turn.profileFailure;
      }
      publish(`persona-retry:${bot.id}:${bot.revision}`, json({ owner: bot.id, revision: bot.revision, status: 'pending' }));
      return accepted();
    }
    case 'persona_ready': {
      if (!state.team.external?.persona) throw new Error('persona_ready needs the Host persona mode');
      const bot = activeBot(state.team, command.botId), revision = BigInt(profileRevision(command.revision));
      if (revision > BigInt(bot.revision)) throw new Error(`Profile revision ${command.revision} is newer than the Bot revision ${bot.revision}`);
      // An older report changes nothing, so it never readies a newer revision.
      if (revision === BigInt(bot.revision)) bot.readyRevision = bot.revision;
      return accepted();
    }
    case 'enable_push_route': {
      const { conversation } = command;
      if (typeof conversation.id !== 'string' || !conversation.id.trim()) throw new Error('Invalid conversation');
      if (conversation.kind !== 'direct') throw new Error('Only direct conversations support push routes');
      if (!Object.hasOwn(state.team.bots, conversation.id)) throw new Error('Bot not found');
      activeBot(state.team, conversation.id);
      return accepted(need(ports.routes, command.kind).enable(conversation, command.channel, command.target, command.owner));
    }
    case 'revoke_push_route':
      need(ports.routes, command.kind).revoke(command.routeId);
      return accepted();
    case 'resend_delivery': {
      const id = need(ports.routes, command.kind).resend(command.deliveryId);
      out({ kind: 'delivery', id });
      return accepted(id);
    }
    case 'cancel_turn': return cancelTurn(state, command.turnId, ports, publish);
    case 'end_routine':
      requireMain(state.team, command.botId);
      need(ports.routines, command.kind).end(command.routineId);
      return accepted();
    case 'open_thread': {
      activeBot(state.team, command.botId);
      refuseSuspended(state.team, command.botId);
      const choice = ports.threadProviders?.(command.botId);
      const available = choice?.providers ?? [];
      if (command.provider !== undefined && !available.includes(command.provider)) {
        if (choice?.withheld?.(command.provider)) {
          throw new ThreadError('tool_authorization_unsupported', 'The user on this device does not let agents run without asking');
        }
        throw new ThreadError('provider_unavailable', 'The selected provider is not available');
      }
      const provider = command.provider ?? available[0];
      // A provider that the owner names for this thread replaces nothing.
      const providerFallback = command.provider === undefined && provider !== undefined ? choice?.fallback : undefined;
      return accepted(openOwnerThread(state, command.botId, {
        ...command,
        provider,
        ...(providerFallback === undefined ? {} : { providerFallback }),
      }, ports.now()));
    }
    case 'forward': {
      activeBot(state.team, command.botId);
      refuseSuspended(state.team, command.botId);
      const turnId = command.requestId !== undefined ? hash(['forward-request', command.threadId, command.requestId]) : undefined;
      return accepted(ownerForward(state, command.ref, { botId: command.botId, threadId: command.threadId,
        ...(turnId === undefined ? {} : { turnId }),
        ...(command.note === undefined ? {} : { note: command.note }), ...(command.body === undefined ? {} : { body: { text: command.body, digest: need(ports.contentDigest, command.kind)(command.body) } }) }));
    }
    case 'review_thread':
    case 'close_thread': {
      if (command.kind === 'review_thread') {
        const applied = applyThreadReview(state, command.threadId, command.viewer, command.endSeq, command.action, ports.now());
        if (!applied || command.action !== 'close') return accepted({ applied, cancel: [] });
      }
      const intents = need(ports.intents, command.kind), submitted = need(ports.submitted, command.kind);
      const routine = state.threads[command.threadId]?.origin === 'routine' && need(ports.routineOpen, command.kind)(command.threadId);
      const { cancel } = closeThread(state, command.threadId, ports.now(), { intent: id => intents.intent(id), submitted }, publish, routine);
      return accepted(command.kind === 'review_thread' ? { applied: true, cancel } : { cancel });
    }
    case 'reopen_thread':
      reopenThread(state, command.threadId, ports.now());
      return accepted();
    case 'rename_thread':
      renameThread(state, command.threadId, command.title);
      return accepted();
    case 'mark_thread_viewed': return accepted(markThreadViewed(state, command.threadId, command.viewer, ports.now(), command.turnId));
    case 'clear_context':
      clearMainThreadContext(state, command.threadId, ports.now());
      return accepted();
    case 'allow_rule': {
      const rule = allowStoredStandingRule(state, {
        owner: command.owner,
        scope: command.scope,
        action: command.action,
        ...(command.actionDigest === undefined ? {} : { actionDigest: command.actionDigest }),
        ...(command.target === undefined ? {} : { target: command.target }),
        now: ports.now(),
      });
      return accepted(json(rule));
    }
    case 'revoke_rule':
      return accepted(revokeStoredStandingRule(state, command.ruleId, ports.now()));
    case 'set_autonomy': {
      if (command.autonomy !== 'observe' && command.autonomy !== 'auto') throw new Error('Invalid autonomy');
      const bot = activeBot(state.team, command.botId);
      // The owner switch is Host policy, so the team authority's profile does not own it.
      bot.autonomy = command.autonomy;
      // One revision per switch: a later switch to the same value is still a new UI event, never a projection identity conflict.
      const revision = revisionOf(state) + 1;
      publish(`bot-autonomy:${bot.id}:${revision}`, json({ owner: bot.id, autonomy: command.autonomy, revision }));
      return accepted();
    }
  }
}
/**
 * T2–T5: a newer snapshot archives each missing Bot, then writes each listed Bot and its Main Bot flag.
 * A snapshot that is not newer is refused with `stale_team`. A replay of an applied
 * snapshot never gets here.
 */
function applyTeamSnapshot(state: CommandState, snapshot: TeamSnapshot, ports: CommandPorts): Disposition {
  const team = state.team, external = team.external;
  if (!external) throw new Error('Team snapshots need the external team mode');
  if (snapshot.revision <= external.revision) {
    return { outcome: 'refused', reasonCode: 'stale_team', reason: `stale_team: team revision ${snapshot.revision} is not newer than ${external.revision}` };
  }
  // An archive is permanent. Check before any change.
  if (snapshot.bots.some(bot => team.bots[bot.id]?.archived)) throw new Error('An archived Bot cannot return');
  // #879: in Host persona mode each Bot carries the Host's profile revision. Otherwise K8 counts its own.
  if (snapshot.bots.some(bot => (bot.profileRevision !== undefined) !== !!external.persona)) {
    throw new Error(external.persona ? 'Each snapshot Bot needs a profileRevision in the Host persona mode' : 'profileRevision needs the Host persona mode');
  }
  const now = ports.now();
  const listed = new Set(snapshot.bots.map(bot => bot.id));
  for (const bot of Object.values(team.bots)) if (!bot.archived && !listed.has(bot.id)) archiveBot(team, bot.id, now);
  const write = need(ports.teamBot, 'team_snapshot');
  for (const bot of snapshot.bots) {
    write(bot);
    // The flags are not in the persona projection, so they change no profile revision.
    const row = activeBot(team, bot.id);
    row.mainBot = bot.mainBot;
    // #1319 + GK4B2-010: a suspended Bot keeps its profile, readiness and autonomy, and records monotonic stoppedAt/stopEpoch
    // (never cleared on resume so pre-stop approvals, asks, and turns stay permanently invalid).
    if (bot.participation) {
      if (row.participation !== bot.participation || row.stoppedAt === undefined) {
        row.stoppedAt = Math.max(row.stoppedAt ?? 0, now);
        row.stopEpoch = (row.stopEpoch ?? 0) + 1;
      }
      row.participation = bot.participation;
    } else delete row.participation;
  }
  external.revision = snapshot.revision;
  return accepted();
}
/**
 * `target` and `admitted`: the Turn that the Host cancels in K4, or that this commit concluded.
 */
function cancelTurn(state: CommandState, turnId: string, ports: CommandPorts, publish: Publish): Disposition {
  const intents = need(ports.intents, 'cancel_turn');
  const { id: target, sealed } = sealBatchForCancel(state, turnId);
  if (sealed) addBatchTurns(state, [sealed]);
  const turn = state.turns[target];
  if (!turn) throw new Error('Turn not found');
  if (intents.intent(target)) return accepted({ target, admitted: true });
  if (!turn.conclusion) {
    turn.status = 'failed'; turn.conclusion = 'cancelled'; turn.cancelReason = 'cancelled';
    // Settled #4: cancelling an unstarted turn does NOT overwrite `thread.last`!
    stampTurnEnded(state, turn, ports.now(), { unstartedCancel: true });
    releaseRootBudget(state, turn.root, target);
    delete turn.blockedReason;
    publish(`bot-turn:${target}`, json({ owner: turn.botId, ...turn }));
    turn.reported = true;
  }
  return accepted({ target, admitted: false });
}
/** The root of a command's effect, for its record. An input answered by an open batch belongs to the batch's root. */
function commandRoot(state: CommandState, command: Command, disposition: Disposition, turns: string[]): string | undefined {
  const turnRoot = (turnId: string | undefined) => turnId === undefined ? undefined : state.turns[turnId]?.root;
  // The input's own Turn or batch decides first: an input can also seal an earlier batch, which adds that batch's Turn.
  const value = disposition.outcome === 'accepted' ? disposition.value : undefined;
  if ((command.kind === 'input' || command.kind === 'receive') && typeof value === 'string') return turnRoot(value) ?? value;
  // A new Turn first seals its Bot's open input batch, whose Turn comes ahead of the command's own (#2254). A batch Turn
  // decides only when it is the command's only Turn: a cancel that sealed the batch it cancels.
  const own = turns.find(id => !state.turns[id]!.inputIds) ?? turns[0];
  if (own !== undefined) return state.turns[own]!.root;
  switch (command.kind) {
    case 'answer': return turnRoot(Object.hasOwn(state.questions, command.questionId) ? state.questions[command.questionId]!.turnId : undefined);
    case 'decide': case 'cancel_card': return turnRoot(Object.hasOwn(state.cards, command.cardId) ? state.cards[command.cardId]!.turnId : undefined);
    default: return undefined;
  }
}
/** One command through the commit contract. The caller runs it inside one store transaction. A keyless command gets no record. */
export function commitCommand(state: CommandState, request: CommitRequest<Command>, store: CommandStore, ports: CommandPorts): CommitResult {
  const input = request.command;
  const command = input.kind === 'input' ? validateInputImages(input) : input;
  let root: string | undefined;
  const decide = (out: (intent: OutboxIntent) => void): Disposition => {
    ports.admit?.(command);
    const before = { turn: new Set(Object.keys(state.turns)), input: new Set(Object.keys(state.inputs ?? {})) };
    const disposition = decideCommand(state, command, ports, out);
    const added = (namespace: RetiredNamespace, rows: Record<string, unknown>) => Object.keys(rows).filter(id => !before[namespace].has(id));
    const turns = added('turn', state.turns);
    // Admission (#798): the store checks these ids before its commit, so a retired identity never comes back as new work.
    store.admitted({ turn: turns, input: added('input', state.inputs ?? {}) });
    root = commandRoot(state, command, disposition, turns);
    return disposition;
  };
  if (isKeyless(command)) return commit(state, request, { scope: store.scope }, decide);
  const deduplicated = !store.recordCallbacks && CALLBACKS.has(command.kind);
  // K4 writes a message receipt only for an acceptance, so a refused message keeps its record here.
  // A refused post-expiry answer commits the materialized expiry state without recording the losing command key,
  // so a subsequent retry carrying the default option can still resolve idempotently.
  const keep = deduplicated
    ? (disposition: Disposition) => disposition.outcome === 'refused'
    : command.kind === 'answer'
      ? (disposition: Disposition) => disposition.outcome === 'accepted'
      : undefined;
  const record = !deduplicated || command.kind === 'message' ? { evidence: commandEvidence(command), conflict: () => conflictMessage(state, command),
    root: () => root, ...(keep ? { keep } : {}) } : undefined;
  return commit(state, request, { scope: store.scope, ...(record ? { record } : {}), archived: store.archived }, decide);
}
