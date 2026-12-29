/** What the message of a turn is made of: the cause of the turn, the news and the state of the Host. */
import type { TenantId } from '@byok-sdk/kernel';
import type { RowCheck, RunStore } from '@byok-sdk/store';
import {
  type Cause, type Earlier, HISTORY_TURNS, type OpenRequest, type Proposable, type Reported, type RoutineShown, type State, type ThreadShown, cut, data,
  endedLine, openCard, openQuestion, requestOf,
} from '../content/index.js';
import type { CardId, TurnId } from '../ids.js';
import { type Status, type Thread, type Turn, asksOf, isDream, isMain, remembers, threadStatus } from '../rules/index.js';
import { NEWS, type NewsItem, PROFILES, type Profile, Reader } from '../store/index.js';
import { OPEN_ROUTINES, ROUTINES } from '../store/rows.js';
import { check, load } from '../store/table.js';
import type { Product } from './product.js';
import { ANSWERS, answersOf } from './rows.js';

/** Open threads that the main thread hears of. */
const THREADS_SHOWN = 16;
/** Of the end of each of them. */
const LAST_BYTES = 400;

/** What a turn hears beside the state of the Host. */
export interface Context {
  readonly profile: Profile;
  /** Nobody described the Bot anew since. */
  readonly profileIs: RowCheck;
  /** All that the message tells of the news. */
  readonly items: readonly NewsItem[];
  readonly refused: readonly string[];
  readonly news: readonly string[];
  /** The oldest first. */
  readonly earlier: readonly Earlier[];
}

export async function contextOf(store: RunStore, tenant: TenantId, thread: Thread, turn: Turn): Promise<Context> {
  const profile = await load(store, tenant, PROFILES, thread.bot);
  if (!profile) throw new Error(`The Bot ${thread.bot} has no profile`);
  const of = { profile: profile.value, profileIs: check(PROFILES, profile.value, profile.revision) };
  // A night works with the memory, and the next message of the thread tells the news.
  if (isDream(turn)) return { ...of, items: [], refused: [], news: [], earlier: [] };

  const answers = await answersOf(store, tenant, thread.id, HISTORY_TURNS + 1);
  const earlier = answers.filter(answer => remembers(thread, answer.turn, answer.ordinal)).reverse();
  const items = (await load(store, tenant, NEWS, thread.id))?.value.items ?? [];
  const reader = new Reader(store);
  const refused: string[] = [];
  const news: string[] = [];
  for (const item of items) {
    if (!await isRemembered(reader, tenant, thread, item)) continue;
    if (item.kind === 'card') {
      const ended = await cardCause(reader, tenant, item.card);
      const line = ended && endedLine(ended.card, ended.end);
      if (line !== null) news.push(line);
    } else {
      refused.push(...(await reader.turnEnd(tenant, item.turn))?.refused.map(data) ?? []);
      refused.push(...(await load(store, tenant, ANSWERS, item.turn))?.value.unfit ?? []);
    }
  }
  return { ...of, items, refused, news, earlier: earlier.map(({ request, text }) => ({ request, reply: text })) };
}

/** What the turn is asked for. `null` when this version of the Host cannot say it. */
export async function requestIn(store: RunStore, tenant: TenantId, turn: Turn): Promise<string | null> {
  return requestOf(turn, await causeOf(new Reader(store), tenant, turn));
}

async function causeOf(reader: Reader, tenant: TenantId, { source }: Turn): Promise<Cause | null> {
  switch (source.kind) {
    case 'answer': {
      const question = await reader.question(tenant, source.question);
      const end = await reader.questionEnd(tenant, source.question);
      return question && end && { kind: 'answer', question, end };
    }
    case 'action': return cardCause(reader, tenant, source.card);
    case 'reports': return { kind: 'reports', threads: await reported(reader, tenant, source.of) };
    case 'owner':
    case 'event':
    case 'dream':
    case 'bot':
    case 'forward': return null;
  }
}

async function cardCause(reader: Reader, tenant: TenantId, id: CardId): Promise<Extract<Cause, { readonly kind: 'card' }> | null> {
  const card = await reader.card(tenant, id);
  const end = await reader.cardEnd(tenant, id);
  return card && end && { kind: 'card', card, end };
}

/** The threads of these turns, as they are now. */
async function reported(reader: Reader, tenant: TenantId, of: readonly TurnId[]): Promise<readonly Reported[]> {
  const ids = new Set<Thread['id']>();
  for (const id of of) {
    const turn = await reader.turn(tenant, id);
    if (turn) ids.add(turn.thread);
  }
  const threads: Reported[] = [];
  for (const id of ids) {
    const thread = await reader.thread(tenant, id);
    if (!thread) continue;
    const memoryChanged = thread.last && of.includes(thread.last.turn) ? thread.last.memoryChanged : [];
    threads.push({ id, title: thread.title, status: statusOf(thread), memoryChanged });
  }
  return threads;
}

/** Whether the owner has not cleared the context since then. */
async function isRemembered(reader: Reader, tenant: TenantId, thread: Thread, item: NewsItem): Promise<boolean> {
  if (thread.cleared === null) return true;
  const id = item.kind === 'refused' ? item.turn : (await reader.card(tenant, item.card))?.about.turn;
  const turn = id === undefined ? null : await reader.turn(tenant, id);
  return turn !== null && remembers(thread, turn.id, turn.ordinal);
}

/** What a thread has to know of the Host now, or `null` when there is nothing. `actions` are those that it can propose. */
export async function stateOf(
  bots: Reader, product: Product, tenant: TenantId, thread: Thread, actions: readonly Proposable[],
): Promise<State | null> {
  const { store } = bots;
  const openRequests = await openRequestsOf(bots, tenant, thread);
  if (!isMain(thread)) {
    const needAccount = new Set(actions.filter(action => action.hasAccount).map(action => action.name));
    if (needAccount.size === 0 && openRequests.length === 0) return null;
    const { accounts } = needAccount.size === 0 ? { accounts: [] } : await product.choice(tenant, thread.bot);
    return { kind: 'worker', accounts: accounts.filter(account => needAccount.has(account.action)), openRequests };
  }
  const bot = await bots.bot(tenant, thread.bot);
  if (!bot) throw new Error(`The thread ${thread.id} has no Bot`);
  const threads: ThreadShown[] = [];
  for (const { thread: id } of await bots.find(tenant, { kind: 'open', bot: bot.id }, null, THREADS_SHOWN)) {
    const open = await bots.thread(tenant, id);
    if (open) threads.push({ id, title: open.title, status: statusOf(open), model: open.provider, last: await lastOf(store, tenant, open) });
  }
  const routines: RoutineShown[] = [];
  for (const id of (await load(store, tenant, OPEN_ROUTINES, bot.id))?.value.routines ?? []) {
    const routine = await load(store, tenant, ROUTINES, id);
    if (routine) routines.push({ id, schedule: routine.value.schedule, prompt: routine.value.prompt, status: routine.value.lifecycle });
  }
  const { models } = await product.choice(tenant, bot.id);
  // In an order that does not change when one of them does something.
  threads.sort((one, other) => one.id < other.id ? -1 : 1);
  return { kind: 'main', mode: bot.mode, threads, models, routines, openRequests };
}

async function openRequestsOf(bots: Reader, tenant: TenantId, thread: Thread): Promise<readonly OpenRequest[]> {
  const requests: OpenRequest[] = [];
  for (const ask of asksOf(thread)) {
    if (ask.kind === 'question') {
      const question = await bots.question(tenant, ask.question);
      if (question) requests.push(openQuestion(question));
    } else {
      const card = await bots.card(tenant, ask.card);
      if (card) requests.push(openCard(card, ask.step));
    }
  }
  return requests;
}

async function lastOf(store: RunStore, tenant: TenantId, { last }: Thread): Promise<string | null> {
  if (last === null) return null;
  if (last.ending.kind === 'failed') return cut(data(last.ending.failure), LAST_BYTES);
  const answer = await load(store, tenant, ANSWERS, last.turn);
  return answer && cut(answer.value.text, LAST_BYTES);
}

function statusOf(thread: Thread): string {
  const status = threadStatus(thread);
  switch (status.kind) {
    case 'resolved': return 'closed';
    case 'needs_you': return needShown(status);
    case 'working':
    case 'acting': return 'works';
    case 'waiting': return 'has work that waits';
    case 'ready_for_review': return 'done, the owner has not seen it';
    case 'idle': return 'idle';
  }
}

function needShown({ need }: Extract<Status, { readonly kind: 'needs_you' }>): string {
  switch (need.kind) {
    case 'blocked':
    case 'quota': return 'blocked';
    case 'failed': return 'failed';
    case 'question':
    case 'card':
    case 'approval': return 'waits for the owner';
  }
}
