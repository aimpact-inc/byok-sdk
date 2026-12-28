import { createHash } from 'node:crypto';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DRIVE_LINK_ORIGINS } from '../../bridge/domains/drive.ts';
import { GOOGLE_SERVICE_SCOPES, type GoogleLoginEvent, type GoogleService } from '../../bridge/domains/google.ts';
import { createGoogleDomain } from '../google/domain.ts';
import { GoogleOAuth } from '../google/oauth.ts';
import { GoogleConnection } from '../google/service.ts';
import { seedReport } from '../../test/report-store.test-support.ts';
import { listenEphemeralLoopback } from '../loopback-port.ts';
import { HostStore } from '../store/store.ts';
import { createDriveDomain } from './domain.ts';
import { DriveArtifacts } from './service.ts';

const DRIVE_SCOPE = GOOGLE_SERVICE_SCOPES.drive;
const CLIENTS = { desktopClientId: 'desktop', deviceClientId: 'device', deviceClientSecret: 'public-device-secret' };
const NAME = 'google-oauth-fixture';
const EMAIL = 'user@example.com';
const TABLE = { kind: 'report_table', title: 'Sales', key: 'r1:table', rev: 1, csv: 'name,revenue\nexample,15' } as const;
const PDF = { kind: 'report_pdf', title: 'Sales', key: 'r1', rev: 1, html: '<p>Sales</p>' } as const;

interface Call { method: string; path: string; body: string; authorization: string | undefined }
interface FakeOptions { scopes?: string; refreshDenied?: boolean; missingFile?: boolean; rejectAccess?: boolean; trashRoot?: boolean; trashFile?: boolean }
const close: (() => Promise<void>)[] = [];

function receipt<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

afterEach(async () => {
  for (const clean of close.splice(0).reverse()) await clean();
});

async function fixture(options: FakeOptions = {}) {
  let now = Date.now();
  let folders = 0;
  let files = 0;
  let polls = 0;
  let rejected = false;
  let trashed = false;
  const calls: Call[] = [];
  const wait: number[] = [];
  const renderPdf = vi.fn(async (_html: string) => new TextEncoder().encode('%PDF-1.4'));
  const auth: GoogleLoginEvent[] = [];
  const terminal = receipt<GoogleLoginEvent>();
  const browser = receipt<string>();
  const grant = (aud: string) => ({
    access_token: 'access-first',
    refresh_token: 'refresh-only-in-os',
    expires_in: 30,
    scope: options.scopes ?? `openid email ${DRIVE_SCOPE}`,
    id_token: `header.${Buffer.from(JSON.stringify({
      sub: 'google-user', email: EMAIL, aud, iss: 'https://accounts.google.com', exp: now / 1000 + 300,
    })).toString('base64url')}.signature`,
  });
  const server = await listenEphemeralLoopback((request, response) => {
    const serve = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString();
      const method = request.method!;
      const path = request.url!.split('?')[0]!;
      const authorization = request.headers.authorization;
      calls.push({ method, path, body, authorization });
      const json = (value: unknown, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
      switch (path) {
        case '/device/code':
          json({ device_code: 'device-code', user_code: 'ABCD-1234', verification_url: 'https://www.google.com/device', expires_in: 300, interval: 5 });
          return;
        case '/token': {
          const form = new URLSearchParams(body);
          const type = form.get('grant_type');
          if (type === 'refresh_token') {
            if (options.refreshDenied) json({ error: 'invalid_grant' }, 400);
            else json({ access_token: 'access-refreshed', expires_in: 30 });
          } else if (type === 'urn:ietf:params:oauth:grant-type:device_code' && ++polls <= 2) {
            json({ error: polls === 1 ? 'authorization_pending' : 'slow_down' }, polls === 1 ? 428 : 403);
          } else {
            json(grant(form.get('client_id')!));
          }
          return;
        }
        case '/revoke':
          response.writeHead(200).end();
          return;
      }
      if (options.rejectAccess && authorization === 'Bearer access-first' && !rejected) {
        rejected = true;
        json({ error: { message: 'Unauthorized' } }, 401);
      } else if (method === 'POST' && path === '/drive/v3/files') {
        json({ id: `folder-${++folders}` });
      } else if (method === 'GET' && path.startsWith('/drive/v3/files/')) {
        const id = path.split('/').at(-1)!;
        if (options.trashRoot && id === 'folder-1') trashed = true;
        const fileTrashed = (options.trashFile && id === 'file-1') || (trashed && id === 'file-1');
        json({ id, trashed: fileTrashed || (trashed && (id === 'folder-1' || id === 'folder-2')) });
      } else if (method === 'POST' && path === '/upload/drive/v3/files') {
        response.writeHead(200, { Location: `/session/file-${++files}` }).end();
      } else if (method === 'PATCH' && path.startsWith('/upload/drive/v3/files/')) {
        if (options.missingFile) json({ error: { message: 'File not found' } }, 404);
        else response.writeHead(200, { Location: `/session/${path.split('/').at(-1)}` }).end();
      } else if (method === 'PUT' && path.startsWith('/session/')) {
        const id = path.split('/').at(-1);
        json({ id, webViewLink: `https://drive.google.com/open?id=${id}` });
      } else {
        json({ error: { message: `Unexpected request ${method} ${path}` } }, 500);
      }
    };
    void serve().catch(error => response.writeHead(500).end(String(error)));
  });
  close.push(server.close);

  const store = HostStore.open(':memory:');
  close.push(async () => store.close());
  store.saveBot({ id: 'bot', name: 'Writer', role: 'Writes', persona: 'Concise', model: 'pi' }, () => {});
  const secrets = new InMemoryKeyStore();
  const google = new GoogleConnection({
    oauth: new GoogleOAuth({
      clients: CLIENTS, origin: server.url, openBrowser: async url => browser.resolve(url),
      wait: async ms => { wait.push(ms); },
    }),
    store, secrets, credentialName: NAME, externalOrigins: DRIVE_LINK_ORIGINS, now: () => now,
    shutdownSignal: new AbortController().signal, changed: () => {},
    onAuthEvent: event => {
      auth.push(event);
      if (event.state === 'succeeded' || event.state === 'failed' || event.state === 'cancelled') terminal.resolve(event);
    },
  });
  close.push(async () => { await google.cancel(); });
  const drive = new DriveArtifacts({
    google, store, productName: 'Example', externalOrigins: DRIVE_LINK_ORIGINS, origin: server.url, now: () => now,
    renderPdf,
  });
  const g = (await createGoogleDomain({ google })).handlers;
  const d = (await createDriveDomain({ drive })).handlers;
  const browserSignIn = async (mismatch = false, services: GoogleService[] = ['drive']) => {
    expect(g['google.connect']({ services, locale: 'zh-Hant' })).toMatchObject({ state: 'signing_in', login: { mode: 'browser' } });
    const authorization = new URL(await browser.promise);
    const redirect = new URL(authorization.searchParams.get('redirect_uri')!);
    redirect.searchParams.set('state', mismatch ? 'wrong' : authorization.searchParams.get('state')!);
    redirect.searchParams.set('code', 'auth-code');
    const callback = await fetch(redirect);
    const text = await callback.text();
    return { authorization, status: callback.status, text, terminal: await terminal.promise };
  };
  return { g, d, secrets, store, calls, auth, wait, renderPdf, terminal, browser, browserSignIn, advance: () => { now += 30_001; } };
}

describe('Google Drive Host', () => {
  it('signs in with loopback and PKCE and stores the refresh token in OS custody', async () => {
    const f = await fixture();
    const login = await f.browserSignIn();
    const query = login.authorization.searchParams;
    const token = new URLSearchParams(f.calls[0]?.body);
    expect(query.get('code_challenge')).toBe(createHash('sha256').update(token.get('code_verifier')!).digest('base64url'));
    expect(Object.fromEntries(query)).toMatchObject({
      redirect_uri: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/),
      code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent',
      scope: expect.stringContaining(DRIVE_SCOPE),
    });
    expect(login).toMatchObject({ status: 200, text: '已連接，可以回到 App 了', terminal: { state: 'succeeded', email: EMAIL } });
    expect(f.g['google.view'](undefined)).toEqual({ state: 'connected', email: EMAIL, services: { drive: true }, login: null });
    expect(JSON.parse((await f.secrets.read(NAME))!)).toMatchObject({ mode: 'browser', refreshToken: 'refresh-only-in-os' });
    expect(JSON.stringify(f.store.googleAccount())).not.toContain('refresh-only-in-os');
  });

  it('refuses a mismatched browser state without exchanging a code', async () => {
    const f = await fixture();
    expect(await f.browserSignIn(true)).toMatchObject({ status: 400, terminal: { state: 'failed' } });
    expect(f.calls).toEqual([]);
    expect(await f.secrets.read(NAME)).toBeUndefined();
  });

  it('emits the device challenge and increases the Google polling interval on slow_down', async () => {
    const f = await fixture();
    await f.g['google.connect']({ mode: 'device-code', services: ['drive'] });
    expect(await f.terminal.promise).toEqual({ state: 'succeeded', email: EMAIL });
    expect(f.auth).toContainEqual({ state: 'challenge', verificationUrl: 'https://www.google.com/device', userCode: 'ABCD-1234' });
    expect(f.wait).toEqual([5000, 5000, 10000]);
    expect(new URLSearchParams(f.calls.at(-1)!.body).get('client_secret')).toBe(CLIENTS.deviceClientSecret);
  });

  it('cancels browser sign-in without creating a credential', async () => {
    const f = await fixture();
    await f.g['google.connect']({ services: ['drive'] });
    await f.browser.promise;
    expect(await f.g['google.cancel'](undefined)).toMatchObject({ state: 'none', login: null });
    expect(await f.terminal.promise).toEqual({ state: 'cancelled' });
    expect(await f.secrets.read(NAME)).toBeUndefined();
  });

  it('includes existing service grants in a new consent request', async () => {
    const f = await fixture();
    f.store.setGoogleAccount({ subject: 'google-user', email: EMAIL, scopes: DRIVE_SCOPE, locale: 'en' });
    const { authorization } = await f.browserSignIn(false, []);
    expect(authorization.searchParams.get('scope')?.split(' ')).toEqual(['openid', 'email', DRIVE_SCOPE]);
  });

  it('uses the granted scope instead of the scope requested at consent', async () => {
    const f = await fixture({ scopes: 'openid email' });
    await f.browserSignIn();
    expect(f.g['google.view'](undefined)).toMatchObject({ state: 'connected', services: { drive: false } });
    await expect(f.d['drive.save']({ botId: 'bot', target: TABLE })).rejects.toMatchObject({ code: 'drive_not_connected' });
    expect(f.calls.map(call => call.path)).toEqual(['/token']);
  });

  it('refreshes an expired access token before uploading', async () => {
    const f = await fixture();
    await f.browserSignIn();
    f.advance();
    await f.d['drive.save']({ botId: 'bot', target: TABLE });
    expect(new URLSearchParams(f.calls[1]?.body).get('grant_type')).toBe('refresh_token');
    expect(f.calls[2]?.authorization).toBe('Bearer access-refreshed');
  });

  it('refreshes once and replays a Drive request that gets a 401', async () => {
    const f = await fixture({ rejectAccess: true });
    await f.browserSignIn();
    await f.d['drive.save']({ botId: 'bot', target: TABLE });
    expect(f.calls.slice(1, 4).map(call => [call.path, call.authorization])).toEqual([
      ['/drive/v3/files', 'Bearer access-first'], ['/token', undefined], ['/drive/v3/files', 'Bearer access-refreshed'],
    ]);
  });

  it('reports invalid_grant as an expired Google account', async () => {
    const f = await fixture({ refreshDenied: true });
    await f.browserSignIn();
    f.advance();
    await expect(f.d['drive.save']({ botId: 'bot', target: TABLE })).rejects.toMatchObject({ code: 'google_expired' });
    expect(f.g['google.view'](undefined)).toMatchObject({ state: 'expired' });
  });

  it('creates a Sheet from CSV and saves later revisions to the same file', async () => {
    const f = await fixture();
    await f.browserSignIn();
    const first = await f.d['drive.save']({ botId: 'bot', target: TABLE });
    f.advance();
    const next = await f.d['drive.save']({ botId: 'bot', target: { ...TABLE, csv: 'name,revenue\nexample,30' } });
    expect(next).toMatchObject({ url: first.url, kind: 'report_table' });
    expect(next.savedAt).toBeGreaterThan(first.savedAt);
    expect(f.calls.filter(call => call.method === 'POST' && call.path === '/drive/v3/files').map(call => JSON.parse(call.body))).toMatchObject([
      { name: 'Example 作品', parents: ['root'] }, { name: 'Writer', parents: ['folder-1'] },
    ]);
    const create = f.calls.find(call => call.method === 'POST' && call.path.startsWith('/upload/'));
    expect(JSON.parse(create!.body)).toMatchObject({ parents: ['folder-2'], mimeType: 'application/vnd.google-apps.spreadsheet' });
    expect(f.calls.find(call => call.method === 'PATCH')?.path).toBe('/upload/drive/v3/files/file-1');
    expect(f.calls.at(-1)?.body).toBe('name,revenue\nexample,30');
    expect(f.d['drive.saved']({ botId: 'bot' })).toEqual([next]);
  });

  it('reports a local PDF renderer failure before any Drive write and still saves tables', async () => {
    const f = await fixture();
    await f.browserSignIn();
    const before = f.calls.length;
    f.renderPdf.mockRejectedValueOnce(new Error('spawn /private/chrome --token=private ENOENT'));
    await expect(f.d['drive.save']({ botId: 'bot', target: PDF })).rejects.toMatchObject({
      code: 'drive_failed', message: 'The desktop PDF renderer is unavailable. Try saving again or use Print to save a PDF in your browser.',
    });
    expect(f.calls).toHaveLength(before);
    expect(f.d['drive.saved']({ botId: 'bot' })).toEqual([]);
    expect(await f.d['drive.save']({ botId: 'bot', target: TABLE })).toMatchObject({ kind: 'report_table' });
    expect(f.renderPdf).toHaveBeenCalledTimes(1);
  });

  it('distinguishes cancelled PDF rendering from an unavailable renderer', async () => {
    const f = await fixture();
    await f.browserSignIn();
    f.renderPdf.mockRejectedValueOnce(new DOMException('Cancelled /private/process', 'AbortError'));
    await expect(f.d['drive.save']({ botId: 'bot', target: PDF })).rejects.toMatchObject({
      code: 'drive_failed', message: 'PDF rendering was cancelled.',
    });
    expect(f.d['drive.saved']({ botId: 'bot' })).toEqual([]);
  });

  it('replaces a missing Drive file mapping and recreates a trashed folder', async () => {
    const f = await fixture({ missingFile: true, trashRoot: true });
    await f.browserSignIn();
    const first = await f.d['drive.save']({ botId: 'bot', target: PDF });
    const next = await f.d['drive.save']({ botId: 'bot', target: PDF });
    expect(next.url).not.toBe(first.url);
    expect(f.calls.at(-1)?.body).toBe('%PDF-1.4');
    expect(f.renderPdf.mock.calls).toEqual([[PDF.html], [PDF.html]]);
    expect(f.calls.filter(call => call.method === 'POST' && call.path === '/drive/v3/files').at(-1)?.body)
      .toContain('"parents":["folder-3"]');
    expect(f.d['drive.view'](undefined)).toMatchObject({ folderUrl: 'https://drive.google.com/drive/folders/folder-3', saved: 1 });
    expect(f.d['drive.saved']({ botId: 'bot' })).toEqual([next]);
  });

  it('recreates a trashed Drive file in the current Bot folder instead of patching it in trash', async () => {
    const f = await fixture({ trashFile: true });
    await f.browserSignIn();
    const first = await f.d['drive.save']({ botId: 'bot', target: PDF });
    const next = await f.d['drive.save']({ botId: 'bot', target: PDF });
    expect(next.url).not.toBe(first.url);
    expect(f.calls.filter(call => call.method === 'PATCH')).toEqual([]);
    const uploads = f.calls.filter(call => call.method === 'POST' && call.path === '/upload/drive/v3/files');
    expect(uploads).toHaveLength(2);
    expect(JSON.parse(uploads[1]!.body)).toMatchObject({ parents: ['folder-2'] });
    expect(f.d['drive.saved']({ botId: 'bot' })).toEqual([next]);
  });

  it("lists a switched-on Bot's reports whose newest rev is not in Drive as a PDF, and none while Drive is disconnected", async () => {
    const f = await fixture();
    const caller = { activeTurn: () => ({ id: 't1', botId: 'bot', source: 'answer' as const, threadId: 'main:bot' }), inputRoot: () => undefined };
    expect(seedReport(f.store, caller).reportId).toBe('r1');
    expect(f.d['drive.pending'](undefined)).toEqual([]);
    await f.browserSignIn();
    expect(f.d['drive.pending'](undefined)).toEqual([]);
    f.store.setBotConnector('bot', 'google_drive', true);
    expect(f.d['drive.pending'](undefined)).toEqual([{ botId: 'bot', key: 'r1' }]);
    await f.d['drive.save']({ botId: 'bot', target: TABLE });
    expect(f.d['drive.pending'](undefined)).toEqual([{ botId: 'bot', key: 'r1' }]);
    await f.d['drive.save']({ botId: 'bot', target: PDF });
    expect(f.d['drive.pending'](undefined)).toEqual([]);
    f.store.setBotConnector('bot', 'google_drive', false);
    await f.d['drive.save']({ botId: 'bot', target: { ...PDF, rev: 1 } });
    expect(f.d['drive.pending'](undefined)).toEqual([]);
  });

  it('revokes consent, deletes the credential and clears account and Drive rows on disconnect', async () => {
    const f = await fixture();
    await f.browserSignIn();
    await f.d['drive.save']({ botId: 'bot', target: TABLE });
    f.store.setBotConnector('bot', 'google_drive', true);
    expect(await f.g['google.disconnect'](undefined)).toEqual({ state: 'none', email: null, services: { drive: false }, login: null });
    expect(f.calls.at(-1)).toMatchObject({ path: '/revoke', body: 'token=refresh-only-in-os' });
    expect(await f.secrets.read(NAME)).toBeUndefined();
    expect(f.store.botConnectors('bot')).toEqual([]);
    expect(f.d['drive.view'](undefined)).toEqual({ folderUrl: null, saved: 0, lastSavedAt: null });
    expect(f.d['drive.saved']({ botId: 'bot' })).toEqual([]);
  });
});
