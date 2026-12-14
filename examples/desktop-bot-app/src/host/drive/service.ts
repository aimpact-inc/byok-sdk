import { z } from 'zod';
import type { DrivePending, DriveSaved, DriveSaveTarget, DriveView } from '../../bridge/domains/drive.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { parseHostExternalUrl } from '../external-url.ts';
import { googleFailure } from '../google/oauth.ts';
import type { GoogleConnection } from '../google/service.ts';
import { OAuthConsentRequired, type OAuthAccess } from '../oauth/connection.ts';
import type { HostStore } from '../store/store.ts';
import { renderReportPdf, type DrivePdfRenderer } from './pdf.ts';

const ROOT = '';
const FOLDER = 'application/vnd.google-apps.folder';
const SHEET = 'application/vnd.google-apps.spreadsheet';
const fileState = z.object({ id: z.string().min(1), trashed: z.boolean().optional() });
const file = z.object({ id: z.string().min(1), webViewLink: z.string() });
const encoded = encodeURIComponent;

export const EMPTY_DRIVE: DriveView = { folderUrl: null, saved: 0, lastSavedAt: null };

interface DriveOptions {
  readonly google: GoogleConnection;
  readonly store: HostStore;
  readonly productName: string;
  readonly externalOrigins: readonly string[];
  readonly renderPdf: DrivePdfRenderer;
  /** The fake Drive server runs on loopback in tests. */
  readonly origin?: string;
  readonly now?: () => number;
}

export class DriveArtifacts {
  readonly #options: DriveOptions;
  readonly #origin: string;

  constructor(options: DriveOptions) {
    this.#options = options;
    this.#origin = options.origin ?? 'https://www.googleapis.com';
  }

  view(): DriveView {
    const root = this.#options.store.driveFolder(ROOT);
    return { ...this.#options.store.artifactSummary('drive'), folderUrl: root ? `https://drive.google.com/drive/folders/${encoded(root)}` : null };
  }

  saved(botId: string): DriveSaved[] {
    return this.#options.store.artifactsSaved('drive', botId);
  }

  /** What the owner's app saves by itself next: nothing unless Drive is connected now. */
  pending(): DrivePending[] {
    const google = this.#options.google.view();
    return google.state === 'connected' && google.services.drive ? this.#options.store.drivePending() : [];
  }

  async save(botId: string, target: DriveSaveTarget): Promise<DriveSaved> {
    const { google, store, productName, renderPdf, externalOrigins } = this.#options;
    try {
      return await google.use('drive', async access => {
        const bot = store.bots().find(bot => bot.id === botId);
        if (!bot) throw new BridgeError('invalid_params', `Unknown Bot ${botId}`);
        const bytes = target.kind === 'report_pdf' ? await renderReportPdf(renderPdf, target.html) : new TextEncoder().encode(target.csv);
        const mime = target.kind === 'report_pdf' ? 'application/pdf' : 'text/csv';
        const rootName = `${productName} ${access.locale === 'en' ? 'Artifacts' : '作品'}`;
        const root = await this.#folder(access, ROOT, rootName, 'root');
        const parent = await this.#folder(access, botId, bot.name, root);
        const previous = store.artifactFile('drive', botId, target.key, target.kind);
        const name = target.kind === 'report_pdf' ? `${target.title}.pdf` : target.title;
        const uploaded = (previous && await this.#liveFile(access, previous) && await this.#upload(access, {
          id: previous, metadata: { name }, mime, bytes,
        })) || await this.#upload(access, {
          metadata: { name, parents: [parent], mimeType: target.kind === 'report_table' ? SHEET : mime }, mime, bytes,
        });
        // Only an update can report a missing file.
        const { id, webViewLink } = file.parse(uploaded);
        const url = parseHostExternalUrl(webViewLink, externalOrigins);
        if (!url) throw new Error('Google Drive gave an invalid file link');
        const saved = { key: target.key, kind: target.kind, rev: target.rev, url, savedAt: (this.#options.now ?? Date.now)() };
        store.recordArtifactSave('drive', botId, { ...saved, id });
        return saved;
      });
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (error instanceof OAuthConsentRequired) {
        throw new BridgeError('drive_not_connected', 'Connect Google Drive in Settings › Connectors first.');
      }
      throw new BridgeError('drive_failed', error instanceof Error ? error.message : String(error));
    }
  }

  async #liveFile(access: OAuthAccess, id: string): Promise<boolean> {
    const response = await access.request(new URL(`/drive/v3/files/${encoded(id)}?fields=id,trashed`, this.#origin));
    if (response.ok) return !fileState.parse(await response.json()).trashed;
    if (response.status === 404) {
      await response.body?.cancel();
      return false;
    }
    throw await googleFailure(response);
  }

  async #folder(access: OAuthAccess, key: string, name: string, parent: string): Promise<string> {
    const id = this.#options.store.driveFolder(key);
    if (id) {
      const response = await access.request(new URL(`/drive/v3/files/${encoded(id)}?fields=id,trashed`, this.#origin));
      if (response.ok) {
        const existing = fileState.parse(await response.json());
        if (!existing.trashed) return id;
      } else if (response.status !== 404) {
        throw await googleFailure(response);
      } else {
        await response.body?.cancel();
      }
    }
    const response = await access.request(new URL('/drive/v3/files?fields=id', this.#origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER, parents: [parent] }),
    });
    if (!response.ok) throw await googleFailure(response);
    const created = fileState.parse(await response.json()).id;
    this.#options.store.setDriveFolder(key, created);
    return created;
  }

  async #upload(access: OAuthAccess, options: {
    id?: string; metadata: object; mime: string; bytes: Uint8Array<ArrayBuffer>;
  }): Promise<unknown> {
    const { id, metadata, mime, bytes } = options;
    const path = id ? `/upload/drive/v3/files/${encoded(id)}` : '/upload/drive/v3/files';
    const start = await access.request(new URL(`${path}?uploadType=resumable&fields=id,webViewLink`, this.#origin), {
      method: id ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': mime, 'X-Upload-Content-Length': String(bytes.byteLength) },
      body: JSON.stringify(metadata),
    });
    if (id && start.status === 404) {
      await start.body?.cancel();
      return null;
    }
    if (!start.ok) throw await googleFailure(start);
    const location = start.headers.get('Location');
    await start.body?.cancel();
    const session = location && new URL(location, this.#origin);
    if (!session || session.origin !== this.#origin) throw new Error('Google Drive gave an invalid upload session');
    const response = await access.request(session, { method: 'PUT', headers: { 'Content-Type': mime }, body: bytes });
    if (id && response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) throw await googleFailure(response);
    return response.json();
  }
}
