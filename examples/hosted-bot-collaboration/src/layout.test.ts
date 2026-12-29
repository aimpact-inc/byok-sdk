import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  type CollaborationState,
  botCollaborationRowCodec,
  stateOf,
} from '@byok-sdk/bot-collaboration';
import { mainThreadId, type CommandRecord } from '@byok-sdk/bot-collaboration/rules';
import { seedCollaboration } from '@byok-sdk/bot-collaboration/testing';
import { DDL } from './ddl';
import { encodeCollaborationRows, idOf, storedKey } from './layout';

/** A state with each mapped map and list, optional fields in a late order, and ids that JavaScript orders itself. */
function rich(): CollaborationState {
  const state = stateOf({});
  seedCollaboration(state, 'external');
  state.revision = 4;
  for (const id of ['b', '10', '2', '__proto__', '\ud800']) {
    Object.defineProperty(state.turns, id, { value: { ...state.turns.t1!, id }, enumerable: true, writable: true, configurable: true });
  }
  state.team.notes.push({ id: 'n2', text: 'second' }, { id: 'n1', text: 'first' });
  state.audit.push('one', 'two');
  state.rejected.push({ botId: 'main', threadId: mainThreadId('main'), taskId: 'x', action: 'a', reason: 'r' });
  state.channel = { inbounds: {}, pushRoutes: {}, deliveries: {} };
  state.commands = {
    i1: { evidence: 'sha256:x', result: { revision: 1, disposition: { outcome: 'accepted' }, outbox: [] } },
    i2: { evidence: 'sha256:y', result: { revision: 2, disposition: { outcome: 'accepted' }, outbox: [] }, root: 'turn:t1' } as CommandRecord,
  };
  state.inputs = {};
  state.threads.exec1 = {
    id: 'exec1', botId: 'main', title: 'Research', origin: 'owner', state: 'open', provider: 'default', reason: 'Fast',
    session: { provider: 'default', runtimeId: 'pi', profileRevision: '1', sessionRef: 'sess-1' }, createdAt: 100, lastTurnOrdinal: 0,
  };
  state.budgets.t1 = {
    thread: 1, threadMessage: 2, spentDurationMs: 450, spentTokens: 1200,
    policy: { maxTokens: 5000 },
    threadContinuations: { exec1: 1 }, active: { 'task-active': { startedAt: 200 } },
  };
  state.mailbox = {
    reports: {
      rep1: {
        id: 'rep1', botId: 'main', threadId: 'exec1', status: 'ready_for_review',
        reason: { kind: 'reply', turnId: 't1', seq: 1 }, turnId: 't1', root: 't1', authority: 'owner', createdAt: 300,
      },
    },
  };
  state.threadCleanups = {
    cl1: {
      id: 'cl1', botId: 'main', threadId: 'exec1', closedAt: 400,
      session: { provider: 'default', runtimeId: 'pi', profileRevision: '1', sessionRef: 'sess-1' },
      waitingTurnIds: [], status: 'ready', readyAt: 400,
    },
  };
  state.providers = {
    configuration: { coordinator: 'default', overlays: { default: { priority: 1, note: 'Primary' } }, bots: { main: { coordinator: 'default' } } },
    usage: { u1: { kind: 'available', readAt: 500, rateLimited: false, windows: [{ usedRatio: 0.25 }] } },
    exhausted: { e1: { deviceId: 'device', provider: 'default', account: null, until: 900, turnId: 't1', scope: 'model' } },
  };
  return state;
}

describe('H row codec layout (#3524 Step 4b)', () => {
  it('rebuilds the same state bytes from its extension_rows entries and command rows', () => {
    const roundTrip = (state: CollaborationState) => {
      const encoded = encodeCollaborationRows(state);
      const decoded = stateOf(botCollaborationRowCodec.read(encoded.areas));
      for (const [key, { evidence, result, root }] of encoded.commands) {
        Object.defineProperty(decoded.commands!, idOf(key), {
          value: { evidence, result: JSON.parse(result), ...(root === undefined ? {} : { root }) },
          enumerable: true, writable: true, configurable: true,
        });
      }
      return decoded;
    };
    const state = rich();
    expect(JSON.stringify(roundTrip(state))).toBe(JSON.stringify(state));
    expect(JSON.stringify(roundTrip(stateOf({})))).toBe(JSON.stringify(stateOf({})));
  });

  it('keeps no entity, list element or record in the frame metadata row', () => {
    const encoded = encodeCollaborationRows(rich());
    const meta = new Map((encoded.areas.get('k8.meta') ?? []).map(e => [e.key, e.body]));
    const frame = JSON.parse(meta.get('frame')!);
    expect(frame.turns).toEqual({});
    expect(frame.team.notes).toEqual([]);
    expect(frame.commands).toEqual({});
    expect(frame.mailbox).toEqual({ reports: {} });
    expect(frame.threadCleanups).toEqual({});
    expect(frame.providers).toEqual({});
    expect(frame.revision).toBe(4);
    expect(frame.team.external).toEqual({ revision: 1 });
    expect((encoded.areas.get('k8.turn') ?? []).map(e => storedKey(e.key))).toEqual(['"2"', '"10"', '"t1"', '"b"', '"__proto__"', '"\\ud800"']);
    expect((encoded.areas.get('k8.report') ?? []).map(e => storedKey(e.key))).toEqual(['"rep1"']);
    expect((encoded.areas.get('k8.thread_cleanup') ?? []).map(e => storedKey(e.key))).toEqual(['"cl1"']);
    expect(meta.get('providers')).toBeDefined();
    expect(encoded.commands.get('"i1"')).not.toHaveProperty('root');
    expect(encoded.commands.get('"i2"')!.root).toBe('turn:t1');
  });

  it.each([['a root that is not a string', { root: 1 }], ['a field that has no column', { owner: 'x' }]])(
    'refuses a command record with %s', (_case, extra) => {
      const state = rich();
      Object.assign(state.commands!.i1!, extra);
      expect(() => encodeCollaborationRows(state)).toThrow('Invalid command record');
    });

  it('refuses a state field that has no row layout once it grows', () => {
    const state = rich() as CollaborationState & { history?: string[] };
    state.history = Array.from({ length: 1000 }, (_, index) => `entry ${index}`);
    expect(() => encodeCollaborationRows(state)).toThrow('K8 collaboration frame is too large');
  });

  it('GK4B-017 & GK4B2-020: hosted Step 4 table, index, trigger, and wake-function DDL stays in exact parity with deploy/sql/0001_schema.sql', () => {
    const canonicalPath = fileURLToPath(new URL('../../../deploy/sql/0001_schema.sql', import.meta.url));
    const canonicalSql = readFileSync(canonicalPath, 'utf8');
    const step4Start = canonicalSql.indexOf('CREATE TABLE runs');
    expect(step4Start).toBeGreaterThan(0);

    const normalizeSql = (sql: string): string[] =>
      sql
        .replace(/--[^\n]*/g, '')
        .split(';')
        .map(stmt =>
          stmt
            .replace(/\bIF NOT EXISTS\b/gi, '')
            .replace(/\s+/g, ' ')
            .replace(/\(\s+/g, '(')
            .replace(/\s+\)/g, ')')
            .replace(/WHERE\s*\(([^()]+)\)/gi, 'WHERE $1')
            .trim(),
        )
        .filter(Boolean);

    // The Host of this example writes its messages into its own mailbox table.
    const ofRuns = /^CREATE (?:TABLE|INDEX) (?:mailbox|streams|messages_\w+) /;
    const canonicalStep4 = normalizeSql(canonicalSql.slice(step4Start)).filter(stmt => !ofRuns.test(stmt));
    expect(canonicalStep4.some(s => s.startsWith('CREATE TRIGGER task_events_wake'))).toBe(true);

    const step4Names = new Set([
      'runs', 'queued_runs', 'waking_runs', 'ended_runs',
      'requests',
      'queues', 'held_queues',
      'extension_rows', 'waking_rows', 'task_events_wake',
      'extension_places', 'places_of_rows',
      'actions', 'waking_actions',
    ]);
    const hostedStep4 = normalizeSql(DDL).filter(stmt => {
      const m = /^CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER)\s+(\w+)/i.exec(stmt);
      return m !== null && step4Names.has(m[1]!);
    });

    expect(hostedStep4).toEqual(canonicalStep4);

    // Also verify canonical `extension_row_approval_wake()` function body parity.
    const extractFn = (sql: string): string => {
      const m = /CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+extension_row_approval_wake\(\)[\s\S]*?\$\$;/i.exec(sql);
      if (!m) throw new Error('Missing extension_row_approval_wake function');
      return m[0].replace(/\bOR\s+REPLACE\s+/i, '').replace(/\s+/g, ' ').trim();
    };
    expect(extractFn(DDL)).toEqual(extractFn(canonicalSql));
  });
});
