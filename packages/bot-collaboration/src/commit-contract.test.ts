import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, describe } from 'vitest';
import { canonical, hash, HostLedger, project, type Json, type LedgerState } from '@byok-sdk/server/execution-core';
import { stateOf, type CollaborationState } from './model';
import { admitUserInput, projectInputBatches, sealDueBatches } from './coalesce';
import { coalescePolicy, type CoalescePolicy } from './rules/coalesce';
import { CommitConflict, commitInLedger, retainInLedger, syncTurnInLedger, type CommitRequest } from './commit';
import { retainRoots, type RetentionStore } from './retention';
import { retentionVectors, type RetentionSubject } from './retention-vectors.test-support';
import type { CommandRecord } from './rules/commit';
import { DatabaseSync } from 'node:sqlite';
import { commitCommand, expireCards, refuseRetired, reportCardDecisions, RetiredIdentityError, type AdmittedIds, type Command,
  type CommandPorts } from './rules/commands';
import { cardVectors, coalesceVectors, commitVectors, seedCollaboration, SYNC_OPTIONS,
  syncVectors, VECTOR_NOW, type CardSubject, type CoalesceSubject, type CommitSubject, type SeedTeam,
  type SyncIntentRecord, type SyncSubject } from './commit-vectors.test-support';
import { syncTurn } from './rules/sync';
import type { Conclusion } from './rules/turn';
import { template } from './k4-fixtures.test-support';
import { writeSnapshotBot } from './team';
import { botOutcomePorts } from './adapter-steps';
import { mainThreadId } from './rules/threads';

/** The intent fact fields that the memory store keeps. */
const pick = (row: { conclusion?: Conclusion; cancelReason?: 'cancelled' }) =>
  ({ ...(row.conclusion ? { conclusion: row.conclusion } : {}), ...(row.cancelReason ? { cancelReason: row.cancelReason } : {}) });
/** The memory outbox has the K4 projection identity rule, for commit and sync alike. */
const publishTo = (outbox: Record<string, Json>) => (id: string, value: Json) => {
  if (outbox[id] !== undefined && canonical(outbox[id]) !== canonical(value)) throw new Error('Projection identity conflict');
  outbox[id] = value;
};

const roots: string[] = [], ledgers: HostLedger[] = [];
// Windows cannot delete an open SQLite file, so each ledger closes first.
afterAll(() => {
  for (const ledger of ledgers) ledger.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function ports(state: CollaborationState, publish: CommandPorts['publish'], command?: Command): CommandPorts {
  return { now: () => VECTOR_NOW, publish, admitInput: fields => admitUserInput(state, fields, undefined, VECTOR_NOW),
    teamBot: row => writeSnapshotBot(state, row, { default: template('device', 'main') }, VECTOR_NOW),
    ...(command?.kind === 'outcome' ? { outcome: { committed: { intent: () => undefined },
      ...botOutcomePorts({ taskId: command.taskId, manage: () => {}, providerAvailable: (_b, key) => key === 'default',
        routines: { create: () => {}, update: () => {}, lifecycle: () => {}, list: () => [] } }) } } : {}) };
}
/** Rows that retention moved, and permanent tombstones, kept in memory like the K4 row port. */
interface MemoryArchive { rows: Record<string, { value: Json; expiresAt?: number }>; retired: string[] }
function memoryStore(archive: MemoryArchive): RetentionStore & { get(namespace: string, id: string): Json | undefined } {
  const key = (namespace: string, id: string) => JSON.stringify([namespace, id]);
  return {
    get: (namespace, id) => structuredClone(archive.rows[key(namespace, id)]?.value),
    put: (namespace, id, value, expiresAt) => { archive.rows[key(namespace, id)] = { value: structuredClone(value), ...(expiresAt === undefined ? {} : { expiresAt }) }; },
    expire: (namespace, now) => {
      const expired = Object.keys(archive.rows).filter(id => JSON.parse(id)[0] === namespace && (archive.rows[id]!.expiresAt ?? Infinity) <= now);
      for (const id of expired) delete archive.rows[id];
      return expired.length;
    },
    retire: (namespace, id) => { if (!archive.retired.includes(key(namespace, id))) archive.retired.push(key(namespace, id)); },
    isRetired: (namespace, id) => archive.retired.includes(key(namespace, id)),
  };
}
/** The pure rules on a plain object. A commit or a sync works on a copy and keeps it only when it returns. */
function memorySubject(team?: SeedTeam): RetentionSubject & SyncSubject {
  let stored = { state: stateOf({}), outbox: {} as Record<string, Json>, archive: { rows: {}, retired: [] } as MemoryArchive,
    intents: {} as Record<string, SyncIntentRecord & { cancelReason?: 'cancelled'; conclusion?: Conclusion }> };
  seedCollaboration(stored.state, team);
  const facts = { hasIntent: () => false, occurrenceOpen: () => false };
  return {
    scope: 'memory',
    commit(request) {
      const next = structuredClone(stored), rows = memoryStore(next.archive);
      let admitted: AdmittedIds | undefined;
      const result = commitCommand(next.state, request, { scope: 'memory', recordCallbacks: true,
        archived: id => rows.get('commands', id) as CommandRecord | undefined, admitted: ids => { admitted = ids; } }, ports(next.state, publishTo(next.outbox), request.command));
      refuseRetired(admitted, rows.isRetired);
      stored = next;
      return result;
    },
    retain(input, limits) {
      const next = structuredClone(stored), result = retainRoots(next.state, input, limits, facts, memoryStore(next.archive));
      stored = next;
      return result;
    },
    change(edit) { const next = structuredClone(stored); edit(next.state); stored = next; },
    sync() {
      const next = structuredClone(stored), rows = memoryStore(next.archive);
      for (const turn of Object.values(next.state.turns)) {
        const step = syncTurn(next.state, turn, { intent: id => next.intents[id] && { taskId: id, ...pick(next.intents[id]!) }, executionStarted: () => false,
          retired: id => rows.isRetired('turn', id) ? 'turn_retired' : undefined }, SYNC_OPTIONS, publishTo(next.outbox));
        if (step?.kind === 'freeze') next.intents[turn.id] = step.input;
        else if (step?.kind === 'cancel') next.intents[turn.id]!.cancelReason = 'cancelled';
        else if (step?.kind === 'routine') throw new Error('The memory subject has no routines');
      }
      stored = next;
    },
    intent: id => { const row = stored.intents[id]; return row && { key: row.key, source: row.source, waitUntil: row.waitUntil, execution: structuredClone(row.execution) }; },
    concludeIntent(id, conclusion) { const next = structuredClone(stored); next.intents[id]!.conclusion = conclusion; stored = next; },
    projection: id => stored.outbox[id] === undefined ? [] : [structuredClone(stored.outbox[id]!)],
    stored: () => JSON.stringify(stored),
    archived: (namespace, id) => memoryStore(stored.archive).get(namespace, id),
    state: () => structuredClone(stored.state),
  };
}
/** Every row of every table for the tenant, and the file's format rows, through a separate read handle. */
function tables(file: string, tenant: string): string {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const dump: Record<string, unknown> = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>) {
      const rows = name === 'host_store_format' ? db.prepare(`SELECT * FROM ${name}`).all() : db.prepare(`SELECT * FROM ${name} WHERE tenant=?`).all(tenant);
      dump[name] = rows.map(row => JSON.stringify(row)).sort();
    }
    return JSON.stringify(dump);
  } finally { db.close(); }
}
/** The K8 L store: a real SQLite HostLedger. */
function ledgerSubject(team?: SeedTeam): RetentionSubject & SyncSubject & { ledger: HostLedger } {
  const root = mkdtempSync(join(tmpdir(), 'k8-commit-'));
  roots.push(root);
  const file = join(root, 'host.sqlite'), ledger = new HostLedger(file, 'product:commit');
  ledgers.push(ledger);
  ledger.transaction(s => { seedCollaboration(stateOf(s.application), team); });
  return {
    scope: ledger.tenant, ledger,
    commit: request => commitInLedger(ledger, request, (s: LedgerState) => ports(stateOf(s.application), (id, value) => project(s, id, value), request.command)),
    retain: (input, limits) => retainInLedger(ledger, input, limits),
    change: edit => { ledger.transaction(s => { edit(stateOf(s.application)); }); },
    // The Host sync loop runs the same function for each Turn.
    sync: () => { ledger.transaction((s, rows) => { for (const turn of Object.values(stateOf(s.application).turns)) syncTurnInLedger(ledger, s, rows, turn, SYNC_OPTIONS); }); },
    concludeIntent: (id, conclusion) => { ledger.transaction(s => { Object.assign(s.intents[hash(id)]!, { phase: 'settled', conclusion }); }); },
    projection: id => Object.values(ledger.snapshot().outbox).flatMap(row => row.kind === 'projection' && row.id === id ? [row.value] : []),
    intent: id => {
      const row = ledger.snapshot().intents[hash(id)];
      return row && { key: row.key, source: row.source as SyncIntentRecord['source'], waitUntil: row.waitUntil, execution: row.execution };
    },
    stored: () => tables(file, ledger.tenant),
    archived: (namespace, id) => ledger.transaction((_state, rows) => rows.get(namespace, id)),
    state: () => stateOf(ledger.snapshot().application),
  };
}
/** The L card subject: the ledger subject, whose sync runs the card steps around the Turn steps in L's sync order. */
function cardSubject(): CardSubject {
  const base = ledgerSubject(), ledger = base.ledger;
  return { ...base, sync: now => {
    ledger.transaction((s, rows) => {
      const state = stateOf(s.application);
      expireCards(state, now);
      for (const turn of Object.values(state.turns)) syncTurnInLedger(ledger, s, rows, turn, { ...SYNC_OPTIONS, now });
      reportCardDecisions(state, (id, value) => project(s, id, value));
    });
  } };
}
commitVectors({ describe, it, expect }, 'pure rules in memory', memorySubject);
commitVectors({ describe, it, expect }, 'L HostLedger', ledgerSubject);
retentionVectors({ describe, it, expect }, 'pure rules in memory', memorySubject);
retentionVectors({ describe, it, expect }, 'L HostLedger', ledgerSubject);
syncVectors({ describe, it, expect }, 'pure rules in memory', () => memorySubject());
syncVectors({ describe, it, expect }, 'L HostLedger', () => ledgerSubject());

it('L: a projection identity conflict in a decision leaves the ledger unchanged', () => {
  const subject = ledgerSubject(), question = hash(['task-1', 'ask_user']);
  subject.ledger.transaction(s => { project(s, `question:${question}`, { other: true }); });
  const before = subject.stored();
  expect(() => subject.commit({ scope: subject.scope, commandId: 'task-1', command: { kind: 'outcome', turnId: 't1', taskId: 'task-1',
    document: { ask_user: { question: 'Proceed?', answerKind: 'text' } } } })).toThrow('Projection identity conflict');
  expect(subject.stored()).toBe(before);
  expect(stateOf(subject.ledger.snapshot().application).revision).toBeUndefined();
});

it('L: records owner commands only; K4 deduplicates the callbacks', () => {
  const subject = ledgerSubject();
  subject.commit({ scope: subject.scope, commandId: 'i1', command: { kind: 'input', threadId: mainThreadId('main'), key: 'k1', request: 'Hello', sender: 'owner' } });
  subject.commit({ scope: subject.scope, commandId: 'task-1', command: { kind: 'outcome', turnId: 't1', taskId: 'task-1', document: {} } });
  const state = stateOf(subject.ledger.snapshot().application);
  expect(state.revision).toBe(2);
  expect(Object.keys(state.commands ?? {})).toEqual(['i1']);
});

it('L: keeps a record for a refused message only; K4 deduplicates an accepted one by its receipt', () => {
  const subject = ledgerSubject();
  const message = (turnId: string, taskId: string, body: string): CommitRequest<Command> => ({ scope: subject.scope, commandId: `${taskId}:m1`,
    command: { kind: 'message', turnId, message: { taskId, payload: { body, messageId: 'm1', contentHash: `sha256:${body}`, contentType: 'text/markdown' } } } });
  const refused = subject.commit(message('absent', 'task-9', 'a'));
  expect(refused).toEqual({ revision: 1, disposition: { outcome: 'refused', reasonCode: 'binding_mismatch' }, outbox: [] });
  // A transport retry replays the refusal and does not move the revision.
  expect(subject.commit(message('absent', 'task-9', 'a'))).toEqual(refused);
  expect(() => subject.commit(message('absent', 'task-9', 'b'))).toThrow(new CommitConflict('identity_conflict', 'message_conflict'));
  expect(subject.commit(message('t1', 'task-1', 'a'))).toEqual({ revision: 2, disposition: { outcome: 'accepted' }, outbox: [] });
  const state = stateOf(subject.ledger.snapshot().application);
  expect(state.revision).toBe(2);
  expect(Object.keys(state.commands ?? {})).toEqual(['task-9:m1']);
});

it('treats a Turn id and an input id as one identity space at admission', () => {
  const retired = (namespace: string) => (ns: string, id: string) => ns === namespace && id === 'x';
  expect(() => refuseRetired({ turn: [], input: ['x'] }, retired('turn'))).toThrow(RetiredIdentityError);
  expect(() => refuseRetired({ turn: ['x'], input: [] }, retired('input'))).toThrow(RetiredIdentityError);
});

it('records the root of the input itself when the input also seals an earlier due batch', () => {
  const state = stateOf({});
  seedCollaboration(state);
  const policy = coalescePolicy({ windowMs: 1000 }, 64_000);
  let now = 0;
  const run = (commandId: string, key: string) => commitCommand(state, { scope: 's', commandId,
    command: { kind: 'input', threadId: mainThreadId('main'), key, request: key, sender: 'owner' } }, { scope: 's', recordCallbacks: true, archived: () => undefined, admitted: () => {} },
  { ...ports(state, () => {}), now: () => now, admitInput: fields => admitUserInput(state, fields, policy, now) });
  const first = run('c1', 'k1');
  now = 5000;
  // c2 seals k1's due batch, which adds k1's Turn, and opens its own batch.
  const second = run('c2', 'k2');
  const own = (result: typeof first) => (result.disposition as { value: string }).value;
  expect(own(first)).not.toBe(own(second));
  expect(state.turns[own(first)]).toBeDefined();
  expect(state.commands?.c1?.root).toBe(own(first));
  expect(state.commands?.c2?.root).toBe(own(second));
  // #2254: an answer seals k2's open batch ahead of its own Turn, and its record still takes the answer Turn's root.
  state.questions.q = { id: 'q', turnId: own(first), value: { kind: 'ask_user', question: 'Go?', answerKind: 'text' } as never };
  commitCommand(state, { scope: 's', commandId: 'c3', command: { kind: 'answer', questionId: 'q', answer: 'yes' } },
    { scope: 's', recordCallbacks: true, archived: () => undefined, admitted: () => {} }, ports(state, () => {}));
  expect([!!state.turns[own(second)], state.commands?.c3?.root]).toEqual([true, hash(['answer', 'q'])]);
});

/**
 * The L ledger with L's coalescing (K8 host.ts `commitOwner` and `sync`): the owner commands admit inputs with the policy, and
 * a sync seals the due batches first, runs the Turn steps, and projects the batches last.
 */
function coalesceSubject(policy?: CoalescePolicy): CoalesceSubject {
  const base = ledgerSubject(), ledger = base.ledger;
  return {
    ...base,
    commit: request => commitInLedger(ledger, request, (s: LedgerState) => {
      const state = stateOf(s.application);
      return { ...ports(state, (id, value) => project(s, id, value)), admitInput: fields => admitUserInput(state, fields, policy, VECTOR_NOW) };
    }),
    sync: now => {
      ledger.transaction((s, rows) => {
        const state = stateOf(s.application);
        sealDueBatches(state, policy, now);
        for (const turn of Object.values(state.turns)) syncTurnInLedger(ledger, s, rows, turn, { ...SYNC_OPTIONS, now });
        projectInputBatches(state, (id, value) => project(s, id, value));
      });
    },
  };
}
coalesceVectors({ describe, it, expect }, 'L HostLedger', coalesceSubject);
cardVectors({ describe, it, expect }, 'L HostLedger', cardSubject);
