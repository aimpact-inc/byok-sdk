import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdkClient from '@byok-sdk/client';
import * as runtimeAdapters from '@byok-sdk/client/adapters';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/client/testing';
import * as sdkServer from '@byok-sdk/server';
import { mainThreadId } from '@byok-sdk/bot-collaboration/rules';
import { PAGE_LIMITS, PAGE_MIME_TYPE } from '../../pages/limits.ts';
import { extractPageHtmlFromShell } from '../../pages/shell.ts';
import { connectTestMcp } from '../../test/mcp-gateway.test-support.ts';
import { DesktopResultRuntime } from '../../test/result-runtime.test-support.ts';
import { composeHost, type ComposedHost } from '../compose.ts';
import { offlineFetch } from '../effects/fake-tools.ts';
import { Conversation } from '../k8/conversation.ts';
import { HostStore } from '../store/store.ts';
import type { PageCaller } from '../store/types.ts';
import {
  CREATE_PAGE_INPUT_SCHEMA, CREATE_PAGE_TOOL, PAGE_TOOLSET_AUDIENCE, PAGE_TOOLSET_ID,
  READ_PAGE_INPUT_SCHEMA, READ_PAGE_TOOL, UPDATE_PAGE_INPUT_SCHEMA, UPDATE_PAGE_TOOL,
} from './protocol.ts';
import { pageVersionFilePath } from './service.ts';

const WRITER = { id: 'writer', name: 'Writer', role: 'Writes pages', persona: 'Concise.', model: 'pi' };

function pageTestServer() {
  const child = [
    `import { runPageMcpServer } from ${JSON.stringify(new URL('./mcp-server.ts', import.meta.url).href)};`,
    'process.exit(await runPageMcpServer(process.argv.slice(1)));',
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
  root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-pg-')));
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
    child.once('exit', code => reject(new Error(`pages child exited ${code}: ${stderr}`)));
    createInterface({ input: child.stdout }).once('line', line => resolve(JSON.parse(line) as McpReply));
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}\n');
  });
}

async function openHost() {
  const adapter = new DesktopResultRuntime();
  vi.spyOn(runtimeAdapters, 'createRuntimeAdapters').mockReturnValue([adapter]);
  const openStore = vi.spyOn(HostStore, 'open');
  const openConversation = vi.spyOn(Conversation, 'open');
  const createDaemon = vi.spyOn(sdkClient, 'createDaemonWithAdapters');
  const hostStorageRoot = path.join(root, 'home');
  const changed = vi.fn();
  const host: ComposedHost = await composeHost({
    productId: 'byok-pages-test',
    productName: 'BYOK Pages Test',
    releaseVersion: '0.52.0',
    storeDir: path.join(root, 'store'),
    hostStorageRoot,
    deviceCredentials: new InMemoryDeviceCredentialBackend(),
    pageServer: pageTestServer(),
    effectsRunner: { command: process.execPath, args: ['-e', '0'] },
    effectsToolsFetch: offlineFetch,
    onChanged: changed,
  });
  let closed: Promise<void> | undefined;
  const close = () => closed ??= host.close();
  cleanups.push(close);
  await host.daemon.whenOpen({ signal: AbortSignal.timeout(5000) });
  const { handlers } = host.domains;
  const store = openStore.mock.results.at(-1)!.value as HostStore;
  const conversation = await (openConversation.mock.results[0]!.value as Promise<Conversation>);
  const daemonConfig = createDaemon.mock.calls[0]![0];
  await handlers['settings.setProviders']({
    configuration: {
      coordinator: 'pi',
      overlays: { pi: { classification: { tier: 'fast', capabilities: ['coding'] } } },
    },
  });
  await handlers['bot.save']({ ...WRITER, autonomy: 'auto' });
  const { threadId } = await handlers['thread.open']({ requestId: 'pages-t1', botId: WRITER.id, title: 'Pages', provider: 'pi' });

  const sendTurn = async (actionId: string) => {
    const { turnId } = await handlers['thread.send']({ actionId, botId: WRITER.id, threadId, text: actionId });
    const start = await vi.waitFor(() => {
      const taskId = conversation.bot.core.intent(turnId)?.taskId;
      const found = adapter.starts.find(input => input.manifest.taskId === taskId);
      if (!found) throw new Error(`Turn ${turnId} not started yet`);
      return found;
    }, { timeout: 15_000 });
    const request = await connectTestMcp(start, PAGE_TOOLSET_ID);
    const call = (name: string, args: Record<string, unknown> = {}) =>
      request<McpReply>('tools/call', { name, arguments: args });
    return { turnId, start, request, call };
  };

  return { host, handlers, store, hostStorageRoot, threadId, changed, daemonConfig, sendTurn };
}

describe('pages Host toolset, storage, transcript, library, and bot.pageFile', { timeout: 60_000 }, () => {
  it('registers byok-desktop-pages with read/write rules, serves CRUD + edits + baseVersion conflict + turn cap, and exposes page items & bot.pageFile', async () => {
    const { host, handlers, hostStorageRoot, threadId, changed, daemonConfig, sendTurn } = await openHost();
    expect(daemonConfig.deviceAssertion?.audiences).toContain(PAGE_TOOLSET_AUDIENCE);
    expect(daemonConfig.hostReservedToolsets?.[PAGE_TOOLSET_ID]).toBeDefined();

    // Access rules: read_page is read, create_page and update_page are allowed writes.
    const rules = daemonConfig.resolveOfferOptions?.({} as never)?.mcpToolRules ?? [];
    expect(rules.filter(rule => rule.server === PAGE_TOOLSET_ID)).toEqual([
      { server: PAGE_TOOLSET_ID, tool: CREATE_PAGE_TOOL, access: 'write', decision: 'allow' },
      { server: PAGE_TOOLSET_ID, tool: UPDATE_PAGE_TOOL, access: 'write', decision: 'allow' },
      { server: PAGE_TOOLSET_ID, tool: READ_PAGE_TOOL, access: 'read', decision: 'allow' },
    ]);

    // Toolset id cannot be claimed by a user toolset.
    const beforeToolsets = await handlers['settings.toolsets'](undefined);
    await expect(host.toolsets.saveToolset({
      id: PAGE_TOOLSET_ID,
      config: { mcpServers: { free: { command: process.execPath, args: ['-e', '0'] } } },
      expectedRevision: beforeToolsets.revision,
    })).resolves.toMatchObject({ ok: false, code: 'mcp_toolset_reserved_server' });

    const turn = await sendTurn('turn-1');
    const listed = await turn.request<McpReply>('tools/list');
    expect(listed.result?.tools).toMatchObject([
      { name: CREATE_PAGE_TOOL, inputSchema: CREATE_PAGE_INPUT_SCHEMA },
      { name: UPDATE_PAGE_TOOL, inputSchema: UPDATE_PAGE_INPUT_SCHEMA },
      { name: READ_PAGE_TOOL, inputSchema: READ_PAGE_INPUT_SCHEMA },
    ]);
    for (const tool of listed.result?.tools ?? []) {
      expect(tool.description).toMatch(/free-form pages and apps/i);
      expect(tool.description).toMatch(/widgets and reports/i);
    }

    // tools/list probe without context path works too.
    const serverCfg = daemonConfig.hostReservedToolsets![PAGE_TOOLSET_ID]!.mcpServers[PAGE_TOOLSET_ID]!;
    if ('command' in serverCfg) {
      const probe = await probeMcpTools(serverCfg.command, serverCfg.args ?? []);
      expect(probe.result?.tools?.map(t => t.name)).toEqual([CREATE_PAGE_TOOL, UPDATE_PAGE_TOOL, READ_PAGE_TOOL]);
    }

    // 1st write: create_page
    changed.mockClear();
    const v1Html = '<!DOCTYPE html><h1>Compound Calculator</h1><p>Rate: 5%</p>';
    const created = await turn.call(CREATE_PAGE_TOOL, { title: 'Compound Calculator', html: v1Html });
    expect(created.result?.isError).toBeFalsy();
    expect(created.result?.structuredContent).toEqual({ pageId: 1, version: 1 });
    expect(changed).toHaveBeenCalled();

    const v1Path = pageVersionFilePath(hostStorageRoot, WRITER.id, 1, 1);
    const v1Shell = await readFile(v1Path, 'utf8');
    expect(extractPageHtmlFromShell(v1Shell)).toBe(v1Html);

    // store.sqlite keeps metadata only (no HTML column in pages / page_versions).
    const db = new DatabaseSync(path.join(hostStorageRoot, 'host', 'store.sqlite'), { readOnly: true });
    try {
      const pageCols = (db.prepare('PRAGMA table_info(pages)').all() as { name: string }[]).map(c => c.name);
      const verCols = (db.prepare('PRAGMA table_info(page_versions)').all() as { name: string }[]).map(c => c.name);
      expect(pageCols).not.toContain('html');
      expect(verCols).not.toContain('html');
    } finally {
      db.close();
    }

    // read_page list and detail
    const listRes = await turn.call(READ_PAGE_TOOL, {});
    expect(listRes.result?.structuredContent).toEqual({
      pages: [{ pageId: 1, title: 'Compound Calculator', version: 1 }],
    });
    const detailRes = await turn.call(READ_PAGE_TOOL, { pageId: 1 });
    expect(detailRes.result?.structuredContent).toEqual({
      pageId: 1,
      title: 'Compound Calculator',
      version: 1,
      mimeType: PAGE_MIME_TYPE,
      html: v1Html,
    });

    // 2nd write: update_page via edits
    const updatedEdits = await turn.call(UPDATE_PAGE_TOOL, {
      pageId: 1,
      baseVersion: 1,
      edits: [{ find: 'Rate: 5%', replace: 'Rate: 7%' }],
      note: 'Raise default rate',
    });
    expect(updatedEdits.result?.structuredContent).toEqual({ pageId: 1, version: 2 });
    const v2Path = pageVersionFilePath(hostStorageRoot, WRITER.id, 1, 2);
    expect(extractPageHtmlFromShell(await readFile(v2Path, 'utf8'))).toBe('<!DOCTYPE html><h1>Compound Calculator</h1><p>Rate: 7%</p>');
    // v1 shell file remains immutable.
    expect(await readFile(v1Path, 'utf8')).toBe(v1Shell);

    // Stale baseVersion fails closed with PAGE_VERSION_CONFLICT and currentVersion (does not spend write quota).
    const conflict = await turn.call(UPDATE_PAGE_TOOL, {
      pageId: 1,
      baseVersion: 1,
      html: '<p>stale</p>',
    });
    expect(conflict.result?.isError).toBe(true);
    expect(JSON.parse(conflict.result!.content![0]!.text)).toMatchObject({
      error: 'PAGE_VERSION_CONFLICT',
      currentVersion: 2,
    });

    // 3rd write: update_page via full html; 4th write: second page; 5th write hits per-Turn cap (4).
    expect((await turn.call(UPDATE_PAGE_TOOL, { pageId: 1, baseVersion: 2, html: '<p>v3</p>' })).result?.structuredContent)
      .toEqual({ pageId: 1, version: 3 });
    expect((await turn.call(CREATE_PAGE_TOOL, { title: 'Second Page', html: '<p>two</p>' })).result?.structuredContent)
      .toEqual({ pageId: 2, version: 1 });
    const overTurn = await turn.call(CREATE_PAGE_TOOL, { title: 'Fifth Write', html: '<p>no</p>' });
    expect(overTurn.result?.isError).toBe(true);
    expect(JSON.parse(overTurn.result!.content![0]!.text)).toMatchObject({ error: 'PAGE_TURN_LIMIT' });

    // Transcript (`board.view`) places kind: 'page' with key 'g<pageId>' and orders artifacts newest-first.
    const view = await handlers['board.view']({ botId: WRITER.id, threadId });
    const pageItems = view.thread!.items.filter(item => item.kind === 'page');
    expect(pageItems).toMatchObject([
      { kind: 'page', key: 'g1', pageId: 1, title: 'Compound Calculator', version: 3, folded: false },
      { kind: 'page', key: 'g2', pageId: 2, title: 'Second Page', version: 1, folded: false },
    ]);
    expect(pageItems[0]!.versions).toHaveLength(3);
    expect(pageItems[0]!.versions[1]).toMatchObject({ version: 2, note: 'Raise default rate' });
    expect(view.thread!.artifacts).toEqual(['g2', 'g1']);

    // bot.library includes the Bot's pages in newest-first order.
    const library = await handlers['bot.library']({ botId: WRITER.id });
    expect(library.threads).toHaveLength(1);
    expect(library.threads[0]!.artifacts.map(item => item.key)).toEqual(['g2', 'g1']);

    // Shell-only bot.pageFile resolves latest or explicit version and rejects unknown version/page.
    expect(await handlers['bot.pageFile']({ botId: WRITER.id, pageId: 1 })).toEqual({
      path: pageVersionFilePath(hostStorageRoot, WRITER.id, 1, 3),
      name: 'Compound Calculator-v3.html',
    });
    expect(await handlers['bot.pageFile']({ botId: WRITER.id, pageId: 1, version: 1 })).toEqual({
      path: v1Path,
      name: 'Compound Calculator-v1.html',
    });
    await expect(handlers['bot.pageFile']({ botId: WRITER.id, pageId: 1, version: 9 })).rejects.toMatchObject({
      code: 'invalid_params',
    });
    await expect(handlers['bot.pageFile']({ botId: WRITER.id, pageId: 99 })).rejects.toMatchObject({
      code: 'invalid_params',
    });
  });

  it('reads back a near-512 KiB HTML page over stdio MCP without hitting the 1 MiB outbound frame limit', async () => {
    const { sendTurn } = await openHost();
    const turn = await sendTurn('turn-large');
    const chunk = '<div class="row" data-k="1">value</div>\n';
    const largeHtml = chunk.repeat(Math.floor((500 * 1024) / chunk.length));
    const createdLarge = await turn.call(CREATE_PAGE_TOOL, { title: 'Large Page', html: largeHtml });
    expect(createdLarge.result?.isError).toBeFalsy();
    const largePageId = (createdLarge.result?.structuredContent as { pageId: number }).pageId;
    const readLarge = await turn.call(READ_PAGE_TOOL, { pageId: largePageId });
    expect(readLarge.result?.isError).toBeFalsy();
    expect(readLarge.result?.structuredContent).toEqual({
      pageId: largePageId,
      title: 'Large Page',
      version: 1,
      mimeType: PAGE_MIME_TYPE,
      html: largeHtml,
    });
    expect(readLarge.result?.content?.[0]?.text).not.toContain(largeHtml);
  });
});

describe('pages Claude publishes with its own Artifact tool (#3384)', { timeout: 60_000 }, () => {
  it('keeps each publish as a page version, and refuses beforehand what the library could not keep', async () => {
    const { handlers, hostStorageRoot, threadId, changed, daemonConfig, sendTurn } = await openHost();
    const turn = await sendTurn('turn-artifact');
    const { taskId, agentRef } = turn.start.manifest;
    const artifacts = daemonConfig.resolveOfferOptions!({ taskId, agentRef: agentRef! })!.nativeArtifacts!;
    const url = 'https://claude.ai/artifact/synthetic';

    expect(await artifacts.admit({ html: '<p>v1</p>' })).toBeUndefined();
    changed.mockClear();
    await artifacts.published({ html: '<p>v1</p>', url, title: 'Rates' });
    expect(changed).toHaveBeenCalled();
    expect(extractPageHtmlFromShell(await readFile(pageVersionFilePath(hostStorageRoot, WRITER.id, 1, 1), 'utf8'))).toBe('<p>v1</p>');
    expect((await turn.call(READ_PAGE_TOOL, { pageId: 1 })).result?.structuredContent)
      .toMatchObject({ title: 'Rates', version: 1, html: '<p>v1</p>', artifactUrl: url });

    // Another model edits the saved page; the next publish to the same address goes on from there.
    expect((await turn.call(UPDATE_PAGE_TOOL, { pageId: 1, baseVersion: 1, html: '<p>v2</p>' })).result?.structuredContent)
      .toEqual({ pageId: 1, version: 2 });
    await artifacts.published({ html: '<p>v3</p>', url, title: 'Rates' });
    const view = await handlers['board.view']({ botId: WRITER.id, threadId });
    expect(view.thread!.items.filter(item => item.kind === 'page')).toMatchObject([{ pageId: 1, title: 'Rates', version: 3 }]);

    for (const src of ['https://cdn.example/x.js', 'app.js', 'https&#58;//cdn.example/x.js']) {
      expect(await artifacts.admit({ html: `<script defer src="${src}"></script>` })).toMatch(/inline/);
    }
    expect(await artifacts.admit({ html: 'x'.repeat(PAGE_LIMITS.htmlMaxBytes + 1) })).toMatch(/limit/);
    const db = new DatabaseSync(path.join(hostStorageRoot, 'host', 'store.sqlite'));
    db.prepare('UPDATE pages SET current_version = ? WHERE id = 1').run(PAGE_LIMITS.versionsPerPage);
    db.close();
    await artifacts.published({ html: '<p>v4</p>', url });
    expect((await turn.call(READ_PAGE_TOOL, {})).result?.structuredContent)
      .toMatchObject({ pages: expect.arrayContaining([{ pageId: 2, title: 'Claude Artifact', version: 1 }]) });
    expect(await artifacts.admit({ html: '<p>v5</p>', url })).toMatch(/limit of 4 page writes/);
  });
});

describe('HostStore page quotas (versionsPerPage, pagesPerBot, botTotalBytes)', () => {
  const callerFor = (turnId: string, botId = 'b1', threadId = mainThreadId(botId)): PageCaller => ({
    activeTurn: () => ({ id: turnId, botId, threadId, source: 'user' }),
    inputRoot: () => undefined,
  });

  it('enforces 50 versions per page, 100 pages per Bot, and 50 MiB total per Bot', async () => {
    const dir = path.join(root, 'quota-store');
    await mkdir(dir, { recursive: true });
    const store = HostStore.open(path.join(dir, 'store.sqlite'));
    cleanups.push(() => store.close());

    // 1. 50 versions per page (across turns so per-Turn cap does not trigger first).
    let turnSeq = 0;
    const nextCaller = (botId: string) => callerFor(`t-${++turnSeq}`, botId);
    const noopWrite = () => () => {};

    expect(store.createPage(nextCaller('b-ver'), { title: 'V', bytes: 100 }, noopWrite)).toEqual({
      ok: true, value: { pageId: 1, version: 1 },
    });
    for (let version = 1; version < PAGE_LIMITS.versionsPerPage; version += 1) {
      const res = store.updatePage(nextCaller('b-ver'), { pageId: 1, baseVersion: version }, () => ({
        ok: true, value: { bytes: 100, write: noopWrite },
      }));
      expect(res).toEqual({ ok: true, value: { pageId: 1, version: version + 1 } });
    }
    expect(store.updatePage(nextCaller('b-ver'), { pageId: 1, baseVersion: PAGE_LIMITS.versionsPerPage }, () => ({
      ok: true, value: { bytes: 100, write: noopWrite },
    }))).toMatchObject({ ok: false, failure: { error: 'PAGE_VERSION_LIMIT' } });

    // 2. 100 pages per Bot.
    for (let i = 0; i < PAGE_LIMITS.pagesPerBot; i += 1) {
      expect(store.createPage(nextCaller('b-cnt'), { title: `P${i}`, bytes: 100 }, noopWrite)).toMatchObject({ ok: true });
    }
    expect(store.createPage(nextCaller('b-cnt'), { title: 'Over', bytes: 100 }, noopWrite)).toMatchObject({
      ok: false, failure: { error: 'PAGE_COUNT_LIMIT' },
    });

    // 3. 50 MiB total per Bot.
    const chunk = 25 * 1024 * 1024;
    expect(store.createPage(nextCaller('b-bytes'), { title: 'Half1', bytes: chunk }, noopWrite)).toMatchObject({ ok: true });
    expect(store.createPage(nextCaller('b-bytes'), { title: 'Half2', bytes: chunk }, noopWrite)).toMatchObject({ ok: true });
    expect(store.createPage(nextCaller('b-bytes'), { title: 'OneMoreByte', bytes: 1 }, noopWrite)).toMatchObject({
      ok: false, failure: { error: 'PAGE_STORAGE_LIMIT' },
    });
  });
});
