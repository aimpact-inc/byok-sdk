/** What somebody wants to change, by the ids of the rows, and which rows that needs. */
import type { BotId, CardId, ClaimId, PersonId, QuestionId, ThreadId, TurnId } from '../ids.js';
import {
  type Command, type CommandOf, type Forwarded, type Offer, type OnCard, type OnQuestion, type Proposal, type Scope, type Thread, type Verdict, asksOf,
  connectionOf, joinableTurn, takesNews, untoldRoots,
} from '../rules/index.js';
import { BotError } from './error.js';
import { BOTS, CARDS, CARD_ENDS, QUESTIONS, QUESTION_ENDS, ROOTS, ROUTINES, RULES, type Rows, THREADS, TURNS, TURN_ENDS, ruleKey } from './rows.js';

/** The {@link Command} of one kind, with the ids `Ids` in the place of the rows `Loaded`. */
export type CommandById<Kind extends Command['kind'], Loaded extends string, Ids> = Omit<CommandOf<Kind>, Loaded> & Ids;

/** A step of the card with this id. `new` is the turn that tells the Bot, if the card ends now. */
export type CardStepById<Kind extends OnCard['kind']> = Omit<Extract<OnCard, { readonly kind: Kind }>, 'kind' | 'rule' | 'end'>
  & { readonly card: CardId; readonly new: TurnId };
/** A step of the question with this id, where `new` is the turn that brings the answer. */
export type QuestionStepById<Kind extends OnQuestion['kind']> = Omit<Extract<OnQuestion, { readonly kind: Kind }>, 'kind' | 'end'>
  & { readonly question: QuestionId; readonly new: TurnId };

/**
 * A {@link Command} with the ids of its rows. The runs of a thread change with `Bots.start` and `follow`
 * instead, and an action starts with `Bots.claim`.
 */
export type Intent =
  | CommandOf<'create_bot'>
  | CommandById<'set_standing', 'bot', { readonly bot: BotId }>
  | CommandById<'set_mode', 'bot', { readonly bot: BotId }>
  | CommandById<'open_thread', 'bot', { readonly bot: BotId }>
  | CommandById<'send', 'bot' | 'thread' | 'joinable', { readonly thread: ThreadId }>
  | CommandById<'trigger', 'bot' | 'thread', { readonly thread: ThreadId }>
  | CommandById<'dream', 'bot' | 'thread', { readonly thread: ThreadId }>
  | CommandById<'forward', 'bot' | 'thread' | 'what', { readonly thread: ThreadId; readonly what: PassOn }>
  /** When a turn that waits takes the news, `new` stays unused. */
  | CommandById<'report', 'bot' | 'main' | 'root' | 'waiting', { readonly root: TurnId }>
  | CommandById<'withdraw', 'bot' | 'thread', { readonly thread: ThreadId }>
  | CommandById<'block', 'thread' | 'roots', { readonly thread: ThreadId }>
  | CommandById<'cancel_turn', 'thread' | 'roots' | 'end', { readonly thread: ThreadId }>
  | CommandById<'close_thread', 'thread' | 'roots' | 'routine', { readonly thread: ThreadId }>
  | CommandById<'close_idle_thread', 'thread', { readonly thread: ThreadId }>
  | CommandById<'reopen_thread', 'thread', { readonly thread: ThreadId }>
  | CommandById<'clear_context', 'thread', { readonly thread: ThreadId }>
  | CommandById<'rename_thread', 'thread', { readonly thread: ThreadId }>
  | CommandById<'view_thread', 'thread', { readonly thread: ThreadId }>
  | CommandById<'review_thread', 'thread', { readonly thread: ThreadId }>
  | CommandById<'set_limits', 'root', { readonly root: TurnId }>
  | CommandById<'allow', 'rule', unknown>
  | { readonly kind: 'revoke'; readonly by: PersonId; readonly scope: Scope; readonly action: string; readonly connection: string | null }
  | { readonly kind: 'decide_card' } & CardStepById<'decide'>
  | { readonly kind: 'end_action' } & CardStepById<'end'>
  | { readonly kind: 'lose_action' } & CardStepById<'lose'>
  | { readonly kind: 'cancel_action' } & CardStepById<'cancel'>
  | { readonly kind: 'expire_card' } & CardStepById<'expire'>
  | { readonly kind: 'answer' } & QuestionStepById<'answer'>
  | { readonly kind: 'expire_question' } & QuestionStepById<'expire'>;

/** What the owner passes on, by the turn that said it. See {@link Forwarded}. */
export type PassOn =
  | { readonly kind: 'message'; readonly turn: TurnId; readonly id: string }
  | { readonly kind: 'quote'; readonly turn: TurnId }
  /** `text` is the reply as the Host stored it. */
  | { readonly kind: 'reply'; readonly turn: TurnId; readonly text: string };

/** Claims the action of an approved card. */
export interface ActionToClaim {
  readonly card: CardId;
  /** The turn that tells the Bot when the action cannot start. */
  readonly new: TurnId;
  /** Never used before. */
  readonly claim: ClaimId;
  /** The action as the Host offers it now. */
  readonly offer: Offer | null;
}

/**
 * Loads the rows of a command. The thread comes first and what hangs on it after that. Whoever changes both writes them
 * together, so a later row is never older than the thread.
 *
 * @throws {BotError} `not_found`, and `refused` for a report about a root without news.
 */
export async function commandOf(rows: Rows, intent: Intent, now: number): Promise<Command> {
  switch (intent.kind) {
    case 'create_bot':
      await rows.claimName(BOTS, intent.bot);
      await rows.claimName(THREADS, intent.main);
      return intent;
    case 'set_standing': return { ...intent, bot: await rows.need(BOTS, intent.bot) };
    case 'set_mode': return { ...intent, bot: await rows.need(BOTS, intent.bot) };
    case 'open_thread': {
      const bot = await rows.need(BOTS, intent.bot);
      await rows.claimName(THREADS, intent.id);
      return { ...intent, bot };
    }
    case 'send': {
      const at = await threadWithBot(rows, intent.thread);
      await rows.claimName(TURNS, intent.new);
      const joins = intent.coalesce === null ? null : joinableTurn(at.thread, now);
      return { ...intent, ...at, joinable: joins === null ? null : await rows.need(TURNS, joins) };
    }
    case 'trigger':
    case 'dream': {
      const at = await threadWithBot(rows, intent.thread);
      await rows.claimName(TURNS, intent.new);
      return { ...intent, ...at };
    }
    case 'forward': {
      const at = await threadWithBot(rows, intent.thread);
      await rows.claimName(TURNS, intent.new);
      return { ...intent, ...at, what: await saidIn(rows, intent.what) };
    }
    case 'report': {
      const root = await rows.need(ROOTS, intent.root);
      if (!root.reports) throw new BotError({ refusal: 'not_due' });
      const bot = await rows.need(BOTS, root.reports.bot);
      const main = await rows.need(THREADS, bot.main);
      const takes = takesNews(root, bot, main);
      if (takes === null) await rows.claimName(TURNS, intent.new);
      return { ...intent, bot, main, root, waiting: takes === null ? null : await rows.need(TURNS, takes) };
    }
    case 'withdraw': return { ...intent, ...await threadWithBot(rows, intent.thread) };
    case 'block': return { ...intent, ...await threadWithRoots(rows, intent.thread) };
    case 'cancel_turn': {
      const thread = await rows.need(THREADS, intent.thread);
      const { thread: of } = await rows.need(TURNS, intent.turn);
      if (of !== thread.id) throw new BotError('not_found');
      const end = await rows.read(TURN_ENDS, intent.turn);
      return { ...intent, thread, end, roots: await rootsOf(rows, thread) };
    }
    case 'close_thread': {
      const at = await threadWithRoots(rows, intent.thread);
      // A routine that ends or begins again at the same time writes this row, so the commit sees it.
      const routine = at.thread.origin.kind === 'routine' ? await rows.read(ROUTINES, intent.thread) : null;
      return { ...intent, ...at, routine };
    }
    case 'close_idle_thread': return { ...intent, thread: await rows.need(THREADS, intent.thread) };
    case 'reopen_thread': return { ...intent, thread: await rows.need(THREADS, intent.thread) };
    case 'clear_context': return { ...intent, thread: await rows.need(THREADS, intent.thread) };
    case 'rename_thread': return { ...intent, thread: await rows.need(THREADS, intent.thread) };
    case 'view_thread': return { ...intent, thread: await rows.need(THREADS, intent.thread) };
    case 'review_thread': return { ...intent, thread: await rows.need(THREADS, intent.thread) };
    case 'set_limits': return { ...intent, root: await rows.need(ROOTS, intent.root) };
    case 'allow': {
      const { by, scope, action, target } = intent;
      return { ...intent, rule: await rows.read(RULES, ruleKey(by, scope, action.name, connectionOf(target))) };
    }
    case 'revoke': {
      const { by, scope, action, connection } = intent;
      return { kind: 'revoke', by, rule: await rows.need(RULES, ruleKey(by, scope, action, connection)) };
    }
    case 'decide_card': {
      const { by, shown, verdict } = intent;
      const on = await cardIn(rows, intent);
      const wanted = ruleOf(on.card.proposal, verdict);
      const rule = wanted && await rows.read(RULES, ruleKey(by, { kind: 'bot', bot: on.bot.id }, wanted.action.name, connectionOf(wanted.target)));
      return { ...on, step: { kind: 'decide', by, shown, verdict, rule, end: await cardEnd(rows, on) } };
    }
    case 'end_action': {
      const on = await cardIn(rows, intent);
      return { ...on, step: { kind: 'end', report: intent.report, end: await cardEnd(rows, on) } };
    }
    case 'lose_action': return { ...await cardIn(rows, intent), step: { kind: 'lose', claim: intent.claim, why: intent.why } };
    case 'cancel_action': return { ...await cardIn(rows, intent), step: { kind: 'cancel', by: intent.by } };
    case 'expire_card': return { ...await cardIn(rows, intent), step: { kind: 'expire' } };
    case 'answer': {
      const { by, answer, question } = intent;
      const on = await questionIn(rows, intent);
      const isOpen = asksOf(on.thread).some(ask => ask.kind === 'question' && ask.question === question);
      return { ...on, step: { kind: 'answer', by, answer, end: isOpen ? null : await rows.read(QUESTION_ENDS, question) } };
    }
    case 'expire_question': return { ...await questionIn(rows, intent), step: { kind: 'expire' } };
  }
}

/** The command that claims an action, with the rule that approved it, when a rule did. */
export async function claimOf(rows: Rows, act: ActionToClaim): Promise<CommandOf<'card'>> {
  const on = await cardIn(rows, act);
  const { proposal, about } = on.card;
  const ask = asksOf(on.thread).find(ask => ask.kind === 'card' && ask.card === act.card);
  const approver = ask?.kind === 'card' && ask.step.kind === 'approved' ? ask.step.approval.by : null;
  const rule = approver?.kind === 'rule' && proposal.kind === 'action'
    ? await rows.read(RULES, ruleKey(about.owner, approver.scope, proposal.action.name, connectionOf(proposal.target)))
    : null;
  return { ...on, step: { kind: 'start', claim: act.claim, offer: act.offer, rule } };
}

async function threadWithBot(rows: Rows, id: ThreadId) {
  const thread = await rows.need(THREADS, id);
  return { thread, bot: await rows.need(BOTS, thread.bot) };
}

async function threadWithRoots(rows: Rows, id: ThreadId) {
  const thread = await rows.need(THREADS, id);
  return { thread, roots: await rootsOf(rows, thread) };
}

/** The roots whose work the command can end. */
async function rootsOf(rows: Rows, thread: Thread) {
  const roots = [];
  for (const id of untoldRoots(thread)) roots.push(await rows.need(ROOTS, id));
  return roots;
}

async function saidIn(rows: Rows, what: PassOn): Promise<Forwarded> {
  const turn = await rows.need(TURNS, what.turn);
  switch (what.kind) {
    case 'message': return { kind: 'message', turn, id: what.id };
    case 'quote': return { kind: 'quote', turn };
    case 'reply': {
      const end = await rows.need(TURN_ENDS, what.turn);
      return { kind: 'reply', thread: await rows.need(THREADS, turn.thread), turn, end, text: what.text };
    }
  }
}

async function cardIn(rows: Rows, { card: id, new: turn }: { readonly card: CardId; readonly new: TurnId }) {
  const card = await rows.need(CARDS, id);
  const at = await threadWithBot(rows, card.about.thread);
  await rows.claimName(TURNS, turn);
  return { kind: 'card' as const, ...at, card, new: turn };
}

/** The end of the card, unless its thread still lists it. */
async function cardEnd(rows: Rows, { thread, card }: Pick<CommandOf<'card'>, 'thread' | 'card'>) {
  const isOpen = asksOf(thread).some(ask => ask.kind === 'card' && ask.card === card.id);
  return isOpen ? null : rows.read(CARD_ENDS, card.id);
}

async function questionIn(rows: Rows, { question: id, new: turn }: { readonly question: QuestionId; readonly new: TurnId }) {
  const question = await rows.need(QUESTIONS, id);
  const at = await threadWithBot(rows, question.about.thread);
  await rows.claimName(TURNS, turn);
  // The answer of the owner starts a root of its own.
  await rows.claimName(ROOTS, turn);
  return { kind: 'question' as const, ...at, question, new: turn };
}

/** What the verdict allows for good, if it does. */
function ruleOf(proposal: Proposal, verdict: Verdict): Pick<Proposal, 'action' | 'target'> | null {
  switch (verdict) {
    case 'approve': return proposal.kind === 'rule' ? proposal : null;
    case 'approve_always': return proposal.kind === 'action' ? proposal : null;
    case 'reject': return null;
  }
}
