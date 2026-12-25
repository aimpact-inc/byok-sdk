import { createHash, createHmac } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { WATCH_PUSH_MAX_CLOCK_SKEW_SEC_DEFAULT, WATCH_PUSH_REPLAY_WINDOW_SEC_DEFAULT } from '../contract.js';
import { WATCH_HUB_BINDING, WATCH_SECRETS, WATCH_VARS } from '../env';
import type { DurableObjectNamespace, DurableObjectState, HubSocket, SqlCursor, SqlRow, SqlValue } from './cf-types';
import type { WatchHubInstance } from './hub';
import type { WatchPushChannel } from './push';
import type { WatchSourceBinding } from './source';
import { createWatchRuntime } from './worker';

/**
 * A Node stand-in for the workerd Durable Object state: `storage.sql.exec`
 * over `node:sqlite`, a settable alarm and recorded hibernation sockets. It
 * models what the hub relies on, nothing more: `rowsWritten` is SQLite's
 * change count of the statement.
 */
export interface FakeState extends DurableObjectState {
  readonly db: DatabaseSync;
  alarm: number | null;
  readonly sockets: FakeSocket[];
  autoResponse?: unknown;
}
export interface FakeSocket extends HubSocket {
  readonly sent: string[];
  closed?: { readonly code?: number; readonly reason?: string };
}

export function fakeState(): FakeState {
  const db = new DatabaseSync(':memory:');
  const sockets: FakeSocket[] = [];
  const state: FakeState = {
    db,
    alarm: null,
    sockets,
    storage: {
      sql: {
        exec<Row extends SqlRow = SqlRow>(query: string, ...bindings: SqlValue[]): SqlCursor<Row> {
          const statement = db.prepare(query);
          const params = bindings as SQLInputValue[];
          const rows = statement.columns().length > 0 ? statement.all(...params) as unknown as Row[] : [];
          const rowsWritten = statement.columns().length > 0 ? 0 : Number(statement.run(...params).changes);
          return { toArray: () => [...rows], rowsWritten, [Symbol.iterator]: () => rows[Symbol.iterator]() };
        },
      },
      transactionSync<T>(fn: () => T): T {
        db.exec('BEGIN');
        try {
          const result = fn();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      getAlarm: async () => state.alarm,
      setAlarm: async (at: number) => { state.alarm = at; },
      deleteAlarm: async () => { state.alarm = null; },
    },
    acceptWebSocket(socket) { sockets.push(socket as FakeSocket); },
    getWebSockets: () => sockets.filter(socket => socket.closed === undefined),
    setWebSocketAutoResponse(pair) { state.autoResponse = pair; },
  };
  return state;
}

export function fakeSocket(): FakeSocket {
  const sent: string[] = [];
  const socket: FakeSocket = {
    sent,
    send: message => { sent.push(message); },
    close: (code?: number, reason?: string) => { socket.closed = { code, reason }; },
  };
  return socket;
}

export const INBOX_KEY = 'inbox-key-0123456789abcdef0123456789abcdef';
export const ADMIN_KEY = 'admin-key-0123456789abcdef0123456789abcdef';
export const BINDING_ID = 'bind0001';
export const TEMPLATE_DIGEST = 'a'.repeat(64);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Epoch ms of a Hong Kong wall-clock time (UTC+8, no DST). */
export function hkt(date: string, time: string): number {
  return Date.parse(`${date}T${time}:00+08:00`);
}

const HK_CALENDAR = {
  days: ['mon', 'tue', 'wed', 'thu', 'fri'],
  sessions: [{ from: '09:30', to: '12:00' }, { from: '13:00', to: '16:00' }],
  holidays: { through: 2026, dates: ['2026-12-25'] },
} as const;

/** An HK-like quote source: 1 minute cadence, sessions with a lunch break, a holiday table through 2026. */
export const QUOTE: Extract<WatchSourceBinding, { pull: object }>['descriptor'] = {
  id: 'hk-quote', label: 'HK quote', unit: 'HKD',
  params: { symbol: { type: 'string', maxLength: 8 } },
  tz: 'Asia/Hong_Kong', channel: { mode: 'do_alarm_pull', cadence: '1m', calendar: HK_CALENDAR }, secrets: [],
};
/** A daily source on the same calendar, released at 18:00. */
export const CLOSE: Extract<WatchSourceBinding, { pull: object }>['descriptor'] = {
  id: 'hk-close', label: 'HK close', unit: 'HKD',
  params: { symbol: { type: 'string', maxLength: 8 } },
  tz: 'Asia/Hong_Kong', channel: { mode: 'do_alarm_pull', cadence: 'daily', release: '18:00', calendar: HK_CALENDAR }, secrets: [],
};
/** A 24/7 source with no holidays. */
export const TICKER: Extract<WatchSourceBinding, { pull: object }>['descriptor'] = {
  id: 'ticker', label: 'Ticker', unit: 'USD',
  params: { pair: { type: 'string', maxLength: 16 } },
  tz: 'UTC', channel: { mode: 'do_alarm_pull', cadence: '1m',
    calendar: { days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], sessions: [{ from: '00:00', to: '24:00' }] } },
  secrets: [],
};

export const PUSH_SECRET = 'fixture-webhook-key';
export const PUSH_PATH = '/v1/push/ticker';
export const PUSH_URL = `https://byok-watch-${BINDING_ID}.example.workers.dev${PUSH_PATH}`;
export const PUSH_DESCRIPTOR: Extract<WatchSourceBinding, { push: WatchPushChannel }>['descriptor'] = {
  ...TICKER, secrets: ['ALERT_KEY'],
  channel: {
    mode: 'signed_vendor_push', vendor: 'ticker-alerts',
    auth: { scheme: 'hmac-sha256', currentSecret: 'ALERT_KEY' }, eventIdStrategy: 'vendor_event_id',
    replayWindowSec: WATCH_PUSH_REPLAY_WINDOW_SEC_DEFAULT, maxClockSkewSec: WATCH_PUSH_MAX_CLOCK_SKEW_SEC_DEFAULT,
  },
};

export const TEST_PUSH_CHANNEL: WatchPushChannel = {
  readSignature(headers) {
    const timestamp = headers.get('x-time');
    const signature = headers.get('x-signature');
    if (!timestamp || !/^\d+$/.test(timestamp) || !signature || !/^(?:[0-9a-f]{2})+$/.test(signature)) return;
    return {
      timestamp: Number(timestamp), keyId: headers.get('x-key-id') ?? undefined,
      signature: Uint8Array.from(Buffer.from(signature, 'hex')),
      signingInput: body => Buffer.concat([Buffer.from(`${timestamp}.`), body]),
    };
  },
  recipient(document) { return (document as { recipient?: string }).recipient; },
  extract(document) {
    const { params, value, asOf, eventId } = document as Record<string, unknown>;
    return { params, value, asOf, vendorEventId: eventId };
  },
};

export function pushOptions(body: string, timestamp: number, key = PUSH_SECRET) {
  const signed = createHmac('sha256', key).update(`${timestamp}.${body}`).digest('hex');
  return { body, key: null, headers: { 'x-time': String(timestamp), 'x-signature': signed } };
}
/** A keyed source: the data secret goes in a header. */
export const KEYED: Extract<WatchSourceBinding, { pull: object }>['descriptor'] = { ...TICKER, id: 'keyed', secrets: ['QUOTE_API_KEY'] };

export interface HarnessRequest { readonly key?: string | null; readonly body?: unknown; readonly headers?: Record<string, string> }

/**
 * The Worker plus one fake hub per Durable Object name, a settable clock and a
 * scripted source network. `prices` maps a URL path to a number or a function
 * of the call count; `respond` overrides the whole response.
 */
export function harness(sources: readonly WatchSourceBinding[], start: number, envOverride: Record<string, unknown> = {}) {
  let now = start;
  const calls: Array<{ url: string; headers: Headers }> = [];
  let respond: (url: URL, call: number) => Response | Promise<Response> = () => Response.json({ price: 100 });
  const { worker, WatchHub } = createWatchRuntime(sources, {
    now: () => now,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push({ url: url.toString(), headers: new Headers(init?.headers) });
      return respond(url, calls.length);
    },
  });
  const states = new Map<string, FakeState>();
  const hubs = new Map<string, WatchHubInstance>();
  const gets: string[] = [];
  const namespace: DurableObjectNamespace = {
    idFromName: name => name,
    get: id => {
      const name = id as string;
      gets.push(name);
      return { fetch: request => hub(name).fetch(request) };
    },
  };
  const env: Record<string, unknown> = {
    [WATCH_VARS.bindingId]: BINDING_ID,
    [WATCH_VARS.generation]: '1',
    [WATCH_VARS.templateDigest]: TEMPLATE_DIGEST,
    [WATCH_SECRETS.inboxKeyHash]: sha256(INBOX_KEY),
    [WATCH_SECRETS.adminKeyHash]: sha256(ADMIN_KEY),
    [WATCH_HUB_BINDING]: namespace,
    ...envOverride,
  };
  const hubName = `${BINDING_ID}:1`;
  function hub(name = hubName): WatchHubInstance {
    let instance = hubs.get(name);
    if (!instance) {
      const state = fakeState();
      states.set(name, state);
      instance = new WatchHub(state, env);
      hubs.set(name, instance);
    }
    return instance;
  }
  /** The storage of the hub with `name`, generation 1's by default. */
  function state(name = hubName): FakeState {
    hub(name);
    return states.get(name)!;
  }

  async function request(method: string, path: string, options: HarnessRequest = {}): Promise<Response> {
    const headers = new Headers(options.headers);
    if (options.key !== null) headers.set('authorization', `Bearer ${options.key ?? INBOX_KEY}`);
    const body = options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    return worker.fetch(new Request(`https://byok-watch-${BINDING_ID}.example.workers.dev${path}`, { method, headers, body }), env);
  }
  async function call<T = any>(method: string, path: string, options: HarnessRequest = {}): Promise<{ status: number; body: T }> {
    const response = await request(method, path, options);
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as T };
  }

  return {
    env,
    calls,
    gets,
    hub,
    state,
    request,
    call,
    get now() { return now; },
    set now(value: number) { now = value; },
    respondWith(fn: typeof respond) { respond = fn; },
    put: (id: string, body: unknown) => call('PUT', `/v1/watches/${id}`, { key: ADMIN_KEY, body }),
    remove: (id: string) => call('DELETE', `/v1/watches/${id}`, { key: ADMIN_KEY }),
    seal: (generation: number) => call('POST', '/v1/generation/seal', { key: ADMIN_KEY, body: { generation } }),
    resume: (generation: number) => call('POST', '/v1/generation/resume', { key: ADMIN_KEY, body: { generation } }),
    status: () => call('GET', '/v1/status'),
    inbox: (after = 0) => call('GET', `/v1/inbox?after=${after}`),
    ack: (through: number) => call('POST', '/v1/inbox/ack', { body: { through } }),
    /** Fires the pending alarm of the hub with `name` as workerd would: the clock moves to it (never back), then `alarm()` runs. */
    async fire(name = hubName): Promise<void> {
      const at = state(name).alarm;
      if (at === null) throw new Error('no alarm is set');
      now = Math.max(now, at);
      state(name).alarm = null;
      await hub(name).alarm();
    },
    /** A fingerprint of all Hub rows. */
    dump(): string {
      const db = state().db;
      return JSON.stringify(['watches', 'inbox', 'meta', 'push_dedupe'].map(t => db.prepare(`SELECT * FROM ${t}`).all()));
    },
  };
}
