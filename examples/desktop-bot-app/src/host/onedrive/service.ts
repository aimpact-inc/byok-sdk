import { z } from 'zod';
import type { OneDrivePending, OneDriveSaved, OneDriveSaveTarget, OneDriveView } from '../../bridge/domains/onedrive.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { renderReportPdf, type DrivePdfRenderer } from '../drive/pdf.ts';
import { parseHostExternalUrl } from '../external-url.ts';
import { GRAPH_ORIGIN, graphReply, graphUrl } from '../microsoft/graph.ts';
import type { MicrosoftConnection } from '../microsoft/service.ts';
import { OAuthConsentRequired, type OAuthAccess } from '../oauth/connection.ts';
import type { HostStore } from '../store/store.ts';

const APP_ROOT = '/me/drive/special/approot';
const SIMPLE_UPLOAD_LIMIT = 4 * 1024 * 1024;
const CHUNK_SIZE = 32 * 320 * 1024;
const text = z.string().min(1);
const item = z.object({ id: text, webUrl: text });
const folder = z.object({ id: text, name: text, folder: z.object({}), deleted: z.unknown().optional() });
const session = z.object({ uploadUrl: text });
const encode = encodeURIComponent;
const utf8 = new TextEncoder();

export const EMPTY_ONEDRIVE: OneDriveView = { folderUrl: null, saved: 0, lastSavedAt: null };

interface OneDriveOptions {
  readonly microsoft: MicrosoftConnection;
  readonly store: HostStore;
  readonly externalOrigins: readonly string[];
  readonly renderPdf: DrivePdfRenderer;
  readonly shutdownSignal: AbortSignal;
  /** The fake Graph server runs on loopback in tests. */
  readonly origin?: string;
  readonly now?: () => number;
}

function oneDriveName(name: string): string {
  return name.replace(/["*:<>?\/\\|]/g, '_').trim().replace(/[. ]+$/, '') || '_';
}

export class OneDriveArtifacts {
  readonly #origin: string;

  constructor(private readonly options: OneDriveOptions) {
    this.#origin = options.origin ?? GRAPH_ORIGIN;
  }

  view(): OneDriveView {
    return { ...this.options.store.artifactSummary('onedrive'), folderUrl: this.options.store.oneDriveRoot() ?? null };
  }

  saved(botId: string): OneDriveSaved[] {
    return this.options.store.artifactsSaved('onedrive', botId);
  }

  /** What the owner's app saves by itself next: nothing unless OneDrive is connected now. */
  pending(): OneDrivePending[] {
    const microsoft = this.options.microsoft.view();
    return microsoft.state === 'connected' && microsoft.services.onedrive ? this.options.store.oneDrivePending() : [];
  }

  async save(botId: string, target: OneDriveSaveTarget): Promise<OneDriveSaved> {
    const { microsoft, store, renderPdf } = this.options;
    try {
      return await microsoft.use('onedrive', async access => {
        const bot = store.bots().find(bot => bot.id === botId);
        if (!bot) throw new BridgeError('invalid_params', `Unknown Bot ${botId}`);
        const [extension, mime, bytes] = target.kind === 'report_pdf' ? ['pdf', 'application/pdf', await renderReportPdf(renderPdf, target.html)]
          : target.kind === 'report_table' ? ['csv', 'text/csv; charset=utf-8', utf8.encode(target.csv)]
            : ['html', 'text/html; charset=utf-8', utf8.encode(target.html)];
        const previous = store.artifactFile('onedrive', botId, target.key, target.kind);
        let uploaded = previous ? await this.#upload(access, `/me/drive/items/${encode(previous)}`, mime, bytes, true) : null;
        if (!uploaded) {
          const folderId = await this.#folder(access, bot.id, bot.name);
          const path = `/me/drive/items/${encode(folderId)}:/${encode(oneDriveName(target.title))}.${extension}:`;
          uploaded = await this.#upload(access, path, mime, bytes, false);
        }
        if (uploaded === null) throw new Error('OneDrive returned no new file');
        const { id, webUrl } = uploaded;
        const url = this.#link(webUrl);
        const saved = { key: target.key, kind: target.kind, rev: target.rev, url, savedAt: (this.options.now ?? Date.now)() };
        store.recordArtifactSave('onedrive', botId, { ...saved, id });
        return saved;
      });
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (error instanceof OAuthConsentRequired) {
        throw new BridgeError('onedrive_not_connected', 'Connect OneDrive in Settings › Connectors first.');
      }
      throw new BridgeError('onedrive_failed', error instanceof Error ? error.message : String(error));
    }
  }

  #link(webUrl: string): string {
    const url = parseHostExternalUrl(webUrl, this.options.externalOrigins);
    if (!url) throw new Error('OneDrive gave a file or folder link outside the brand’s allowed origins');
    return url;
  }

  async #folder(access: OAuthAccess, botId: string, name: string): Promise<string> {
    const { store } = this.options;
    const previous = store.oneDriveFolder(botId);
    if (previous) {
      const response = await access.request(graphUrl(`/me/drive/items/${encode(previous)}`, this.#origin));
      if (response.status !== 404) {
        const existing = await graphReply(response, folder);
        if (existing.deleted === undefined) return existing.id;
      } else {
        await response.body?.cancel();
      }
    }
    const root = await graphReply(await access.request(graphUrl(APP_ROOT, this.#origin)), item);
    store.setOneDriveRoot(this.#link(root.webUrl));
    const response = await access.request(graphUrl(`/me/drive/items/${encode(root.id)}/children`, this.#origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: oneDriveName(name), folder: {}, '@microsoft.graph.conflictBehavior': 'rename' }),
    });
    const created = await graphReply(response, folder);
    store.setOneDriveFolder(botId, created.id);
    return created.id;
  }

  async #upload(access: OAuthAccess, path: string, mime: string, bytes: Uint8Array<ArrayBuffer>, update: boolean): Promise<z.infer<typeof item> | null> {
    if (bytes.byteLength <= SIMPLE_UPLOAD_LIMIT) {
      const url = graphUrl(`${path}/content`, this.#origin);
      if (!update) url.searchParams.set('@microsoft.graph.conflictBehavior', 'rename');
      const response = await access.request(url, { method: 'PUT', headers: { 'Content-Type': mime }, body: bytes });
      if (update && response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      return graphReply(response, item);
    }

    const start = await access.request(graphUrl(`${path}/createUploadSession`, this.#origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': update ? 'replace' : 'rename' } }),
    });
    if (update && start.status === 404) {
      await start.body?.cancel();
      return null;
    }
    const url = new URL((await graphReply(start, session)).uploadUrl);
    if ((url.protocol !== 'https:' && url.origin !== this.options.origin) || url.username || url.password) {
      throw new Error('OneDrive gave an invalid upload session URL');
    }

    // Graph hands out a preauthenticated URL for byte ranges. The Graph bearer token stays on graph.microsoft.com.
    for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_SIZE) {
      const end = Math.min(offset + CHUNK_SIZE, bytes.byteLength);
      const response = await fetch(url, {
        method: 'PUT', redirect: 'error', signal: this.options.shutdownSignal,
        headers: { 'Content-Range': `bytes ${offset}-${end - 1}/${bytes.byteLength}` }, body: bytes.subarray(offset, end),
      });
      if (response.status === 202 && end < bytes.byteLength) {
        await response.body?.cancel();
        continue;
      }
      return graphReply(response, item);
    }
    throw new Error('OneDrive upload session returned no file');
  }
}
