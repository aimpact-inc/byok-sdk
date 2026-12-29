import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { type Submission, runQueueKey, submitRun, tenantId, runId, agentId, installationId } from '@byok-sdk/kernel';
import { StoreConflictError, StoreNotRegisteredError } from '@byok-sdk/store';
import { taskId } from '@byok-sdk/host';
import { hash } from '@byok-sdk/kernel';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type InboundMessage, type RunSetup, inboundKey } from '@byok-sdk/bot-collaboration';
import {
  NO_ACCOUNT_TARGET,
  type StoredStandingRule,
  confirmableActionDigest,
  outcomeOffer,
  standingRuleKey,
} from '@byok-sdk/bot-collaboration/host-kit';
import { addTurn, coalescePolicy, mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { seedCollaboration, SYNC_OPTIONS } from '@byok-sdk/bot-collaboration/testing';
import { frozenIntent } from './intents';
import { TEST_HOST, testHostConfig } from './memory-subject.test-support';
import type { AgentMessageInput } from './messages';
import { openStore, POSTGRES_URL } from './postgres.test-support';
import { STORE_VERSION } from './ddl';
import { HostedCollaborationStore, UNKNOWN_CARDS_DUE_SQL } from './store';
import { commitHostedK8Slice, loadHostedSliceKeys, openHostedK8Slice, storedKey } from './layout';
import { inSchema, REFUSE_OLD_WOULD_DO_LOCK_SQL } from './transaction';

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

  it('commits runs + requests + queues + bot rows atomically via bot.start(..., { runChange }) and refuses a run for a device that is not registered', async () => {
    const { bot, runs } = opened!.store.rowStore();
    const t = tenantId(`pg-runs-link-${randomUUID()}`);
    // The collaboration schema has no device or message tables of its own.
    const schema = opened!.store.schema;
    await opened!.pool.query(`
      CREATE TABLE ${schema}.device (tenant_id text, device_id text, revoked boolean);
      CREATE TABLE ${schema}.streams (tenant_id text, installation text, last_seq bigint, PRIMARY KEY (tenant_id, installation));
      CREATE TABLE ${schema}.mailbox (tenant_id text, installation text, seq bigint, attempt text, body text);
    `);
    await bot.createBot(t, { botId: 'b1', mainThreadId: 'm1', now: 1_000 });
    await bot.openThread(t, { botId: 'b1', threadId: 'w1', title: 'Work', origin: { kind: 'owner' }, now: 1_001 });
    await bot.send(t, { threadId: 'w1', turnId: 't1', messageId: 'm1', sender: 'owner', text: 'run linked', now: 1_010 });

    const submission: Submission = {
      id: runId('run-linked-1'),
      installation: installationId('dev1'),
      agent: agentId('b1'),
      home: { access: 'writer' },
      wait: 60_000n,
      retry: { delays: [], failures: false },
    };
    // 1. The device is not registered: nothing is written, neither the run nor the thread.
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
    })).rejects.toBeInstanceOf(StoreNotRegisteredError);
    expect(await runs.loadRun(t, runId('run-linked-1'))).toBeNull();
    expect((await bot.loadThread(t, 'w1'))!.value.running).toBeNull();

    // 2. For a registered device a queued run commits atomically into runs + requests + queues + extension_rows!
    await opened!.pool.query(`INSERT INTO ${schema}.device VALUES ($1, 'dev1', false)`, [t]);
    const queuedDecision = submitRun(submission, { holder: runId('busy-run'), last: 1n }, 1_011n);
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

    const loadedRun = await runs.loadRun(t, runId('run-linked-1'));
    expect(loadedRun?.submission.id).toBe('run-linked-1');
    expect(await runs.loadRequest(t, runId('run-linked-1'))).toBe('{"turn":"t1"}');
    expect(await runs.due(100_000n)).toContainEqual(expect.objectContaining({ tenantId: t, runId: 'run-linked-1' }));
    expect(await runs.ended(100_000n)).toEqual([]);
  });

  it('GK4B-006: production HostedCollaborationStore reads & writes EXACT same Postgres rows at 1x vs 10x history with 0 full-scope scans', async () => {
    interface PgCounters {
      queries: number;
      rowsReturned: number;
      rowsModified: number;
      fullScopeScans: number;
    }

    const createInstrumentedPool = (rawPool: Pool, counters: PgCounters): Pool => {
      const wrapClient = (client: PoolClient): PoolClient => {
        const origQuery = client.query.bind(client);
        return new Proxy(client, {
          get(target, prop, receiver) {
            if (prop !== 'query') return Reflect.get(target, prop, receiver);
            return async (...args: unknown[]) => {
              const sql = typeof args[0] === 'string'
                ? args[0]
                : (args[0] && typeof args[0] === 'object' && 'text' in args[0] ? String((args[0] as { text: unknown }).text) : '');
              const res = await (origQuery as (...a: unknown[]) => Promise<{ rows?: unknown[]; rowCount?: number | null }>)(...args);
              const trimmed = sql.trim();
              if (!/^(BEGIN|COMMIT|ROLLBACK|SET\b|RESET\b)/i.test(trimmed)) {
                counters.queries += 1;
                if (/LIKE\s+'k8\.%'/i.test(trimmed)) counters.fullScopeScans += 1;
                if (/^SELECT\b/i.test(trimmed)) {
                  counters.rowsReturned += Array.isArray(res?.rows) ? res.rows.length : 0;
                } else {
                  counters.rowsModified += typeof res?.rowCount === 'number' ? res.rowCount : 0;
                }
              }
              return res;
            };
          },
        });
      };
      return new Proxy(rawPool, {
        get(target, prop, receiver) {
          if (prop === 'connect') {
            return async () => wrapClient(await target.connect());
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    };

    const runAtScale = async (completedHistoryCount: number, mode: 'sibling_threads' | 'same_thread') => {
      const counters: PgCounters = { queries: 0, rowsReturned: 0, rowsModified: 0, fullScopeScans: 0 };
      const instrumentedPool = createInstrumentedPool(opened!.pool, counters);
      const offer = outcomeOffer({
        confirmable: [{
          action: 'send_message',
          draft: {
            type: 'object',
            additionalProperties: false,
            required: ['text'],
            properties: { text: { type: 'string', minLength: 1, maxLength: 1000 } },
          },
          runDeadlineMs: 30_000,
        }],
      });
      const hostStore = new HostedCollaborationStore(instrumentedPool, opened!.store.schema, {
        host: async () => ({ ...testHostConfig(), offer }),
      });
      const scope = `hosted-bench-${mode}-${completedHistoryCount}-${randomUUID()}`;
      const now = 2_000_000;
      const clock = () => now;
      await hostStore.seed(scope, (state) => {
        seedCollaboration(state);
        // Settle seed turns/cards/questions so only our explicit benchmark fixtures are open.
        for (const t of Object.values(state.turns)) {
          t.status = 'succeeded';
          t.conclusion = 'succeeded';
          t.reported = true;
          t.endSeq = ++state.sequence;
          t.endedAt = 10_000;
        }
        for (const c of Object.values(state.cards)) {
          c.state = 'confirmed';
          c.conclusion = 'succeeded';
          c.result = { ok: true };
          c.outcome = { kind: 'done', result: { ok: true } };
        }
        for (const q of Object.values(state.questions)) {
          q.answer = 'done';
          q.answeredBy = 'owner';
          q.answeredAt = 10_000;
        }
        const targetThread = 'work-thread';
        state.threads[targetThread] = {
          id: targetThread,
          botId: 'main',
          title: 'Target Work',
          origin: 'owner',
          state: 'open',
          lastTurnOrdinal: 0,
          createdAt: 10_000,
        };
        const digest = confirmableActionDigest({
          action: 'send_message',
          draft: {
            type: 'object',
            additionalProperties: false,
            required: ['text'],
            properties: { text: { type: 'string', minLength: 1, maxLength: 1000 } },
          },
        });
        for (let i = 0; i < completedHistoryCount; i++) {
          const thId = mode === 'same_thread' ? targetThread : `hist-thread-${i}`;
          if (mode === 'sibling_threads') {
            state.threads[thId] = {
              id: thId,
              botId: 'main',
              title: `Archived ${i}`,
              origin: 'owner',
              state: 'open',
              lastTurnOrdinal: 0,
              createdAt: 10_000 + i,
            };
          }
          const turnId = `hist-turn-${i}`;
          const turn = addTurn(state, {
            id: turnId,
            root: turnId,
            botId: 'main',
            threadId: thId,
            source: 'user',
            request: `History ${i}`,
            authority: 'owner',
          });
          turn.status = 'succeeded';
          turn.conclusion = 'succeeded';
          turn.reported = true;
          turn.endSeq = ++state.sequence;
          turn.endedAt = 20_000 + i;
          state.threads[thId]!.last = {
            turnId,
            status: 'succeeded',
            conclusion: 'succeeded',
            endSeq: turn.endSeq,
            endedAt: turn.endedAt,
          };
          if (mode === 'sibling_threads') {
            state.threads[thId]!.state = 'closed';
            state.threads[thId]!.closedAt = 25_000 + i;
          }
          state.cards[`hist-card-${i}`] = {
            id: `hist-card-${i}`,
            turnId,
            action: { action: 'send_message', summary: `Old ${i}`, draft: { text: `old ${i}` } },
            actionDigest: digest,
            target: NO_ACCOUNT_TARGET,
            state: 'confirmed',
            expiresAt: 30_000 + i,
            decidedAt: 21_000 + i,
            conclusion: 'succeeded',
            result: { ok: true },
            outcome: { kind: 'done', result: { ok: true } },
          };
          state.questions[`hist-q-${i}`] = {
            id: `hist-q-${i}`,
            turnId,
            value: { question: `Old Q ${i}`, answerKind: 'text' },
            answer: 'yes',
            answeredBy: 'owner',
            answeredAt: 22_000 + i,
          };
          state.schemas[turnId] = { type: 'object', properties: {} };
        }
        const originId = 'bench-origin';
        const origin = addTurn(state, {
          id: originId,
          root: originId,
          botId: 'main',
          threadId: targetThread,
          source: 'user',
          request: 'Seed target',
          authority: 'owner',
        });
        origin.status = 'succeeded';
        origin.conclusion = 'succeeded';
        origin.reported = true;
        origin.endSeq = ++state.sequence;
        origin.endedAt = 40_000;
        state.threads[targetThread]!.last = {
          turnId: originId,
          status: 'succeeded',
          conclusion: 'succeeded',
          endSeq: origin.endSeq,
          endedAt: origin.endedAt,
        };
        state.cards['bench-card'] = {
          id: 'bench-card',
          turnId: originId,
          action: { action: 'send_message', summary: 'Send benchmark', draft: { text: 'hello' } },
          actionDigest: digest,
          target: NO_ACCOUNT_TARGET,
          state: 'pending',
          expiresAt: now + 86_400_000,
        };
        state.questions['bench-q'] = {
          id: 'bench-q',
          turnId: originId,
          value: { question: 'Proceed?', answerKind: 'text' },
        };
      });
      await hostStore.bindDevice(scope, 'device');

      const totalExtensionRows = Number((await opened!.pool.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM "${opened!.store.schema}".extension_rows WHERE tenant_id = $1`,
        [storedKey(scope)],
      )).rows[0]!.n);

      const measure = async <T>(fn: () => Promise<T>): Promise<{ readonly value: T; readonly stat: PgCounters }> => {
        counters.queries = 0;
        counters.rowsReturned = 0;
        counters.rowsModified = 0;
        counters.fullScopeScans = 0;
        const value = await fn();
        return { value, stat: { ...counters } };
      };

      const markViewed = (await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-view', command: { kind: 'mark_thread_viewed', threadId: 'work-thread', viewer: 'owner' } }, clock),
      )).stat;
      const renameThread = (await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-rename', command: { kind: 'rename_thread', threadId: 'work-thread', title: 'Renamed Work' } }, clock),
      )).stat;
      const allow = await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-allow', command: { kind: 'allow_rule', owner: 'owner', scope: { scope: 'bot', botId: 'main' }, action: 'send_message' } }, clock),
      );
      if (allow.value.disposition.outcome !== 'accepted') throw new Error('expected accepted allow_rule');
      const ruleId = (allow.value.disposition.value as unknown as StoredStandingRule).id;
      const revokeRule = (await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-revoke', command: { kind: 'revoke_rule', ruleId } }, clock),
      )).stat;
      const setAutonomy = (await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-auto', command: { kind: 'set_autonomy', botId: 'main', autonomy: 'observe' } }, clock),
      )).stat;
      const clearContext = (await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-clear', command: { kind: 'clear_context', threadId: mainThreadId('main') } }, clock),
      )).stat;
      const answerQ = (await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-answer', command: { kind: 'answer', questionId: 'bench-q', answer: 'Yes' } }, clock),
      )).stat;
      const decideCard = (await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-decide', command: { kind: 'decide', cardId: 'bench-card', decision: 'confirmed' } }, clock),
      )).stat;
      const claimCard = await measure(() => hostStore.claimCard(scope, 'bench-card', offer, clock));
      expect(claimCard.value.kind).toBe('start');
      const settleCard = await measure(() => hostStore.settleCard(scope, 'bench-card', { result: { ok: true } }, clock));
      expect(settleCard.value).toMatchObject({ outcome: 'settled' });
      const inputTurn = await measure(() =>
        hostStore.commit(scope, { scope, commandId: 'c-input', command: { kind: 'input', key: 'probe-k', threadId: 'work-thread', request: 'Run probe', sender: 'owner' } }, clock),
      );
      if (inputTurn.value.disposition.outcome !== 'accepted') throw new Error('expected accepted input');
      const auditLine = (await measure(() => hostStore.audit(scope, 'benchmark audit line', clock))).stat;
      const cleanups = (await measure(() => hostStore.readyThreadCleanups(scope))).stat;

      // GK4B2-016: measure recurring production `sync`, `consume`, `finish`, and post-finish `sync` on bounded row slices!
      const syncFreeze = (await measure(() => hostStore.sync(scope, { ...SYNC_OPTIONS, now, history: undefined }))).stat;
      // Owner `answer` turn takes thread-head priority over autonomous `action_result` turns.
      const headTurnId = hash(['answer', 'bench-q']);
      const frozen = await inSchema(opened!.pool, opened!.store.schema, c => frozenIntent(c, scope, taskId(headTurnId, 0)), true);
      if (!frozen) throw new Error(`Expected frozen intent for ${headTurnId}`);
      const msgBody = 'Benchmark agent reply';
      const msgInput = {
        tenant: scope,
        taskId: frozen.input.taskId,
        deviceId: frozen.input.deviceId,
        context: frozen.input.agentMessageContext,
        payload: {
          agentRef: frozen.input.payload.agentRef,
          sessionRef: 'bench-session-1',
          contract: 'conversation-turn/v1',
          messageId: 'bench-msg-1',
          cursor: 1,
          contentType: 'text/markdown',
          body: msgBody,
          contentHash: `sha256:${createHash('sha256').update(msgBody).digest('hex')}`,
          byteCount: Buffer.byteLength(msgBody),
        },
      } as unknown as AgentMessageInput;
      const consumeMsg = await measure(() => hostStore.consume(scope, msgInput, clock));
      expect(consumeMsg.value).toEqual({ outcome: 'accepted' });

      const finishTask = await measure(() => hostStore.finish(
        scope,
        headTurnId,
        {
          terminal: {
            envelope: {
              type: 'task.complete',
              task_id: frozen.input.taskId,
              payload: { document: { ask_user: { question: 'Continue?', answerKind: 'text' } } },
            },
          } as never,
          attempt: {
            taskId: frozen.input.taskId,
            deviceId: frozen.input.deviceId,
            agentRef: frozen.input.payload.agentRef,
            status: 'completed',
            claimedExecutor: { id: 'pi' },
            ownerDeviceId: frozen.input.deviceId,
          } as never,
        },
        clock,
      ));
      expect(finishTask.value).toBe('succeeded');
      const syncAfterFinish = (await measure(() => hostStore.sync(scope, { ...SYNC_OPTIONS, now: now + 100, history: undefined }))).stat;

      return {
        totalExtensionRows,
        stats: {
          markViewed,
          renameThread,
          allowRule: allow.stat,
          revokeRule,
          setAutonomy,
          clearContext,
          answerQ,
          decideCard,
          claimCard: claimCard.stat,
          settleCard: settleCard.stat,
          inputTurn: inputTurn.stat,
          auditLine,
          cleanups,
          syncFreeze,
          consumeMsg: consumeMsg.stat,
          finishTask: finishTask.stat,
          syncAfterFinish,
        },
      };
    };

    for (const [mode, small, large] of [['sibling_threads', 5, 50], ['same_thread', 30, 300]] as const) {
      const at1x = await runAtScale(small, mode);
      const at10x = await runAtScale(large, mode);
      expect(at10x.totalExtensionRows).toBeGreaterThan(at1x.totalExtensionRows * 5);
      expect(at10x.stats).toEqual(at1x.stats);
      for (const [name, stat] of Object.entries(at10x.stats)) {
        expect(stat.fullScopeScans, `${mode}:${name} must execute ZERO full-scope LIKE 'k8.%' scans`).toBe(0);
      }
    }
  }, 60_000);

  it('enforces 64-slot queue+openAsks on O(1) input, monotonic audit/list keys after deletion, and all-scoped standing rule lookup in claimCard', async () => {
    const scope = `audit-pg-${Date.now()}`;
    const hostStore = opened!.store;
    const now = 3_000_000;
    const clock = () => now;
    const sendSpec = {
      action: 'send_message',
      runDeadlineMs: 60_000,
      draft: {
        type: 'object' as const,
        additionalProperties: false as const,
        required: ['text'],
        properties: { text: { type: 'string' as const, minLength: 1, maxLength: 1000 } },
      },
    };
    const offer = outcomeOffer({ confirmable: [sendSpec] });
    const actionDigest = confirmableActionDigest(sendSpec);

    await hostStore.seed(scope, state => {
      seedCollaboration(state);
      for (const t of Object.values(state.turns)) {
        t.status = 'succeeded';
        t.conclusion = 'succeeded';
        t.reported = true;
        t.endSeq = ++state.sequence;
        t.endedAt = now - 10_000;
      }
      for (const c of Object.values(state.cards)) {
        c.state = 'confirmed';
        c.conclusion = 'succeeded';
        c.result = { ok: true };
        c.outcome = { kind: 'done', result: { ok: true } };
      }
      for (const q of Object.values(state.questions)) {
        q.answer = 'done';
        q.answeredBy = 'owner';
        q.answeredAt = now - 10_000;
      }
      const mainId = mainThreadId('main');
      const origin = addTurn(state, {
        id: 'pg-origin',
        root: 'pg-origin',
        botId: 'main',
        threadId: mainId,
        source: 'user',
        request: 'seed',
        authority: 'owner',
      });
      origin.status = 'succeeded';
      origin.conclusion = 'succeeded';
      origin.endSeq = ++state.sequence;
      origin.endedAt = now;
      for (let i = 0; i < 4; i++) {
        state.questions[`pg-q-${i}`] = {
          id: `pg-q-${i}`,
          turnId: origin.id,
          value: { question: `Q${i}?`, answerKind: 'text' },
        };
      }
      for (let i = 0; i < 60; i++) {
        addTurn(state, {
          id: `pg-queued-${i}`,
          root: `pg-queued-${i}`,
          botId: 'main',
          threadId: mainId,
          source: 'user',
          request: `msg ${i}`,
          authority: 'owner',
        });
      }
      state.audit.push('pg-audit-0', 'pg-audit-1', 'pg-audit-2');
      // Rule-confirmed card backed by an `all`-scoped standing rule with its canonical confirmedRuleId.
      const allScopeRuleId = standingRuleKey('owner', { scope: 'all' }, 'send_message', actionDigest, NO_ACCOUNT_TARGET);
      state.cards['all-scope-card'] = {
        id: 'all-scope-card',
        turnId: origin.id,
        action: { action: 'send_message', summary: 'Send via all-scope rule', draft: { text: 'hi' } },
        actionDigest,
        target: NO_ACCOUNT_TARGET,
        state: 'confirmed',
        confirmedBy: 'rule',
        confirmedRuleId: allScopeRuleId,
        decidedAt: now,
        expiresAt: now + 86_400_000,
      };
    });
    await hostStore.bindDevice(scope, 'device');

    // 1. O(1) input rejects with queue_full at 60 queued + 4 open asks = 64!
    await expect(hostStore.commit(
      scope,
      { scope, commandId: 'c-overflow', command: { kind: 'input', key: 'k-65', threadId: mainThreadId('main'), request: '65th', sender: 'owner' } },
      clock,
    )).rejects.toThrow(/queue_full/);

    // 2. Deleting earliest audit row then appending via BOTH appendAuditEntry AND commitHostedK8Slice
    //    never collides or overwrites existing rows!
    const scopeKey = storedKey(scope);
    await opened!.pool.query(
      `DELETE FROM "${hostStore.schema}".extension_places WHERE tenant_id = $1 AND area = 'k8.audit' AND key = $2`,
      [scopeKey, storedKey('0')],
    );
    await opened!.pool.query(
      `DELETE FROM "${hostStore.schema}".extension_rows WHERE tenant_id = $1 AND area = 'k8.audit' AND key = $2`,
      [scopeKey, storedKey('0')],
    );
    await hostStore.audit(scope, 'pg-audit-direct', clock);
    const client = await opened!.pool.connect();
    try {
      await client.query(`SET search_path TO "${hostStore.schema}", public`);
      const slice = await openHostedK8Slice(client, scopeKey);
      slice.state.audit.push('pg-audit-slice');
      await commitHostedK8Slice(client, scopeKey, slice);
    } finally {
      client.release();
    }
    const audits = (await opened!.pool.query<{ body: string }>(
      `SELECT r.body FROM "${hostStore.schema}".extension_rows r
       JOIN "${hostStore.schema}".extension_places p
         ON p.tenant_id = r.tenant_id AND p.area = r.area AND p.key = r.key AND p.name = 'ord' AND p.grp = ''
       WHERE r.tenant_id = $1 AND r.area = 'k8.audit'
       ORDER BY p.at`,
      [scopeKey],
    )).rows.map(r => JSON.parse(r.body) as string);
    expect(audits).toEqual(['pg-audit-1', 'pg-audit-2', 'pg-audit-direct', 'pg-audit-slice']);

    // 3. claimCard loads both bot-scoped and all-scoped standingRuleKeys even without confirmedRuleId!
    const allowed = await hostStore.commit(
      scope,
      { scope, commandId: 'c-allow-all', command: { kind: 'allow_rule', owner: 'owner', scope: { scope: 'all' }, action: 'send_message', actionDigest, target: NO_ACCOUNT_TARGET } },
      clock,
    );
    expect(allowed.disposition.outcome).toBe('accepted');
    const claimed = await hostStore.claimCard(scope, 'all-scope-card', offer, clock);
    expect(claimed).toMatchObject({ kind: 'start', card: { id: 'all-scope-card' } });
  }, 30_000);

  it('GK4B2-017: commitHostedK8Slice enforces expected-revision CAS on updates, deletes, and absent-row inserts against intervening PostgresExtensionRowStore writes', async () => {
    const scope = `cas-pg-${randomUUID()}`;
    const scopeKey = storedKey(scope);
    const hostStore = opened!.store;
    const { rows: ext } = hostStore.rowStore();
    await hostStore.seed(scope, state => { seedCollaboration(state); });

    const runInClient = async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
      const client = await opened!.pool.connect();
      try {
        await client.query(`SET search_path TO "${hostStore.schema}", public`);
        return await fn(client);
      } finally {
        client.release();
      }
    };

    // 1. Stale update: open slice -> intervening generic row-store write bumps revision -> commitHostedK8Slice throws StoreConflictError.
    const mainId = mainThreadId('main');
    await runInClient(async client => {
      const slice = await openHostedK8Slice(client, scopeKey);
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.thread', key: mainId }]);
      const current = await ext.loadRow(tenantId(scopeKey), 'k8.thread', storedKey(mainId));
      expect(current).not.toBeNull();
      const bumped = { ...JSON.parse(current!.value), title: 'Concurrent Writer' };
      await ext.writeRows(tenantId(scopeKey), {
        rows: [{ area: 'k8.thread', key: storedKey(mainId), expected: current!.revision, body: JSON.stringify(bumped) }],
      });
      slice.state.threads[mainId]!.title = 'Stale Slice Writer';
      await expect(commitHostedK8Slice(client, scopeKey, slice)).rejects.toThrow(StoreConflictError);
      const after = await ext.loadRow(tenantId(scopeKey), 'k8.thread', storedKey(mainId));
      expect(JSON.parse(after!.value).title).toBe('Concurrent Writer');
    });

    // 2. Absent-row insert collision: open slice without new key -> intervening write inserts key -> commitHostedK8Slice throws StoreConflictError.
    await runInClient(async client => {
      const slice = await openHostedK8Slice(client, scopeKey);
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.thread_view', key: 'tv-race' }]);
      await ext.writeRows(tenantId(scopeKey), {
        rows: [{ area: 'k8.thread_view', key: storedKey('tv-race'), expected: null, body: JSON.stringify({ lastViewedSeq: 9 }) }],
      });
      (slice.state.threadViews ??= {})['tv-race'] = { lastViewedSeq: 1 };
      await expect(commitHostedK8Slice(client, scopeKey, slice)).rejects.toThrow(StoreConflictError);
    });

    // 3. Stale delete: open slice with loaded key -> intervening write bumps revision -> deleting key in slice throws StoreConflictError.
    await runInClient(async client => {
      const slice = await openHostedK8Slice(client, scopeKey);
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.thread_view', key: 'tv-race' }]);
      const current = await ext.loadRow(tenantId(scopeKey), 'k8.thread_view', storedKey('tv-race'));
      await ext.writeRows(tenantId(scopeKey), {
        rows: [{ area: 'k8.thread_view', key: storedKey('tv-race'), expected: current!.revision, body: JSON.stringify({ lastViewedSeq: 10 }) }],
      });
      delete slice.state.threadViews!['tv-race'];
      await expect(commitHostedK8Slice(client, scopeKey, slice)).rejects.toThrow(StoreConflictError);
      const stillThere = await ext.loadRow(tenantId(scopeKey), 'k8.thread_view', storedKey('tv-race'));
      expect(JSON.parse(stillThere!.value)).toEqual({ lastViewedSeq: 10 });
    });
  }, 30_000);

  it('#651 (GK4B2-016): finish() loads open-batch k8.input rows so continue_thread seals an open coalescing batch cleanly on Postgres', async () => {
    const scope = `finish-batch-pg-${randomUUID()}`;
    const hostStore = new HostedCollaborationStore(opened!.pool, opened!.store.schema, {
      host: TEST_HOST,
      coalesce: coalescePolicy({}, 64 * 1024),
    });
    const now = 4_000_000;
    const clock = () => now;
    const workThreadId = 'work-thread';

    await hostStore.seed(scope, state => {
      seedCollaboration(state);
      for (const t of Object.values(state.turns)) {
        t.status = 'succeeded';
        t.conclusion = 'succeeded';
        t.reported = true;
        t.endSeq = ++state.sequence;
        t.endedAt = now - 10_000;
      }
      for (const c of Object.values(state.cards)) {
        c.state = 'confirmed';
        c.conclusion = 'succeeded';
        c.result = { ok: true };
        c.outcome = { kind: 'done', result: { ok: true } };
      }
      for (const q of Object.values(state.questions)) {
        q.answer = 'done';
        q.answeredBy = 'owner';
        q.answeredAt = now - 10_000;
      }
      state.threads[workThreadId] = {
        id: workThreadId,
        botId: 'main',
        origin: 'owner',
        state: 'open',
        title: 'Work',
        createdAt: now - 5_000,
        lastTurnOrdinal: 0,
      };
    });
    await hostStore.bindDevice(scope, 'device');

    // 1. Submit and freeze a running Turn on executor thread `work-thread`.
    const first = await hostStore.commit(
      scope,
      { scope, commandId: 'fb-1', command: { kind: 'input', threadId: workThreadId, key: 'fb-first', request: 'Start work', sender: 'owner' } },
      clock,
    );
    if (first.disposition.outcome !== 'accepted') throw new Error('expected accepted first input');
    const firstTurnId = first.disposition.value as string;
    await hostStore.sync(scope, { ...SYNC_OPTIONS, now, history: undefined });
    const frozen = await inSchema(opened!.pool, opened!.store.schema, c => frozenIntent(c, scope, taskId(firstTurnId, 0)), true);
    if (!frozen) throw new Error(`Expected frozen intent for ${firstTurnId}`);

    // 2. Enqueue two coalescing user inputs while `firstTurnId` is running so an open InputBatch exists on `workThreadId`.
    const queued1 = await hostStore.commit(
      scope,
      { scope, commandId: 'fb-u1', command: { kind: 'input', threadId: workThreadId, key: 'fb-u1', request: 'Queued note one', sender: 'owner' } },
      () => now + 100,
    );
    const queued2 = await hostStore.commit(
      scope,
      { scope, commandId: 'fb-u2', command: { kind: 'input', threadId: workThreadId, key: 'fb-u2', request: 'Queued note two', sender: 'owner' } },
      () => now + 200,
    );
    if (queued1.disposition.outcome !== 'accepted' || queued2.disposition.outcome !== 'accepted') {
      throw new Error('expected accepted coalesced inputs');
    }
    const u1Id = hash(['user', workThreadId, 'fb-u1']);
    const u2Id = hash(['user', workThreadId, 'fb-u2']);
    const beforeFinish = (await hostStore.read(scope))!;
    expect(beforeFinish.inputBatches?.[u1Id]).toMatchObject({ state: 'open', inputIds: [u1Id, u2Id] });

    // 3. Finish `firstTurnId` with `continue_thread` — must boundary-seal the open batch (`fb-u1` + `fb-u2`) and create the continuation Turn!
    const conclusion = await hostStore.finish(
      scope,
      firstTurnId,
      {
        terminal: {
          envelope: {
            type: 'task.complete',
            task_id: frozen.input.taskId,
            payload: { document: { continue_thread: { request: 'Continue after batch seal' } } },
          },
        } as never,
        attempt: {
          taskId: frozen.input.taskId,
          deviceId: frozen.input.deviceId,
          agentRef: frozen.input.payload.agentRef,
          status: 'completed',
          claimedExecutor: { id: 'pi' },
          ownerDeviceId: frozen.input.deviceId,
        } as never,
      },
      () => now + 300,
    );
    expect(conclusion).toBe('succeeded');

    const after = (await hostStore.read(scope))!;
    expect(after.inputBatches?.[u1Id]).toMatchObject({ state: 'sealed', sealReason: 'boundary', inputIds: [u1Id, u2Id] });
    expect(after.turns[u1Id]).toMatchObject({ source: 'user', inputIds: [u1Id, u2Id] });
    expect(after.turns[u1Id]!.request).toContain('Queued note one');
    expect(after.turns[u1Id]!.request).toContain('Queued note two');
    const continuation = Object.values(after.turns).find(t => t.source === 'continuation' && t.root === firstTurnId);
    expect(continuation).toMatchObject({ threadId: workThreadId, request: 'Continue after batch seal' });
  }, 30_000);

  it('GK4B3-006 & GK4B3-013: sliced sync preserves all previously consumed reports when merging a 3rd report, and listUnknownCards uses canonical waking_rows index', async () => {
    const scope = `report-merge-pg-${randomUUID()}`;
    const hostStore = opened!.store;
    const now = 5_000_000;
    const mainId = mainThreadId('main');

    await hostStore.seed(scope, state => {
      seedCollaboration(state);
      for (const t of Object.values(state.turns)) {
        t.status = 'succeeded';
        t.conclusion = 'succeeded';
        t.reported = true;
        t.endSeq = ++state.sequence;
        t.endedAt = now - 50_000;
      }
      for (const c of Object.values(state.cards)) {
        c.state = 'confirmed';
        c.conclusion = 'succeeded';
        c.result = { ok: true };
        c.outcome = { kind: 'done', result: { ok: true } };
      }
      for (const q of Object.values(state.questions)) {
        q.answer = 'done';
        q.answeredBy = 'owner';
        q.answeredAt = now - 50_000;
      }
      const rootId = 'root-merge';
      for (const i of [1, 2, 3] as const) {
        const thId = `exec-merge-${i}`;
        state.threads[thId] = { id: thId, botId: 'main', origin: 'bot', parentThreadId: mainId, state: 'open', title: `Exec ${i}`, createdAt: now - 20_000, lastTurnOrdinal: 0 };
        const t = addTurn(state, { id: `et-${i}`, root: rootId, botId: 'main', threadId: thId, source: 'thread_open', request: `Work ${i}`, authority: 'owner' });
        t.status = 'succeeded';
        t.conclusion = 'succeeded';
        t.reported = true;
        t.endSeq = ++state.sequence;
        t.endedAt = now - 10_000 + i;
        t.outcome = { status_note: `Summary payload #${i}` };
      }
      const blocker = addTurn(state, {
        id: 't-blocker-merge',
        root: 't-blocker-merge',
        botId: 'main',
        threadId: mainId,
        source: 'user',
        request: 'busy ahead of report turn',
        authority: 'owner',
      });
      blocker.createdAt = now - 6_000;
      const reportTurn = addTurn(state, {
        id: 'tr-merge',
        root: rootId,
        botId: 'main',
        threadId: mainId,
        source: 'thread_report',
        request: 'initial',
        authority: 'owner',
      });
      reportTurn.createdAt = now - 5_000;
      // Two previously consumed reports attached to the undispatched `tr-merge` turn, plus one fresh unconsumed 3rd report!
      state.mailbox = {
        reports: {
          'rep-1': { id: 'rep-1', botId: 'main', threadId: 'exec-merge-1', status: 'ready_for_review', turnId: 'et-1', root: rootId, authority: 'owner', createdAt: now - 4_000, consumedBy: 'tr-merge' },
          'rep-2': { id: 'rep-2', botId: 'main', threadId: 'exec-merge-2', status: 'ready_for_review', turnId: 'et-2', root: rootId, authority: 'owner', createdAt: now - 3_900, consumedBy: 'tr-merge' },
          'rep-3': { id: 'rep-3', botId: 'main', threadId: 'exec-merge-3', status: 'ready_for_review', turnId: 'et-3', root: rootId, authority: 'owner', createdAt: now - 3_800 },
        },
      };
      // Also seed an unknown card for the GK4B3-013 query plan verification.
      state.cards['plan-unk'] = {
        id: 'plan-unk',
        turnId: 'et-1',
        action: { action: 'send_message', summary: 'unk', draft: { text: 'plan' } },
        state: 'confirmed',
        expiresAt: now + 86_400_000,
        decidedAt: now - 2_000,
        conclusion: 'failed',
        runEnd: 'deadline',
        outcome: { kind: 'unknown', end: 'deadline', at: now - 1_000, later: { kind: 'open' } },
      };
    });
    await hostStore.bindDevice(scope, 'device');

    // Run sliced sync (t-blocker-merge runs ahead of tr-merge so tr-merge stays undispatched while rep-3 merges into it!).
    await hostStore.sync(scope, { ...SYNC_OPTIONS, now, history: undefined });
    const after = (await hostStore.read(scope))!;
    const mergedReq = after.turns['tr-merge']!.request;
    expect(mergedReq).toContain('Summary payload #1');
    expect(mergedReq).toContain('Summary payload #2');
    expect(mergedReq).toContain('Summary payload #3');
    expect(after.mailbox!.reports['rep-3']!.consumedBy).toBe('tr-merge');

    // GK4B3-013 & GK4B4-010: verify production `listUnknownCards(10, now)` actually returns `'plan-unk'` AND
    // `EXPLAIN (ANALYZE, FORMAT JSON)` on the shared `UNKNOWN_CARDS_DUE_SQL` bound with `STORE_VERSION` executes `waking_rows` Index Scan returning >= 1 row!
    await inSchema(opened!.pool, opened!.store.schema, async client => {
      await client.query(
        `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
         SELECT $1, 'k8.turn', '"noise-' || g || '"', 1, NULL, '{}'
         FROM generate_series(1, 1000) AS g`,
        [storedKey(scope)],
      );
      await client.query('ANALYZE extension_rows');
      await client.query('ANALYZE scope');
      const planRes = await client.query<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${UNKNOWN_CARDS_DUE_SQL}`,
        [STORE_VERSION, 10, String(now)],
      );
      const rootPlan = planRes.rows[0]?.['QUERY PLAN']?.[0]?.Plan;
      const findPlanNodes = (
        node: Record<string, unknown> | undefined,
        pred: (n: Record<string, unknown>) => boolean,
      ): Record<string, unknown>[] => {
        if (!node) return [];
        const matched = pred(node) ? [node] : [];
        const children = Array.isArray(node.Plans) ? (node.Plans as Record<string, unknown>[]) : [];
        return [...matched, ...children.flatMap(child => findPlanNodes(child, pred))];
      };
      // GK4B5-007: locate the executed Index Scan / Index Only Scan node on `waking_rows` and assert positive Actual Loops & Actual Rows!
      const wakingNodes = findPlanNodes(
        rootPlan,
        n => (n['Node Type'] === 'Index Scan' || n['Node Type'] === 'Index Only Scan') && n['Index Name'] === 'waking_rows',
      );
      expect(wakingNodes.length).toBeGreaterThanOrEqual(1);
      expect(Number(wakingNodes[0]!['Actual Loops'] ?? 0)).toBeGreaterThanOrEqual(1);
      expect(Number(wakingNodes[0]!['Actual Rows'] ?? 0)).toBeGreaterThanOrEqual(1);
    }, false);
    const dueUnknowns = await hostStore.listUnknownCards(10, now);
    expect(dueUnknowns.map(u => u.cardId)).toContain('plan-unk');
  }, 30_000);

  it('GK4B3-009 & #657 P2: channel-enabled HostedCollaborationStore reads & writes EXACT same Postgres rows at 1x vs 10x with 0 full-scope scans, never false-fails out-of-window answered inbounds, and handles null card target in claimCard', async () => {
    const sendSpec = {
      action: 'send_message',
      runDeadlineMs: 60_000,
      draft: {
        type: 'object' as const,
        additionalProperties: false as const,
        required: ['text'],
        properties: { text: { type: 'string' as const, minLength: 1, maxLength: 1000 } },
      },
    };
    const offer = outcomeOffer({ confirmable: [sendSpec] });
    const identity = { owner: 'owner', self: { fake: ['own-bot'] } };
    const runChannelAtScale = async (completedInbounds: number) => {
      const schema = opened!.store.schema;
      const scope = `chan-pg-${completedInbounds}-${randomUUID()}`;
      const basePool = opened!.pool;

      interface PgStat {
        queries: number;
        rowsReturned: number;
        rowsModified: number;
        fullScopeScans: number;
      }
      const stat: PgStat = { queries: 0, rowsReturned: 0, rowsModified: 0, fullScopeScans: 0 };
      const resetStat = () => {
        stat.queries = 0;
        stat.rowsReturned = 0;
        stat.rowsModified = 0;
        stat.fullScopeScans = 0;
      };
      const wrapQuery = (orig: PoolClient['query']): PoolClient['query'] => {
        return (async (...args: unknown[]) => {
          const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string })?.text ?? '';
          if (text.includes("area LIKE 'k8.%'") || text.includes("name = 'all'")) stat.fullScopeScans += 1;
          const res = await (orig as (...a: unknown[]) => Promise<{ rows?: unknown[]; rowCount?: number | null }>)(...args);
          stat.queries += 1;
          stat.rowsReturned += res?.rows?.length ?? 0;
          if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text)) stat.rowsModified += res?.rowCount ?? 0;
          return res;
        }) as PoolClient['query'];
      };
      const instrumentedPool = {
        connect: async () => {
          const client = await basePool.connect();
          const orig = client.query.bind(client);
          client.query = wrapQuery(orig);
          return client;
        },
        query: wrapQuery(basePool.query.bind(basePool) as unknown as PoolClient['query']),
      } as unknown as Pool;

      const store = new HostedCollaborationStore(instrumentedPool, schema, {
        host: TEST_HOST,
        channel: true,
      });
      let now = 20_000_000;
      const clock = () => now;
      const mainId = mainThreadId('main');

      await store.seed(scope, state => {
        seedCollaboration(state);
        for (const t of Object.values(state.turns)) {
          t.status = 'succeeded';
          t.conclusion = 'succeeded';
          t.reported = true;
          t.endSeq = ++state.sequence;
          t.endedAt = now - 500_000;
        }
        for (const c of Object.values(state.cards)) {
          c.state = 'confirmed';
          c.conclusion = 'succeeded';
          c.result = { ok: true };
          c.outcome = { kind: 'done', result: { ok: true } };
        }
        for (const q of Object.values(state.questions)) {
          q.answer = 'done';
          q.answeredBy = 'owner';
          q.answeredAt = now - 500_000;
        }
        state.channel = { inbounds: {}, pushRoutes: {}, deliveries: {} };
        for (let i = 0; i < completedInbounds; i += 1) {
          const tid = `pg-ch-hist-t-${i}`;
          const t = addTurn(state, {
            id: tid, root: tid, botId: 'main', threadId: mainId, source: 'user', request: `Old msg ${i}`, authority: 'owner',
          });
          t.status = 'succeeded';
          t.conclusion = 'succeeded';
          t.reported = true;
          t.endSeq = ++state.sequence;
          t.endedAt = now - 200_000 + i;
          state.channel.inbounds[`pg-in-${i}`] = {
            id: `pg-in-${i}`,
            root: tid,
            conversation: { kind: 'direct', id: 'main' },
            channel: 'fake',
            sequence: ++state.sequence,
            projectedDisposition: 'answered',
            reply: { kind: 'reply', channel: 'fake', inboundId: `pg-in-${i}`, expiresAt: now - 100_000 + i },
          };
          state.channel.deliveries[`pg-del-${i}`] = {
            id: `pg-del-${i}`, taskId: `pg-task-${i}`, turnId: tid, messageId: `pg-m-${i}`, body: `Ans ${i}`,
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: `pg-in-${i}` },
            state: 'accepted', attempts: 1, platformMessageId: `pg-plat-${i}`,
          };
          // GK4B4-006: seed completed resend history (superseded unknown original + accepted manual replacement).
          state.channel.deliveries[`pg-unk-orig-${i}`] = {
            id: `pg-unk-orig-${i}`, taskId: `pg-unk-task-${i}`, turnId: tid, messageId: `pg-unk-m-${i}`, body: `Resent ${i}`,
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: `pg-in-${i}` },
            state: 'unknown', attempts: 1, code: 'timeout', supersededBy: `pg-unk-rep-${i}`,
          };
          state.channel.deliveries[`pg-unk-rep-${i}`] = {
            id: `pg-unk-rep-${i}`, taskId: `pg-unk-task-${i}`, turnId: tid, messageId: `pg-unk-m-${i}`, body: `Resent ${i}`,
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: `pg-in-${i}` },
            state: 'accepted', attempts: 1, resendOf: `pg-unk-orig-${i}`, platformMessageId: `pg-rep-plat-${i}`,
          };
          // GK4B4-007: seed valid observe-mode `k8.would_do` history so lockScope's O(1) guard is verified at 1x vs 10x!
          state.wouldDo ??= {};
          state.wouldDo[`pg-wd-${i}`] = {
            id: `pg-wd-${i}`, botId: 'main', turnId: tid, taskId: `pg-task-${i}`,
            action: 'open_thread', index: 0, at: now - 200_000 + i, detail: { title: `Observed ${i}` },
          };
          state.channel.pushRoutes[`pg-pr-${i}`] = {
            kind: 'push', id: `pg-pr-${i}`, conversation: { kind: 'direct', id: 'main' },
            channel: 'fake', target: `old-target-${i}`, optedInBy: 'owner', optedInAt: now - 300_000 + i, revokedAt: now - 250_000 + i,
          };
        }
        state.threads[mainId]!.last = {
          turnId: `pg-ch-hist-t-${completedInbounds - 1}`,
          status: 'succeeded',
          conclusion: 'succeeded',
          endSeq: state.sequence,
          endedAt: now - 200_000 + completedInbounds,
        };
      });
      await store.bindDevice(scope, 'device');

      const totalExtensionRows = Number((await basePool.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM "${schema}".extension_rows WHERE tenant_id = $1`,
        [storedKey(scope)],
      )).rows[0]!.n);

      const measure = async <T>(fn: () => Promise<T>): Promise<{ readonly value: T; readonly stat: PgStat }> => {
        resetStat();
        const value = await fn();
        return { value, stat: { ...stat } };
      };

      const liveMsg: InboundMessage = {
        channel: 'fake', platformMessageId: 'pg-live-1', conversation: { kind: 'direct', id: 'main' },
        sender: { id: 'owner', kind: 'human' }, text: 'Live hosted channel prompt',
        replyRoute: { kind: 'reply', channel: 'fake', inboundId: 'pg-live-1', token: 'pg-tok-1', expiresAt: now + 600_000 },
      };
      const receive = await measure(() => store.receive(scope, liveMsg, identity, clock));
      const liveTurnId = receive.value.id!;
      const syncFreeze = await measure(() => store.sync(scope, { ...SYNC_OPTIONS, now, limits: { ...SYNC_OPTIONS.limits, turnLimit: 4 }, history: undefined }));

      const frozen = await inSchema(basePool, schema, c => frozenIntent(c, scope, taskId(liveTurnId, 0)), true);
      expect(frozen).toBeDefined();
      const body = 'Hosted reply payload';
      const msgInput: AgentMessageInput = {
        tenant: tenantId('tenant'),
        taskId: frozen!.input.taskId,
        deviceId: frozen!.input.deviceId,
        context: frozen!.input.agentMessageContext!,
        payload: {
          agentRef: frozen!.input.payload.agentRef,
          sessionRef: 'pg-sess-1',
          contract: 'conversation-turn/v1',
          messageId: 'pg-msg-1',
          cursor: 1,
          contentType: 'text/markdown',
          body,
          contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
          byteCount: Buffer.byteLength(body),
        },
      };
      const consume = await measure(() => store.consume(scope, msgInput, clock));
      expect(consume.value).toEqual({ outcome: 'accepted' });

      const finish = await measure(() => store.finish(scope, liveTurnId, {
        attempt: { taskId: frozen!.input.taskId, deviceId: frozen!.input.deviceId, agentRef: frozen!.input.payload.agentRef, status: 'completed', claimedExecutor: { id: 'pi' }, ownerDeviceId: frozen!.input.deviceId },
        terminal: { envelope: { type: 'task.complete', task_id: frozen!.input.taskId, payload: { document: {}, executor: { id: 'pi' } } } },
      } as never, clock));
      expect(finish.value).toBe('succeeded');

      const syncAfterFinish = await measure(() => store.sync(scope, { ...SYNC_OPTIONS, now: now + 100, limits: { ...SYNC_OPTIONS.limits, turnLimit: 4 }, history: undefined }));

      const afterState = (await store.read(scope))!;
      const pendingDelivery = Object.values(afterState.channel!.deliveries).find(d => d.turnId === liveTurnId)!;
      expect(pendingDelivery.state).toBe('pending');

      const claimDel = await measure(() => store.claimDelivery(scope, pendingDelivery.id, () => now + 200, { leaseMs: 10_000, readback: false, readbackMs: 10_000 }));
      expect(claimDel.value.kind).toBe('send');
      const finishDel = await measure(() => store.finishDelivery(
        scope, pendingDelivery.id, 1,
        { result: { result: 'accepted', platformMessageId: 'pg-sent-1' } },
        () => now + 300,
        { leaseMs: 10_000, readback: false, readbackMs: 10_000 },
      ));

      // Verify out-of-window answered inbound without projectedDisposition projects `answered` (NEVER `failed`)!
      const oowId = 'oow-answered-inbound';
      await store.seed(scope, state => {
        state.channel!.inbounds[oowId] = {
          id: oowId,
          root: 'pg-ch-hist-t-0', // oldest turn, completely outside turnLimit = 4!
          conversation: { kind: 'direct', id: 'main' },
          channel: 'fake',
          sequence: ++state.sequence,
        };
      });
      await store.sync(scope, { ...SYNC_OPTIONS, now: now + 400, limits: { ...SYNC_OPTIONS.limits, turnLimit: 4 }, history: undefined });
      const outboxKeys = (await basePool.query<{ key: string }>(
        `SELECT key FROM "${schema}".outbox WHERE scope = $1 AND kind = 'projection'`,
        [storedKey(scope)],
      )).rows.map(r => JSON.parse(r.key) as string);
      expect(outboxKeys).toContain(`inbound:${oowId}:answered:pg-ch-hist-t-0`);
      expect(outboxKeys).not.toContain(`inbound:${oowId}:failed:pg-ch-hist-t-0`);

      // #657 P2: claimCard on a rule-confirmed card with persisted `target: null` fails closed as contract_changed without throwing TypeError!
      await store.seed(scope, state => {
        state.cards['null-target-card'] = {
          id: 'null-target-card',
          turnId: liveTurnId,
          action: { action: 'send_message', summary: 'bad target', draft: { text: 'x' } },
          actionDigest: confirmableActionDigest(sendSpec),
          target: null as never,
          state: 'confirmed',
          confirmedBy: 'rule',
          decidedAt: now,
          expiresAt: now + 86_400_000,
        };
      });
      const nullClaim = await store.claimCard(scope, 'null-target-card', offer, () => now + 500);
      expect(nullClaim).toEqual({ kind: 'none', changed: true });
      expect((await store.read(scope))!.cards['null-target-card']!.outcome).toMatchObject({ kind: 'not_run', reason: 'contract_changed' });

      // GK4B4-007: verify `lockScope`'s `REFUSE_OLD_WOULD_DO_LOCK_SQL` plan inspects ZERO valid `k8.would_do` rows!
      if (completedInbounds >= 250) {
        await inSchema(basePool, schema, async client => {
          await client.query('ANALYZE extension_rows');
          await client.query('ANALYZE extension_places');
          const planRes = await client.query<{ 'QUERY PLAN': Array<{ Plan: Record<string, unknown> }> }>(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${REFUSE_OLD_WOULD_DO_LOCK_SQL}`,
            [storedKey(scope)],
          );
          const planJson = JSON.stringify(planRes.rows[0]?.['QUERY PLAN'] ?? []);
          expect(planJson).not.toContain('"Node Type":"Seq Scan"');
          expect(planJson).not.toContain('"Rows Removed by Filter":250');
          const sumFiltered = (node: Record<string, unknown>): number => {
            const own = Number(node['Rows Removed by Filter'] ?? 0);
            const children = Array.isArray(node.Plans) ? (node.Plans as Record<string, unknown>[]) : [];
            return own + children.reduce((acc, child) => acc + sumFiltered(child), 0);
          };
          expect(sumFiltered(planRes.rows[0]!['QUERY PLAN']![0]!.Plan)).toBeLessThanOrEqual(1);
        }, false);
      }

      return {
        totalExtensionRows,
        stats: {
          receive: receive.stat,
          syncFreeze: syncFreeze.stat,
          consume: consume.stat,
          finish: finish.stat,
          syncAfterFinish: syncAfterFinish.stat,
          claimDel: claimDel.stat,
          finishDel: finishDel.stat,
        },
      };
    };

    const at1x = await runChannelAtScale(25);
    const at10x = await runChannelAtScale(250);
    expect(at10x.totalExtensionRows).toBeGreaterThan(at1x.totalExtensionRows * 5);
    expect(at10x.stats).toEqual(at1x.stats);
    for (const [name, stat] of Object.entries(at10x.stats)) {
      expect(stat.rowsReturned, `${name} must measure real Postgres row reads`).toBeGreaterThan(0);
      expect(stat.fullScopeScans, `${name} must execute ZERO full-scope scans`).toBe(0);
    }
  }, 60_000);

  it('GK4B4-003 (hosted): audit-only pre-stop outcome withholds staged IM delivery with 0 delivery outbox rows', async () => {
    const schema = opened!.store.schema;
    const scope = `hosted-prestop-${randomUUID()}`;
    const store = new HostedCollaborationStore(opened!.pool, schema, {
      host: TEST_HOST,
      channel: true,
    });
    const identity = { owner: 'owner', self: { fake: ['own-bot'] } };
    let now = 25_000_000;
    const clock = () => now;

    await store.seed(scope, state => {
      seedCollaboration(state);
      for (const t of Object.values(state.turns)) {
        t.status = 'succeeded'; t.conclusion = 'succeeded'; t.reported = true; t.endSeq = ++state.sequence; t.endedAt = now - 10_000;
      }
      for (const c of Object.values(state.cards)) {
        c.state = 'confirmed'; c.conclusion = 'succeeded'; c.result = { ok: true }; c.outcome = { kind: 'done', result: { ok: true } };
      }
      for (const q of Object.values(state.questions)) {
        q.answer = 'done'; q.answeredBy = 'owner'; q.answeredAt = now - 10_000;
      }
    });
    await store.bindDevice(scope, 'device');

    const msg: InboundMessage = {
      channel: 'fake', platformMessageId: 'hosted-prestop-1', conversation: { kind: 'direct', id: 'main' },
      sender: { id: 'owner', kind: 'human' }, text: 'Pre-stop hosted turn',
      replyRoute: { kind: 'reply', channel: 'fake', inboundId: 'hosted-prestop-1', token: 'tok-h1', expiresAt: now + 600_000 },
    };
    const admitted = await store.receive(scope, msg, identity, clock);
    await store.sync(scope, { ...SYNC_OPTIONS, now, history: undefined });
    const frozen = await inSchema(opened!.pool, schema, c => frozenIntent(c, scope, taskId(admitted.id!, 0)), true);
    expect(frozen).toBeDefined();

    const body = 'Staged pre-stop hosted reply';
    expect(await store.consume(scope, {
      tenant: tenantId('tenant'),
      taskId: frozen!.input.taskId,
      deviceId: frozen!.input.deviceId,
      context: frozen!.input.agentMessageContext!,
      payload: {
        agentRef: frozen!.input.payload.agentRef,
        sessionRef: 'pg-sess-prestop',
        contract: 'conversation-turn/v1',
        messageId: 'pg-msg-prestop',
        cursor: 1,
        contentType: 'text/markdown',
        body,
        contentHash: `sha256:${createHash('sha256').update(body).digest('hex')}`,
        byteCount: Buffer.byteLength(body),
      },
    }, clock)).toEqual({ outcome: 'accepted' });

    // Advance Bot stop generation through suspend/resume before finish().
    now += 100;
    await store.seed(scope, state => {
      state.team.bots.main!.stoppedAt = now;
      state.team.bots.main!.stopEpoch = 1;
    });

    const conclusion = await store.finish(scope, admitted.id!, {
      attempt: { taskId: frozen!.input.taskId, deviceId: frozen!.input.deviceId, agentRef: frozen!.input.payload.agentRef, status: 'completed', claimedExecutor: { id: 'pi' }, ownerDeviceId: frozen!.input.deviceId },
      terminal: { envelope: { type: 'task.complete', task_id: frozen!.input.taskId, payload: { document: {}, executor: { id: 'pi' } } } },
    } as never, clock);
    expect(conclusion).toBe('succeeded');

    const after = (await store.read(scope))!;
    expect(after.audit).toContain(`Outcome audit only: ${frozen!.input.taskId}`);
    expect(after.audit).toContain(`Delivery outcome_not_applied: ${frozen!.input.taskId} pg-msg-prestop`);
    const stagedRows = Object.values(after.channel?.deliveries ?? {}).filter(d => d.taskId === frozen!.input.taskId);
    expect(stagedRows).toHaveLength(1);
    expect(stagedRows[0]).toMatchObject({ state: 'rejected', code: 'outcome_not_applied' });

    const deliveryOutbox = await opened!.pool.query(
      `SELECT key FROM "${schema}".outbox WHERE scope = $1 AND kind = 'delivery'`,
      [storedKey(scope)],
    );
    expect(deliveryOutbox.rows).toEqual([]);
  }, 30_000);

  it('GK4B5-001 (hosted): per-inbound by_inbound index preserves unexpired reply token for pending retry behind 10,005 unrelated unknown deliveries', async () => {
    const schema = opened!.store.schema;
    const scope = `hosted-token-backlog-${randomUUID()}`;
    const store = new HostedCollaborationStore(opened!.pool, schema, {
      host: TEST_HOST,
      channel: true,
    });
    const now = 26_000_000;
    const mainId = mainThreadId('main');

    await store.seed(scope, state => {
      seedCollaboration(state);
      for (const t of Object.values(state.turns)) {
        t.status = 'succeeded'; t.conclusion = 'succeeded'; t.reported = true; t.endSeq = ++state.sequence; t.endedAt = now - 10_000;
      }
      for (const c of Object.values(state.cards)) {
        c.state = 'confirmed'; c.conclusion = 'succeeded'; c.result = { ok: true }; c.outcome = { kind: 'done', result: { ok: true } };
      }
      for (const q of Object.values(state.questions)) {
        q.answer = 'done'; q.answeredBy = 'owner'; q.answeredAt = now - 10_000;
      }
      const rootTurn = addTurn(state, { id: 't-h-retry', root: 't-h-retry', botId: 'main', threadId: mainId, source: 'user', request: 'hi', authority: 'owner' });
      rootTurn.status = 'succeeded';
      rootTurn.conclusion = 'succeeded';
      rootTurn.reported = true;
      rootTurn.endSeq = ++state.sequence;
      rootTurn.endedAt = now - 5_000;
      state.channel = {
        inbounds: {
          'in-h-retry': {
            id: 'in-h-retry', root: 't-h-retry', conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            sequence: ++state.sequence, projectedDisposition: 'answered',
            reply: { kind: 'reply', channel: 'fake', inboundId: 'in-h-retry', token: 'tok-h-retry', expiresAt: now + 60_000 },
          },
        },
        pushRoutes: {},
        deliveries: {
          'del-h-retry': {
            id: 'del-h-retry', taskId: 'task-h-retry', turnId: 't-h-retry', messageId: 'm-h-retry', body: 'Hosted retry',
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: 'in-h-retry' },
            state: 'pending', attempts: 1, nextAttemptAt: now + 500,
          },
        },
      };
    });
    await store.bindDevice(scope, 'device');

    // Insert 10,005 unrelated unsuperseded unknown deliveries directly into Postgres extension_rows / extension_places.
    await inSchema(opened!.pool, schema, async client => {
      const sk = storedKey(scope);
      await client.query(
        `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
         SELECT $1, 'k8.delivery', '"a-unk-' || lpad(g::text, 5, '0') || '"', 1, NULL,
           json_build_object(
             'id', 'a-unk-' || lpad(g::text, 5, '0'),
             'taskId', 't-bg', 'turnId', 'turn-bg', 'messageId', 'm-bg', 'body', 'bg',
             'conversation', json_build_object('kind', 'direct', 'id', 'main'),
             'channel', 'fake',
             'route', json_build_object('kind', 'reply', 'inboundId', 'in-other'),
             'state', 'unknown', 'attempts', 1, 'code', 'timeout'
           )::text
         FROM generate_series(1, 10005) AS g`,
        [sk],
      );
      await client.query(
        `INSERT INTO extension_places (tenant_id, area, name, grp, at, key)
         SELECT $1, 'k8.delivery', idx, CASE WHEN idx = 'by_inbound' THEN 'in-other' ELSE '' END, 0, '"a-unk-' || lpad(g::text, 5, '0') || '"'
         FROM generate_series(1, 10005) AS g
         CROSS JOIN (VALUES ('open'), ('unknown'), ('by_inbound')) AS v(idx)`,
        [sk],
      );
      await client.query(
        `INSERT INTO outbox (scope, key, ordinal, kind, next_at)
         VALUES ($1, $2, 1, 'delivery', $3)`,
        [sk, storedKey('del-h-retry'), now + 500],
      );
    }, false);
    await store.sync(scope, { ...SYNC_OPTIONS, now, history: undefined });
    const afterSync = (await store.read(scope))!;
    expect(afterSync.channel!.inbounds['in-h-retry']!.reply?.token).toBe('tok-h-retry');

    // At due time, claimDelivery succeeds using the intact reply token!
    const claimed = await store.claimDelivery(scope, 'del-h-retry', () => now + 500, { leaseMs: 10_000, readback: false, readbackMs: 10_000 });
    expect(claimed).toMatchObject({ kind: 'send', route: { kind: 'reply', token: 'tok-h-retry' } });
  }, 30_000);

  it('GK4B6-001 (hosted): sync loads by_inbound for open_disposition inbounds beyond the 10,000 has_reply page so unexpired tokens survive', async () => {
    const schema = opened!.store.schema;
    const scope = `hosted-open-disp-token-${randomUUID()}`;
    const store = new HostedCollaborationStore(opened!.pool, schema, {
      host: TEST_HOST,
      channel: true,
    });
    const now = 27_000_000;
    const mainId = mainThreadId('main');

    await store.seed(scope, state => {
      seedCollaboration(state);
      for (const t of Object.values(state.turns)) {
        t.status = 'succeeded'; t.conclusion = 'succeeded'; t.reported = true; t.endSeq = ++state.sequence; t.endedAt = now - 10_000;
      }
      for (const c of Object.values(state.cards)) {
        c.state = 'confirmed'; c.conclusion = 'succeeded'; c.result = { ok: true }; c.outcome = { kind: 'done', result: { ok: true } };
      }
      for (const q of Object.values(state.questions)) {
        q.answer = 'done'; q.answeredBy = 'owner'; q.answeredAt = now - 10_000;
      }
      const rootTurn = addTurn(state, { id: 't-h-open-disp', root: 't-h-open-disp', botId: 'main', threadId: mainId, source: 'user', request: 'hi', authority: 'owner' });
      rootTurn.status = 'succeeded';
      rootTurn.conclusion = 'succeeded';
      rootTurn.reported = true;
      rootTurn.endSeq = ++state.sequence;
      rootTurn.endedAt = now - 5_000;
      state.threads['pad-th'] = { id: 'pad-th', botId: 'main', origin: 'bot', state: 'open', title: 'Pad', createdAt: now, lastTurnOrdinal: 0 };
      const padTurn = addTurn(state, { id: 't-h-pad', root: 't-h-pad', botId: 'main', threadId: 'pad-th', source: 'thread_open', request: 'pad', authority: 'owner' });
      padTurn.status = 'succeeded';
      padTurn.conclusion = 'succeeded';
      padTurn.reported = true;
      padTurn.endSeq = ++state.sequence;
      padTurn.endedAt = now - 5_000;
      state.mailbox = {
        reports: {
          'rep-h-pad': {
            id: 'rep-h-pad', botId: 'main', threadId: 'pad-th', status: 'ready_for_review',
            turnId: 't-h-pad', root: 't-h-pad', authority: 'owner', createdAt: now + 60_000,
          },
        },
      };
      state.channel = {
        inbounds: {
          'in-h-open-disp': {
            id: 'in-h-open-disp', root: 't-h-open-disp', conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            sequence: ++state.sequence,
            // Omit projectedDisposition so it enters via `open_disposition` while falling past the 10,000 `has_reply` page!
            reply: { kind: 'reply', channel: 'fake', inboundId: 'in-h-open-disp', token: 'tok-h-open-disp', expiresAt: now + 600_000 },
          },
        },
        pushRoutes: {},
        deliveries: {
          'del-h-open-disp': {
            id: 'del-h-open-disp', taskId: 'task-h-open-disp', turnId: 't-h-open-disp', messageId: 'm-h-open-disp', body: 'Hosted open disp retry',
            conversation: { kind: 'direct', id: 'main' }, channel: 'fake',
            route: { kind: 'reply', inboundId: 'in-h-open-disp' },
            state: 'pending', attempts: 1, nextAttemptAt: now + 500,
          },
        },
      };
    });
    await store.bindDevice(scope, 'device');

    // Insert 10,000 earlier-expiring `has_reply` inbounds so `in-h-open-disp` falls outside the 10,000-row `has_reply` page.
    await inSchema(opened!.pool, schema, async client => {
      const sk = storedKey(scope);
      await client.query(
        `INSERT INTO extension_rows (tenant_id, area, key, revision, wake, body)
         SELECT $1, 'k8.inbound', '"in-h-pad-' || lpad(g::text, 5, '0') || '"', 1, NULL,
           json_build_object(
             'id', 'in-h-pad-' || lpad(g::text, 5, '0'),
             'root', 't-h-pad',
             'conversation', json_build_object('kind', 'direct', 'id', 'main'),
             'channel', 'fake',
             'sequence', 100 + g,
             'projectedDisposition', 'answered',
             'reply', json_build_object('kind', 'reply', 'channel', 'fake', 'inboundId', 'in-h-pad-' || lpad(g::text, 5, '0'), 'token', 'tok-h-pad-' || g, 'expiresAt', $2 + 10000 + g)
           )::text
         FROM generate_series(1, 10000) AS g`,
        [sk, now],
      );
      await client.query(
        `INSERT INTO extension_places (tenant_id, area, name, grp, at, key)
         SELECT $1, 'k8.inbound', 'has_reply', '', $2 + 10000 + g, '"in-h-pad-' || lpad(g::text, 5, '0') || '"'
         FROM generate_series(1, 10000) AS g`,
        [sk, now],
      );
      await client.query(
        `INSERT INTO outbox (scope, key, ordinal, kind, next_at)
         VALUES ($1, $2, 1, 'delivery', $3)`,
        [sk, storedKey('del-h-open-disp'), now + 500],
      );
    }, false);

    await store.sync(scope, { ...SYNC_OPTIONS, now, history: undefined });
    const afterSync = (await store.read(scope))!;
    expect(afterSync.channel!.inbounds['in-h-open-disp']!.reply?.token).toBe('tok-h-open-disp');

    const claimed = await store.claimDelivery(scope, 'del-h-open-disp', () => now + 500, { leaseMs: 10_000, readback: false, readbackMs: 10_000 });
    expect(claimed).toMatchObject({ kind: 'send', route: { kind: 'reply', token: 'tok-h-open-disp' } });
  }, 30_000);

  it('GK4B8-001 (hosted): claimCard refuses an alternate-scope rule after the original approving rule is revoked', async () => {
    const schema = opened!.store.schema;
    const scope = `hosted-rule-scope-${randomUUID()}`;
    const sendSpec = {
      action: 'send_message',
      runDeadlineMs: 60_000,
      draft: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: { text: { type: 'string', maxLength: 200 } },
      },
    } as const;
    const offer = outcomeOffer({ confirmable: [sendSpec] });
    const digest = confirmableActionDigest(sendSpec);
    const store = new HostedCollaborationStore(opened!.pool, schema, { host: TEST_HOST });
    const now = 35_000_000;
    const mainId = mainThreadId('main');
    const botRuleId = standingRuleKey('owner', { scope: 'bot', botId: 'main' }, sendSpec.action, digest, NO_ACCOUNT_TARGET);
    const allRuleId = standingRuleKey('owner', { scope: 'all' }, sendSpec.action, digest, NO_ACCOUNT_TARGET);

    await store.seed(scope, state => {
      seedCollaboration(state);
      const t = addTurn(state, { id: 't-h-rule-scope', root: 't-h-rule-scope', botId: 'main', threadId: mainId, source: 'user', request: 'go', authority: 'owner' });
      state.standingRules = {
        [botRuleId]: {
          id: botRuleId, owner: 'owner', scope: { scope: 'bot', botId: 'main' },
          action: sendSpec.action, actionDigest: digest, target: NO_ACCOUNT_TARGET,
          createdAt: now - 1000, changedAt: now - 500, revokedAt: now - 500,
        },
        [allRuleId]: {
          id: allRuleId, owner: 'owner', scope: { scope: 'all' },
          action: sendSpec.action, actionDigest: digest, target: NO_ACCOUNT_TARGET,
          createdAt: now - 600, changedAt: now - 600,
        },
      };
      state.cards['c-h-revoked-bot-rule'] = {
        id: 'c-h-revoked-bot-rule', turnId: t.id,
        action: { action: sendSpec.action, summary: 'send', draft: { text: 'hi' } },
        actionDigest: digest, target: NO_ACCOUNT_TARGET,
        state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: botRuleId,
        decidedAt: now - 800, expiresAt: now + 86_400_000,
      };
    });

    const claimed = await store.claimCard(scope, 'c-h-revoked-bot-rule', offer, () => now);
    expect(claimed).toEqual({ kind: 'none', changed: true });
    const after = (await store.read(scope))!;
    expect(after.cards['c-h-revoked-bot-rule']!.outcome).toMatchObject({ kind: 'not_run', reason: 'rule_revoked' });
  }, 30_000);
});
