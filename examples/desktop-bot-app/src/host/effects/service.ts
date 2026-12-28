/**
 * The Host's external operations service (ADR-058 D1, D3, D4, D6, D7): settings, per-Bot persisted site/app grants,
 * isolated runner session leases, controlled loopback MCP route handling, `Daemon.requestToolAuthorization` bridging,
 * and per-thread Preview screenshot records.
 */
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Daemon } from '@byok-sdk/device';
import { HostMcpTaskAssertionError, verifyHostMcpTaskAssertion } from '@byok-sdk/host';
import type { ByokServer } from '@byok-sdk/host/node';
import {
  BROWSER_BOOTSTRAP, BROWSER_TOOLSET_ID, BROWSER_TOOL_SPECS, DESKTOP_TOOLSET_ID, DESKTOP_TOOL_SPECS,
  EFFECTS_BROWSER_ROUTE, EFFECTS_DESKTOP_ROUTE, EFFECTS_TOOLSET_AUDIENCE,
  FORBIDDEN_BROWSER_ARG_KEYS, FORBIDDEN_DESKTOP_ARG_KEYS,
  type EffectErrorCode, type EffectKind, type SessionConfig,
} from '../../effects/protocol.ts';
import { SHARED_BROWSER_SESSION, runtimeRoot } from '../../effects/private-dir.ts';
import { filterAllowedArgs } from '../../effects/runner/session.ts';
import type { HostStore } from '../store/store.ts';
import { browserRuntimeExists, cleanupBrowserSession, removeEmptyPrivateRuntimeRoot } from './browser-cleanup.ts';
import { formatMcpCallResult, toolCallShot, type FormattedMcpCallResult } from './report.ts';
import type { RunnerCommand } from './runner-process.ts';
import { EffectSessions, type EffectSessionsOptions, type SessionKey } from './sessions.ts';
import {
  withBotGrant, withoutBotGrants, type EffectsSettingsStore,
} from './settings.ts';
import type { EffectsTools } from './tools.ts';
import type {
  CloseSessionParams, EffectPreviewRecord, EffectShotView, EffectsBackend, EffectsSettings, EffectsView, SetEnabledParams,
} from './types.ts';

import { connectBrowserCdp } from '../browser/cdp.ts';
import { BrowserPages } from '../browser/service.ts';
import type { openViewerServer } from '../browser/viewer-server.ts';
import { writeJsonAtomically } from '../settings/atomic-json.ts';
import { cookieEnv, importSignIns, importSites, importSources } from '../browser/import.ts';
import type { BrowserImportParams, BrowserImportResult, BrowserImportSite, BrowserImportSource, BrowserImportSourceId } from '../browser/types.ts';

const PREVIEW_RECORDS_PER_THREAD = 50;

export function effectsLayout(hostStorageRoot: string, runtimeBase?: string, platform: NodeJS.Platform = process.platform) {
  const root = path.join(hostStorageRoot, 'host', 'effects');
  const short = runtimeRoot(hostStorageRoot, platform, runtimeBase);
  const browser = path.join(root, 'browser');
  return {
    profileDir: path.join(browser, 'profile'),
    browserSettingsFile: path.join(browser, 'settings.json'),
    browserStateDir: path.join(browser, 'run'),
    desktopStateDir: path.join(root, 'desktop', 'run'),
    browserRuntimeDir: short === undefined ? path.join(browser, 'run', 'rt') : path.join(short, SHARED_BROWSER_SESSION),
    runtimeRoot: short,
  };
}

/** What the k8 domain binds once K8 and the Host store are open. */
export interface EffectsBinding {
  readonly store: Pick<HostStore, 'recordShots' | 'shot' | 'deleteShots'>;
  readonly daemon: Pick<Daemon, 'status' | 'requestToolAuthorization'>;
  readonly server: ByokServer;
  readonly serverUrl: string;
  threadTitle?(threadId: string): string | null;
  askPerson?(input: EffectsToolCallInput, reason: string): Promise<boolean>;
  /** Resolves the active Turn and thread of an authenticated task call, if still open. */
  readonly activeTurn?: (
    taskId: string,
    agentRef: { readonly agentId: string; readonly profileRevision: string },
  ) => { readonly id: string; readonly botId: string; readonly threadId: string } | undefined;
}

export interface EffectsServiceOptions {
  readonly hostStorageRoot: string;
  /** How the Host re-enters its own executable as `byok-effects-runner`. */
  readonly runner: RunnerCommand;
  readonly store: EffectsSettingsStore;
  /** The settings read at Host start. */
  readonly settings: EffectsSettings;
  /** The Host's views changed. */
  changed(): void;
  readonly tools: EffectsTools;
  /** Directory the short runtime root goes in (POSIX); default `/tmp`. Tests keep it under their temp root. */
  readonly runtimeBase?: string;
  /** Windows: SDK native asset root holding koffi.node (`resolveSdkHosting().daemon.nativeAssetRoot`). */
  readonly nativeAssetRoot?: string;
  /** Aborts when Host shutdown begins. */
  readonly shutdownSignal?: AbortSignal;
  /** Session timing and bounds; tests shorten them. */
  readonly sessions?: Omit<EffectSessionsOptions, 'runner' | 'config' | 'changed' | 'browserDispatch' | 'browserEnded'>;
  readonly connectBrowser?: typeof connectBrowserCdp;
  readonly openBrowserViewer?: typeof openViewerServer;
}

export interface EffectsToolCallInput {
  readonly kind: EffectKind;
  readonly taskId: string;
  readonly botId: string;
  readonly turnId: string;
  readonly threadId: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly signal: AbortSignal;
}

const refusal = (code: EffectErrorCode, message: string): FormattedMcpCallResult => ({
  ok: false,
  code,
  text: `${code}: ${message}`,
  structuredContent: { code, reason: message },
});

function taskInactive(): Response {
  const reason = 'The task cannot use this effects toolset';
  return Response.json({ ok: false, text: reason, structuredContent: { code: 'task_inactive', reason } });
}

class BrowserStartupError extends Error {
  constructor(readonly code: EffectErrorCode, message: string) { super(message); }
}

/** A caller may stop waiting for shared tool installation without cancelling it for other callers. */
async function waitForTools<T>(ready: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => { stop = () => reject(signal.reason); });
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try { return await Promise.race([ready, cancelled]); }
  finally { signal.removeEventListener('abort', stop); }
}

export class EffectsService {
  readonly #options: EffectsServiceOptions;
  readonly #layout: ReturnType<typeof effectsLayout>;
  readonly #sessions: EffectSessions;
  readonly browser: BrowserPages;
  #browserStartup: Promise<void> | undefined;
  #browserViewAttempted = false;
  #importDismissed = false;
  #resettingBrowser: Promise<void> | undefined;
  readonly #previews = new Map<string, EffectPreviewRecord[]>();
  readonly #inflight = new Set<Promise<unknown>>();
  readonly #turnShotStep = new Map<string, number>();
  #settings: EffectsSettings;
  #binding: EffectsBinding | undefined;
  #closed = false;
  readonly #closing = new AbortController();
  readonly #turnedOff = { browser: new AbortController(), desktop: new AbortController() };
  /** Settings and grant saves, one at a time. */
  #saving: Promise<unknown> = Promise.resolve();

  constructor(options: EffectsServiceOptions) {
    this.#options = options;
    this.#settings = options.settings;
    this.#layout = effectsLayout(options.hostStorageRoot, options.runtimeBase, options.sessions?.platform);
    this.browser = new BrowserPages(options.changed, options.openBrowserViewer);
    this.#sessions = new EffectSessions({
      ...(options.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: options.nativeAssetRoot }),
      ...options.sessions,
      runner: options.runner,
      config: key => this.#config(key),
      changed: () => options.changed(),
      browserDispatch: (id, target) => this.browser.dispatch(id, target),
      browserEnded: async () => {
        this.#browserStartup = undefined;
        if (this.browser.ready) this.#browserViewAttempted = false;
        await this.browser.disconnect();
      },
    });
  }

  /**
   * Binds the store, daemon, and server, closes the leftover POSIX `agent-browser` session under this Host's
   * verified `0700` `runtimeRoot`, and removes leftovers of already-archived Bots.
   */
  async bind(binding: EffectsBinding, archived: readonly string[]): Promise<void> {
    if (this.#binding) throw new Error('External operations are already bound');
    this.#binding = binding;
    this.#importDismissed = await readFile(this.#layout.browserSettingsFile, 'utf8')
      .then(text => JSON.parse(text).importDismissed === true, () => false);
    await this.#options.tools.load();
    const browser = this.#options.tools.installed('browser');
    for (const kind of ['browser', 'desktop'] as const) {
      if (this.#settings[kind]) this.#options.tools.prepare(kind);
    }
    const cleanup = await cleanupBrowserSession({
      session: SHARED_BROWSER_SESSION,
      runtimeDir: this.#layout.browserRuntimeDir,
      stateDir: this.#layout.browserStateDir,
      ...(browser ? { executable: browser.agentBrowser } : {}),
      ...(this.#options.sessions?.platform === undefined ? {} : { platform: this.#options.sessions.platform }),
      ...(this.#options.sessions?.env === undefined ? {} : { env: this.#options.sessions.env }),
      ...(this.#options.sessions?.cleanupGraceMs === undefined ? {} : { graceMs: this.#options.sessions.cleanupGraceMs }),
    }).catch((error: unknown) => {
      console.error('Could not clean up leftover external browser sessions:', error);
    });
    if (cleanup?.removed) await removeEmptyPrivateRuntimeRoot(this.#layout.runtimeRoot, this.#options.sessions?.platform);
    for (const botId of archived) await this.#forget(botId);
  }

  /** True when `request` targets the Host's loopback browser or desktop MCP bridge route. */
  matchesRoute(request: Request): boolean {
    if (request.method !== 'POST') return false;
    const pathname = new URL(request.url).pathname;
    return pathname === EFFECTS_BROWSER_ROUTE || pathname === EFFECTS_DESKTOP_ROUTE;
  }

  /** Handles one authenticated loopback POST from the controlled MCP proxy. */
  handleRoute(request: Request): Promise<Response> {
    if (this.#closed || this.#options.shutdownSignal?.aborted || !this.#binding) {
      return Promise.resolve(Response.json({ error: 'unavailable' }, { status: 503 }));
    }
    const pathname = new URL(request.url).pathname;
    const kind: EffectKind = pathname === EFFECTS_BROWSER_ROUTE ? 'browser' : 'desktop';
    const call = this.#serveRoute(request, kind).catch(() => Response.json({ error: 'internal' }, { status: 500 }));
    this.#inflight.add(call);
    return call.finally(() => this.#inflight.delete(call));
  }

  async #serveRoute(request: Request, kind: EffectKind): Promise<Response> {
    const binding = this.#bound();
    const body: unknown = await request.json().catch(() => undefined);
    if (typeof body !== 'object' || body === null || Object.keys(body).length !== 3
      || !('assertion' in body) || !('tool' in body) || typeof body.tool !== 'string'
      || !('arguments' in body) || typeof body.arguments !== 'object' || body.arguments === null || Array.isArray(body.arguments)) {
      return Response.json({ error: 'bad_envelope' }, { status: 400 });
    }
    let verified;
    try {
      verified = await verifyHostMcpTaskAssertion(binding.server, {
        assertion: body.assertion,
        issuer: new URL(binding.serverUrl).origin,
        audience: EFFECTS_TOOLSET_AUDIENCE,
        toolset: kind === 'browser' ? BROWSER_TOOLSET_ID : DESKTOP_TOOLSET_ID,
        readerDefaultToolset: true,
      });
    } catch (error) {
      if (!(error instanceof HostMcpTaskAssertionError)) throw error;
      if (error.code === 'task_inactive' || error.code === 'toolset_not_offered') return taskInactive();
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    const { taskId, agentRef, device } = verified;
    if (device.deviceId !== binding.daemon.status().deviceId) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    const turn = binding.activeTurn?.(taskId, agentRef);
    if (binding.activeTurn !== undefined && turn === undefined) return taskInactive();
    const abort = new AbortController();
    const onDisconnect = () => abort.abort();
    if (request.signal.aborted || this.#options.shutdownSignal?.aborted) abort.abort();
    request.signal.addEventListener('abort', onDisconnect, { once: true });
    this.#options.shutdownSignal?.addEventListener('abort', onDisconnect, { once: true });
    try {
      const result = await this.callTool({
        kind,
        taskId,
        botId: agentRef.agentId,
        turnId: turn?.id ?? taskId,
        threadId: turn?.threadId ?? taskId,
        tool: body.tool,
        arguments: body.arguments as Readonly<Record<string, unknown>>,
        signal: abort.signal,
      });
      return Response.json(result);
    } finally {
      request.signal.removeEventListener('abort', onDisconnect);
      this.#options.shutdownSignal?.removeEventListener('abort', onDisconnect);
    }
  }

  /** Executes one controlled browser or desktop MCP tool call for an authenticated reader task. */
  async callTool(input: EffectsToolCallInput): Promise<FormattedMcpCallResult> {
    if (this.#closed) return refusal('aborted', 'The Host is closing');
    const binding = this.#bound();
    const specs = input.kind === 'browser' ? BROWSER_TOOL_SPECS : DESKTOP_TOOL_SPECS;
    const forbidden = input.kind === 'browser' ? FORBIDDEN_BROWSER_ARG_KEYS : FORBIDDEN_DESKTOP_ARG_KEYS;
    const spec = Object.hasOwn(specs, input.tool) ? specs[input.tool] : undefined;
    if (spec === undefined) {
      return refusal('invalid_arguments', `Unknown or disallowed ${input.kind} tool "${input.tool}"`);
    }
    const checked = filterAllowedArgs(
      input.tool,
      spec,
      input.arguments,
      forbidden,
      input.kind === 'browser' ? 'browser session and profile are bound by the Host' : 'desktop session is managed by the runner',
    );
    if (!checked.ok) return refusal('invalid_arguments', checked.message);

    const reason = input.tool === 'browser_ask_person' ? checked.filtered.reason : undefined;
    if (input.tool === 'browser_ask_person'
      && (typeof reason !== 'string' || reason.trim() === '' || reason.length > 512)) {
      return refusal('invalid_arguments', 'Provide a reason between 1 and 512 characters');
    }
    const kind = input.kind;
    const backendName = kind === 'browser' ? 'Browser' : 'Computer';
    const turnedOff = this.#turnedOff[kind].signal;
    const off = () => refusal('effects_not_configured', `${backendName} use was turned off`);
    if (!this.#settings[kind]) return off();
    const signal = AbortSignal.any([input.signal, turnedOff, this.#closing.signal]);
    const cancelled = () => refusal('aborted', 'The tool call was cancelled before it ran');
    if (signal.aborted) return cancelled();
    let targetId: string | undefined;
    try {
      if (kind === 'browser') {
        await waitForTools(this.startBrowser(), signal);
        if (!signal.aborted) {
          targetId = await this.browser.threadTarget(input.botId, input.threadId, binding.threadTitle?.(input.threadId) ?? null);
        }
      } else if (!this.#options.tools.installed('desktop')) {
        await waitForTools(this.#options.tools.ensure('desktop'), signal);
      }
    } catch (error) {
      if (turnedOff.aborted) return off();
      if (signal.aborted) return cancelled();
      if (error instanceof BrowserStartupError) return refusal(error.code, error.message);
      return refusal('backend_failed', `${backendName} use could not start on this device`);
    }
    if (turnedOff.aborted) return off();
    if (signal.aborted || this.#resettingBrowser && kind === 'browser') return cancelled();

    if (typeof reason === 'string' && targetId !== undefined) {
      if (!await binding.askPerson?.(input, reason.trim())) return refusal('tool_failed', 'This thread can no longer ask the person');
      this.browser.needsPerson(targetId, reason.trim());
      return { ok: true, text: 'The person was asked to take over the page.', structuredContent: { untrusted: false } };
    }

    const callId = `fx-${randomUUID()}`;
    const outcome = await this.#sessions.call({ kind }, {
      callId,
      taskId: input.taskId,
      botId: input.botId,
      threadId: input.threadId,
      ...(targetId === undefined ? {} : { targetId }),
      tool: input.tool,
      arguments: checked.filtered,
      grants: () => {
        const botGrants = this.grantsForBot(input.botId);
        return input.kind === 'browser' ? botGrants.sites : botGrants.apps;
      },
      signal,
      authorize: async (prompt, authSignal) => {
        const verdict = await binding.daemon.requestToolAuthorization(input.taskId, prompt.summary, authSignal);
        if (verdict.approved && !prompt.highRisk && prompt.grantScope !== undefined) {
          await this.#recordGrant(input.botId, prompt.grantScope, prompt.target);
        }
        return verdict;
      },
    });

    if (outcome.kind === 'not_run') {
      this.#recordPreview({
        id: callId, kind: input.kind, botId: input.botId, threadId: input.threadId, turnId: input.turnId,
        tool: input.tool, ok: false, at: Date.now(),
      });
      return refusal(outcome.code, outcome.message);
    }
    if (outcome.kind === 'lost') {
      this.#recordPreview({
        id: callId, kind: input.kind, botId: input.botId, threadId: input.threadId, turnId: input.turnId,
        tool: input.tool, ok: false, at: Date.now(),
      });
      return refusal('backend_failed', outcome.message);
    }

    const { report } = outcome;
    let shotId: string | undefined;
    let previewUnavailable = false;
    const shot = toolCallShot(report, this.#nextShotStep(input.turnId));
    if (shot !== undefined) {
      try {
        shotId = binding.store.recordShots({ botId: input.botId, turnId: input.turnId, cardId: callId }, [shot])[0];
      } catch (error) {
        previewUnavailable = true;
        console.error(`The screenshot of external operation ${callId} could not be stored:`, error);
      }
    }
    this.#recordPreview({
      id: callId,
      kind: input.kind,
      botId: input.botId,
      threadId: input.threadId,
      turnId: input.turnId,
      tool: input.tool,
      ...(report.target ? { target: report.target } : {}),
      ok: report.ok,
      at: Date.now(),
      ...(shotId ? { shot: shotId } : {}),
    });
    return formatMcpCallResult(report, shotId, previewUnavailable);
  }

  browserView() {
    if (this.#settings.browser && !this.#browserViewAttempted) {
      this.#browserViewAttempted = true;
      void this.startBrowser().catch(error => console.error('Could not start the managed browser:', error.message));
    }
    return this.browser.view(this.#settings.browser,
      !this.#importDismissed && this.browserImportSources().some(source => source.available));
  }

  startBrowser(): Promise<void> {
    if (this.#closed || !this.#settings.browser) return Promise.reject(new Error('Browser use is turned off'));
    if (this.#resettingBrowser) return this.#resettingBrowser.then(() => this.startBrowser());
    if (this.#browserStartup) return this.#browserStartup;
    const startup = this.#startBrowser().catch(async error => {
      if (this.#browserStartup === startup) {
        await this.#sessions.end({ kind: 'browser' }, 'The browser could not start');
        if (this.#browserStartup === startup) this.#browserStartup = undefined;
      }
      throw error;
    });
    return this.#browserStartup = startup;
  }

  async #startBrowser(): Promise<void> {
    const signal = AbortSignal.any([this.#turnedOff.browser.signal, this.#closing.signal]);
    await waitForTools(this.#options.tools.ensure('browser'), signal);
    const outcome = await this.#sessions.call({ kind: 'browser' }, {
      callId: `fx-${randomUUID()}`, taskId: '', tool: BROWSER_BOOTSTRAP, arguments: {}, signal,
      grants: () => [], authorize: async () => ({ approved: false }),
    });
    if (outcome.kind === 'not_run') throw new BrowserStartupError(outcome.code, outcome.message);
    if (outcome.kind === 'lost') throw new BrowserStartupError('backend_failed', outcome.message);
    if (!outcome.report.ok) throw new BrowserStartupError(outcome.report.code ?? 'backend_failed', outcome.report.text);
    signal.throwIfAborted();
    const connect = this.#options.connectBrowser ?? connectBrowserCdp;
    let connection: Awaited<ReturnType<typeof connectBrowserCdp>> | undefined;
    const cdp = connection = await connect(outcome.report.text, () => {
      if (this.browser.connectedTo(connection)) void this.#sessions.end({ kind: 'browser' }, 'Chrome disconnected');
    });
    if (signal.aborted) {
      cdp.close();
      signal.throwIfAborted();
    }
    await this.browser.connect(cdp);
  }

  browserImportSources(): BrowserImportSource[] {
    return importSources(cookieEnv(this.#options.sessions?.platform));
  }

  browserImportSites(source: BrowserImportSourceId): BrowserImportSite[] {
    return importSites(source, cookieEnv(this.#options.sessions?.platform));
  }

  async importBrowserSignIns(params: BrowserImportParams): Promise<BrowserImportResult> {
    await this.startBrowser();
    const result = await importSignIns(params, this.#options.runner, cookieEnv(this.#options.sessions?.platform),
      cookies => this.browser.setCookies(cookies));
    if (result.refused === null) await this.dismissBrowserImport();
    return result;
  }

  async dismissBrowserImport(): Promise<void> {
    await writeJsonAtomically(this.#layout.browserSettingsFile, { importDismissed: true });
    this.#importDismissed = true;
    this.#options.changed();
  }

  clearBrowserData(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('The Host is closing'));
    return this.#resettingBrowser ??= this.#clearBrowserData().finally(() => {
      this.#resettingBrowser = undefined;
      this.#browserViewAttempted = false;
    });
  }

  async #clearBrowserData(): Promise<void> {
    // Storage.clearDataForOrigin cannot cover site data for origins that have no open tab.
    await this.#browserStartup?.catch(() => undefined);
    await this.browser.clearCookiesAndCache();
    await this.#sessions.end({ kind: 'browser' }, 'The person cleared browser data');
    if (this.#layout.runtimeRoot && browserRuntimeExists(this.#layout.browserRuntimeDir)) {
      throw new Error('Close the managed Chrome session before clearing its profile');
    }
    await rm(this.#layout.profileDir, { recursive: true, force: true });
  }

  /** Persisted site and app grants for one Bot (ADR-058 D1). */
  grantsForBot(botId: string): { readonly sites: readonly string[]; readonly apps: readonly string[] } {
    const entry = this.#settings.grants?.[botId];
    return {
      sites: entry?.sites ?? [],
      apps: entry?.apps ?? [],
    };
  }

  /** Queue reason for a thread or task waiting behind another Host-wide desktop action (ADR-058 D4). */
  desktopQueueReason(filter?: { readonly taskId?: string; readonly threadId?: string }): string | undefined {
    return this.#sessions.desktopQueueReason(filter);
  }

  /** Preview records recorded for one thread (newest last, bounded per thread, ADR-058 D6). */
  threadPreviews(threadId: string): readonly EffectPreviewRecord[] {
    return this.#previews.get(threadId) ?? [];
  }

  view(): EffectsView {
    const sessions = this.#sessions.view();
    const threadPreviews: Record<string, readonly EffectPreviewRecord[]> = {};
    for (const [threadId, records] of this.#previews) threadPreviews[threadId] = [...records];
    const state = (kind: EffectsBackend) => this.#settings[kind] ? this.#options.tools.state(kind) : 'off';
    return {
      settings: this.#settings,
      tools: { browser: state('browser'), desktop: state('desktop') },
      browserSessions: sessions.browser,
      desktopSession: sessions.desktop,
      threadPreviews,
    };
  }

  /** Turns off admission immediately after persisting the switch and ends sessions of that kind. */
  setEnabled({ backend, enabled }: SetEnabledParams): Promise<EffectsView> {
    const save = this.#saving.then(async () => {
      if (this.#settings[backend] !== enabled) {
        const next = { ...this.#settings, [backend]: enabled };
        await this.#options.store.write(next);
        this.#settings = next;
        if (enabled) {
          if (backend === 'browser') this.#browserViewAttempted = false;
          this.#turnedOff[backend] = new AbortController();
        } else {
          this.#turnedOff[backend].abort();
          if (backend === 'browser') {
            this.#browserStartup = undefined;
            this.#options.changed();
          }
          await this.#sessions.endKind(backend, `${backend === 'browser' ? 'Browser' : 'Computer'} use was turned off`);
        }
      }
      if (enabled && this.#binding) this.#options.tools.prepare(backend);
      this.#options.changed();
      return this.view();
    });
    this.#saving = save.catch(() => {});
    return save;
  }

  retryInstall(backend: EffectsBackend): EffectsView {
    if (this.#settings[backend]) this.#options.tools.prepare(backend);
    if (backend === 'browser') this.#browserViewAttempted = false;
    return this.view();
  }

  /** The owner closes a session from Preview (ADR-058 D3). Closing one that is not live does nothing. */
  async closeSession(params: CloseSessionParams): Promise<void> {
    await this.#sessions.end('desktop' in params ? { kind: 'desktop' } : { kind: 'browser' }, 'The owner closed the session');
  }

  /** One stored screenshot by id, or null once it was deleted. */
  shot(id: string): EffectShotView | null {
    const shot = this.#bound().store.shot(id);
    return shot ? { png: Buffer.from(shot.png).toString('base64'), width: shot.width, height: shot.height } : null;
  }

  /** A Bot was archived: close its tabs and remove its screenshots, previews, and grants. */
  async botArchived(botId: string): Promise<void> {
    await this.#forget(botId);
  }

  /** Host close: refuses new route calls, ends every session, and removes empty private runtimeRoot. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#closing.abort();
    await this.#sessions.close();
    await this.#browserStartup?.catch(() => undefined);
    await this.#resettingBrowser;
    await this.browser.shutdown();
    await Promise.allSettled(this.#inflight);
    await this.#saving;
    await removeEmptyPrivateRuntimeRoot(this.#layout.runtimeRoot, this.#options.sessions?.platform);
  }

  async #recordGrant(botId: string, scope: 'site' | 'app', target: string): Promise<void> {
    const save = this.#saving.then(async () => {
      const next = withBotGrant(this.#settings, botId, scope, target);
      if (next === this.#settings) return;
      await this.#options.store.write(next);
      this.#settings = next;
      this.#options.changed();
    });
    this.#saving = save.catch(() => {});
    await save;
  }

  async #removeBotGrants(botId: string): Promise<void> {
    const save = this.#saving.then(async () => {
      const next = withoutBotGrants(this.#settings, botId);
      if (next === this.#settings) return;
      await this.#options.store.write(next);
      this.#settings = next;
    });
    this.#saving = save.catch(() => {});
    await save;
  }

  #recordPreview(record: EffectPreviewRecord): void {
    const existing = this.#previews.get(record.threadId) ?? [];
    const next = [...existing, record];
    if (next.length > PREVIEW_RECORDS_PER_THREAD) next.splice(0, next.length - PREVIEW_RECORDS_PER_THREAD);
    this.#previews.set(record.threadId, next);
    this.#options.changed();
  }

  #nextShotStep(turnId: string): number {
    const next = this.#turnShotStep.get(turnId) ?? 0;
    this.#turnShotStep.set(turnId, next + 1);
    return next;
  }

  async #forget(botId: string): Promise<void> {
    await this.browser.closeBotTabs(botId);
    this.#bound().store.deleteShots(botId);
    for (const [threadId, records] of this.#previews) {
      const kept = records.filter(record => record.botId !== botId);
      if (kept.length === 0) this.#previews.delete(threadId);
      else if (kept.length !== records.length) this.#previews.set(threadId, kept);
    }
    await this.#removeBotGrants(botId);
    this.#options.changed();
  }

  #bound(): EffectsBinding {
    if (!this.#binding) throw new Error('External operations are not bound yet');
    return this.#binding;
  }

  /** Fixed configuration from the Host layout and installed programs. */
  #config(key: SessionKey): SessionConfig {
    if (key.kind === 'browser') {
      const browser = this.#options.tools.installed('browser');
      if (!browser) throw new Error('Browser operations are not set up on this device');
      return {
        backend: 'agent-browser',
        executable: browser.agentBrowser,
        chromeExecutable: browser.chrome,
        session: SHARED_BROWSER_SESSION,
        profileDir: this.#layout.profileDir,
        stateDir: this.#layout.browserStateDir,
        runtimeDir: this.#layout.browserRuntimeDir,
      };
    }
    const desktop = this.#options.tools.installed('desktop');
    if (!desktop) throw new Error('Desktop operations are not set up on this device');
    return {
      backend: 'cua-driver',
      executable: desktop.cuaDriver,
      stateDir: this.#layout.desktopStateDir,
    };
  }
}
