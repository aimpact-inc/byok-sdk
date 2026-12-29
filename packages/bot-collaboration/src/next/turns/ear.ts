/** Hears how the runs of turns end, in the commit of the step that ends them. */
import { type Added, type Followed, type Follower, Home, readRequest } from '@byok-sdk/host';
import { ExtensionError, type Offered as OfferedAction, type Registry } from '@byok-sdk/host/extensions';
import type { TenantId } from '@byok-sdk/kernel';
import type { RowChange, RunStore } from '@byok-sdk/store';
import type { Envelope, TaskFailure, TerminalInferenceUsage } from '@byok-sdk/wire';
import { type Asked, type Proposed, data, digestOf, readAnswer } from '../content/index.js';
import {
  type ActionKind, DEFAULT_LIMITS, type Failure, type NewAsk, type Outcome, type Row, type Target, type Thread, type Usage, isDream,
} from '../rules/index.js';
import { type Ended, type Heard, type Listener, type NewsItem, follow, introduced, newsAfter, untoldCards } from '../store/index.js';
import { change, load } from '../store/table.js';
import { requestIn } from './context.js';
import { nightEnded } from './night.js';
import type { Choice, Product } from './product.js';
import { ANSWERS, type Answer, TOLD } from './rows.js';

type Said<Type extends Envelope['type']> = Extract<Envelope, { readonly type: Type }>['payload'];
type End = Said<'task.complete' | 'task.fail' | 'task.cancelled'>;

const NO_CHOICE: Choice = { models: [], withheld: [], replaces: null, accounts: [], limits: null, basis: [] };

/**
 * The `Follower` of the `Runs` of a Host that has Bots. A run that ends there ends its turn in the same commit,
 * whoever ended it.
 */
export class Ear implements Follower {
  readonly product: Product;
  readonly registry: Registry;
  readonly #listener: Listener;

  constructor({ product, registry }: { readonly product: Product; readonly registry: Registry }) {
    this.product = product;
    this.registry = registry;
    this.#listener = { heard: ended => heard(product, registry, ended), beside };
  }

  follow(step: Followed): Promise<Added> {
    return follow(step, this.#listener);
  }

  home(store: RunStore, tenant: TenantId, home: Home, now: bigint): Promise<readonly RowChange[]> {
    return introduced(store, tenant, home, now);
  }
}

async function heard(product: Product, registry: Registry, ended: Ended): Promise<Heard | null> {
  const { said } = ended.step;
  switch (said?.type) {
    case 'task.complete': {
      const { payload } = said;
      // A Bot offers no sealed task, so nobody could read this.
      if (payload.sealed !== undefined) return null;
      const asked = askedIn(ended, await offerOf(ended), payload.document);
      return heardOf(product, registry, ended, payload, { asked, session: payload.sessionRef, text: payload.finalMessage ?? payload.summary });
    }
    case 'task.fail': {
      const { payload } = said;
      const failure = failureOf(payload.failure, payload.sealed === undefined ? payload.reason : null);
      return heardOf(product, registry, ended, payload, { asked: { kind: 'failed', failure }, session: null, text: null });
    }
    // What it used until then counts too.
    case 'task.cancelled': return heardOf(product, registry, ended, said.payload, { asked: { kind: 'cancelled' }, session: null, text: null });
    case 'task.decline': {
      const isOutdated = said.payload.code === undefined && await isIntroductionOutdated(ended);
      if (isOutdated) return { kind: 'not_started', sessionLost: false };
      return hasLostSession(ended, said.payload) ? { kind: 'not_started', sessionLost: true } : null;
    }
    default: return null;
  }
}

/** How a run ended, before the Host looked at what the Bot asks for. */
interface Result {
  readonly asked: ({ readonly kind: 'asked' } & Asked) | Exclude<Outcome, { readonly kind: 'succeeded' }>;
  readonly session: string | null;
  readonly text: string | null;
}

/** An answer that cannot be read is the same at the next try, so it fails the turn and is no error here. */
function askedIn({ turn }: Ended, offer: Parameters<typeof readAnswer>[1], document: unknown): Result['asked'] {
  try {
    return { kind: 'asked', ...readAnswer(turn, offer, document) };
  } catch (error) {
    return { kind: 'failed', failure: { kind: 'run', class: 'output_schema', reason: error instanceof Error ? error.message : String(error) } };
  }
}

async function heardOf(product: Product, registry: Registry, ended: Ended, end: End, { asked, session, text }: Result): Promise<Heard> {
  const needsChoice = asked.kind === 'asked' && (asked.deeds.length > 0 || asked.proposals.length > 0);
  const choice = needsChoice ? await product.choice(ended.step.tenant, ended.bot.id) : NO_CHOICE;
  const unfit: string[] = [];
  let outcome: Outcome;
  if (asked.kind === 'asked') {
    unfit.push(...asked.unfit);
    const asks: NewAsk[] = asked.question ? [asked.question] : [];
    for (const proposed of asked.proposals) {
      const ask = cardOf(registry, choice, proposed);
      if (typeof ask === 'string') unfit.push(data({ action: proposed.action, why: ask }));
      else asks.push(ask);
    }
    outcome = { kind: 'succeeded', note: asked.note, asks, deeds: asked.deeds };
  } else outcome = asked;
  const memory = end.agentHomeMemoryChange;
  return {
    kind: 'ended',
    outcome,
    session,
    text,
    unfit,
    used: end.usage === undefined ? null : usageOf(end.usage),
    // Of any other change nobody can say that this turn made it.
    memoryChanged: memory?.outcome === 'reader-attributed' ? memory.paths : [],
    offered: {
      providers: choice.models.map(({ id }) => id), replaces: choice.replaces, limits: choice.limits ?? DEFAULT_LIMITS, basis: choice.basis,
    },
  };
}

/** The card for what the Bot proposes, or why there is none, for the Bot. */
function cardOf(registry: Registry, { accounts }: Choice, { id, action: name, account, what }: Proposed): NewAsk | string {
  const offered = offeredAction(registry, name);
  if (!offered) return 'the Host does not offer this action any more';
  let target: Target = { kind: 'no_account' };
  if (offered.definition.connector !== null) {
    if (account === null) return 'this action needs an `account`';
    const known = accounts.find(it => it.action === name && it.id === account);
    if (!known) return 'this is no account of this action';
    target = { kind: 'connection', id: known.id, label: known.label };
  }
  const action = kindOf(offered);
  if (what.kind === 'rule') {
    const { reason } = what;
    return { kind: 'card', id, digest: digestOf(['rule', action, target, reason]), proposal: { kind: 'rule', action, target, reason } };
  }
  const { summary, draft } = what;
  const problem = problemOf(offered, draft);
  if (problem !== null) return problem;
  return { kind: 'card', id, digest: digestOf(['action', action, target, summary, draft]), proposal: { kind: 'action', action, target, summary, draft } };
}

/** An error of the product here would keep the result of the run from being stored, at every try. */
function problemOf(offered: OfferedAction, draft: string): string | null {
  try {
    return offered.check(draft);
  } catch {
    return 'the Host cannot check this draft';
  }
}

/** The action as the Host offers it now, or `null`. */
export function offeredAction(registry: Registry, name: string): OfferedAction | null {
  try {
    return registry.action(name);
  } catch (error) {
    if (error instanceof ExtensionError && error.code === 'not_offered') return null;
    throw error;
  }
}

/** What an approval holds for. */
export function kindOf({ definition, contract }: OfferedAction): ActionKind {
  return { name: definition.about.name, contract, repeatable: definition.repeatable };
}

function failureOf(failure: TaskFailure | undefined, reason: string | null): Failure {
  if (failure?.class !== 'quota') return { kind: 'run', class: failure?.class ?? 'unknown', reason };
  const { resetsAt, scope } = failure;
  return { kind: 'quota', quota: { resetsAt: typeof resetsAt === 'string' ? resetsAt : null, scope: typeof scope === 'string' ? scope : null } };
}

/**
 * All tokens of a run. The numbers beside the steps are those of its last request only. Only Claude counts its input
 * without the cache.
 */
function usageOf({ runtime, steps = [], durationMs, ...last }: TerminalInferenceUsage): Usage {
  const cached = (...counts: readonly (number | undefined)[]) => runtime === 'claude' ? counts : [];
  const ofSteps = totalOf(steps.map(step => step.totalTokens
    ?? totalOf([step.inputTokens, step.outputTokens, ...cached(step.cachedInputTokens, step.cacheWriteInputTokens)])));
  return { ms: durationMs ?? null, tokens: ofSteps ?? totalOf([last.promptTokens, last.completionTokens, ...cached(last.cachedInputTokens)]) ?? 0 };
}

/** `undefined` when none of the numbers is there. */
function totalOf(counts: readonly (number | undefined)[]): number | undefined {
  const known = counts.filter(count => count !== undefined);
  return known.length === 0 ? undefined : known.reduce((sum, count) => sum + count, 0);
}

/**
 * The device cannot go on with the session of the run. It has no name of its own for an agent that does not open an old
 * session: that looks like an agent that does not start at all.
 */
function hasLostSession({ running }: Ended, { code, retryable, runtimeUnavailable }: Said<'task.decline'>): boolean {
  if (running.session.kind !== 'resume') return false;
  switch (code) {
    case 'reader_session_unavailable': return true;
    case 'runtime_unavailable': return runtimeUnavailable?.cause === 'probe_failed';
    // It has another introduction of the Bot than the session, or no such session.
    case undefined: return retryable === false;
    default: return false;
  }
}

/** The device was given a newer introduction after this offer, and it runs nothing with the old one. It has no code for that. */
async function isIntroductionOutdated(ended: Ended): Promise<boolean> {
  const { store, tenant } = ended.step;
  const given = await Home.load(store, tenant, ended.running.device, ended.bot.id);
  return given !== null && String(given.home.revision) !== (await offerOf(ended)).agentRef.profileRevision;
}

/** What the run was offered. */
async function offerOf({ step: { store, tenant }, running: { run } }: Ended) {
  const request = await store.loadRequest(tenant, run);
  if (request === null) throw new Error(`The run ${run} has no request`);
  return readRequest(request).offer;
}

async function beside(ended: Ended, heard: Heard | null, made: readonly Row[]): Promise<readonly RowChange[]> {
  const { turn, thread, step: { store, tenant } } = ended;
  const end = made.flatMap(({ kind, row }) => kind === 'turn_end' && row.turn === turn.id ? [row] : []).at(0);
  if (!end) return [];
  const text = heard?.kind === 'ended' ? heard.text : null;
  // A result that does not fit its schema has a text too, but fails the turn.
  const isSuccess = end.ending.kind === 'succeeded';
  const rows: (RowChange | null)[] = [await homeAfter(ended)];
  if (isDream(turn)) {
    if (isSuccess && text !== null) rows.push(...await nightEnded(ended, text));
  } else {
    const unfit = heard?.kind === 'ended' ? heard.unfit : [];
    if (text !== null) rows.push(change(ANSWERS, await answerOf(ended, end.at, text, unfit, made), null));
    const news: NewsItem[] = [...untoldCards(made)];
    if (unfit.length > 0 || end.refused.length > 0) news.push({ kind: 'refused', turn: turn.id });
    // Only a turn that ended well has certainly read its message.
    const told = isSuccess ? await load(store, tenant, TOLD, thread.id) : null;
    const read = told?.value.turn === turn.id ? told.value.news : [];
    rows.push(await newsAfter(store, tenant, thread.id, read, news));
  }
  rows.push(...await queueOf(ended, text, made));
  return rows.filter(row => row !== null);
}

async function answerOf(
  { turn, bot, step: { store, tenant } }: Ended, at: number, text: string, unfit: readonly string[], made: readonly Row[],
): Promise<Answer> {
  const others = new Set<Thread['id']>();
  for (const { kind, row } of made) if (kind === 'turn' && row.thread !== turn.thread) others.add(row.thread);
  return {
    turn: turn.id,
    thread: turn.thread,
    bot: bot.id,
    ordinal: turn.ordinal,
    at,
    request: await requestIn(store, tenant, turn) ?? '',
    text,
    threads: [...others].sort(),
    unfit,
  };
}

/** Makes the Host introduce the Bot once more when the device did not give the introduction to this run. */
async function homeAfter(ended: Ended): Promise<RowChange | null> {
  const { store, tenant, said, now } = ended.step;
  if (said?.type !== 'task.complete') return null;
  const given = await Home.load(store, tenant, ended.running.device, ended.bot.id);
  return given && given.home.afterRun(given.check, (await offerOf(ended)).agentRef, said.payload.agentHomeProjection, now);
}

/**
 * Rows of the messages to the owner on a chat platform, for the commit that ends a turn. `text` is the answer of the
 * turn, and `made` are the rows of the decision that ended it: see `contentsOf`.
 */
export async function queueOf(_ended: Ended, _text: string | null, _made: readonly Row[]): Promise<readonly RowChange[]> {
  return [];
}
