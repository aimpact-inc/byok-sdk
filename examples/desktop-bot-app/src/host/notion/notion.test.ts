import type { McpAuthorizationEvent } from '@byok-sdk/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OsCredentialEntry } from '../../../../../packages/client/src/daemon/device-credential-store.ts';
import { McpRemoteOAuth } from '../../../../../packages/client/src/daemon/remote-mcp-oauth.ts';
import { startFakeRemoteMcp, type FakeMcpRequest } from '../../../../../packages/client/src/__tests__/fixtures/fake-remote-mcp.ts';
import { seedReport } from '../../test/report-store.test-support.ts';
import { HostStore } from '../store/store.ts';
import { createNotionDomain } from './domain.ts';
import { NotionService } from './service.ts';

function seedNotionReport(store: HostStore) {
  store.saveBot({ id: 'b1', name: 'Research Bot', role: 'Research', persona: 'Short.', model: 'pi' }, () => {});
  expect(seedReport(store, {
    activeTurn: () => ({ id: 't1', botId: 'b1', threadId: 'thread', source: 'user' }),
    inputRoot: () => undefined,
  })).toEqual({ widgetId: 'w1', reportId: 'r1' });
}

const text = (data: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

describe('Notion connector', () => {
  afterEach(() => vi.restoreAllMocks());

  it('authorizes, creates private per-Bot pages, replaces a report, attaches HTML and clears mappings on disconnect', async () => {
    let credential: string | undefined;
    vi.spyOn(OsCredentialEntry.prototype, 'read').mockImplementation(async () => credential);
    vi.spyOn(OsCredentialEntry.prototype, 'replace').mockImplementation(async value => { credential = value; });
    vi.spyOn(OsCredentialEntry.prototype, 'delete').mockImplementation(async () => { credential = undefined; });
    const store = HostStore.open(':memory:');
    seedNotionReport(store);
    const calls: FakeMcpRequest[] = [];
    const uploads: string[] = [];
    let serverUrl = '';
    let pageCount = 0;
    const gonePages = new Set<unknown>();
    let releaseSave: (() => void) | undefined;
    let saveEntered: (() => void) | undefined;
    const server = await startFakeRemoteMcp({
      tools: ['notion-create-pages', 'notion-update-page', 'notion-create-file-upload'],
      async callTool(request) {
        calls.push(request);
        switch (request.name) {
          case 'notion-create-pages': {
            const parentId = (request.arguments.parent as { page_id?: string } | undefined)?.page_id;
            if (parentId !== undefined && gonePages.has(parentId)) {
              return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'object_not_found' }) }] };
            }
            const id = `notion-${++pageCount}`;
            return text({ pages: [{ id, url: `https://www.notion.so/${id}` }] });
          }
          case 'notion-create-file-upload':
            return text({ upload_url: new URL('/upload', serverUrl).href, upload_headers: { 'x-upload-ticket': 'local' } });
          case 'notion-update-page':
            if (saveEntered) {
              const notify = saveEntered;
              saveEntered = undefined;
              notify();
              await new Promise<void>(resolve => { releaseSave = resolve; });
            }
            return gonePages.has(request.arguments.page_id)
              ? { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'object_not_found' }) }] }
              : text({ page_id: request.arguments.page_id });
        }
      },
      upload(body, headers) {
        if (headers['x-upload-ticket'] !== 'local') return { status: 'failed' };
        uploads.push(body);
        return { status: 'uploaded', suggested_markdown: `<file source="file-upload://${uploads.length}" />` };
      },
    });
    serverUrl = server.url;
    const attempts: McpAuthorizationEvent[] = [];
    let finishSignIn!: (event: McpAuthorizationEvent) => void;
    const signedIn = new Promise<McpAuthorizationEvent>(resolve => { finishSignIn = resolve; });
    const service = new NotionService({
      oauth: new McpRemoteOAuth({ productId: 'test-notion', storeDir: '/unused' }),
      store, serverUrl, productName: 'BYOK',
      readPage: async (botId, key) => botId === 'b1' && key === 'gone'
        ? { title: 'Page artifact', html: '<h1>Saved page</h1>', rev: 1 } : undefined,
      openUrl: async url => { await (await fetch(url)).text(); },
      onAuth: event => {
        attempts.push(event);
        if (event.state !== 'starting' && event.state !== 'challenge') finishSignIn(event);
      },
      changed: () => {},
    });
    const { handlers } = createNotionDomain(service);
    try {
      expect(await handlers['notion.view'](undefined)).toEqual({ state: 'none' });
      expect(await handlers['notion.connect']({ locale: 'zh' })).toEqual({ state: 'signing_in' });
      expect(await signedIn).toEqual({ state: 'succeeded' });
      expect(attempts.map(attempt => attempt.state)).toEqual(['starting', 'challenge', 'succeeded']);
      expect(await handlers['notion.view'](undefined)).toEqual({ state: 'connected' });
      const report = { botId: 'b1', artifactKey: 'r1', kind: 'report' };
      const first = await handlers['notion.save'](report);
      expect(first).toMatchObject({ pageId: 'notion-3', rev: 1 });
      expect(calls.slice(0, 3)).toEqual([
        { name: 'notion-create-pages', arguments: {
          allow_async: false, pages: [{ properties: { title: 'BYOK 作品' } }],
        } },
        { name: 'notion-create-pages', arguments: {
          allow_async: false, parent: { page_id: 'notion-1' }, pages: [{ properties: { title: 'Research Bot' } }],
        } },
        { name: 'notion-create-pages', arguments: {
          allow_async: false, parent: { page_id: 'notion-2' }, pages: [{
            properties: { title: 'Status' }, content: '## Summary\n\nQuarterly numbers.',
          }],
        } },
      ]);
      expect((await handlers['notion.save'](report)).pageId).toBe(first.pageId);
      expect(calls.at(-1)).toMatchObject({
        name: 'notion-update-page', arguments: { command: 'replace_content', page_id: first.pageId },
      });
      gonePages.add(first.pageId);
      const recreated = await handlers['notion.save'](report);
      expect(recreated.pageId).toBe('notion-4');
      expect(calls.at(-1)).toMatchObject({ name: 'notion-create-pages', arguments: { parent: { page_id: 'notion-2' } } });

      // Deleting the root and Bot grouping pages recreates the hierarchy and updates cached mappings.
      gonePages.add('notion-1');
      gonePages.add('notion-2');
      gonePages.add(recreated.pageId);
      const rebuilt = await handlers['notion.save'](report);
      expect(store.notionRoot()).toBe('notion-5');
      expect(store.notionBotPage('b1')).toBe('notion-6');
      expect(rebuilt.pageId).toBe('notion-7');
      expect(calls.at(-1)).toMatchObject({ name: 'notion-create-pages', arguments: { parent: { page_id: 'notion-6' } } });

      const page = { botId: 'b1', artifactKey: 'gone', kind: 'page' };
      const savedPage = await handlers['notion.save'](page);
      expect(uploads[0]).toContain('<h1>Saved page</h1>');
      expect(calls.at(-1)).toMatchObject({
        name: 'notion-create-pages', arguments: { parent: { page_id: 'notion-6' }, pages: [{ content: '<file source="file-upload://1" />' }] },
      });
      expect((await handlers['notion.save'](page)).pageId).toBe(savedPage.pageId);
      expect(calls.at(-1)).toMatchObject({
        name: 'notion-update-page', arguments: { new_str: '<file source="file-upload://2" />', page_id: savedPage.pageId },
      });
      expect((await handlers['notion.saved']({ botId: 'b1' })).map(row => [row.pageId, row.rev]).sort()).toEqual([['notion-7', 1], ['notion-8', 1]]);
      store.setBotConnector('b1', 'notion', true);

      // Closing drains an in-flight save before returning so store.close() never races with setNotionSaved().
      const entered = new Promise<void>(resolve => { saveEntered = resolve; });
      const inflight = handlers['notion.save'](report);
      await entered;
      let closed = false;
      const closing = service.close().then(() => { closed = true; });
      await Promise.resolve();
      expect(closed).toBe(false);
      await expect(handlers['notion.save'](report)).rejects.toMatchObject({ code: 'invalid_params', message: 'notion_closing' });
      releaseSave?.();
      await expect(inflight).resolves.toMatchObject({ pageId: 'notion-7' });
      await closing;
      expect(closed).toBe(true);
    } finally {
      await service.close();
      server.close();
      store.close();
    }
  });

  it('revokes consent and clears local Notion mappings and switches on disconnect', async () => {
    let credential: string | undefined;
    vi.spyOn(OsCredentialEntry.prototype, 'read').mockImplementation(async () => credential);
    vi.spyOn(OsCredentialEntry.prototype, 'replace').mockImplementation(async value => { credential = value; });
    vi.spyOn(OsCredentialEntry.prototype, 'delete').mockImplementation(async () => { credential = undefined; });
    const store = HostStore.open(':memory:');
    seedNotionReport(store);
    let pageCount = 0;
    const server = await startFakeRemoteMcp({
      tools: ['notion-create-pages', 'notion-update-page', 'notion-create-file-upload'],
      callTool() {
        const id = `notion-${++pageCount}`;
        return text({ pages: [{ id, url: `https://www.notion.so/${id}` }] });
      },
    });
    let finishSignIn!: (event: McpAuthorizationEvent) => void;
    const signedIn = new Promise<McpAuthorizationEvent>(resolve => { finishSignIn = resolve; });
    const service = new NotionService({
      oauth: new McpRemoteOAuth({ productId: 'test-notion-disconnect', storeDir: '/unused' }),
      store, serverUrl: server.url, productName: 'BYOK',
      openUrl: async url => { await (await fetch(url)).text(); },
      onAuth: event => { if (event.state !== 'starting' && event.state !== 'challenge') finishSignIn(event); },
      changed: () => {},
    });
    const { handlers } = createNotionDomain(service);
    try {
      await handlers['notion.connect']({ locale: 'en' });
      expect(await signedIn).toEqual({ state: 'succeeded' });
      await handlers['notion.save']({ botId: 'b1', artifactKey: 'r1', kind: 'report' });
      store.setBotConnector('b1', 'notion', true);
      expect(await handlers['notion.disconnect'](undefined)).toEqual({ state: 'none' });
      expect(server.revoked).toEqual(['refresh-1']);
      expect(await handlers['notion.saved']({ botId: 'b1' })).toEqual([]);
      expect(store.botConnectors('b1')).toEqual([]);
    } finally {
      await service.close();
      server.close();
      store.close();
    }
  });
});
