import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, describe } from 'vitest';
import { type LedgerState, project } from '@byok-sdk/host';
import { MIN_TOMBSTONE_RETENTION_MS } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { canonical, hash } from '@byok-sdk/kernel';
import { stateOf } from './model';
import { admitUserInput } from './coalesce';
import { claimCardRuns, commitInLedger, retainInLedger, syncTurnInLedger, writeLedger } from './commit';
import { outcomeOffer } from './schema';
import { intentRows } from './intents';
import { cardRunning, CONNECTOR_OUTCOME_UNKNOWN, expireCardRuns, expireCards, settleCardCall, settleCardRun, type CommandPorts } from './rules/commands';
import { SwitchExportedError } from './migration';
import { cardCallVectors, seedCollaboration, SYNC_OPTIONS, VECTOR_NOW, type CardCallSubject, type SyncIntentRecord } from './commit-vectors.test-support';

// ADR-058 D4: the shared card run vectors on the L ledger, with L's card step (K8 host.ts `flushCards` and `startCard`).
const roots: string[] = [], ledgers: HostLedger[] = [];
afterAll(() => {
  for (const ledger of ledgers) ledger.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/**
 * A real SQLite HostLedger with L's card sync order (K8 host.ts `sync`: `expireCards` and `expireCardRuns`, the Turn steps,
 * then `reportCardDecisions`) and L's card step: `claimCardRuns` with the runs this Host started as `live`, then each start,
 * whose throw fails its card. `restart` forgets those runs, as a new Host process does.
 */
function cardCallSubject(): CardCallSubject & { ledger: HostLedger; restart(): void } {
  const root = mkdtempSync(join(tmpdir(), 'k8-card-call-'));
  roots.push(root);
  const ledger = new HostLedger(join(root, 'host.sqlite'), 'product:card-call');
  ledgers.push(ledger);
  ledger.transaction(s => { seedCollaboration(stateOf(s.application)); });
  const offer = outcomeOffer({}), live = new Set<string>();
  const ports = (s: LedgerState): CommandPorts => {
    const state = stateOf(s.application);
    return { now: () => VECTOR_NOW, publish: (id, value) => project(s, id, value), admitInput: fields => admitUserInput(state, fields, undefined, VECTOR_NOW),
      intents: intentRows(s),
      outcome: { manage: () => {}, createRoutine: () => 'routine', updateRoutine: () => {}, cancelRoutine: () => {} } };
  };
  return {
    scope: ledger.tenant,
    commit: request => commitInLedger(ledger, request, ports),
    stored: () => canonical(ledger.snapshot() as never),
    state: () => stateOf(ledger.snapshot().application),
    change: edit => { ledger.transaction(s => { edit(stateOf(s.application)); }); },
    sync: now => {
      ledger.transaction((s, rows) => {
        const state = stateOf(s.application);
        const emit = (id: string, value: Parameters<typeof project>[2]) => project(s, id, value);
        expireCards(state, now, emit);
        expireCardRuns(state, now, emit);
        for (const turn of Object.values(state.turns)) syncTurnInLedger(ledger, s, rows, turn, { ...SYNC_OPTIONS, now });
      });
    },
    intent: id => {
      const row = ledger.snapshot().intents[hash(id)];
      return row && { key: row.key, source: row.source as SyncIntentRecord['source'], waitUntil: row.waitUntil, execution: row.execution };
    },
    concludeIntent: (id, conclusion) => { ledger.transaction(s => { Object.assign(s.intents[hash(id)]!, { phase: 'settled', conclusion }); }); },
    projection: id => Object.values(ledger.snapshot().outbox).flatMap(row => row.kind === 'projection' && row.id === id ? [row.value] : []),
    startCards: async (start, now) => {
      for (const card of claimCardRuns(ledger, offer, now, id => live.has(id))) {
        live.add(card.id);
        try { await start(card); } catch (error) {
          writeLedger(ledger, s => {
            const state = stateOf(s.application), row = state.cards[card.id]!;
            if (cardRunning(row)) settleCardCall(row, { error }, state, (id, value) => project(s, id, value));
          });
        }
      }
    },
    settleCard: async (cardId, outcome, now) => writeLedger(ledger, s => {
      const state = stateOf(s.application);
      return settleCardRun(state.cards[cardId], outcome, now, state, (id, value) => project(s, id, value));
    }),
    ledger,
    restart: () => live.clear(),
  };
}

cardCallVectors({ describe, it, expect }, 'L HostLedger', cardCallSubject);

/** #958: `t1` concluded and reported, and card `c1` confirmed and due for its call. */
async function confirmed() {
  const subject = cardCallSubject();
  subject.change(state => {
    Object.assign(state.turns.t1!, { status: 'succeeded', conclusion: 'succeeded', reported: true });
    state.cards.c1!.expiresAt = VECTOR_NOW + 60_000;
  });
  await subject.commit({ scope: subject.scope, commandId: 'decide', command: { kind: 'decide', cardId: 'c1', decision: 'confirmed' } });
  await subject.sync(VECTOR_NOW);
  return subject;
}

it('ADR-058 D4: claims the run in the ledger before the start runs', async () => {
  const subject = await confirmed();
  const seen: unknown[] = [];
  await subject.startCards(() => { seen.push(stateOf(subject.ledger.snapshot().application).cards.c1!.run); }, VECTOR_NOW);
  expect(seen).toEqual([{ deadlineAt: VECTOR_NOW + 30_000 }]);
});

it('ADR-058 D4: a Host that finds a run it did not start (a restart) ends it with the unknown outcome and never starts it again', async () => {
  const subject = await confirmed();
  const starts: string[] = [];
  await subject.startCards(card => { starts.push(card.id); }, VECTOR_NOW);
  subject.restart();
  await subject.startCards(card => { starts.push(card.id); }, VECTOR_NOW + 1);
  expect(starts).toEqual(['c1']);
  expect((await subject.state()).cards.c1).toMatchObject({ error: CONNECTOR_OUTCOME_UNKNOWN, conclusion: 'failed', runEnd: 'restart' });
  expect(await subject.settleCard('c1', { result: { sent: true } }, VECTOR_NOW + 2)).toMatchObject({ outcome: 'refused', reasonCode: 'card_not_running' });
  await subject.sync(VECTOR_NOW + 2);
  expect((await subject.state()).turns[hash(['action_result', 'c1'])]).toMatchObject({ source: 'action_result',
    request: JSON.stringify({ cardId: 'c1', state: 'confirmed', conclusion: 'failed', error: CONNECTOR_OUTCOME_UNKNOWN, runEnd: 'restart' }) });
});

it('ADR-058 D4: fails a card whose branch the offer no longer has, with no start', async () => {
  const subject = await confirmed();
  const starts: string[] = [];
  const offer = outcomeOffer({ confirmable: [{ action: 'place_order', draft: { type: 'object', additionalProperties: false, properties: {} }, runDeadlineMs: 60_000 }] });
  expect(claimCardRuns(subject.ledger, offer, VECTOR_NOW, () => false)).toEqual([]);
  expect(starts).toEqual([]);
  expect((await subject.state()).cards.c1).toMatchObject({ error: 'The Host no longer offers send_message', conclusion: 'failed' });
  expect((await subject.state()).cards.c1).not.toHaveProperty('run');
});

it('#975: a ledger with an uncommitted switch import refuses the card claim before the start runs, a command, a sync step and retention', async () => {
  const subject = await confirmed();
  subject.change(state => { state.switchImport = { digest: 'd', devices: ['d1'] }; });
  const before = subject.stored(), refusal = 'The domain holds the switch import d; commit it or discard it first';
  let calls = 0;
  await expect(subject.startCards(() => { calls++; }, VECTOR_NOW)).rejects.toThrow(refusal);
  expect(calls).toBe(0);
  expect(() => subject.commit({ scope: subject.scope, commandId: 'cancel', command: { kind: 'cancel_turn', turnId: 't1' } })).toThrow(refusal);
  expect(() => subject.sync(VECTOR_NOW)).toThrow(refusal);
  expect(() => retainInLedger(subject.ledger, { acknowledgedRoots: [], now: VECTOR_NOW, retentionMs: MIN_TOMBSTONE_RETENTION_MS },
    { contextTurnLimit: 1, handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 } })).toThrow(refusal);
  expect(subject.stored()).toBe(before);
});

it('#975: an exported ledger refuses the card claim before the start runs, a command, a sync step and retention', async () => {
  const subject = await confirmed();
  subject.change(state => { state.switchExport = { digest: 'd', exportedAt: VECTOR_NOW, devices: [{ deviceId: 'd1', frozenRevision: 1 }] }; });
  const before = subject.stored();
  let calls = 0;
  await expect(subject.startCards(() => { calls++; }, VECTOR_NOW)).rejects.toBeInstanceOf(SwitchExportedError);
  expect(calls).toBe(0);
  expect(() => subject.commit({ scope: subject.scope, commandId: 'cancel', command: { kind: 'cancel_turn', turnId: 't1' } }))
    .toThrow(SwitchExportedError);
  expect(() => subject.sync(VECTOR_NOW)).toThrow(SwitchExportedError);
  expect(() => retainInLedger(subject.ledger, { acknowledgedRoots: [], now: VECTOR_NOW, retentionMs: MIN_TOMBSTONE_RETENTION_MS },
    { contextTurnLimit: 1, handoff: { recentBytes: 200, earlyBytes: 0, totalBytes: 1024 } })).toThrow(SwitchExportedError);
  expect(subject.stored()).toBe(before);
});

