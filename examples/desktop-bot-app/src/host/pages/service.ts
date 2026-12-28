import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DaemonOfferOptions } from '@byok-sdk/device';
import type { NativeArtifactHost } from '@byok-sdk/runtime';
import { HostMcpTaskAssertionError, verifyHostMcpTaskAssertion } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import { BridgeError } from '../../bridge/protocol.ts';
import { PAGE_LIMITS, PAGE_MIME_TYPE } from '../../pages/limits.ts';
import {
  applyPageEdits, checkPageHtmlBytes, checkSelfContainedScripts, validateCreatePageInput, validateReadPageInput, validateUpdatePageInput,
} from '../../pages/spec.ts';
import {
  buildPageShellHtml, extractPageHtmlFromShell, suggestedPageFileName, type PageShellHostInfo,
} from '../../pages/shell.ts';
import { pageTaskInactive, refusePage, type PageFailure, type PageOutcome, type PageReadResult, type PageWriteResult } from '../../pages/types.ts';
import { StoreConflictError, type HostStore } from '../store/store.ts';
import type { PageCaller, PageRecord } from '../store/types.ts';
import { PAGE_TOOL_ROUTES, PAGE_TOOLSET_AUDIENCE, PAGE_TOOLSET_ID, type PageToolRoute } from './protocol.ts';

export type PageHandler = (request: Request) => Promise<Response>;

const refused = (status: number, error: string): Response => Response.json({ error }, { status });

export type PageToolsetHandlers = Readonly<Record<PageToolRoute, PageHandler>>;

/** The task whose runtime publishes a page with its own artifact tool. */
export interface PageTask {
  readonly taskId: string;
  readonly agentRef: { readonly agentId: string; readonly profileRevision: string };
}

/**
 * The pages toolset's routes on the loopback listener, and the save of pages a runtime publishes itself. Bound once the
 * k8 domain opens; until then routes answer 503 immediately so a waiting request cannot stall shutdown after a failed
 * start, and no page is admitted.
 */
export function latePageRoute(): {
  readonly matches: (request: Request) => boolean;
  readonly handle: PageHandler;
  readonly nativeArtifacts: (task: PageTask) => NonNullable<DaemonOfferOptions['nativeArtifacts']>;
  bind(handlers: PageToolsetHandlers, nativeArtifacts: (task: PageTask) => NativeArtifactHost): void;
} {
  const unavailable: PageHandler = async () => refused(503, 'unavailable');
  const routes: ReadonlySet<string> = new Set(Object.values(PAGE_TOOL_ROUTES));
  let bound: PageToolsetHandlers | undefined;
  let artifacts: ((task: PageTask) => NativeArtifactHost) | undefined;
  const pathOf = (request: Request) => new URL(request.url).pathname as PageToolRoute;
  return {
    matches: request => request.method === 'POST' && routes.has(pathOf(request)),
    handle: request => (bound?.[pathOf(request)] ?? unavailable)(request),
    nativeArtifacts: task => ({
      admit: page => artifacts === undefined ? 'The page library is not ready yet' : artifacts(task).admit(page),
      published: page => artifacts?.(task).published(page),
    }),
    bind: (handlers, nativeArtifacts) => { bound = handlers; artifacts = nativeArtifacts; },
  };
}

interface Envelope {
  readonly assertion: unknown;
  readonly arguments: unknown;
}

async function envelopeOf(request: Request): Promise<Envelope | undefined> {
  const body: unknown = await request.json().catch(() => undefined);
  if (typeof body !== 'object' || body === null || Object.keys(body).length !== 2) return undefined;
  return Object.hasOwn(body, 'assertion') && Object.hasOwn(body, 'arguments') ? body as Envelope : undefined;
}

/** Immutable shell file path for one stored page version: `<hostStorageRoot>/host/pages/<botId>/<pageId>/v<N>.html`. */
export function pageVersionFilePath(hostStorageRoot: string, botId: string, pageId: number, version: number): string {
  return path.resolve(hostStorageRoot, 'host', 'pages', botId, String(pageId), `v${version}.html`);
}

/**
 * The claude.ai address of a page Claude published, beside its versions. It is not in `store.sqlite`: the store has no
 * in-place migration, so a new column would make every user start fresh.
 */
function artifactUrlFilePath(hostStorageRoot: string, botId: string, pageId: number): string {
  return path.resolve(hostStorageRoot, 'host', 'pages', botId, String(pageId), 'claude-artifact-url');
}

function writeVersionFileOnce(filePath: string, content: Buffer): () => void {
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const fd = openSync(filePath, 'wx', 0o600);
  const rollback = () => unlinkSync(filePath);
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    rollback();
    throw error;
  }
  return rollback;
}

export interface PageServiceOptions {
  readonly server: ByokServer;
  readonly serverUrl: string;
  readonly hostStorageRoot: string;
  readonly hostInfo: PageShellHostInfo;
  readonly locale?: () => string;
  readonly callerOf: (taskId: string, agentRef: { readonly agentId: string; readonly profileRevision: string }) => PageCaller;
  readonly store: Pick<HostStore, 'bots' | 'createPage' | 'updatePage' | 'pages' | 'page' | 'pageWriteRefusal'>;
  readonly changed: () => void;
  readonly shutdownSignal?: AbortSignal | undefined;
}

function parsePageRef(params: unknown): { readonly botId: string; readonly pageId: number; readonly version?: number } {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new BridgeError('invalid_params', 'bot.pageFile needs { botId, pageId, version? }');
  }
  const record = params as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some(key => key !== 'botId' && key !== 'pageId' && key !== 'version')) {
    throw new BridgeError('invalid_params', 'bot.pageFile takes only botId, pageId, and optional version');
  }
  const { botId, pageId, version } = record;
  if (typeof botId !== 'string' || botId === '') {
    throw new BridgeError('invalid_params', 'bot.pageFile: botId must be a non-empty string');
  }
  if (typeof pageId !== 'number' || !Number.isSafeInteger(pageId) || pageId < 1) {
    throw new BridgeError('invalid_params', 'bot.pageFile: pageId must be a positive integer');
  }
  if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1)) {
    throw new BridgeError('invalid_params', 'bot.pageFile: version must be a positive integer');
  }
  return version === undefined ? { botId, pageId } : { botId, pageId, version };
}

/**
 * Authorizes and dispatches `create_page`, `update_page`, `read_page`, and the shell-only `bot.pageFile` read
 * (ADR-0070 D3, D4, D5).
 */
export class PageService {
  readonly #options: PageServiceOptions;
  readonly #calls = new Set<Promise<Response>>();
  #closing = false;

  constructor(options: PageServiceOptions) {
    this.#options = options;
  }

  readonly create: PageHandler = request => this.#admit(request, envelope => this.#create(envelope));
  readonly update: PageHandler = request => this.#admit(request, envelope => this.#update(envelope));
  readonly read: PageHandler = request => this.#admit(request, envelope => this.#read(envelope), false);

  async close(): Promise<void> {
    this.#closing = true;
    await Promise.all(this.#calls);
  }

  #admit<T>(request: Request, run: (envelope: Envelope) => Promise<PageOutcome<T>>, writes = true): Promise<Response> {
    if (this.#closing || this.#options.shutdownSignal?.aborted) return Promise.resolve(refused(503, 'unavailable'));
    const call = this.#answer(request, run, writes).catch(() => refused(500, 'internal'));
    this.#calls.add(call);
    return call.finally(() => this.#calls.delete(call));
  }

  async #answer<T>(request: Request, run: (envelope: Envelope) => Promise<PageOutcome<T>>, writes: boolean): Promise<Response> {
    const envelope = await envelopeOf(request);
    if (!envelope) return refused(400, 'bad_envelope');
    let outcome: PageOutcome<T>;
    try {
      outcome = await run(envelope);
    } catch (error) {
      if (!(error instanceof HostMcpTaskAssertionError)) throw error;
      if (error.code !== 'task_inactive' && error.code !== 'toolset_not_offered') return refused(401, 'unauthorized');
      outcome = pageTaskInactive();
    }
    if (writes && outcome.ok) this.#options.changed();
    return Response.json(outcome);
  }

  async #authorize(envelope: Envelope): Promise<PageCaller | undefined> {
    const { server, serverUrl, callerOf } = this.#options;
    const { taskId, agentRef } = await verifyHostMcpTaskAssertion(server, {
      assertion: envelope.assertion,
      issuer: new URL(serverUrl).origin,
      audience: PAGE_TOOLSET_AUDIENCE,
      toolset: PAGE_TOOLSET_ID,
    });
    const caller = callerOf(taskId, agentRef);
    const attempt = await server.tasks.attempt(taskId);
    if (!attempt || attempt.cancellation !== undefined || (attempt.status !== 'claimed' && attempt.status !== 'running')) {
      return undefined;
    }
    return caller;
  }

  #shellFor(title: string, version: number, html: string): string {
    const locale = this.#options.locale?.();
    return buildPageShellHtml({
      title,
      version,
      html,
      hostInfo: this.#options.hostInfo,
      ...(locale === undefined ? {} : { locale }),
    });
  }

  async #create(envelope: Envelope): Promise<PageOutcome<PageWriteResult>> {
    const caller = await this.#authorize(envelope);
    if (!caller) return pageTaskInactive();
    const args = validateCreatePageInput(envelope.arguments);
    if (!args.ok) return args;
    const shellHtml = Buffer.from(this.#shellFor(args.value.title, 1, args.value.html), 'utf8');
    return this.#options.store.createPage(caller, { title: args.value.title, bytes: shellHtml.byteLength }, (botId, pageId) => {
      const target = pageVersionFilePath(this.#options.hostStorageRoot, botId, pageId, 1);
      return writeVersionFileOnce(target, shellHtml);
    });
  }

  async #update(envelope: Envelope): Promise<PageOutcome<PageWriteResult>> {
    const caller = await this.#authorize(envelope);
    if (!caller) return pageTaskInactive();
    const args = validateUpdatePageInput(envelope.arguments);
    if (!args.ok) return args;
    return this.#options.store.updatePage(caller, {
      pageId: args.value.pageId,
      baseVersion: args.value.baseVersion,
      ...(args.value.note === undefined ? {} : { note: args.value.note }),
    }, page => {
      let nextHtml: string;
      if (args.value.html !== undefined) {
        nextHtml = args.value.html;
      } else {
        const basePath = pageVersionFilePath(this.#options.hostStorageRoot, page.botId, page.pageId, page.version);
        const baseHtml = extractPageHtmlFromShell(readFileSync(basePath, 'utf8'));
        const applied = applyPageEdits(baseHtml, args.value.edits!);
        if (!applied.ok) return applied;
        nextHtml = applied.value;
      }
      const nextVersion = page.version + 1;
      const shellHtml = Buffer.from(this.#shellFor(page.title, nextVersion, nextHtml), 'utf8');
      const target = pageVersionFilePath(this.#options.hostStorageRoot, page.botId, page.pageId, nextVersion);
      return {
        ok: true,
        value: {
          bytes: shellHtml.byteLength,
          write: () => writeVersionFileOnce(target, shellHtml),
        },
      };
    });
  }

  #artifactUrl({ botId, pageId }: PageRecord): string | undefined {
    try {
      return readFileSync(artifactUrlFilePath(this.#options.hostStorageRoot, botId, pageId), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  /** The page that takes the next version from this address. A full one takes none: the address goes on in a new page. */
  #publishedPage(botId: string, url: string | undefined): PageRecord | undefined {
    return url === undefined ? undefined : this.#options.store.pages(botId)
      .find(page => page.version < PAGE_LIMITS.versionsPerPage && this.#artifactUrl(page) === url);
  }

  /** Saves the pages one task's runtime publishes with its own artifact tool (ADR-0070 D8). */
  readonly nativeArtifacts = ({ taskId, agentRef }: PageTask): NativeArtifactHost => {
    const caller = this.#options.callerOf(taskId, agentRef);
    return {
      admit: ({ html, url }) => {
        const refusal = this.#artifactRefusal(caller, html, url);
        return refusal && (refusal.issues[0]?.message ?? refusal.reason);
      },
      published: page => {
        const saved = this.#saveArtifact(caller, page);
        if (!saved.ok) throw new Error(saved.failure.issues[0]?.message ?? saved.failure.reason);
        this.#options.changed();
      },
    };
  };

  #artifactRefusal(caller: PageCaller, html: string, url: string | undefined): PageFailure | undefined {
    const turn = caller.activeTurn();
    if (!turn || this.#closing || this.#options.shutdownSignal?.aborted) return pageTaskInactive().failure;
    for (const checked of [checkPageHtmlBytes(html), checkSelfContainedScripts(html)]) if (!checked.ok) return checked.failure;
    // Claude reports the title only after the publish, so count the longest escaped one.
    const bytes = Buffer.byteLength(this.#shellFor('"'.repeat(PAGE_LIMITS.titleMaxChars), PAGE_LIMITS.versionsPerPage, html), 'utf8');
    return this.#options.store.pageWriteRefusal(turn, bytes, this.#publishedPage(turn.botId, url))?.failure;
  }

  #saveArtifact(caller: PageCaller, { html, url, title = '' }: Parameters<NativeArtifactHost['published']>[0]): PageOutcome<PageWriteResult> {
    const { hostStorageRoot, store } = this.#options;
    const turn = caller.activeTurn();
    if (!turn) return pageTaskInactive();
    const known = this.#publishedPage(turn.botId, url);
    if (known) {
      return store.updatePage(caller, { pageId: known.pageId, baseVersion: known.version }, page => {
        const version = page.version + 1;
        const shellHtml = Buffer.from(this.#shellFor(page.title, version, html), 'utf8');
        return { ok: true, value: {
          bytes: shellHtml.byteLength,
          write: () => writeVersionFileOnce(pageVersionFilePath(hostStorageRoot, page.botId, page.pageId, version), shellHtml),
        } };
      });
    }
    const pageTitle = [...title.trim()].slice(0, PAGE_LIMITS.titleMaxChars).join('') || 'Claude Artifact';
    const shellHtml = Buffer.from(this.#shellFor(pageTitle, 1, html), 'utf8');
    return store.createPage(caller, { title: pageTitle, bytes: shellHtml.byteLength }, (botId, pageId) => {
      const removeVersion = writeVersionFileOnce(pageVersionFilePath(hostStorageRoot, botId, pageId, 1), shellHtml);
      try {
        const removeUrl = writeVersionFileOnce(artifactUrlFilePath(hostStorageRoot, botId, pageId), Buffer.from(url, 'utf8'));
        return () => { removeUrl(); removeVersion(); };
      } catch (error) {
        removeVersion();
        throw error;
      }
    });
  }

  async #read(envelope: Envelope): Promise<PageOutcome<PageReadResult>> {
    const caller = await this.#authorize(envelope);
    if (!caller) return pageTaskInactive();
    const args = validateReadPageInput(envelope.arguments);
    if (!args.ok) return args;
    const turn = caller.activeTurn();
    if (!turn) return pageTaskInactive();
    if (args.value.pageId === undefined) {
      const pages = this.#options.store.pages(turn.botId)
        .sort((a, b) => b.anchor - a.anchor || b.pageId - a.pageId)
        .map(({ pageId, title, version }) => ({ pageId, title, version }));
      return { ok: true, value: { pages } };
    }
    const page = this.#options.store.page(turn.botId, args.value.pageId);
    if (!page) {
      return refusePage('PAGE_NOT_FOUND', 'page-not-found', '/pageId', 'No page owned by this Bot has this pageId; call read_page without pageId to list pages');
    }
    const filePath = pageVersionFilePath(this.#options.hostStorageRoot, page.botId, page.pageId, page.version);
    const html = extractPageHtmlFromShell(readFileSync(filePath, 'utf8'));
    const artifactUrl = this.#artifactUrl(page);
    return {
      ok: true,
      value: {
        pageId: page.pageId,
        title: page.title,
        version: page.version,
        mimeType: PAGE_MIME_TYPE,
        html,
        ...(artifactUrl === undefined ? {} : { artifactUrl }),
      },
    };
  }

  /**
   * Shell-only (`bot.pageFile`, ADR-0070 D5): resolves the stored shell HTML path and suggested `.html` save name for
   * one page version. An archived Bot still answers so its saved pages stay openable and exportable.
   */
  async pageFile(params: unknown): Promise<{ path: string; name: string }> {
    const { botId, pageId, version } = parsePageRef(params);
    if (!this.#options.store.bots().some(bot => bot.id === botId)) {
      throw new StoreConflictError(`Unknown Bot ${botId}`);
    }
    const page = this.#options.store.page(botId, pageId);
    if (!page) {
      throw new BridgeError('invalid_params', `Bot ${botId} has no page ${pageId}`);
    }
    const targetVersion = version ?? page.version;
    if (!page.versions.some(entry => entry.version === targetVersion)) {
      throw new BridgeError('invalid_params', `Page ${pageId} has no version ${targetVersion}`);
    }
    return {
      path: pageVersionFilePath(this.#options.hostStorageRoot, botId, pageId, targetVersion),
      name: suggestedPageFileName(page.title, page.pageId, targetVersion),
    };
  }
}
