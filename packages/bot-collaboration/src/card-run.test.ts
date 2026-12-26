import { afterEach, expect, it } from 'vitest';
import { openTeam, teamHelper, type TestTeam } from './__tests__/team.test-support';
import type { CardStart } from './commit';
import type { Card } from './model';
import { DEFAULT_CONFIRMABLE } from './schema';
import { confirmableActionDigest, PROPOSE_RULE_ACTION } from './rules/standing-rules';
import { validateCardClaim } from './rules/cards';

// ADR-058 D4 acceptance: a long external effect does not hold the Host pass.
let fixture: TestTeam;
afterEach(async () => { await fixture?.close(); });
const t = teamHelper(() => fixture);
const BROWSER_RUN = { action: 'browser_run', runDeadlineMs: 15 * 60_000, draft: {
  type: 'object', additionalProperties: false, required: ['url'], properties: { url: { type: 'string', minLength: 1, maxLength: 200 } },
} } as const;

it('a 3-minute card runs while another Bot\'s input becomes a Turn and its message is delivered, then settles before its deadline', async () => {
  let now = Date.now();
  const started: { card: CardStart; signal: AbortSignal }[] = [];
  fixture = await openTeam({ routeMessages: true, now: () => now, bot: {
    outcome: { confirmable: [BROWSER_RUN] },
    connector: { start: (card, signal) => { started.push({ card, signal }); } },
  } });
  const [other] = await t.createBots(1) as [string];
  const work = await t.host().openThread('main', { requestId: 'browser', title: 'Browser' });
  const root = await t.host().input('effect', 'Open the page', { threadId: work });
  await t.finish(root, { confirmable_action: [{ action: 'browser_run', summary: 'Open the page', draft: { url: 'https://example.com' } }] });
  const card = Object.values(t.host().snapshot().cards)[0]!;
  await t.host().decide(card.id, 'confirmed');
  expect(started.map(s => s.card)).toEqual([{ id: card.id, action: 'browser_run', draft: { url: 'https://example.com' }, deadlineAt: now + 15 * 60_000 }]);

  // One minute into the effect, another Bot's input freezes, runs and delivers its message while the card still runs.
  now += 60_000;
  const turn = await t.host().input('meanwhile', 'Answer while the page loads', { threadId: t.host().mainThreadId(other) });
  await t.finish(turn);
  expect(t.host().snapshot().turns[turn]).toMatchObject({ botId: other, status: 'succeeded' });
  expect(fixture.received.some(message => message.taskId === t.taskOf(turn))).toBe(true);
  expect(t.host().snapshot().cards[card.id]).toMatchObject({ state: 'confirmed', run: { deadlineAt: expect.any(Number) } });
  expect(t.host().snapshot().cards[card.id]!.result).toBeUndefined();
  // Drain the debounced needs_you report that flushed onto `main` while the card ran.
  const reportTurn = Object.values(t.host().snapshot().turns).find(row => row.source === 'thread_report');
  if (reportTurn && !reportTurn.conclusion) await t.finish(reportTurn.id);

  // Three minutes after the start, the connector settles; the result becomes the action_result Turn of the card's thread.
  now += 120_000;
  expect(await t.host().settleCard(card.id, { result: { observed: 'Example Domain' } })).toEqual({ outcome: 'settled' });
  expect(started[0]!.signal.aborted).toBe(false);
  const result = Object.values(t.host().snapshot().turns).find(row => row.source === 'action_result')!;
  expect(result).toMatchObject({ botId: 'main', root });
  expect(JSON.parse(result.request)).toMatchObject({ cardId: card.id, state: 'confirmed', conclusion: 'succeeded', result: { observed: 'Example Domain' } });
  await t.finish(result.id);
});

it('a confirmed card whose action the Host offer no longer has fails with no start, and a later offer starts its cards again', async () => {
  const now = Date.now(), started: CardStart[] = [];
  fixture = await openTeam({ routeMessages: true, now: () => now, bot: {
    outcome: { confirmable: [BROWSER_RUN] }, connector: { start: card => { started.push(card); } },
  } });
  const work = await t.host().openThread('main', { requestId: 'browser', title: 'Browser' });
  for (const page of [1, 2]) {
    const turn = await t.host().input(`effect-${page}`, `Open page ${page}`, { threadId: work });
    await t.finish(turn, { confirmable_action: [{ action: 'browser_run', summary: `Open page ${page}`, draft: { url: `https://example.com/${page}` } }] });
  }
  const [first, second] = Object.values(t.host().snapshot().cards) as [Card, Card];
  // The Host loses the browser backend, so its offer drops browser_run, and then the owner confirms the first card.
  await t.host().setOffer({ confirmable: [...DEFAULT_CONFIRMABLE] });
  await t.host().decide(first.id, 'confirmed');
  expect(started).toEqual([]);
  expect(t.host().snapshot().cards[first.id]).toMatchObject({ state: 'confirmed', conclusion: 'failed', error: 'The Host no longer offers browser_run' });
  expect(t.host().snapshot().cards[first.id]!.run).toBeUndefined();
  // The backend comes back: the second card starts under the run deadline of the current offer.
  await t.host().setOffer({ confirmable: [{ ...BROWSER_RUN, runDeadlineMs: 60_000 }] });
  await t.host().decide(second.id, 'confirmed');
  expect(started).toEqual([{ id: second.id, action: 'browser_run', draft: { url: 'https://example.com/2' }, deadlineAt: now + 60_000 }]);
});

it('ADR-0084: standing rule auto-confirms and starts a matching card immediately, while removing the rule leaves confirmed cards intact', async () => {
  const now = Date.now(), started: CardStart[] = [];
  let activeRuleId: string | undefined;
  fixture = await openTeam({ routeMessages: true, now: () => now, bot: {
    outcome: { confirmable: [BROWSER_RUN] },
    matchStandingRule: (botId, action) => (botId === 'main' && action === 'browser_run' ? activeRuleId : undefined),
    connector: { start: card => { started.push(card); } },
  } });
  const storedRule = await t.host().allowRule({ scope: { scope: 'bot', botId: 'main' }, action: 'browser_run' });
  activeRuleId = storedRule.id;
  const work = await t.host().openThread('main', { requestId: 'standing', title: 'Standing' });
  const first = await t.host().input('auto-1', 'Open page', { threadId: work });
  await t.finish(first, { confirmable_action: [{ action: 'browser_run', summary: 'Open page', draft: { url: 'https://example.com/1' } }] });
  const autoCard = Object.values(t.host().snapshot().cards)[0]!;
  expect(autoCard).toMatchObject({ state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: storedRule.id });
  expect(started).toEqual([{ id: autoCard.id, action: 'browser_run', draft: { url: 'https://example.com/1' }, deadlineAt: now + 15 * 60_000 }]);
  expect(await t.host().settleCard(autoCard.id, { result: { ok: true } })).toEqual({ outcome: 'settled' });
  const resultTurn = Object.values(t.host().snapshot().turns).find(row => row.source === 'action_result')!;
  await t.finish(resultTurn.id);

  // Removing the rule stops future auto-confirmations without altering the already-confirmed card.
  await t.host().revokeRule(storedRule.id);
  activeRuleId = undefined;
  const second = await t.host().input('auto-2', 'Open another page', { threadId: work });
  await t.finish(second, {
    confirmable_action: [{ action: 'browser_run', summary: 'Open page 2', draft: { url: 'https://example.com/2' } }],
    propose_rule: { action: 'browser_run', reason: 'Owner confirmed browser_run twice' },
  });
  const cards = Object.values(t.host().snapshot().cards);
  const manualCard = cards.find(c => c.id !== autoCard.id && c.action.action === 'browser_run')!;
  const proposeCard = cards.find(c => c.action.action === PROPOSE_RULE_ACTION)!;
  expect(t.host().snapshot().cards[autoCard.id]).toMatchObject({ state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: storedRule.id, conclusion: 'succeeded' });
  expect(manualCard.state).toBe('pending');
  expect(proposeCard.state).toBe('pending');
  await t.host().decide(proposeCard.id, 'confirmed');
  // Improvement #14: confirming `propose_rule` creates the stored Rule + settles the card + enqueues `action_result`
  // in ONE commit without starting any external connector!
  expect(t.host().snapshot().cards[proposeCard.id]).toMatchObject({
    state: 'confirmed',
    confirmedBy: 'owner',
    conclusion: 'succeeded',
  });
  expect(t.host().standingRules()).toEqual([
    expect.objectContaining({ action: 'browser_run', scope: { scope: 'bot', botId: 'main' } }),
  ]);
  expect(started.every(s => s.action !== PROPOSE_RULE_ACTION)).toBe(true);
});

it('GK4B7-002: permissive matchStandingRule callback cannot bypass canonical stored-rule target matching on staging or claim', async () => {
  const now = Date.now(), started: CardStart[] = [];
  const connA = { target: 'connection', id: 'conn-A', label: 'Account A' } as const;
  const connB = { target: 'connection', id: 'conn-B', label: 'Account B' } as const;
  const specA = { ...BROWSER_RUN, target: connA };
  const specB = { ...BROWSER_RUN, target: connB };
  const digest = confirmableActionDigest(specA);
  let ruleAId = '';
  const permissiveMatcher = (botId: string, action: string) =>
    (botId === 'main' && action === 'browser_run' ? ruleAId : undefined);
  fixture = await openTeam({ routeMessages: true, now: () => now, bot: {
    outcome: { confirmable: [specA] },
    matchStandingRule: permissiveMatcher,
    connector: { start: card => { started.push(card); } },
  } });
  const ruleA = await t.host().allowRule({ scope: { scope: 'bot', botId: 'main' }, action: 'browser_run', actionDigest: digest, target: connA });
  ruleAId = ruleA.id;

  // Switch live offer to connection B while keeping identical action and actionDigest.
  await t.host().setOffer({ confirmable: [specB] });
  const work = await t.host().openThread('main', { requestId: 'conn-switch', title: 'Connection Switch' });
  const turn = await t.host().input('conn-b-1', 'Open page on B', { threadId: work });
  await t.finish(turn, { confirmable_action: [{ action: 'browser_run', summary: 'Open page on B', draft: { url: 'https://example.com/b' } }] });

  const cardB = Object.values(t.host().snapshot().cards)[0]!;
  expect(cardB.state).toBe('pending');
  expect(cardB.confirmedBy).toBeUndefined();
  expect(started).toEqual([]);

  // Claim validation with the same permissive callback also fails closed as rule_revoked.
  const snap = t.host().snapshot();
  expect(validateCardClaim(
    snap,
    { ...cardB, state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: ruleA.id, decidedAt: now },
    specB,
    now + 100,
    { owner: 'owner', matchStandingRule: permissiveMatcher },
  )).toMatchObject({ ok: false, reason: 'rule_revoked' });
});

it('#3525: connector.needsPrepare + prepareCard defers card staging, commits staged Card on ok, and records Rejection on failure', async () => {
  let prepareResult: { ok: true } | { ok: false; reason: string } = { ok: false, reason: 'probe_failed:timeout' };
  const preparedIds: string[] = [];
  const started: CardStart[] = [];
  fixture = await openTeam({
    routeMessages: true,
    bot: {
      outcome: { confirmable: [BROWSER_RUN] },
      connector: {
        start: card => { started.push(card); },
        needsPrepare: action => action === 'browser_run',
        prepareCard: async pending => {
          preparedIds.push(pending.id);
          return prepareResult;
        },
      },
    },
  });
  const work = await t.host().openThread('main', { requestId: 'prep', title: 'Prepare' });
  const first = await t.host().input('prep-1', 'Open page', { threadId: work });
  await t.finish(first, { confirmable_action: [{ action: 'browser_run', summary: 'Check URL', draft: { url: 'https://example.com' } }] });
  expect(preparedIds).toHaveLength(1);
  expect(Object.keys(t.host().snapshot().cards)).toEqual([]);
  expect(t.host().snapshot().pendingCards).toBeUndefined();
  expect(t.host().snapshot().rejected).toContainEqual(expect.objectContaining({
    threadId: work,
    action: 'confirmable_action',
    reason: 'probe_failed:timeout',
  }));

  prepareResult = { ok: true };
  const second = await t.host().input('prep-2', 'Retry page', { threadId: work });
  await t.finish(second, { confirmable_action: [{ action: 'browser_run', summary: 'Check URL 2', draft: { url: 'https://example.com/2' } }] });
  expect(preparedIds).toHaveLength(2);
  const cards = Object.values(t.host().snapshot().cards);
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({ state: 'pending', action: { action: 'browser_run', summary: 'Check URL 2' } });
  expect(t.host().snapshot().pendingCards).toBeUndefined();
});
