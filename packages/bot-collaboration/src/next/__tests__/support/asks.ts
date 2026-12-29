/** What a Bot asks of its owner in the tests. */
import { cardId, claimId, questionId } from '../../ids.js';
import {
  type ActionKind, type ActionReport, type Answers, DEFAULT_ANSWER_MIN_MS, type NewAsk, type OnCard, type Rule, type Target, type Verdict,
} from '../../rules/index.js';
import { OWNER, type World } from './world.js';

export const SEND: ActionKind = { name: 'send', contract: '1', repeatable: true };
export const MINE = account('mine');
/** How long an action can run. */
export const RUN_MS = 30_000;
export const CLAIM = claimId('mine');

const GO_OR_WAIT: Answers = {
  kind: 'choice',
  options: ['go', 'wait'].map(id => ({ id, label: id, consequence: null })),
  recommended: 'go',
  undoable: true,
  default: { option: 'wait', afterMs: DEFAULT_ANSWER_MIN_MS },
};

export function account(id: string, label = `${id}@example.org`): Target {
  return { kind: 'connection', id, label };
}

/** Wants to do {@link SEND} once. */
export function action(id: string, target = MINE, kind = SEND): NewAsk {
  return { kind: 'card', id: cardId(id), digest: `digest of ${id}`, proposal: { kind: 'action', action: kind, target, summary: 'Send', draft: '{}' } };
}

/** Wants to be allowed to do {@link SEND} for good. */
export function ruleProposal(id: string): NewAsk {
  const reason = 'You always say yes';
  return { kind: 'card', id: cardId(id), digest: `digest of ${id}`, proposal: { kind: 'rule', action: SEND, target: MINE, reason } };
}

/** Go or wait? It waits when nobody answers in time. */
export function question(id: string): NewAsk {
  return { kind: 'question', id: questionId(id), text: 'Go?', answers: GO_OR_WAIT };
}

/** The owner allowed {@link SEND} to the Bot. */
export function ruleOf(bot: World['bot'], change: Partial<Rule> = {}): Rule {
  return { owner: OWNER, scope: { kind: 'bot', bot: bot.id }, action: 'send', target: MINE, allowed: '1', changedAt: 0, ...change };
}

/** The word of the owner about a card that the thread still shows. */
export function verdict(id: string, word: Verdict, rule: Rule | null = null): OnCard {
  return { kind: 'decide', by: OWNER, shown: `digest of ${id}`, verdict: word, rule, end: null };
}

/** Claims the action, which the Host offers as `offered`. */
export function starts(rule: Rule | null = null, offered: ActionKind | null = SEND): OnCard {
  return { kind: 'start', claim: CLAIM, offer: offered && { action: offered, runMs: RUN_MS }, rule };
}

export function ends(report: ActionReport): OnCard {
  return { kind: 'end', report, end: null };
}
