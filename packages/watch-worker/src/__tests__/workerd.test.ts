/**
 * The Worker template running in workerd through Miniflare (ADR-059 D5, D6):
 * the bundled fixture template, a SQLite `WatchHub`, the custody vars and
 * secrets, and the source host served from Node through `outboundService`.
 */
import { createHash, createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, Response as MfResponse, convertV4MiniflareOptions } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseWatchDryRunResult, parseWatchInboxAckResult, parseWatchInboxPage, parseWatchStatus } from '../contract.js';
import { WATCH_HUB_BINDING, WATCH_HUB_CLASS, WATCH_SECRETS, WATCH_VARS, watchHubName } from '../env';

/** The workerd binary Miniflare runs; null only when the platform package is not installed. */
function workerd(): { binPath: string; compatibilityDate: string } | null {
  try {
    const fromMiniflare = createRequire(createRequire(import.meta.url).resolve('miniflare'));
    const pkg = fromMiniflare('workerd') as { default: string; compatibilityDate: string };
    return existsSync(pkg.default) ? { binPath: pkg.default, compatibilityDate: pkg.compatibilityDate } : null;
  } catch {
    return null;
  }
}
const runtime = workerd();

const INBOX_KEY = 'inbox-key-workerd-0123456789abcdef0123456789';
const ADMIN_KEY = 'admin-key-workerd-0123456789abcdef0123456789';
const ALERT_KEY = 'fixture-workerd-webhook-key';
const BINDING_ID = 'bindwrk1';
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const CONFIG = {
  title: 'BTC below 100', source: { id: 'ticker', params: { pair: 'BTC/USD' } },
  condition: { op: 'lt', value: 100 }, every: '1m', window: 'source', sustain: 1, cooldown: '15m',
};

// The only skip: no workerd binary for this platform. Every other failure fails the test.
describe.skipIf(runtime === null)('watch Worker in workerd (skipped only when the workerd binary is not installed)', () => {
  let mf: Miniflare;
  const sourceCalls: Array<{ url: string; key: string | null }> = [];
  const asOf = Math.floor(Date.now() / 1000) - 30;

  beforeAll(async () => {
    const bundle = await build({
      entryPoints: [fileURLToPath(new URL('./fixtures/template.ts', import.meta.url))],
      bundle: true, write: false, format: 'esm', platform: 'neutral', target: 'es2022',
      mainFields: ['module', 'main'], conditions: ['import'],
    });
    mf = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      script: bundle.outputFiles[0]!.text,
      compatibilityDate: runtime!.compatibilityDate,
      durableObjects: { [WATCH_HUB_BINDING]: { className: WATCH_HUB_CLASS, useSQLite: true } },
      bindings: {
        [WATCH_VARS.bindingId]: BINDING_ID,
        [WATCH_VARS.generation]: '1',
        [WATCH_VARS.templateDigest]: 'b'.repeat(64),
        [WATCH_SECRETS.inboxKeyHash]: sha256(INBOX_KEY),
        [WATCH_SECRETS.adminKeyHash]: sha256(ADMIN_KEY),
        TICKER_API_KEY: 'data-secret',
        ALERT_KEY,
      },
      outboundService: request => {
        sourceCalls.push({ url: request.url, key: request.headers.get('x-api-key') });
        return MfResponse.json({ data: { price: 99, t: asOf } });
      },
    }));
    await mf.ready;
  }, 60_000);

  afterAll(async () => { await mf?.dispose(); });

  const call = (method: string, path: string, key: string, body?: unknown) =>
    mf.dispatchFetch(`https://byok-watch-${BINDING_ID}.example.workers.dev${path}`, {
      method, headers: { authorization: `Bearer ${key}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('serves the admin write, dry run, alarm check, doorbell, inbox, ack and status', async () => {
    expect((await call('PUT', '/v1/watches/w1', INBOX_KEY, { version: 1, config: CONFIG, state: 'active' })).status).toBe(401);
    const put = await call('PUT', '/v1/watches/w1', ADMIN_KEY, { version: 1, config: CONFIG, state: 'active' });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ watchId: 'w1', version: 1, state: 'active', health: 'ok' });
    expect((await call('GET', '/v1/inbox', ADMIN_KEY)).status).toBe(401);

    const dry = parseWatchDryRunResult(await (await call('POST', '/v1/dry-run', INBOX_KEY, { config: CONFIG })).json());
    expect(dry).toMatchObject({ ok: true, value: 99, asOf: asOf * 1000, satisfied: true });
    expect(sourceCalls).toEqual([{ url: 'https://ticker.example/v1/BTC%2FUSD', key: 'data-secret' }]);

    const bell = await mf.dispatchFetch(`https://byok-watch-${BINDING_ID}.example.workers.dev/v1/doorbell`, {
      headers: { authorization: `Bearer ${INBOX_KEY}`, upgrade: 'websocket' },
    });
    expect(bell.status).toBe(101);
    const socket = bell.webSocket!;
    const rings: string[] = [];
    socket.addEventListener('message', event => { rings.push(String(event.data)); });
    socket.accept();

    // Miniflare types the namespace from @cloudflare/workers-types, which this package does not install.
    const namespace = await mf.getDurableObjectNamespace(WATCH_HUB_BINDING) as unknown as {
      idFromName(name: string): unknown; get(id: unknown): { fetch(url: string): Promise<{ status: number }> };
    };
    const hub = namespace.get(namespace.idFromName(watchHubName(BINDING_ID, 1)));
    expect((await hub.fetch('https://hub/__test/due')).status).toBe(204);

    let page = parseWatchInboxPage(await (await call('GET', '/v1/inbox?after=0', INBOX_KEY)).json(), 0);
    for (const deadline = Date.now() + 15_000; page.hits.length === 0 && Date.now() < deadline;) {
      await new Promise(resolve => setTimeout(resolve, 100));
      page = parseWatchInboxPage(await (await call('GET', '/v1/inbox?after=0', INBOX_KEY)).json(), 0);
    }
    expect(page).toMatchObject({ bindingId: BINDING_ID, generation: 1, latestSeq: 1 });
    expect(page.hits).toEqual([expect.objectContaining({ seq: 1, watchId: 'w1', version: 1, value: 99, previous: null, asOf: asOf * 1000 })]);
    for (const deadline = Date.now() + 5_000; rings.length === 0 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50));
    expect(rings).toEqual(['{"latestSeq":1}']);
    expect(sourceCalls).toHaveLength(2);

    const ack = parseWatchInboxAckResult(await (await call('POST', '/v1/inbox/ack', INBOX_KEY, { through: 1 })).json());
    expect(ack).toEqual({ through: 1, pending: 0 });

    const status = parseWatchStatus(await (await call('GET', '/v1/status', INBOX_KEY)).json());
    expect(status).toMatchObject({ templateDigest: 'b'.repeat(64), bindingId: BINDING_ID, generation: 1 });
    expect(status.usage.checks).toBe(1);
    expect(status.usage.alarms).toBe(1);
    expect(status.watches).toEqual([expect.objectContaining({ watchId: 'w1', health: 'ok', lastValue: 99, lastAsOf: asOf * 1000, pendingHits: 0 })]);
    expect(status.watches[0]!.nextCheckAt).toBeGreaterThan(Date.now() - 1000);
    socket.close();
  }, 60_000);

  it('verifies a vendor push and atomically adds one inbox hit across a replay', async () => {
    await call('DELETE', '/v1/watches/w1', ADMIN_KEY);
    const before = parseWatchStatus(await (await call('GET', '/v1/status', INBOX_KEY)).json());
    const page = parseWatchInboxPage(await (await call('GET', '/v1/inbox?after=0', INBOX_KEY)).json(), 0);
    const config = {
      title: CONFIG.title, source: { ...CONFIG.source, id: 'ticker-alerts' },
      condition: CONFIG.condition, sustain: CONFIG.sustain, cooldown: CONFIG.cooldown,
    };
    expect((await call('PUT', '/v1/watches/alerts', ADMIN_KEY, { version: 1, config, state: 'active' })).status).toBe(200);
    const ts = Date.now();
    const body = JSON.stringify({ pair: 'BTC/USD', value: 87, eventId: 'workerd-alert-1' });
    const signature = createHmac('sha256', ALERT_KEY).update(`${ts}.${body}`).digest('base64');
    const send = (body: string) => mf.dispatchFetch(`https://byok-watch-${BINDING_ID}.example.workers.dev/v1/push/ticker-alerts`, {
      method: 'POST', headers: { 'x-time': String(ts), 'x-signature': signature }, body,
    });
    expect((await send(body.replace('87', '88'))).status).toBe(401);
    expect(await (await send(body)).json()).toEqual({ accepted: true, matched: 1 });
    expect(await (await send(body)).json()).toEqual({ accepted: true, duplicate: true });
    const after = parseWatchInboxPage(await (await call('GET', `/v1/inbox?after=${page.latestSeq}`, INBOX_KEY)).json(), page.latestSeq);
    expect(after.hits).toMatchObject([{ seq: page.latestSeq + 1, watchId: 'alerts', value: 87, asOf: ts }]);
    const status = parseWatchStatus(await (await call('GET', '/v1/status', INBOX_KEY)).json());
    expect(status.usage).toMatchObject({ checks: before.usage.checks + 1, alarms: before.usage.alarms });
    expect(status.watches[0]).toMatchObject({ watchId: 'alerts', nextCheckAt: null });
  });
});
