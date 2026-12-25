import { randomUUID } from 'node:crypto';
import { runQueueKey, submitRun, tenantId, type RunSubmission } from '@byok-sdk/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunSetup } from '@byok-sdk/bot-collaboration/host-kit';
import { openStore, POSTGRES_URL } from './postgres.test-support';

const SETUP: RunSetup = {
  provider: 'claude',
  runtime: 'claude',
  account: { kind: 'default' },
  opening: 'sha256:opening-v1',
  canResume: true,
};

let opened: Awaited<ReturnType<typeof openStore>> | undefined;

describe.skipIf(POSTGRES_URL === undefined)('H BotRowStore on real Postgres (#3524 Step 4b)', () => {
  beforeEach(async () => { opened = await openStore(); });
  afterEach(async () => { await opened?.close(); });

  it('10x-history benchmark: reads and writes the EXACT same number of Postgres rows at 1x vs 10x history', async () => {
    const { bot, metrics } = opened!.store.rowStore();
    const reset = () => {
      metrics.rowsRead = 0;
      metrics.rowsWritten = 0;
      metrics.placesRead = 0;
      metrics.placesWritten = 0;
      metrics.checksRun = 0;
    };
    const measureAt = async (historyTurns: number) => {
      const t = tenantId(`pg-bench-${historyTurns}-${randomUUID()}`);
      await bot.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
      await bot.openThread(t, { botId: 'b1', threadId: 'w1', title: 'Work', origin: { kind: 'owner' }, now: 1_001 });
      for (let i = 0; i < historyTurns; i += 1) {
        const ts = 2_000 + i * 10;
        await bot.send(t, { threadId: 'w1', turnId: `h-${i}`, messageId: `hm-${i}`, sender: 'owner', text: `history ${i}`, now: ts });
        await bot.start(t, { threadId: 'w1', expectedTurnId: `h-${i}`, runId: `hr-${i}`, deviceId: 'dev1', setup: SETUP, now: ts + 1 });
        await bot.end(t, { threadId: 'w1', runId: `hr-${i}`, report: { kind: 'succeeded' }, now: ts + 2 });
      }
      reset();
      const base = 1_000_000;
      await bot.send(t, { threadId: 'w1', turnId: 'probe-turn', messageId: 'probe-msg', sender: 'owner', text: 'probe', now: base });
      const sendMetrics = { ...metrics };
      reset();
      await bot.start(t, { threadId: 'w1', expectedTurnId: 'probe-turn', runId: 'probe-run', deviceId: 'dev1', setup: SETUP, now: base + 1 });
      const startMetrics = { ...metrics };
      reset();
      await bot.end(t, { threadId: 'w1', runId: 'probe-run', report: { kind: 'succeeded' }, now: base + 2 });
      const endMetrics = { ...metrics };
      return { sendMetrics, startMetrics, endMetrics };
    };

    const at1x = await measureAt(5);
    const at10x = await measureAt(50);
    expect(at10x).toEqual(at1x);
    expect(at10x.sendMetrics.rowsRead).toBeLessThanOrEqual(8);
    expect(at10x.sendMetrics.rowsWritten).toBeLessThanOrEqual(6);
  }, 30_000);

  it('crash-atomicity: Postgres trigger fault during multi-row commit leaves zero partial rows', async () => {
    const schema = `"${opened!.store.schema}"`;
    const { bot } = opened!.store.rowStore();
    const t = tenantId(`pg-crash-${randomUUID()}`);
    await bot.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
    await bot.openThread(t, { botId: 'b1', threadId: 'w1', title: 'Work', origin: { kind: 'owner' }, now: 1_001 });
    await bot.send(t, { threadId: 'w1', turnId: 't0', messageId: 'm0', sender: 'owner', text: 'run card', now: 1_010 });
    await bot.start(t, { threadId: 'w1', expectedTurnId: 't0', runId: 'r0', deviceId: 'dev1', setup: SETUP, now: 1_011 });
    await bot.end(t, {
      threadId: 'w1',
      runId: 'r0',
      report: {
        kind: 'succeeded',
        asks: [{
          kind: 'card',
          id: 'c1',
          owner: 'owner',
          digest: 'sha256:card-v1',
          proposal: {
            proposal: 'action',
            kind: { action: 'send_mail', actionDigest: 'sha256:v1', repeatable: true },
            target: { target: 'no_account' },
            summary: 'Send email',
            draft: { to: 'a@b.com' },
          },
        }],
      },
      now: 1_012,
    });

    const beforeRows = (await opened!.pool.query(
      `SELECT area, key, revision::text, body FROM ${schema}.extension_rows WHERE tenant_id = $1 ORDER BY area, key`,
      [t],
    )).rows;
    const beforePlaces = (await opened!.pool.query(
      `SELECT area, name, grp, at::text, key FROM ${schema}.extension_places WHERE tenant_id = $1 ORDER BY area, name, grp, at, key`,
      [t],
    )).rows;

    // Inject a Postgres trigger that aborts right when `bot.rule` is written during single-commit `decideCard(..., { always: true })`.
    await opened!.pool.query(`
      CREATE OR REPLACE FUNCTION ${schema}.fail_on_rule_insert() RETURNS trigger AS $$
      BEGIN
        IF NEW.area = 'bot.rule' THEN
          RAISE EXCEPTION 'simulated crash mid-commit';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_on_rule_insert
        BEFORE INSERT OR UPDATE ON ${schema}.extension_rows
        FOR EACH ROW EXECUTE FUNCTION ${schema}.fail_on_rule_insert();
    `);

    await expect(
      bot.decideCard(t, {
        cardId: 'c1',
        by: 'owner',
        shownDigest: 'sha256:card-v1',
        verdict: 'approve_always',
        actionResultTurnId: 'res-c1',
        now: 1_020,
      }),
    ).rejects.toThrow(/simulated crash mid-commit/);

    await opened!.pool.query(`DROP TRIGGER trg_fail_on_rule_insert ON ${schema}.extension_rows`);

    const afterRows = (await opened!.pool.query(
      `SELECT area, key, revision::text, body FROM ${schema}.extension_rows WHERE tenant_id = $1 ORDER BY area, key`,
      [t],
    )).rows;
    const afterPlaces = (await opened!.pool.query(
      `SELECT area, name, grp, at::text, key FROM ${schema}.extension_places WHERE tenant_id = $1 ORDER BY area, name, grp, at, key`,
      [t],
    )).rows;

    expect(afterRows).toEqual(beforeRows);
    expect(afterPlaces).toEqual(beforePlaces);
  });

  it('commits runs + requests + queues + bot rows atomically via bot.start(..., { runChange }) and fails closed on undeliverable mail (GK4B-004)', async () => {
    const { bot, runs } = opened!.store.rowStore();
    const t = tenantId(`pg-runs-link-${randomUUID()}`);
    await bot.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
    await bot.openThread(t, { botId: 'b1', threadId: 'w1', title: 'Work', origin: { kind: 'owner' }, now: 1_001 });
    await bot.send(t, { threadId: 'w1', turnId: 't1', messageId: 'm1', sender: 'owner', text: 'run linked', now: 1_010 });

    const submission: RunSubmission = {
      id: 'run-linked-1',
      installation: 'dev1',
      agent: 'b1',
      home: { access: 'writer' },
      wait: 60_000n,
      retry: { delays: [], failures: false },
    };
    // 1. GK4B-004: An immediate offer produces RunMessage[] while deliverMailbox is disabled -> fails closed with 0 partial writes!
    const immediateDecision = submitRun(submission, { holder: null, last: 0n }, 1_011n);
    if (immediateDecision.decision !== 'commit') throw new Error('expected commit');
    await expect(bot.start(t, {
      threadId: 'w1',
      expectedTurnId: 't1',
      runId: 'run-linked-1',
      deviceId: 'dev1',
      setup: SETUP,
      now: 1_011,
      runChange: {
        key: runQueueKey(submission),
        change: immediateDecision.change,
        expectedQueue: null,
        expectedAttempt: null,
        request: '{"turn":"t1"}',
      },
    })).rejects.toThrow(/deliverMailbox is disabled/i);
    expect(await runs.loadRun(t, 'run-linked-1')).toBeNull();
    expect((await bot.loadThread(t, 'w1'))!.value.running).toBeNull();

    // 2. A queued run (holder already busy -> messages: []) commits atomically into runs + requests + queues + extension_rows!
    const queuedDecision = submitRun(submission, { holder: 'busy-run', last: 1n }, 1_011n);
    if (queuedDecision.decision !== 'commit') throw new Error('expected queued commit');
    await bot.start(t, {
      threadId: 'w1',
      expectedTurnId: 't1',
      runId: 'run-linked-1',
      deviceId: 'dev1',
      setup: SETUP,
      now: 1_011,
      runChange: {
        key: runQueueKey(submission),
        change: queuedDecision.change,
        expectedQueue: null,
        expectedAttempt: null,
        request: '{"turn":"t1"}',
      },
    });

    const loadedRun = await runs.loadRun(t, 'run-linked-1');
    expect(loadedRun?.submission.id).toBe('run-linked-1');
    expect(await runs.loadRequest(t, 'run-linked-1')).toBe('{"turn":"t1"}');
    expect(await runs.due(100_000n)).toContainEqual(expect.objectContaining({ tenantId: t, runId: 'run-linked-1' }));
    expect(await runs.ended(100_000n)).toEqual([]);
  });
});
