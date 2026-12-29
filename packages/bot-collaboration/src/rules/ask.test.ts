import { installationId, runId } from '@byok-sdk/kernel';
import { expect, it } from 'vitest';
import { botId, cardId, personId, threadId, turnId } from '../ids.js';
import { type Asking, openAsks } from './ask.js';
import type { Bot } from './bot.js';
import { DEFAULT_LIMITS, newRoot } from './budget.js';
import { DIRECT_OWNER } from './messaging.js';
import type { Rule, Target } from './rule.js';
import { type Running, type Thread, asksOf, newThread, toTitle } from './thread.js';

const NOW = 1_000;
const owner = personId('owner');
const id = turnId('t0');
const root = newRoot(id, true, DIRECT_OWNER);
const bot: Bot = { id: botId('bot'), main: threadId('main'), standing: 'active', mode: 'auto', stoppedAt: null };
const running: Running = {
  turn: id,
  root: id,
  lane: 'foreground',
  tries: 0,
  isDream: false,
  run: runId('run'),
  since: NOW,
  claimedAt: NOW,
  device: installationId('device'),
  setup: { provider: 'provider', runtime: 'runtime', account: { kind: 'default' }, opening: '1', canResume: true },
  session: { kind: 'fresh', reset: null },
  cancelling: false,
};
const thread: Thread = {
  ...newThread({ id: threadId('thread'), bot: bot.id, origin: { kind: 'owner' }, title: toTitle('Work'), provider: null }, 0),
  running,
};
const action = { name: 'send', contract: '1', repeatable: true };
const target: Target = { kind: 'no_account' };
const rule: Rule = { owner, scope: { kind: 'all' }, action: 'send', target, allowed: '1', changedAt: 0 };

it.each([
  ['approves an action at once', null, 'approved'],
  // The Bot works again. Its turn is from before the stop, so the owner sees the card.
  ['approves nothing for a turn from before a stop of the Bot', NOW, 'pending'],
] as const)('a rule of the owner %s', (_, stoppedAt, step) => {
  const asking: Asking = {
    bot: { ...bot, stoppedAt },
    turn: { id, thread: thread.id, root: id, ordinal: 1, authority: 'bot', audience: DIRECT_OWNER, source: { kind: 'event', request: 'event' } },
    owner,
    rules: [rule],
    reach: { threads: [], reacted: [], routines: [], openRoutines: null, active: 0, providers: [], replaces: null, limits: DEFAULT_LIMITS },
  };
  const proposal = { kind: 'action', action, target, summary: 'Send', draft: '{}' } as const;
  const opened = openAsks(asking, thread, root, [{ kind: 'card', id: cardId('card'), digest: 'digest', proposal }], NOW + 1);
  expect(opened.refused).toEqual([]);
  expect(asksOf(opened.thread)).toMatchObject([{ kind: 'card', card: 'card', step: { kind: step } }]);
});
