import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdkClient from '@byok-sdk/client';
import * as runtimeAdapters from '@byok-sdk/client/adapters';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import { TASK_ASSERTION_SCHEMA_ID, taskAssertionSigningInput, type TaskAssertionClaims } from '@byok-sdk/core';
import { InMemorySecretStore } from '@byok-sdk/keys';
import { createEnvelope, PROTOCOL_VERSION, type Envelope } from '@byok-sdk/protocol';
import { createByokServer } from '@byok-sdk/server';
import { MICROSOFT_LINK_ORIGINS, type MicrosoftService } from '../../bridge/domains/microsoft.ts';
import type { OAuthLoginEvent } from '../../bridge/domains/oauth.ts';
import { connectTestMcp } from '../../test/mcp-gateway.test-support.ts';
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { composeHost, type ComposedHost } from '../compose.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import { Conversation } from '../k8/conversation.ts';
import { listenEphemeralLoopback } from '../loopback-port.ts';
import { MicrosoftOAuth } from '../microsoft/oauth.ts';
import { Outlook } from '../microsoft/outlook.ts';
import { MicrosoftConnection } from '../microsoft/service.ts';
import { HostStore } from '../store/store.ts';
import {
  OUTLOOK_AGENDA_INPUT_SCHEMA, OUTLOOK_AGENDA_ROUTE, OUTLOOK_AGENDA_TOOL,
  OUTLOOK_CREATE_DRAFT_INPUT_SCHEMA, OUTLOOK_CREATE_DRAFT_ROUTE, OUTLOOK_CREATE_DRAFT_TOOL,
  OUTLOOK_LIMITS, OUTLOOK_TOOLSET_AUDIENCE, OUTLOOK_TOOLSET_ID,
} from './protocol.ts';
import { markdownToSimpleHtml, OutlookService } from './service.ts';

const WRITER = { id: 'writer', name: 'Writer', role: 'Writes drafts', persona: 'Concise.', model: 'pi' };

function outlookTestServer() {
  const child = [
    `import { runOutlookMcpServer } from ${JSON.stringify(new URL('./mcp-server.ts', import.meta.url).href)};`,
    'process.exit(await runOutlookMcpServer(process.argv.slice(1)));',
  ].join(' ');
  return { command: process.execPath, args: ['--input-type=module', '-e', child] };
}

interface McpReply {
  result?: {
    tools?: { name: string; description?: string; inputSchema: unknown }[];
    content?: { text: string }[];
    structuredContent?: unknown;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

let root: string;
const cleanups: (() => unknown)[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-ol-')));
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

function probeMcpTools(command: string, args: readonly string[]) {
  const child = spawn(command, args, { stdio: 'pipe' });
  cleanups.push(() => { child.kill(); });
  return new Promise<McpReply>((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.once('exit', code => reject(new Error(`outlook child exited ${code}: ${stderr}`)));
    createInterface({ input: child.stdout }).once('line', line => resolve(JSON.parse(line) as McpReply));
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}\n');
  });
}

describe('markdownToSimpleHtml', () => {
  it('renders headings, paragraphs, lists, inline emphasis/code/links and escapes raw HTML and unsafe URLs', () => {
    const html = markdownToSimpleHtml([
      '# Weekly Update',
      '',
      'Hi **team**, check *status* and `a * b` at [Portal](https://example.com/a?x=1&y=2).',
      'Raw <script>alert(1)</script> and [bad](javascript:alert(1)).',
      '',
      '- Item 1',
      '- Item 2',
      '',
      '1. Step one',
      '2. Step two',
    ].join('\n'));
    expect(html).toContain('<h1>Weekly Update</h1>');
    expect(html).toContain('<p>Hi <strong>team</strong>, check <em>status</em> and <code>a * b</code> at <a href="https://example.com/a?x=1&amp;y=2">Portal</a>.<br>Raw &lt;script&gt;alert(1)&lt;/script&gt; and [bad](javascript:alert(1)).</p>');
    expect(html).toContain('<ul><li>Item 1</li><li>Item 2</li></ul>');
    expect(html).toContain('<ol><li>Step one</li><li>Step two</li></ol>');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('href="javascript:');
  });
});

describe('Outlook Host-reserved MCP toolset (ADR-0087)', { timeout: 60_000 }, () => {
  it('registers byok-desktop-outlook with read/write allow rules, enforces reservation, and gates by switch and connection', async () => {
    const adapter = new DesktopResultRuntime();
    vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([adapter]);
    const openStore = vi.spyOn(HostStore, 'open');
    const openConversation = vi.spyOn(Conversation, 'open');
    const createDaemon = vi.spyOn(sdkClient, 'createDaemonWithAdapters');
    const hostStorageRoot = path.join(root, 'home');
    const host: ComposedHost = await composeHost({
      productId: 'byok-outlook-test',
      productName: 'BYOK Outlook Test',
      releaseVersion: '0.52.0',
      storeDir: path.join(root, 'store'),
      hostStorageRoot,
      deviceCredentials: new InMemoryDeviceCredentialBackend(),
      outlookServer: outlookTestServer(),
      effectsRunner: { command: process.execPath, args: ['-e', '0'] },
      effectsToolsFetch: offlineFetch,
      onChanged: () => {},
    });
    cleanups.push(() => host.close());
    await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
    const { handlers } = host.domains;
    const store = openStore.mock.results.at(-1)!.value as HostStore;
    const conversation = await (openConversation.mock.results[0]!.value as Promise<Conversation>);
    const daemonConfig = createDaemon.mock.calls[0]![0];

    expect(daemonConfig.deviceAssertion?.audiences).toContain(OUTLOOK_TOOLSET_AUDIENCE);
    expect(daemonConfig.hostReservedToolsets?.[OUTLOOK_TOOLSET_ID]).toBeDefined();

    // Rules: agenda is read/allow; create_draft is write/allow.
    const rules = daemonConfig.resolveOfferOptions?.({} as never)?.mcpToolRules ?? [];
    expect(rules.filter(rule => rule.server === OUTLOOK_TOOLSET_ID)).toEqual([
      { server: OUTLOOK_TOOLSET_ID, tool: OUTLOOK_CREATE_DRAFT_TOOL, access: 'write', decision: 'allow' },
      { server: OUTLOOK_TOOLSET_ID, tool: OUTLOOK_AGENDA_TOOL, access: 'read', decision: 'allow' },
    ]);

    // Reserved toolset id cannot be claimed by a user toolset.
    const beforeToolsets = await handlers['settings.toolsets'](undefined);
    await expect(host.toolsets.saveToolset({
      id: OUTLOOK_TOOLSET_ID,
      config: { mcpServers: { free: { command: process.execPath, args: ['-e', '0'] } } },
      expectedRevision: beforeToolsets.revision,
    })).resolves.toMatchObject({ ok: false, code: 'mcp_toolset_reserved_server' });

    // tools/list probe without task context works.
    const serverCfg = daemonConfig.hostReservedToolsets![OUTLOOK_TOOLSET_ID]!.mcpServers[OUTLOOK_TOOLSET_ID]!;
    if ('command' in serverCfg) {
      const probe = await probeMcpTools(serverCfg.command, serverCfg.args ?? []);
      expect(probe.result?.tools?.map(t => t.name)).toEqual([OUTLOOK_CREATE_DRAFT_TOOL, OUTLOOK_AGENDA_TOOL]);
    }

    await handlers['settings.setProviders']({
      configuration: {
        coordinator: 'pi',
        overlays: { pi: { classification: { tier: 'fast', capabilities: ['coding'] } } },
      },
    });
    await handlers['bot.save']({ ...WRITER, autonomy: 'auto' });
    const { threadId } = await handlers['thread.open']({ requestId: 'ol-t1', botId: WRITER.id, title: 'Mail', provider: 'pi' });
    const { turnId } = await handlers['thread.send']({ actionId: 'a1', botId: WRITER.id, threadId, text: 'Draft an email' });
    const start = await vi.waitFor(() => {
      const taskId = conversation.bot.core.intent(turnId)?.taskId;
      const found = adapter.starts.find(input => input.manifest.taskId === taskId);
      if (!found) throw new Error(`Turn ${turnId} not started yet`);
      return found;
    }, { timeout: 15_000 });
    const request = await connectTestMcp(start, OUTLOOK_TOOLSET_ID);
    const call = (name: string, args: Record<string, unknown> = {}) =>
      request<McpReply>('tools/call', { name, arguments: args });

    const listed = await request<McpReply>('tools/list');
    expect(listed.result?.tools).toMatchObject([
      { name: OUTLOOK_CREATE_DRAFT_TOOL, inputSchema: OUTLOOK_CREATE_DRAFT_INPUT_SCHEMA },
      { name: OUTLOOK_AGENDA_TOOL, inputSchema: OUTLOOK_AGENDA_INPUT_SCHEMA },
    ]);

    // Switch off -> connector_off.
    const offDraft = await call(OUTLOOK_CREATE_DRAFT_TOOL, { subject: 'Hi', body: 'Hello' });
    expect(offDraft.result?.isError).toBe(true);
    expect(JSON.parse(offDraft.result!.content![0]!.text)).toMatchObject({ error: 'connector_off' });

    const offAgenda = await call(OUTLOOK_AGENDA_TOOL, { from: '2026-12-12', to: '2026-12-13' });
    expect(offAgenda.result?.isError).toBe(true);
    expect(JSON.parse(offAgenda.result!.content![0]!.text)).toMatchObject({ error: 'connector_off' });

    // Switch on without Microsoft connection -> outlook_not_connected.
    store.setBotConnector(WRITER.id, 'outlook', true);
    const noConn = await call(OUTLOOK_CREATE_DRAFT_TOOL, { subject: 'Hi', body: 'Hello' });
    expect(noConn.result?.isError).toBe(true);
    expect(JSON.parse(noConn.result!.content![0]!.text)).toMatchObject({ error: 'outlook_not_connected' });
  });

  it('enforces Outlook grant, converts Markdown to HTML for createDraft, returns webLink, and validates agenda span', async () => {
    const graphCalls: { method: string; url: URL; body: string }[] = [];
    let includeWebLink = true;
    let denyRefresh = false;
    let now = 1000;
    let grantedScopes = '';
    const graphServer = await listenEphemeralLoopback((request, response) => {
      const serve = async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString();
        const url = new URL(request.url!, graphServer.url);
        graphCalls.push({ method: request.method!, url, body });
        const json = (value: object, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
        if (url.pathname === '/common/oauth2/v2.0/authorize') {
          grantedScopes = url.searchParams.get('scope')!;
          const callback = new URL(url.searchParams.get('redirect_uri')!);
          callback.searchParams.set('state', url.searchParams.get('state')!);
          callback.searchParams.set('code', 'code-1');
          response.writeHead(302, { Location: callback.href }).end();
        } else if (url.pathname === '/common/oauth2/v2.0/token') {
          const form = new URLSearchParams(body);
          if (form.get('grant_type') === 'refresh_token' && denyRefresh) {
            json({ error: 'invalid_grant' }, 400);
          } else {
            json({ access_token: 'tok-1', refresh_token: 'ref-1', expires_in: 30, scope: grantedScopes });
          }
        } else if (url.pathname === '/v1.0/me') {
          json({ id: 'ms-user', mail: 'owner@example.com', userPrincipalName: 'owner@example.com' });
        } else if (url.pathname === '/v1.0/me/messages' && request.method === 'POST') {
          json(includeWebLink ? { id: 'draft-1', webLink: 'https://outlook.office.com/mail/drafts/id/draft-1' } : { id: 'draft-2' }, 201);
        } else if (url.pathname === '/v1.0/me/calendarView' && request.method === 'GET') {
          json({
            value: [{
              id: 'ev-1', subject: 'Standup', isAllDay: false,
              start: { dateTime: '2026-12-12T09:00:00', timeZone: 'UTC' },
              end: { dateTime: '2026-12-12T09:30:00', timeZone: 'UTC' },
            }],
          });
        } else {
          json({ error: { message: `Unexpected ${request.method} ${url.pathname}` } }, 500);
        }
      };
      void serve().catch(error => response.writeHead(500).end(String(error)));
    });
    cleanups.push(graphServer.close);

    const store = HostStore.open(':memory:');
    cleanups.push(async () => store.close());
    store.saveBot(WRITER, () => {});
    const secrets = new InMemorySecretStore();
    let finishLogin!: (event: OAuthLoginEvent) => void;
    let loginDone = new Promise<OAuthLoginEvent>(resolve => { finishLogin = resolve; });
    const microsoft = new MicrosoftConnection({
      oauth: new MicrosoftOAuth({
        clientId: 'ms-client',
        origin: graphServer.url,
        graphOrigin: graphServer.url,
        openBrowser: async url => { await (await fetch(url)).text(); },
      }),
      store, secrets, credentialName: 'ms-outlook-test', externalOrigins: MICROSOFT_LINK_ORIGINS,
      now: () => now, shutdownSignal: new AbortController().signal, changed: () => {},
      onAuthEvent: event => {
        if (event.state === 'succeeded' || event.state === 'failed' || event.state === 'cancelled') finishLogin(event);
      },
    });
    cleanups.push(async () => { await microsoft.cancel(); });
    const signIn = async (services: MicrosoftService[]) => {
      loginDone = new Promise<OAuthLoginEvent>(resolve => { finishLogin = resolve; });
      microsoft.connect({ services, mode: 'browser', locale: 'en' });
      expect(await loginDone).toMatchObject({ state: 'succeeded' });
    };

    const serverUrl = 'http://127.0.0.1:4321';
    const productId = 'byok-outlook-unit';
    const server = createByokServer({ productId, storage: { kind: 'sqlite', path: ':memory:' }, hostMcpTaskContext: { enabled: true } });
    cleanups.push(() => server.close());
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const { code: pairingCode } = await server.pairing.createPairingCode({ productId });
    const pairing = await server.hono.request('/byok/pair', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pairingCode, deviceName: 'outlook-test', devicePublicKey: publicKey.export({ format: 'jwk' }).x, expectedDeviceDigest: null }),
    });
    expect(pairing.status).toBe(200);
    const { deviceId, accessToken } = await pairing.json() as { deviceId: string; accessToken: string };
    const agentRef = { agentId: WRITER.id, profileRevision: '1' };
    const send = async (envelope: Envelope) => {
      const response = await server.hono.request('/byok/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({ messages: [envelope] }),
      });
      expect(response.status).toBe(200);
    };
    await send(createEnvelope('conn.hello', {
      deviceId, productId, protocolVersions: [PROTOCOL_VERSION],
      capabilities: ['agent-home-contract', 'toolset-selection'],
      harnesses: [{ id: 'pi', capabilities: {
        steer: false, resume: true, approvalInteractive: false, selectionModes: ['device-default'], effort: false,
      } }],
    }));
    const taskId = 'task-1';
    await server.dispatch({
      taskId, deviceId, agentRef, instruction: 'outlook test', target: { lane: 'auto' },
      sessionRef: 'session-1', requiredToolsets: [OUTLOOK_TOOLSET_ID],
    });
    await send(createEnvelope('task.claim', { deviceId, agentRef, executor: { id: 'pi' } }, { taskId }));
    await send(createEnvelope('task.started', {}, { taskId }));
    const mintAssertion = () => {
      const issued = Date.now();
      const claims: TaskAssertionClaims = {
        version: 1,
        issuer: new URL(serverUrl).origin,
        productId,
        deviceId,
        audience: OUTLOOK_TOOLSET_AUDIENCE,
        jti: randomBytes(16).toString('base64url'),
        issuedAt: new Date(issued).toISOString(),
        expiresAt: new Date(issued + 60_000).toISOString(),
        taskId,
        agentRef,
        toolsetId: OUTLOOK_TOOLSET_ID,
      };
      return {
        schema: TASK_ASSERTION_SCHEMA_ID,
        algorithm: 'ed25519',
        protected: claims,
        signature: sign(null, taskAssertionSigningInput(claims), privateKey).toString('base64url'),
      };
    };
    const service = new OutlookService({
      server,
      serverUrl,
      callerOf: () => ({
        activeTurn: () => ({ id: 'turn-1', botId: WRITER.id, threadId: `main:${WRITER.id}`, source: 'user' }),
        inputRoot: () => undefined,
      }),
      store,
      microsoft,
      outlook: new Outlook(microsoft, graphServer.url),
    });
    cleanups.push(() => service.close());

    const post = async (route: string, args: unknown) => {
      const handler = route === OUTLOOK_CREATE_DRAFT_ROUTE ? service.createDraft : service.agenda;
      const res = await handler(new Request(`${serverUrl}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assertion: mintAssertion(), arguments: args }),
      }));
      expect(res.status).toBe(200);
      return await res.json() as { ok: boolean; value?: Record<string, unknown>; failure?: { error: string; message: string } };
    };

    // Connected with OneDrive only (no Outlook grant) + switch on -> outlook_not_connected.
    await signIn(['onedrive']);
    store.setBotConnector(WRITER.id, 'outlook', true);
    expect(await post(OUTLOOK_CREATE_DRAFT_ROUTE, { subject: 'Hi', body: 'Hello' }))
      .toMatchObject({ ok: false, failure: { error: 'outlook_not_connected' } });

    // Grant Outlook, then turn switch off -> connector_off.
    await signIn(['outlook']);
    store.setBotConnector(WRITER.id, 'outlook', false);
    expect(await post(OUTLOOK_CREATE_DRAFT_ROUTE, { subject: 'Hi', body: 'Hello' }))
      .toMatchObject({ ok: false, failure: { error: 'connector_off' } });

    // Turn switch on -> createDraft succeeds with HTML body and webLink, never sends.
    store.setBotConnector(WRITER.id, 'outlook', true);
    const created = await post(OUTLOOK_CREATE_DRAFT_ROUTE, {
      to: ['alice@example.com', 'bob@example.com'],
      subject: 'Status Update',
      body: '# Hello\n\nSee **notes** below.',
    });
    expect(created).toEqual({ ok: true, value: { webLink: 'https://outlook.office.com/mail/drafts/id/draft-1' } });
    const draftCall = graphCalls.find(call => call.url.pathname === '/v1.0/me/messages')!;
    expect(JSON.parse(draftCall.body)).toEqual({
      subject: 'Status Update',
      body: { contentType: 'HTML', content: '<h1>Hello</h1>\n<p>See <strong>notes</strong> below.</p>' },
      toRecipients: [{ emailAddress: { address: 'alice@example.com' } }, { emailAddress: { address: 'bob@example.com' } }],
    });
    expect(graphCalls.some(call => call.url.pathname.includes('sendMail'))).toBe(false);

    // When Graph omits webLink, returns {}.
    includeWebLink = false;
    expect(await post(OUTLOOK_CREATE_DRAFT_ROUTE, { subject: 'Plain', body: 'Body' })).toEqual({ ok: true, value: {} });

    // Validation bounds on createDraft.
    expect(await post(OUTLOOK_CREATE_DRAFT_ROUTE, {
      to: Array.from({ length: OUTLOOK_LIMITS.maxRecipients + 1 }, (_, i) => `u${i}@example.com`),
      subject: 'Too many',
      body: 'Body',
    })).toMatchObject({ ok: false, failure: { error: 'invalid_arguments' } });
    expect(await post(OUTLOOK_CREATE_DRAFT_ROUTE, { to: ['not-an-email'], subject: 'Bad', body: 'Body' }))
      .toMatchObject({ ok: false, failure: { error: 'invalid_arguments' } });
    expect(await post(OUTLOOK_CREATE_DRAFT_ROUTE, { subject: 's'.repeat(OUTLOOK_LIMITS.maxSubjectChars + 1), body: 'Body' }))
      .toMatchObject({ ok: false, failure: { error: 'invalid_arguments' } });
    expect(await post(OUTLOOK_CREATE_DRAFT_ROUTE, { subject: 'Large', body: 'é'.repeat(OUTLOOK_LIMITS.maxBodyBytes / 2 + 1) }))
      .toMatchObject({ ok: false, failure: { error: 'invalid_arguments' } });

    // Agenda with ISO date strings and ISO datetimes, and 31-day span limit.
    const agenda = await post(OUTLOOK_AGENDA_ROUTE, { from: '2026-12-12', to: '2026-12-19' });
    expect(agenda).toEqual({
      ok: true,
      value: {
        events: [{
          id: 'ev-1', subject: 'Standup', isAllDay: false,
          start: { dateTime: '2026-12-12T09:00:00', timeZone: 'UTC' },
          end: { dateTime: '2026-12-12T09:30:00', timeZone: 'UTC' },
        }],
      },
    });
    const calendarCall = graphCalls.at(-1)!;
    expect(calendarCall.url.searchParams.get('startDateTime')).toBe('2026-12-12T00:00:00Z');
    expect(calendarCall.url.searchParams.get('endDateTime')).toBe('2026-12-19T00:00:00Z');

    // Span > 31 days or reversed range refused.
    expect(await post(OUTLOOK_AGENDA_ROUTE, { from: '2026-12-01', to: '2027-01-02' }))
      .toMatchObject({ ok: false, failure: { error: 'invalid_arguments' } });
    expect(await post(OUTLOOK_AGENDA_ROUTE, { from: '2026-12-12T12:00:00Z', to: '2026-12-12T12:00:00Z' }))
      .toMatchObject({ ok: false, failure: { error: 'invalid_arguments' } });

    // Expired refresh grant maps to outlook_not_connected.
    denyRefresh = true;
    now += 30_001;
    expect(await post(OUTLOOK_AGENDA_ROUTE, { from: '2026-12-12', to: '2026-12-13' }))
      .toMatchObject({ ok: false, failure: { error: 'outlook_not_connected' } });
  });
});
