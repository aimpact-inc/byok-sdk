import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FrozenInput, Json } from '@byok-sdk/server/execution-core';
import { allowStoredStandingRule, CARD_APPROVAL_START_MS, CARD_UNKNOWN_FIND_MS, confirmableActionDigest, CONNECTOR_OUTCOME_UNKNOWN, revokeStoredStandingRule, type CardSettle } from '@byok-sdk/bot-collaboration/rules';
import { type CardCallSubject, cardCallVectors, seedCollaboration, SYNC_OPTIONS, type SyncIntentRecord, VECTOR_NOW } from '@byok-sdk/bot-collaboration/testing';
import { storedKey } from './layout';
import { testHostConfig, vectorClock } from './memory-subject.test-support';
import { openStore, POSTGRES_URL, VectorStore } from './postgres.test-support';
import { HostedOutboxSender, type CardConnector, type SenderOptions } from './sender';
import { outcomeOffer } from '@byok-sdk/bot-collaboration/host-kit';
import { cardRowKey } from './store';

// ADR-058 D4: the connector start of a confirmed card, through the H outbox sender, and the store's settle.
let opened: Awaited<ReturnType<typeof openStore>> | undefined;
const store = () => opened!.store;
const table = (name: string) => `"${store().schema}".${name}`;
type CardRow = { next_at: string; tries: number; settled_at: string | null };

describe.skipIf(POSTGRES_URL === undefined)('H card runs on real Postgres (ADR-058 D4)', () => {
  // One schema for each test, because a sender pass covers the whole schema.
  beforeEach(async () => { opened = await openStore(); });
  afterEach(async () => { await opened?.close(); });

  let clock = VECTOR_NOW;
  beforeEach(() => { clock = VECTOR_NOW; });
  const sender = (options: Partial<SenderOptions> = {}) => new HostedOutboxSender(opened!.pool, store(), { projections: { deliver: async () => {} },
    now: () => clock, leaseMs: 20_000, sendTimeoutMs: 10_000, connectorStartTimeoutMs: 10_000, backoffMs: 5_000, ...options });

  /**
   * The H card subject in a new scope: `sync` is `store.sync` at a given time, `startCards` is one sender pass at a given time
   * with `start` as the connector, as L's `flushCards`, and `settleCard` is the store's settle.
   */
  async function cardSubject(): Promise<CardCallSubject> {
    const scope = `tenant:${randomUUID()}`, pool = opened!.pool;
    await store().seed(scope, state => seedCollaboration(state));
    await store().bindDevice(scope, 'device');
    return {
      scope,
      commit: request => store().commit(scope, request, vectorClock),
      stored: () => store().dump(scope),
      state: () => store().read(scope),
      change: edit => store().seed(scope, edit),
      sync: async now => { await store().sync(scope, { ...SYNC_OPTIONS, now, history: undefined }); },
      intent: async turnId => {
        const row = (await pool.query<{ key: string; source: SyncIntentRecord['source']; input: FrozenInput; wait_until: string }>(
          `SELECT key, source, input, wait_until::text FROM ${table('intent')} WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(turnId)])).rows[0];
        if (!row) return undefined;
        const { taskId: _, ...execution } = row.input;
        return { key: JSON.parse(row.key) as string, source: row.source, waitUntil: Number(row.wait_until), execution };
      },
      concludeIntent: async (turnId, conclusion) => {
        await pool.query(`UPDATE ${table('intent')} SET conclusion = $3 WHERE scope = $1 AND key = $2`, [storedKey(scope), storedKey(turnId), conclusion]);
      },
      projection: async id => (await pool.query<{ body: never }>(`SELECT body FROM ${table('outbox')} WHERE scope = $1 AND key = $2 AND kind = 'projection'`,
        [storedKey(scope), storedKey(id)])).rows.map(row => row.body),
      startCards: async (start, now) => { clock = now; await sender({ connector: { start } }).run(); },
      settleCard: (cardId, outcome, now) => store().settleCard(scope, cardId, outcome, () => now),
    };
  }

  cardCallVectors({ describe, it, expect }, 'H HostedCollaborationStore on Postgres', cardSubject);

  /** A scope whose card `c1` was confirmed by a command, so its card row exists. */
  async function confirmed() {
    const subject = await cardSubject();
    await subject.change(state => {
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.cards.c1!.expiresAt = VECTOR_NOW + 60_000;
    });
    await subject.commit({ scope: subject.scope, commandId: 'decide', command: { kind: 'decide', cardId: 'c1', decision: 'confirmed' } });
    const row = async () => (await opened!.pool.query<CardRow>(`SELECT next_at::text, tries, settled_at::text FROM ${table('outbox')}
      WHERE scope = $1 AND key = $2 AND kind = 'card'`, [storedKey(subject.scope), cardRowKey('c1')])).rows;
    const card = async () => (await subject.state()).cards.c1!;
    return { subject, row, card };
  }

  it('indexes a confirmed card with a due card row; the claim commits the run and settles the row before the start', async () => {
    const h = await confirmed();
    expect(await h.row()).toEqual([{ next_at: '0', tries: 0, settled_at: null }]);
    let during: { row: CardRow[]; run: unknown } | undefined;
    const changed: string[] = [];
    await sender({ connector: { start: async () => { during = { row: await h.row(), run: (await h.card()).run }; } },
      changed: scope => { changed.push(scope); } }).run();
    expect(during).toEqual({ row: [{ next_at: '0', tries: 0, settled_at: String(VECTOR_NOW) }], run: { deadlineAt: VECTOR_NOW + 30_000 } });
    // A start that took the card over changes nothing more: the effect ends with the store's settle.
    expect(changed).toEqual([]);
    // The scope is due at the run deadline, so the due scheduler's sync ends a run that never settles.
    expect(await store().sync(h.subject.scope, { ...SYNC_OPTIONS, now: VECTOR_NOW, history: undefined })).toEqual({ dueAt: VECTOR_NOW + 30_000 });
  });

  it('indexes no row for a pending or rejected card', async () => {
    const subject = await cardSubject();
    await subject.commit({ scope: subject.scope, commandId: 'decide', command: { kind: 'decide', cardId: 'c1', decision: 'rejected' } });
    expect((await opened!.pool.query(`SELECT 1 FROM ${table('outbox')} WHERE kind = 'card'`)).rows).toEqual([]);
  });

  it('starts once when two senders run on one card: the first claim settles the row', async () => {
    const h = await confirmed();
    let release!: () => void, calls = 0;
    const slow: CardConnector = { start: () => { calls++; return new Promise<void>(resolve => { release = resolve; }); } };
    const first = sender({ connector: slow }).run();
    await expect.poll(() => calls).toBe(1);
    expect(await sender({ connector: slow }).run()).toEqual({ steps: 0, failed: [] });
    release();
    expect(await first).toEqual({ steps: 1, failed: [] });
    expect(calls).toBe(1);
    expect(await h.card()).toMatchObject({ run: { deadlineAt: VECTOR_NOW + 30_000 } });
  });

  it('ends the card as start_timeout when the start outlasts connectorStartTimeoutMs, and aborts its signal', async () => {
    const h = await confirmed();
    let signal: AbortSignal | undefined, abortSettle: Promise<unknown> | undefined;
    const changed: string[] = [];
    await sender({ connectorStartTimeoutMs: 20, connector: { start: (card, given) => {
      signal = given;
      // A connector that reports from its abort handler: the timeout committed first, so this settle is refused.
      given.addEventListener('abort', () => { abortSettle = store().settleCard(h.subject.scope, card.id, { result: { sent: true } }, () => VECTOR_NOW + 1); });
      return new Promise<void>(() => {});
    } }, changed: scope => { changed.push(scope); } }).run();
    expect(signal?.aborted).toBe(true);
    expect(await abortSettle).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
    expect(await h.card()).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, conclusion: 'failed', runEnd: 'start_timeout' });
    expect(changed).toEqual([h.subject.scope]);
    expect(await store().settleCard(h.subject.scope, 'c1', { result: { sent: true } }, () => VECTOR_NOW + 1)).toMatchObject({ outcome: 'refused' });
  });

  it('fails a card whose branch the sync offer no longer has, with no start', async () => {
    const h = await confirmed();
    let calls = 0;
    const offer = outcomeOffer({ confirmable: [{ action: 'place_order', draft: { type: 'object', additionalProperties: false, properties: {} }, runDeadlineMs: 60_000 }] });
    const changed: string[] = [];
    expect(await sender({ offer, connector: { start: () => { calls++; } }, changed: scope => { changed.push(scope); } }).run()).toEqual({ steps: 1, failed: [] });
    expect(calls).toBe(0);
    expect(await h.card()).toMatchObject({ error: 'The Host no longer offers send_message', conclusion: 'failed' });
    expect(changed).toEqual([h.subject.scope]);
  });

  it('fails a card row in a Host with no connector, and waits backoffMs before it looks again', async () => {
    const h = await confirmed();
    const pass = await sender().run();
    expect(pass.failed).toEqual([{ scope: h.subject.scope, id: ['card', 'c1'], error: new Error('The Host has no connector for a card call') }]);
    expect(await h.row()).toEqual([{ next_at: String(VECTOR_NOW + 5_000), tries: 0, settled_at: null }]);
  });

  it('settles the row of a card that is gone, with no start', async () => {
    const h = await confirmed();
    await store().seed(h.subject.scope, state => { delete state.cards.c1; });
    let calls = 0;
    expect(await sender({ connector: { start: () => { calls++; } } }).run()).toEqual({ steps: 0, failed: [] });
    expect(calls).toBe(0);
    expect(await h.row()).toEqual([{ next_at: '0', tries: 0, settled_at: String(VECTOR_NOW) }]);
  });

  it('refuses a connector start timeout that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => sender({ connectorStartTimeoutMs: bad })).toThrow('Invalid connector start timeout');
    expect(() => sender({ connectorStartTimeoutMs: 1 })).not.toThrow();
  });

  it('GK4B-007 & GK4B-008: claimCard enforces B-2 authorization fail-closed on Postgres (revoked rule, stopped bot, 24h expiry, changed digest/target)', async () => {
    const draftV1 = {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: { text: { type: 'string', minLength: 1, maxLength: 1000 } },
    } as const;
    const draftV2 = { ...draftV1, properties: { text: { type: 'string' as const, minLength: 1, maxLength: 250 } } };
    const targetA = { target: 'connection' as const, id: 'conn-a', label: 'A' };
    const targetB = { target: 'connection' as const, id: 'conn-b', label: 'B' };
    const digestA = confirmableActionDigest({ action: 'send_message', draft: draftV1 });
    const offerA = outcomeOffer({ confirmable: [{ action: 'send_message', draft: draftV1, runDeadlineMs: 30_000, target: targetA }] });

    // 1. Revoked standing rule -> settles as not_run (rule_revoked), settles outbox card row, never starts connector.
    {
      const h = await confirmed();
      await store().seed(h.subject.scope, state => {
        const rule = allowStoredStandingRule(state, {
          owner: 'owner', scope: { scope: 'bot', botId: 'main' }, action: 'send_message', actionDigest: digestA, target: targetA, now: VECTOR_NOW,
        });
        state.cards.c1!.confirmedBy = 'rule';
        state.cards.c1!.confirmedRuleId = rule.id;
        state.cards.c1!.actionDigest = digestA;
        state.cards.c1!.target = targetA;
        revokeStoredStandingRule(state, rule.id, VECTOR_NOW + 1);
      });
      let calls = 0;
      const res = await sender({ offer: offerA, connector: { start: () => { calls++; } } }).run();
      expect(res).toEqual({ steps: 1, failed: [] });
      expect(calls).toBe(0);
      expect(await h.card()).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'rule_revoked' } });
      expect((await h.row())[0]?.settled_at).not.toBeNull();
    }

    // 2. Suspended bot -> not_run (bot_stopped).
    {
      const h = await confirmed();
      await store().seed(h.subject.scope, state => { state.team.bots.main!.participation = 'suspended'; });
      const claim = await store().claimCard(h.subject.scope, 'c1', outcomeOffer({}), () => VECTOR_NOW + 1);
      expect(claim).toEqual({ kind: 'none', changed: true });
      expect(await h.card()).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'bot_stopped' } });
    }

    // 3. Approval older than 24h -> not_run (too_late).
    {
      const h = await confirmed();
      const claim = await store().claimCard(h.subject.scope, 'c1', outcomeOffer({}), () => VECTOR_NOW + CARD_APPROVAL_START_MS);
      expect(claim).toEqual({ kind: 'none', changed: true });
      expect(await h.card()).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'too_late' } });
    }

    // 4. Changed contract digest -> not_run (contract_changed).
    {
      const h = await confirmed();
      await store().seed(h.subject.scope, state => { state.cards.c1!.actionDigest = digestA; });
      const offerV2 = outcomeOffer({ confirmable: [{ action: 'send_message', draft: draftV2, runDeadlineMs: 30_000 }] });
      const claim = await store().claimCard(h.subject.scope, 'c1', offerV2, () => VECTOR_NOW + 1);
      expect(claim).toEqual({ kind: 'none', changed: true });
      expect(await h.card()).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'contract_changed' } });
    }

    // 5. Changed account target -> not_run (contract_changed).
    {
      const h = await confirmed();
      await store().seed(h.subject.scope, state => {
        state.cards.c1!.actionDigest = digestA;
        state.cards.c1!.target = targetA;
      });
      const offerB = outcomeOffer({ confirmable: [{ action: 'send_message', draft: draftV1, runDeadlineMs: 30_000, target: targetB }] });
      const claim = await store().claimCard(h.subject.scope, 'c1', offerB, () => VECTOR_NOW + 1);
      expect(claim).toEqual({ kind: 'none', changed: true });
      expect(await h.card()).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'contract_changed' } });
    }
  });

  it('GK4B2-012: claimCard resolves live scope HostConfig.offer under lock even when HostedOutboxSender retains an older offer', async () => {
    const draft = {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: { text: { type: 'string', minLength: 1, maxLength: 1000 } },
    } as const;
    const targetA = { target: 'connection' as const, id: 'conn-a', label: 'A' };
    const targetB = { target: 'connection' as const, id: 'conn-b', label: 'B' };
    const offerA = outcomeOffer({ confirmable: [{ action: 'send_message', draft, runDeadlineMs: 30_000, target: targetA }] });
    const offerB = outcomeOffer({ confirmable: [{ action: 'send_message', draft, runDeadlineMs: 30_000, target: targetB }] });
    const digestA = confirmableActionDigest({ action: 'send_message', draft });

    let scopeOffer = offerA;
    const scopedStore = new VectorStore(opened!.pool, store().schema, {
      host: async () => ({ ...testHostConfig(), offer: scopeOffer }),
    });
    const scope = `tenant:${randomUUID()}`;
    await scopedStore.seed(scope, state => {
      seedCollaboration(state);
      Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
      state.cards.c1!.expiresAt = VECTOR_NOW + 60_000;
      state.cards.c1!.actionDigest = digestA;
      state.cards.c1!.target = targetA;
    });
    await scopedStore.bindDevice(scope, 'device');
    await scopedStore.commit(scope, { scope, commandId: 'decide-a', command: { kind: 'decide', cardId: 'c1', decision: 'confirmed' } }, vectorClock);

    // Scope switches its authoritative account target to targetB while HostedOutboxSender still carries stale offerA!
    scopeOffer = offerB;
    let calls = 0;
    const staleSender = new HostedOutboxSender(opened!.pool, scopedStore, {
      projections: { deliver: async () => {} },
      now: () => VECTOR_NOW + 10,
      leaseMs: 20_000,
      sendTimeoutMs: 10_000,
      connectorStartTimeoutMs: 10_000,
      backoffMs: 5_000,
      offer: offerA,
      connector: { start: () => { calls++; } },
    });
    const pass = await staleSender.run();
    expect(pass).toEqual({ steps: 1, failed: [] });
    expect(calls).toBe(0);
    const card = (await scopedStore.read(scope)).cards.c1!;
    expect(card).toMatchObject({ conclusion: 'failed', outcome: { kind: 'not_run', reason: 'contract_changed' } });
  });

  it('GK4B2-019 & GK4B2-018: HostedOutboxSender discovers unknown cards via connector.find, commits learned + distinct projection with no extra turn, and closes as not_found_out at 24h', async () => {
    // 1. Unknown card discovered before 24h via connector.find -> learned + card:<id>:learned projection, NO extra action_result turn.
    const h = await confirmed();
    await sender({ connector: { start: async () => {} } }).run();
    // Expire running card at deadline -> unknown outcome + one action_result turn.
    await h.subject.sync(VECTOR_NOW + 30_000);
    expect(await h.card()).toMatchObject({
      conclusion: 'failed',
      runEnd: 'deadline',
      outcome: { kind: 'unknown', end: 'deadline', at: VECTOR_NOW + 30_000, later: { kind: 'open' } },
    });
    const turnsBeforeFind = Object.keys((await h.subject.state()).turns).length;
    expect(await store().listUnknownCards()).toMatchObject([{ scope: h.subject.scope, cardId: 'c1' }]);

    clock = VECTOR_NOW + 40_000;
    let findCalls = 0;
    const pass1 = await sender({
      connector: {
        start: async () => {},
        find: async () => { findCalls++; return { result: { messageId: 'ext-42' } }; },
      },
    }).run();
    expect(findCalls).toBe(1);
    expect(pass1.failed).toEqual([]);
    expect(await h.card()).toMatchObject({
      outcome: { kind: 'unknown', end: 'deadline', later: { kind: 'learned', at: VECTOR_NOW + 40_000, result: { messageId: 'ext-42' } } },
    });
    expect(Object.keys((await h.subject.state()).turns)).toHaveLength(turnsBeforeFind);
    expect(await h.subject.projection('card:c1:learned')).toMatchObject([{ id: 'c1', outcome: { kind: 'unknown', later: { kind: 'learned', result: { messageId: 'ext-42' } } } }]);
    // Indexed unknown place is cleared; second pass makes zero find calls and second reconcile is ignored.
    expect(await store().listUnknownCards()).toEqual([]);
    expect(await store().reconcileUnknownCard(h.subject.scope, 'c1', { error: 'ignored' }, () => VECTOR_NOW + 41_000)).toBe(false);

    // 2. Late find at or beyond 24h cutoff -> closes as not_found_out without learned projection or extra turn (GK4B2-018).
    const h2 = await confirmed();
    clock = VECTOR_NOW;
    await sender({ connector: { start: async () => {} } }).run();
    await h2.subject.sync(VECTOR_NOW + 30_000);
    const turnsBeforeLate = Object.keys((await h2.subject.state()).turns).length;
    clock = VECTOR_NOW + 30_000 + CARD_UNKNOWN_FIND_MS;
    await sender({
      connector: {
        start: async () => {},
        find: async () => ({ result: { messageId: 'too-late' } }),
      },
    }).run();
    expect(await h2.card()).toMatchObject({
      outcome: { kind: 'unknown', end: 'deadline', later: { kind: 'not_found_out', at: VECTOR_NOW + 30_000 + CARD_UNKNOWN_FIND_MS } },
    });
    expect(Object.keys((await h2.subject.state()).turns)).toHaveLength(turnsBeforeLate);
    expect(await h2.subject.projection('card:c1:learned')).toEqual([]);
    expect(await store().listUnknownCards()).toEqual([]);
  });

  it('GK4B3-002: hosted settleCard and failCardStart load k8.bot so pre-stop cards settle silently and post-resume cards spawn runnable epoch-1 action_result turns', async () => {
    // 1. Pre-stop running card settled after suspend+resume via settleCard -> silent (no action_result Turn).
    const hPre = await confirmed();
    clock = VECTOR_NOW;
    await sender({ connector: { start: async () => {} } }).run();
    // Suspend and resume on the same clock (stopEpoch = 1).
    await store().seed(hPre.subject.scope, state => {
      state.team.bots.main!.stoppedAt = VECTOR_NOW + 10;
      state.team.bots.main!.stopEpoch = 1;
      delete state.team.bots.main!.participation;
    });
    const preTurnsBefore = Object.keys((await hPre.subject.state()).turns).length;
    expect(await store().settleCard(hPre.subject.scope, 'c1', { result: { sent: true } }, () => VECTOR_NOW + 20)).toEqual({ outcome: 'settled' });
    expect(await hPre.card()).toMatchObject({ conclusion: 'succeeded', result: { sent: true } });
    expect(Object.keys((await hPre.subject.state()).turns)).toHaveLength(preTurnsBefore);

    // 2. Pre-stop running card failed via failCardStart after suspend+resume -> silent (no action_result Turn).
    const hFail = await confirmed();
    clock = VECTOR_NOW;
    await sender({ connector: { start: async () => {} } }).run();
    await store().seed(hFail.subject.scope, state => {
      state.team.bots.main!.stoppedAt = VECTOR_NOW + 10;
      state.team.bots.main!.stopEpoch = 1;
    });
    const failTurnsBefore = Object.keys((await hFail.subject.state()).turns).length;
    expect(await store().failCardStart(hFail.subject.scope, 'c1', { error: new Error('boom') }, () => VECTOR_NOW + 20)).toBe(true);
    expect(Object.keys((await hFail.subject.state()).turns)).toHaveLength(failTurnsBefore);

    // 3. Post-resume card settled via settleCard -> creates runnable action_result Turn stamped with botEpoch: 1!
    const hPost = await confirmed();
    clock = VECTOR_NOW;
    await store().seed(hPost.subject.scope, state => {
      state.team.bots.main!.stoppedAt = VECTOR_NOW - 100;
      state.team.bots.main!.stopEpoch = 1;
      state.turns.t1!.createdAt = VECTOR_NOW;
      state.turns.t1!.botEpoch = 1;
      state.cards.c1!.decidedAt = VECTOR_NOW;
      state.cards.c1!.botEpoch = 1;
    });
    await sender({ connector: { start: async () => {} } }).run();
    expect(await store().settleCard(hPost.subject.scope, 'c1', { result: { sent: 'post' } }, () => VECTOR_NOW + 50)).toEqual({ outcome: 'settled' });
    const postState = await hPost.subject.state();
    const arTurn = Object.values(postState.turns).find(t => t.source === 'action_result')!;
    expect(arTurn).toMatchObject({ source: 'action_result', botEpoch: 1 });
    await hPost.subject.sync(VECTOR_NOW + 60);
    const afterSync = await hPost.subject.state();
    expect(afterSync.turns[arTurn.id]!.conclusion).toBeUndefined();
  });

  it('GK4B3-010 & GK4B3-011: batch-1 unknown-card discovery across scopes advances unresolved wake (zero starvation) and invokes stateful class connector.find with its receiver', async () => {
    const hOld = await confirmed();
    clock = VECTOR_NOW;
    await sender({ connector: { start: async () => {} } }).run();
    await hOld.subject.sync(VECTOR_NOW + 30_000);

    const hNew = await confirmed();
    clock = VECTOR_NOW + 100;
    await sender({ connector: { start: async () => {} } }).run();
    await hNew.subject.sync(VECTOR_NOW + 30_100);

    class StatefulFindConnector {
      readonly #results = new Map<string, CardSettle | undefined>();
      readonly seen: string[] = [];
      constructor(private readonly newerKey: string) {
        this.#results.set(newerKey, { result: { foundByThis: true } });
      }
      start(): void {}
      async find(card: { readonly id: string; readonly draft: Json }): Promise<CardSettle | undefined> {
        const draftKey = JSON.stringify(card.draft);
        this.seen.push(`${card.id}:${draftKey}`);
        // Reading instance field proves `this` receiver is preserved!
        return this.#results.get(this.newerKey) && this.seen.length >= 2
          ? this.#results.get(this.newerKey)
          : undefined;
      }
    }

    // Give hNew a distinct draft so we can tell them apart cleanly.
    await store().seed(hNew.subject.scope, state => {
      state.cards.c1!.action = { ...state.cards.c1!.action, draft: { text: 'newer-card' } };
    });
    const connector = new StatefulFindConnector('newer');
    clock = VECTOR_NOW + 40_000;
    const batch1Sender = sender({ batch: 1, backoffMs: 5_000, connector });

    // Pass 1: polls older unresolved card -> defers its wake to now + 5_000.
    await batch1Sender.run();
    expect(connector.seen).toHaveLength(1);
    expect(connector.seen[0]).not.toContain('newer-card');

    // Pass 2 on the EXACT same clock: older card is deferred, so newer card in second scope is immediately discovered & reconciled!
    await batch1Sender.run();
    expect(connector.seen).toHaveLength(2);
    expect(connector.seen[1]).toContain('newer-card');
    expect(await hNew.card()).toMatchObject({
      outcome: { kind: 'unknown', later: { kind: 'learned', result: { foundByThis: true } } },
    });

    // Pass 3 after backoffMs: older card becomes due again!
    clock = VECTOR_NOW + 45_000;
    await batch1Sender.run();
    expect(connector.seen).toHaveLength(3);
  });
});
