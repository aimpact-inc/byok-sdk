import { createHash } from 'node:crypto';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MICROSOFT_LINK_ORIGINS, MICROSOFT_SERVICE_SCOPES, type MicrosoftService } from '../../bridge/domains/microsoft.ts';
import type { OneDriveSaveTarget } from '../../bridge/domains/onedrive.ts';
import type { OAuthLoginEvent, OAuthLoginMode } from '../../bridge/domains/oauth.ts';
import { checkConnectorSwitch, connectorsView, MICROSOFT_CONNECTORS, microsoftConnection } from '../connectors/view.ts';
import { listenEphemeralLoopback } from '../loopback-port.ts';
import { createOneDriveDomain } from '../onedrive/domain.ts';
import { OneDriveArtifacts } from '../onedrive/service.ts';
import { seedReport } from '../../test/report-store.test-support.ts';
import { HostStore } from '../store/store.ts';
import { createMicrosoftDomain } from './domain.ts';
import { MicrosoftOAuth } from './oauth.ts';
import { Outlook } from './outlook.ts';
import { MicrosoftConnection } from './service.ts';

const CLIENT = 'public-microsoft-client';
const CREDENTIAL = 'microsoft-fixture';
const EMAIL = 'person@example.com';
const PRINCIPAL = 'person@outlook.com';
const BASE_SCOPES = ['openid', 'email', 'offline_access', 'User.Read'];
const ROOT = '/v1.0/me/drive/special/approot';
const OAUTH = '/common/oauth2/v2.0';
const BOT = 'bot';
const FOLDER = 'Writer & Editor';
const CSV = { kind: 'report_table', title: 'Sales', key: 'sales:table', rev: 1, csv: 'name,total\nwork,15' } as const;
const PAGE = { kind: 'page_html', title: 'Summary', key: 'page', rev: 1, html: '<!doctype html><p>Summary</p>' } as const;
const PDF = { kind: 'report_pdf', title: 'Report', key: 'report', rev: 1, html: '<p>Report</p>' } as const;
const DAY = { from: '2026-12-11T09:00:00+08:00', to: '2026-12-11T18:00:00+08:00' };
const EVENT = {
  id: 'event-1', subject: 'Planning', isAllDay: false,
  start: { dateTime: '2026-12-11T02:00:00', timeZone: 'UTC' },
  end: { dateTime: '2026-12-11T02:30:00', timeZone: 'UTC' },
};

interface Call {
  method: string;
  url: URL;
  body: Buffer;
  authorization?: string;
  contentRange?: string;
  contentType?: string;
}

function receipt<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const calls: Call[] = [];
  const events: OAuthLoginEvent[] = [];
  const intervals: number[] = [];
  const renderPdf = vi.fn(async (_html: string) => Buffer.from('%PDF-1.4'));
  const refreshErrors = { denied: false };
  const missing = new Set<string>();
  const folderMeta = { name: FOLDER };
  const profile: { mail: string | null } = { mail: EMAIL };
  let nextLogin = receipt<OAuthLoginEvent>();
  let opened = receipt<{ status: number; text: string }>();
  let scopes = '';
  let polls = 0;
  let refreshes = 0;
  let files = 0;
  let now = 1000;
  const item = (id: string) => ({ id, webUrl: `https://onedrive.live.com/?id=${id}` });
  const createFile = () => item(`file-${++files}`);
  const grant = () => ({ access_token: 'first-access', refresh_token: 'first-refresh', expires_in: 30, scope: scopes });

  const server = await listenEphemeralLoopback((request, response) => {
    const serve = async () => {
      const buffers: Buffer[] = [];
      for await (const chunk of request) buffers.push(chunk);
      const body = Buffer.concat(buffers);
      const url = new URL(request.url!, server.url);
      const { pathname: path, searchParams: query } = url;
      const method = request.method!;
      const authorization = request.headers.authorization;
      calls.push({
        method, url, body, authorization,
        contentRange: request.headers['content-range'], contentType: request.headers['content-type'],
      });
      const json = (value: object, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      if (path === OAUTH + '/authorize' && method === 'GET') {
        scopes = query.get('scope')!;
        const callback = new URL(query.get('redirect_uri')!);
        callback.searchParams.set('state', query.get('state')!);
        callback.searchParams.set('code', 'browser-code');
        response.writeHead(302, { Location: callback.href }).end();
      } else if (path === OAUTH + '/devicecode' && method === 'POST') {
        scopes = new URLSearchParams(body.toString()).get('scope')!;
        polls = 0;
        json({ device_code: 'device-ticket', user_code: 'ONE-TIME', verification_uri: 'https://microsoft.com/devicelogin', expires_in: 90, interval: 5 });
      } else if (path === OAUTH + '/token' && method === 'POST') {
        const form = new URLSearchParams(body.toString());
        if (form.get('grant_type') === 'authorization_code') json(grant());
        else if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:device_code') {
          polls += 1;
          if (polls === 1) json({ error: 'authorization_pending' }, 400);
          else if (polls === 2) json({ error: 'slow_down' }, 400);
          else json(grant());
        } else if (form.get('grant_type') === 'refresh_token') {
          if (refreshErrors.denied) json({ error: 'invalid_grant' }, 400);
          else if (++refreshes === 1) json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 30 });
          else json({ access_token: 'latest-access', expires_in: 30 });
        } else json({ error: 'unexpected_grant' }, 400);
      } else if (path === '/v1.0/me' && method === 'GET') {
        json({ id: 'account-id', mail: profile.mail, userPrincipalName: PRINCIPAL });
      } else if (path === ROOT && method === 'GET') {
        json(item('root'));
      } else if (path === '/v1.0/me/drive/items/root/children' && method === 'POST') {
        json({ id: 'folder-id', name: FOLDER, folder: {} }, 201);
      } else if (path === '/v1.0/me/drive/items/folder-id' && method === 'GET') {
        json({ id: 'folder-id', name: folderMeta.name, folder: {} });
      } else if (path.startsWith('/v1.0/me/drive/items/') && path.includes(':/') && path.endsWith(':/content') && method === 'PUT') {
        json(createFile(), 201);
      } else if (path.startsWith('/v1.0/me/drive/items/') && path.endsWith('/content') && method === 'PUT') {
        const id = path.split('/').at(-2)!;
        if (missing.has(id)) json({ error: { message: 'The file is gone' } }, 404);
        else json(item(id));
      } else if (path.startsWith('/v1.0/me/drive/items/') && path.includes(':/') && path.endsWith(':/createUploadSession') && method === 'POST') {
        json({ uploadUrl: new URL('/upload', server.url).href });
      } else if (path === '/upload' && method === 'PUT') {
        const range = request.headers['content-range']!;
        const [, end, length] = /-(\d+)\/(\d+)$/.exec(range)!;
        if (Number(end) + 1 < Number(length)) json({}, 202);
        else json(createFile(), 201);
      } else if (path === '/v1.0/me/messages' && method === 'POST') {
        json({ id: 'draft-1' }, 201);
      } else if (path === '/v1.0/me/calendarView' && method === 'GET') {
        if (query.has('$skiptoken')) json({ value: [{ ...EVENT, id: 'event-2' }] });
        else json({ value: [EVENT], '@odata.nextLink': new URL(path + '?$skiptoken=2', server.url).href });
      } else {
        json({ error: { message: `Unexpected ${method} ${path}` } }, 500);
      }
    };
    void serve().catch(error => response.writeHead(500).end(String(error)));
  });
  cleanup.push(server.close);

  const secrets = new InMemoryKeyStore();
  const store = HostStore.open(':memory:');
  cleanup.push(async () => store.close());
  store.saveBot({ id: BOT, name: FOLDER, role: 'Writes', persona: 'Concise', model: 'pi' }, () => {});
  const shutdownSignal = new AbortController().signal;
  const microsoft = new MicrosoftConnection({
    oauth: new MicrosoftOAuth({
      origin: server.url, graphOrigin: server.url, clientId: CLIENT,
      openBrowser: async url => {
        const callback = await fetch(url);
        opened.resolve({ status: callback.status, text: await callback.text() });
      },
      wait: async ms => { intervals.push(ms); },
    }),
    store, secrets, credentialName: CREDENTIAL, externalOrigins: MICROSOFT_LINK_ORIGINS,
    now: () => now, shutdownSignal, changed: () => {},
    onAuthEvent: event => {
      events.push(event);
      if (event.state === 'succeeded' || event.state === 'cancelled' || event.state === 'failed') nextLogin.resolve(event);
    },
  });
  cleanup.push(async () => { await microsoft.cancel(); });
  const onedrive = new OneDriveArtifacts({
    microsoft, store, externalOrigins: MICROSOFT_LINK_ORIGINS, origin: server.url, shutdownSignal, now: () => now,
    renderPdf,
  });
  const m = (await createMicrosoftDomain({ microsoft })).handlers;
  const d = (await createOneDriveDomain({ onedrive })).handlers;
  const signIn = async (services: MicrosoftService[] = ['onedrive'], mode: OAuthLoginMode = 'browser') => {
    nextLogin = receipt<OAuthLoginEvent>();
    opened = receipt();
    expect(m['microsoft.connect']({ mode, services, locale: 'zh-Hant' })).toMatchObject({ state: 'signing_in' });
    expect(await nextLogin.promise).toEqual({ state: 'succeeded', email: profile.mail ?? PRINCIPAL });
    return mode === 'browser' ? opened.promise : undefined;
  };
  const save = (target: OneDriveSaveTarget) =>
    d['onedrive.save']({ botId: BOT, target });
  return {
    m, d, save, outlook: new Outlook(microsoft, server.url), store, signIn, calls, secrets, events, intervals, renderPdf,
    missing, folderMeta, refreshErrors, profile, advance: () => { now += 30_001; },
  };
}

describe('Microsoft 365 Host', () => {
  it('exposes an unavailable account and an empty OneDrive view without brand configuration', async () => {
    const m = (await createMicrosoftDomain({})).handlers;
    const d = (await createOneDriveDomain({})).handlers;
    expect(m['microsoft.view'](undefined)).toEqual({
      state: 'unavailable', email: null, services: { onedrive: false, outlook: false }, login: null,
    });
    expect(d['onedrive.view'](undefined)).toEqual({ saved: 0, lastSavedAt: null, folderUrl: null });
    expect(d['onedrive.pending'](undefined)).toEqual([]);
    expect(() => d['onedrive.save']({ botId: BOT, target: CSV })).toThrow('OneDrive is unavailable in this app.');
  });

  it('uses one public browser client, localhost PKCE and the Graph account email', async () => {
    const f = await fixture();
    expect(await f.signIn()).toEqual({ status: 200, text: '已連接，可以回到 App 了' });
    const [authorize, token, profile] = f.calls;
    const parameters = authorize!.url.searchParams;
    const form = new URLSearchParams(token!.body.toString());
    expect(parameters.get('redirect_uri')).toMatch(/^http:\/\/localhost:\d+\/oauth\/callback$/);
    expect(parameters.get('code_challenge_method')).toBe('S256');
    expect(parameters.get('code_challenge')).toBe(createHash('sha256').update(form.get('code_verifier')!).digest('base64url'));
    expect(parameters.get('scope')?.split(' ')).toEqual([...BASE_SCOPES, ...MICROSOFT_SERVICE_SCOPES.onedrive]);
    expect(form.get('redirect_uri')).toBe(parameters.get('redirect_uri'));
    expect([parameters.get('client_id'), form.get('client_id'), form.has('client_secret')]).toEqual([CLIENT, CLIENT, false]);
    expect([profile?.url.pathname, profile?.authorization]).toEqual(['/v1.0/me', 'Bearer first-access']);
    expect(f.m['microsoft.view'](undefined)).toEqual({ state: 'connected', email: EMAIL, services: { onedrive: true, outlook: false }, login: null });
    expect(JSON.parse((await f.secrets.read(CREDENTIAL))!)).toEqual({ mode: 'browser', refreshToken: 'first-refresh' });
    expect(f.store.oauthAccounts('microsoft').read()).toEqual({
      subject: 'account-id', email: EMAIL, scopes: parameters.get('scope'), locale: 'zh-Hant', expired: 0,
    });
  });

  it('falls back to the user principal name when the Graph profile has no mail', async () => {
    const f = await fixture();
    f.profile.mail = null;
    await f.signIn();
    expect(f.calls.find(call => call.url.pathname === '/v1.0/me')?.url.searchParams.get('$select')).toBe('id,mail,userPrincipalName');
    expect(f.m['microsoft.view'](undefined)).toMatchObject({ state: 'connected', email: PRINCIPAL });
  });

  it('polls a Microsoft device challenge with the same client and re-consents with the union', async () => {
    const f = await fixture();
    await f.signIn();
    f.calls.length = 0;
    await f.signIn(['outlook'], 'device-code');
    expect(f.events).toContainEqual({ state: 'challenge', verificationUrl: 'https://microsoft.com/devicelogin', userCode: 'ONE-TIME' });
    expect(f.intervals).toEqual([5000, 5000, 10000]);
    const [challenge, ...polling] = f.calls.filter(call => call.url.pathname.startsWith(OAUTH));
    const parameters = new URLSearchParams(challenge!.body.toString());
    expect(parameters.get('scope')?.split(' ')).toEqual([...BASE_SCOPES, ...MICROSOFT_SERVICE_SCOPES.onedrive, ...MICROSOFT_SERVICE_SCOPES.outlook]);
    for (const call of polling) {
      expect(Object.fromEntries(new URLSearchParams(call.body.toString()))).toEqual({
        client_id: CLIENT, device_code: 'device-ticket', grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
    }
    expect(parameters.get('client_id')).toBe(CLIENT);
    const view = await f.m['microsoft.view'](undefined);
    expect(view.services).toEqual({ onedrive: true, outlook: true });
    expect(() => checkConnectorSwitch('outlook', microsoftConnection(view, 'outlook'), true)).not.toThrow();
    expect(f.store.setBotConnector(BOT, 'outlook', true)).toEqual(['outlook']);
  });

  it('saves a rotated refresh token and retains it if Microsoft omits the next one', async () => {
    const f = await fixture();
    await f.signIn();
    f.advance();
    await f.save(CSV);
    f.advance();
    await f.save(CSV);
    const refreshes = f.calls.filter(call => new URLSearchParams(call.body.toString()).has('refresh_token'));
    expect(refreshes.map(call => new URLSearchParams(call.body.toString()).get('refresh_token'))).toEqual(['first-refresh', 'rotated-refresh']);
    expect(JSON.parse((await f.secrets.read(CREDENTIAL))!)).toEqual({ mode: 'browser', refreshToken: 'rotated-refresh' });
    expect(f.calls.at(-1)?.authorization).toBe('Bearer latest-access');
  });

  it('marks invalid_grant as expired before performing a Graph write', async () => {
    const f = await fixture();
    await f.signIn();
    f.refreshErrors.denied = true;
    f.advance();
    await expect(f.save(CSV)).rejects.toMatchObject({ code: 'microsoft_expired' });
    expect((await f.m['microsoft.view'](undefined)).state).toBe('expired');
    expect(f.calls.at(-1)?.url.pathname).toBe(OAUTH + '/token');
  });

  it('saves a CSV under the Bot display name, updates by ID, and replaces a missing mapping', async () => {
    const f = await fixture();
    await f.signIn();
    const first = await f.save(CSV);
    expect(first.url).toBe('https://onedrive.live.com/?id=file-1');
    const path = '/v1.0/me/drive/items/folder-id:/Sales.csv:/content';
    expect(f.calls.at(-1)?.url.pathname).toBe(path);
    expect(f.calls.at(-1)?.body.toString()).toBe(CSV.csv);
    expect(f.calls.at(-1)?.contentType).toBe('text/csv; charset=utf-8');
    const second = await f.d['onedrive.save']({ botId: BOT, target: { ...CSV, csv: 'name,total\nwork,20' } });
    expect(second.url).toBe(first.url);
    expect(f.calls.at(-1)?.url.pathname).toBe('/v1.0/me/drive/items/file-1/content');
    f.missing.add('file-1');
    f.folderMeta.name = 'Moved Bot Folder';
    f.advance();
    const recreated = await f.save(CSV);
    expect(recreated.url).toBe('https://onedrive.live.com/?id=file-2');
    expect(f.calls.at(-1)?.url.pathname).toBe(path);
    expect(f.calls.filter(call => call.url.pathname === '/v1.0/me/drive/items/root/children').map(call => JSON.parse(call.body.toString())))
      .toEqual([{ name: FOLDER, folder: {}, '@microsoft.graph.conflictBehavior': 'rename' }]);
    expect(f.d['onedrive.saved']({ botId: BOT })).toEqual([recreated]);
    expect(f.d['onedrive.view'](undefined)).toEqual({
      saved: 1, lastSavedAt: recreated.savedAt, folderUrl: 'https://onedrive.live.com/?id=root',
    });
  });

  it('reports a local PDF renderer failure before any OneDrive write and still saves pages', async () => {
    const f = await fixture();
    await f.signIn();
    const before = f.calls.length;
    f.renderPdf.mockImplementationOnce(() => { throw new Error('Cannot start /private/browser --token=private'); });
    await expect(f.save(PDF)).rejects.toMatchObject({
      code: 'onedrive_failed', message: 'The desktop PDF renderer is unavailable. Try saving again or use Print to save a PDF in your browser.',
    });
    expect(f.calls).toHaveLength(before);
    expect(f.d['onedrive.saved']({ botId: BOT })).toEqual([]);
    expect(await f.save(PAGE)).toMatchObject({ kind: 'page_html' });
    expect(f.renderPdf).toHaveBeenCalledTimes(1);
  });

  it('renders a report PDF and saves the page HTML as supplied', async () => {
    const f = await fixture();
    await f.signIn();
    await f.save(PDF);
    expect(f.calls.at(-1)?.url.pathname).toMatch(/Report\.pdf:\/content$/);
    expect(f.calls.at(-1)?.body.toString()).toBe('%PDF-1.4');
    expect(f.renderPdf.mock.calls).toEqual([[PDF.html]]);
    await f.save(PAGE);
    expect(f.calls.at(-1)?.url.pathname).toMatch(/Summary\.html:\/content$/);
    expect(f.calls.at(-1)?.body.toString()).toBe(PAGE.html);
  });

  it('uses Graph byte ranges and keeps the bearer token off the upload URL for a large file', async () => {
    const f = await fixture();
    await f.signIn();
    const size = 11 * 1024 * 1024;
    await f.d['onedrive.save']({ botId: BOT, target: { ...PAGE, html: 'X'.repeat(size) } });
    const [session, chunk, tail] = f.calls.slice(-3);
    expect(session?.url.pathname).toMatch(/Summary\.html:\/createUploadSession$/);
    expect(session?.authorization).toBe('Bearer first-access');
    expect([chunk, tail].map(call => [call?.contentRange, call?.body.length, call?.authorization])).toEqual([
      [`bytes 0-10485759/${size}`, 10485760, undefined],
      [`bytes 10485760-${size - 1}/${size}`, 1048576, undefined],
    ]);
  });

  it('creates an Outlook draft and reads calendar pages within the requested range', async () => {
    const f = await fixture();
    await f.signIn(['outlook']);
    expect(await f.outlook.createDraft({ subject: 'Summary', bodyHtml: '<b>Notes</b>', to: ['reader@example.com'] })).toEqual({ id: 'draft-1' });
    expect(await f.outlook.agenda(DAY)).toEqual([EVENT, { ...EVENT, id: 'event-2' }]);
    const [draft, calendar, next] = f.calls.slice(-3);
    expect([draft?.method, draft?.url.pathname, JSON.parse(draft!.body.toString())]).toEqual(['POST', '/v1.0/me/messages', {
      subject: 'Summary', body: { contentType: 'HTML', content: '<b>Notes</b>' },
      toRecipients: [{ emailAddress: { address: 'reader@example.com' } }],
    }]);
    expect(calendar?.url.searchParams.get('startDateTime')).toBe(DAY.from);
    expect(calendar?.url.searchParams.get('endDateTime')).toBe(DAY.to);
    expect(next?.url.searchParams.get('$skiptoken')).toBe('2');
    expect([draft, calendar, next].map(call => call?.authorization)).toEqual(Array(3).fill('Bearer first-access'));
  });

  it("lists a switched-on Bot's reports whose newest rev is not in OneDrive as a PDF, and none while OneDrive is not granted", async () => {
    const f = await fixture();
    const caller = { activeTurn: () => ({ id: 't1', botId: BOT, source: 'answer' as const, threadId: `main:${BOT}` }), inputRoot: () => undefined };
    expect(seedReport(f.store, caller).reportId).toBe('r1');
    // Disconnected: empty even if the switch were on.
    expect(f.d['onedrive.pending'](undefined)).toEqual([]);
    // Outlook-only grant: OneDrive is not granted, so still empty.
    await f.signIn(['outlook']);
    f.store.setBotConnector(BOT, 'onedrive', true);
    expect(f.d['onedrive.pending'](undefined)).toEqual([]);
    // Grant OneDrive: report is now pending.
    await f.signIn(['onedrive']);
    expect(f.d['onedrive.pending'](undefined)).toEqual([{ botId: BOT, key: 'r1' }]);
    // Saving CSV or page HTML does not satisfy report_pdf.
    await f.save({ ...CSV, key: 'r1' });
    await f.save({ ...PAGE, key: 'r1' });
    expect(f.d['onedrive.pending'](undefined)).toEqual([{ botId: BOT, key: 'r1' }]);
    // Saving report_pdf at rev 1 clears it.
    await f.save({ ...PDF, key: 'r1', rev: 1 });
    expect(f.d['onedrive.pending'](undefined)).toEqual([]);
    // Bumping the report rev makes it pending again.
    const updated = f.store.updateReport(BOT, 'r1', stored => ({
      ok: true, value: { spec: stored.spec, requests: stored.requests, record: { ...stored.record, rev: stored.record.rev + 1 } },
    }));
    expect(updated).toEqual({ ok: true, rev: 2 });
    expect(f.d['onedrive.pending'](undefined)).toEqual([{ botId: BOT, key: 'r1' }]);
    // Switch off clears it.
    f.store.setBotConnector(BOT, 'onedrive', false);
    expect(f.d['onedrive.pending'](undefined)).toEqual([]);
    // Switch back on, then archiving the Bot clears it.
    f.store.setBotConnector(BOT, 'onedrive', true);
    expect(f.d['onedrive.pending'](undefined)).toEqual([{ botId: BOT, key: 'r1' }]);
    f.store.archiveBot(BOT);
    expect(f.d['onedrive.pending'](undefined)).toEqual([]);
  });

  it('only connects granted switches and clears local Microsoft custody, switches and receipts on disconnect', async () => {
    const f = await fixture();
    await f.signIn();
    const view = await f.m['microsoft.view'](undefined);
    expect(connectorsView(f.store, BOT, MICROSOFT_CONNECTORS.map(id => ({ id, connection: microsoftConnection(view, id), watches: 0 }))).connectors).toEqual([
      { id: 'onedrive', connection: 'connected', enabled: false, watches: 0 },
      { id: 'outlook', connection: 'none', enabled: false, watches: 0 },
    ]);
    expect(() => checkConnectorSwitch('outlook', microsoftConnection(view, 'outlook'), true)).toThrow(/connect Outlook/);
    await expect(f.outlook.createDraft({ subject: 'Summary', bodyHtml: '<b>Notes</b>' })).rejects.toThrow(/Grant access to outlook/);
    expect(() => checkConnectorSwitch('onedrive', microsoftConnection(view, 'onedrive'), true)).not.toThrow();
    f.store.setBotConnector(BOT, 'onedrive', true);
    await f.save(CSV);
    const before = f.calls.length;
    expect(await f.m['microsoft.disconnect'](undefined)).toEqual({
      state: 'none', email: null, services: { onedrive: false, outlook: false }, login: null,
    });
    expect(f.calls).toHaveLength(before);
    expect(await f.secrets.read(CREDENTIAL)).toBeUndefined();
    expect(f.store.botConnectors(BOT)).toEqual([]);
    expect(f.d['onedrive.saved']({ botId: BOT })).toEqual([]);
    expect(f.d['onedrive.view'](undefined)).toEqual({ saved: 0, lastSavedAt: null, folderUrl: null });
  });
});
