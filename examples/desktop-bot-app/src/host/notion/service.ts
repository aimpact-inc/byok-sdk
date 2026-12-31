import type { McpAuthorizationEvent, McpRemoteConnectionState, NotionArtifactRef, NotionLocale, NotionSaved, NotionView } from '../../bridge/domains/notion.ts';
import type { McpRemoteAuthRequirement } from '@byok-sdk/device';
import type { McpRemoteClient } from '@byok-sdk/runtime';

export interface McpRemoteOAuthLike {
  authorize(options: { readonly serverUrl: string; readonly openUrl: (url: string) => void | Promise<void>; readonly onProgress?: (event: McpAuthorizationEvent) => void; readonly signal?: AbortSignal }): Promise<McpAuthorizationEvent>;
  status(serverUrl: string): Promise<McpRemoteConnectionState>;
  connect(serverUrl: string, signal?: AbortSignal): Promise<McpRemoteClient>;
  disconnect(serverUrl: string): Promise<void>;
  probe(serverUrl: string, signal?: AbortSignal): Promise<McpRemoteAuthRequirement>;
}
type McpRemoteOAuth = McpRemoteOAuthLike;
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostStore } from '../store/store.ts';
import { NotionApi, NotionPageGoneError } from './api.ts';
import { reportMarkdown, type ReportBlockMarkdownRenderer } from '../../widgets/report-markdown.ts';

export const NOTION_MCP_URL = 'https://mcp.notion.com/mcp';

export type ReadNotionPageArtifact = (
  botId: string, artifactKey: string,
) => Promise<{ readonly title: string; readonly html: string; readonly rev: number } | undefined>;

type NotionStore = Pick<HostStore, 'bots' | 'report' | 'notionLocale' | 'setNotionLocale' | 'notionRoot' | 'setNotionRoot'
  | 'notionBotPage' | 'setNotionBotPage' | 'notionSaved' | 'setNotionSaved' | 'clearNotion'>;

interface NotionOptions {
  readonly oauth: Pick<McpRemoteOAuth, 'authorize' | 'status' | 'connect' | 'disconnect'>;
  readonly serverUrl: string;
  readonly store: NotionStore;
  readonly productName: string;
  readonly readPage?: ReadNotionPageArtifact;
  readonly renderBlockMarkdown?: ReportBlockMarkdownRenderer;
  readonly openUrl: (url: string) => void | Promise<void>;
  readonly shutdownSignal?: AbortSignal;
  readonly onAuth: (auth: McpAuthorizationEvent) => void;
  readonly onConnected?: () => void;
  readonly changed: () => void;
}

/** Device-wide connection and the Host-owned projection of its saved pages. */
export class NotionService {
  #active: { controller: AbortController; completion: Promise<void> } | undefined;
  #writes: Promise<unknown> = Promise.resolve();
  #closing = false;

  constructor(private readonly options: NotionOptions) {}

  async view(): Promise<NotionView> {
    return { state: this.#active ? 'signing_in' : await this.options.oauth.status(this.options.serverUrl) };
  }

  async connect(locale: NotionLocale): Promise<NotionView> {
    if (this.#closing) throw new BridgeError('invalid_params', 'notion_closing');
    this.options.store.setNotionLocale(locale);
    if (this.#active) return { state: 'signing_in' };
    const state = await this.options.oauth.status(this.options.serverUrl);
    if (this.#active) return { state: 'signing_in' };
    if (state === 'connected') return { state };
    const controller = new AbortController();
    const { oauth, serverUrl, shutdownSignal, onAuth, changed, openUrl } = this.options;
    const signal = shutdownSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, shutdownSignal]);
    const completion = this.#exclusive(async () => {
      let connected = false;
      try {
        const result = await oauth.authorize({
          serverUrl, signal,
          onProgress: event => {
            if (event.state === 'starting' || event.state === 'challenge') onAuth(event);
          },
          openUrl,
        });
        this.#active = undefined;
        connected = result.state === 'succeeded';
        onAuth(result);
      } finally {
        this.#active = undefined;
        changed();
        if (connected) this.options.onConnected?.();
      }
    });
    this.#active = { controller, completion };
    changed();
    void completion.catch(() => onAuth({ state: 'failed', code: 'authorization_failed', message: 'Notion sign-in failed.' }));
    return { state: 'signing_in' };
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#active?.controller.abort();
    await this.#active?.completion;
    await this.#writes;
  }

  async cancel(): Promise<NotionView> {
    this.#active?.controller.abort();
    await this.#active?.completion;
    return this.view();
  }

  async disconnect(): Promise<NotionView> {
    if (this.#closing) throw new BridgeError('invalid_params', 'notion_closing');
    this.#active?.controller.abort();
    const { oauth, serverUrl, store, changed } = this.options;
    return this.#exclusive(async () => {
      try {
        await oauth.disconnect(serverUrl);
      } finally {
        if (await oauth.status(serverUrl) === 'none') store.clearNotion();
        changed();
      }
      return this.view();
    });
  }

  saved(botId: string): readonly NotionSaved[] {
    return this.options.store.notionSaved(botId);
  }

  save(ref: NotionArtifactRef): Promise<NotionSaved> {
    if (this.#closing) return Promise.reject(new BridgeError('invalid_params', 'notion_closing'));
    const { oauth, serverUrl, store, productName, changed } = this.options;
    return this.#exclusive(async () => {
      const state = await oauth.status(serverUrl);
      if (state !== 'connected') {
        throw new BridgeError('invalid_params', state === 'expired' ? 'notion_expired' : 'notion_not_connected');
      }
      const bot = store.bots().find(row => row.id === ref.botId);
      if (!bot) throw new BridgeError('invalid_params', 'notion_bot_not_found');
      const artifact = await this.#artifact(ref);
      try {
        const client = await oauth.connect(serverUrl);
        try {
          const api = await NotionApi.connect(client, new Set([new URL(serverUrl).origin, 'https://api.notion.com']));
          const content = 'html' in artifact ? await api.uploadHtml(ref.artifactKey, artifact.html) : artifact.markdown;
          const existing = store.notionSaved(ref.botId).find(row => row.kind === ref.kind && row.artifactKey === ref.artifactKey);
          if (existing !== undefined) {
            try {
              await api.replaceContent(existing.pageId, content);
              return store.setNotionSaved(ref, { pageId: existing.pageId, url: existing.url, rev: artifact.rev });
            } catch (error) {
              // Deleted or archived on the user's side: save a fresh page and remap.
              if (!(error instanceof NotionPageGoneError)) throw error;
            }
          }
          const rootTitle = `${productName} ${store.notionLocale() === 'zh' ? '作品' : 'Artifacts'}`;
          const createRoot = async () => {
            const id = (await api.createPage(rootTitle)).id;
            store.setNotionRoot(id);
            return id;
          };
          const createBotPage = async () => {
            const cachedRoot = store.notionRoot();
            const root = cachedRoot ?? await createRoot();
            let id: string;
            try {
              id = (await api.createPage(bot.name, undefined, root)).id;
            } catch (error) {
              if (!(error instanceof NotionPageGoneError) || cachedRoot === undefined) throw error;
              id = (await api.createPage(bot.name, undefined, await createRoot())).id;
            }
            store.setNotionBotPage(ref.botId, id);
            return id;
          };
          const cachedBotPage = store.notionBotPage(ref.botId);
          const botPage = cachedBotPage ?? await createBotPage();
          let created: { id: string; url: string };
          try {
            created = await api.createPage(artifact.title, content, botPage);
          } catch (error) {
            if (!(error instanceof NotionPageGoneError) || cachedBotPage === undefined) throw error;
            created = await api.createPage(artifact.title, content, await createBotPage());
          }
          return store.setNotionSaved(ref, { pageId: created.id, url: created.url, rev: artifact.rev });
        } finally {
          await client.close();
        }
      } finally {
        changed();
      }
    });
  }

  async #artifact(ref: NotionArtifactRef) {
    if (ref.kind === 'report') {
      const report = this.options.store.report(ref.botId, ref.artifactKey);
      if (report) {
        const rendered = reportMarkdown(
          report,
          this.options.renderBlockMarkdown === undefined ? undefined : { renderBlock: this.options.renderBlockMarkdown },
        );
        return { ...rendered, rev: report.record.rev };
      }
    } else {
      const page = await this.options.readPage?.(ref.botId, ref.artifactKey);
      if (page) return page;
    }
    throw new BridgeError('invalid_params', 'notion_artifact_not_found');
  }

  #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.#writes.then(operation);
    this.#writes = pending.catch(() => {});
    return pending;
  }
}
