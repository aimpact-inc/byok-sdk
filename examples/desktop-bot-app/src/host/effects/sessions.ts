/** One isolated runner lease per backend. Each session serializes its queued tool calls. */
import { mkdir } from 'node:fs/promises';
import { ensurePrivateDir } from '../../effects/private-dir.ts';
import {
  PERSON_IN_CONTROL, SESSION_IDLE_MS, type BrowserClickTarget, type EffectErrorCode, type HostToRunner, type RunnerToHost, type SessionConfig, type ToolCallReport,
} from '../../effects/protocol.ts';
import { browserRuntimeExists, cleanupBrowserSession } from './browser-cleanup.ts';
import { toolCallReportProblem } from './report.ts';
import { RunnerProcess, type RunnerCommand, type RunnerProcessOptions } from './runner-process.ts';
import type { EffectsSessionView } from './types.ts';

export type SessionKey = { readonly kind: 'browser' } | { readonly kind: 'desktop' };

export interface CallAuthorizationPrompt {
  readonly grantScope?: 'site' | 'app';
  readonly target: string;
  readonly highRisk: boolean;
  readonly summary: string;
}

/** One controlled MCP tool call dispatched to an isolated session runner. */
export interface CallJob {
  readonly callId: string;
  readonly taskId: string;
  readonly botId?: string;
  readonly targetId?: string;
  readonly threadId?: string;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** Evaluated right before dispatch so grants approved by an earlier queued call apply immediately. */
  grants(): readonly string[];
  readonly signal: AbortSignal;
  /** Called when the runner requests owner authorization before touching the backend. */
  authorize(
    request: CallAuthorizationPrompt,
    signal: AbortSignal,
  ): Promise<{ readonly approved: boolean; readonly reason?: string }>;
}

/**
 * How a tool call ended on the Host side.
 * - `result`: the runner answered with a validated `ToolCallReport`.
 * - `not_run`: nothing ran on the backend (runner refused with `tools_mismatch`/`backend_failed`, cancelled while queued,
 *   or Host closing).
 * - `lost`: the call had started when the runner crashed, broke the wire, or was forcibly ended.
 */
export type CallOutcome =
  | { readonly kind: 'result'; readonly report: ToolCallReport }
  | { readonly kind: 'not_run'; readonly code: EffectErrorCode; readonly message: string }
  | { readonly kind: 'lost'; readonly message: string };

/** How long a runner may take to abort an in-flight call before its session is ended. */
export const ABORT_GRACE_MS = 5_000;
/** How long a runner may take to close its backend session after `close` before its group is killed. */
export const CLOSE_GRACE_MS = 5_000;

export const DESKTOP_QUEUE_REASON = 'Waiting for another desktop action to finish';
export const BROWSER_QUEUE_REASON = 'Waiting for another browser action to finish';

export interface EffectSessionsOptions {
  readonly runner: RunnerCommand;
  /** The session's fixed configuration, derived from Bot id, Host layout, and registered paths. */
  config(key: SessionKey): SessionConfig;
  /** A session opened, ended, or changed running/queued state. */
  changed(): void;
  readonly idleMs?: number;
  readonly abortGraceMs?: number;
  readonly closeGraceMs?: number;
  browserDispatch?(targetId: string, target?: BrowserClickTarget): 'person_in_control' | 'tool_failed' | undefined;
  browserEnded?(): Promise<void>;
  readonly lineMaxBytes?: number;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** Bounded wait for `agent-browser` CLI `close` and socket removal on POSIX; tests shorten this. */
  readonly cleanupGraceMs?: number;
  /** Windows: SDK native asset root holding koffi.node (`resolveSdkHosting().daemon.nativeAssetRoot`). */
  readonly nativeAssetRoot?: string;
  /** Windows DI seam for the kill-on-close Job Object. */
  readonly jobObject?: RunnerProcessOptions['jobObject'];
}

interface QueuedCall {
  readonly call: CallJob;
  readonly done: (outcome: CallOutcome) => void;
  readonly outcome: Promise<CallOutcome>;
  authController?: AbortController;
  abortTimer?: ReturnType<typeof setTimeout>;
}

class Session {
  state: 'opening' | 'ready' | 'closing' | 'ended' = 'opening';
  process: RunnerProcess | undefined;
  config: SessionConfig | undefined;
  runtimeReady = false;
  openingCleanup: Promise<unknown> | undefined;
  queue: QueuedCall[] = [];
  current: QueuedCall | undefined;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  readonly bots = new Set<string>();
  pumping = false;
  handshake: ((answer: { ready: true } | { ready: false; code: EffectErrorCode; message: string }) => void) | undefined;
  readonly ended: Promise<void>;
  markEnded!: () => void;
  constructor(readonly key: SessionKey, readonly name: string, readonly predecessor: Promise<void> | undefined) {
    this.ended = new Promise(resolve => { this.markEnded = resolve; });
  }
}

const nameOf = (key: SessionKey): string => key.kind;
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class EffectSessions {
  readonly #options: EffectSessionsOptions;
  readonly #leases = new Map<string, Session>();
  readonly #all = new Set<Session>();
  #closed = false;

  constructor(options: EffectSessionsOptions) {
    this.#options = options;
  }

  /**
   * Queues one controlled tool call on its session and resolves when the call ends.
   * Browser calls serialize across tabs because agent-browser has a single active tab.
   */
  call(key: SessionKey, call: CallJob): Promise<CallOutcome> {
    if (this.#closed) return Promise.resolve({ kind: 'not_run', code: 'aborted', message: 'The Host is closing' });
    if (call.signal.aborted) return Promise.resolve({ kind: 'not_run', code: 'aborted', message: 'The tool call was cancelled before it ran' });
    const session = this.#lease(key);
    let resolve!: (outcome: CallOutcome) => void;
    const outcome = new Promise<CallOutcome>(settle => { resolve = settle; });
    let settled = false;
    const onAbort = () => this.#abort(session, job);
    const job: QueuedCall = {
      call,
      outcome,
      done: result => {
        if (settled) return;
        settled = true;
        if (job.abortTimer) clearTimeout(job.abortTimer);
        if (job.authController) { job.authController.abort(); job.authController = undefined; }
        call.signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
    };
    call.signal.addEventListener('abort', onAbort, { once: true });
    session.queue.push(job);
    if (key.kind === 'browser' && call.botId !== undefined) session.bots.add(call.botId);
    if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = undefined; }
    this.#options.changed();
    void this.#pump(session);
    return outcome;
  }

  /** Queue reason for a waiting desktop call matching `taskId` or `threadId`, or undefined when not queued. */
  desktopQueueReason(filter?: { readonly taskId?: string; readonly threadId?: string }): string | undefined {
    const desktop = this.#leases.get('desktop');
    if (!desktop || desktop.current === undefined || desktop.queue.length === 0) return undefined;
    if (filter === undefined) return DESKTOP_QUEUE_REASON;
    const queued = desktop.queue.some(job =>
      (filter.taskId !== undefined && job.call.taskId === filter.taskId)
      || (filter.threadId !== undefined && job.call.threadId === filter.threadId));
    return queued ? DESKTOP_QUEUE_REASON : undefined;
  }

  view(): { browser: Record<string, EffectsSessionView>; desktop: EffectsSessionView | null } {
    const browser: Record<string, EffectsSessionView> = {};
    let desktop: EffectsSessionView | null = null;
    for (const session of this.#leases.values()) {
      const queued = session.queue.map(job => job.call.callId);
      const running = session.current?.call.callId ?? null;
      const queueReason = running !== null && queued.length > 0
        ? (session.key.kind === 'desktop' ? DESKTOP_QUEUE_REASON : BROWSER_QUEUE_REASON)
        : null;
      const view: EffectsSessionView = {
        state: session.state === 'ready' ? 'ready' : 'opening',
        running,
        queued,
        queueReason,
      };
      if (session.key.kind === 'browser') {
        for (const botId of session.bots) browser[botId] = view;
      } else desktop = view;
    }
    return { browser, desktop };
  }

  /** Ends a key's session, if live, and resolves once its process group / Job Object ended. */
  async end(key: SessionKey, reason: string): Promise<void> {
    const session = this.#leases.get(nameOf(key));
    if (session) await this.#close(session, reason);
  }

  /** Ends every session of one backend kind, as when its settings changed. */
  async endKind(kind: SessionKey['kind'], reason: string): Promise<void> {
    await Promise.all([...this.#leases.values()].filter(session => session.key.kind === kind).map(session => this.#close(session, reason)));
  }

  /** Host close: ends every session and awaits every runner's exit. */
  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#all].map(session => this.#close(session, 'The Host closed')));
  }

  #lease(key: SessionKey): Session {
    const name = nameOf(key);
    const live = this.#leases.get(name);
    if (live) return live;
    const closing = [...this.#all].find(session => session.name === name);
    const session = new Session(key, name, closing?.ended);
    this.#leases.set(name, session);
    this.#all.add(session);
    return session;
  }

  async #pump(session: Session): Promise<void> {
    if (session.pumping) return;
    session.pumping = true;
    try {
      while (session.state !== 'ended' && session.state !== 'closing' && session.queue.length) {
        if (!session.process && !(await this.#open(session))) return;
        const job = session.queue.shift();
        if (!job) break;
        const targetId = job.call.targetId;
        if (targetId !== undefined) {
          const refused = this.#options.browserDispatch?.(targetId);
          if (refused) {
            job.done({ kind: 'not_run', code: refused, message: refused === 'person_in_control' ? PERSON_IN_CONTROL : 'The browser tab is closed' });
            continue;
          }
        }
        session.current = job;
        const message: HostToRunner = {
          type: 'call',
          callId: job.call.callId,
          tool: job.call.tool,
          arguments: job.call.arguments,
          grants: [...job.call.grants()],
          ...(targetId === undefined ? {} : { targetId }),
        };
        session.process!.send(message);
        this.#options.changed();
        await job.outcome;
        if (targetId !== undefined) this.#options.browserDispatch?.(targetId);
        if (session.current === job) session.current = undefined;
        this.#options.changed();
      }
      if (session.key.kind === 'desktop' && session.state === 'ready' && !session.queue.length && !session.current) {
        session.idleTimer = setTimeout(() => void this.#close(session, 'The session was idle'), this.#options.idleMs ?? SESSION_IDLE_MS);
      }
    } finally {
      session.pumping = false;
    }
  }

  async #open(session: Session): Promise<boolean> {
    await session.predecessor;
    if (session.state !== 'opening') return false;
    let config: SessionConfig;
    const platform = this.#options.platform ?? process.platform;
    try {
      config = this.#options.config(session.key);
      await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
      if (session.state !== 'opening') return false;
      if (config.backend === 'agent-browser') {
        await mkdir(config.profileDir, { recursive: true, mode: 0o700 });
        if (session.state !== 'opening') return false;
        if (platform !== 'win32') {
          const cleanup = cleanupBrowserSession({
            session: config.session,
            runtimeDir: config.runtimeDir,
            executable: config.executable,
            stateDir: config.stateDir,
            platform,
            ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
            ...(this.#options.cleanupGraceMs === undefined ? {} : { graceMs: this.#options.cleanupGraceMs }),
          });
          session.openingCleanup = cleanup;
          try {
            const { removed } = await cleanup;
            if (!removed && browserRuntimeExists(config.runtimeDir)) throw new Error('The previous browser runtime is still present');
          } finally {
            if (session.openingCleanup === cleanup) session.openingCleanup = undefined;
          }
          if (session.state !== 'opening') return false;
        }
        ensurePrivateDir(config.runtimeDir, { parentToo: true, platform });
        session.runtimeReady = true;
      }
      session.config = config;
    } catch (error) {
      const reason = session.key.kind === 'browser' ? 'Could not prepare the managed browser directories'
        : error instanceof Error ? error.message : String(error);
      await this.#finish(session, 'backend_failed', reason);
      return false;
    }

    const answer = new Promise<{ ready: true } | { ready: false; code: EffectErrorCode; message: string }>(resolve => {
      session.handshake = resolve;
    });
    session.process = new RunnerProcess(this.#options.runner, {
      onMessage: message => this.#receive(session, message),
      onMalformed: reason => void this.#finish(session, 'backend_failed', reason),
      onExit: reason => {
        session.handshake?.({ ready: false, code: 'backend_failed', message: reason });
        if (session.state === 'opening' || session.state === 'ready') void this.#finish(session, 'backend_failed', reason);
      },
      ...(this.#options.lineMaxBytes === undefined ? {} : { lineMaxBytes: this.#options.lineMaxBytes }),
      ...(this.#options.platform === undefined ? {} : { platform: this.#options.platform }),
      ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
      ...(this.#options.nativeAssetRoot === undefined ? {} : { nativeAssetRoot: this.#options.nativeAssetRoot }),
      ...(this.#options.jobObject === undefined ? {} : { jobObject: this.#options.jobObject }),
    });

    try {
      // On Windows, place the runner in its kill-on-close Job Object before `open` lets it spawn any backend process.
      await session.process.adopt();
    } catch (error) {
      session.handshake = undefined;
      await this.#finish(session, 'backend_failed', error instanceof Error ? error.message : String(error));
      return false;
    }
    if (session.state !== 'opening') {
      await session.ended;
      return false;
    }
    session.process.send({ type: 'open', config });
    const opened = await answer;
    session.handshake = undefined;
    if (!opened.ready) {
      await this.#finish(session, opened.code, opened.message);
      return false;
    }
    if (session.state !== 'opening') return false;
    session.state = 'ready';
    this.#options.changed();
    return true;
  }

  #receive(session: Session, message: RunnerToHost): void {
    if (session.state === 'opening' && session.handshake) {
      if (message.type === 'ready') session.handshake({ ready: true });
      else if (message.type === 'refused') {
        session.handshake({
          ready: false,
          code: message.code,
          message: `The runner refused the session (${message.code}): ${message.message}`,
        });
      } else {
        void this.#finish(session, 'backend_failed', 'The runner wrote a message before it was ready');
      }
      return;
    }
    const job = session.current;
    if (message.type === 'beforeBrowserDispatch') {
      if (!job || message.callId !== job.call.callId || job.call.targetId === undefined) {
        void this.#finish(session, 'backend_failed', 'The runner checked control for an unexpected browser call');
        return;
      }
      const refusal = this.#options.browserDispatch?.(job.call.targetId, message.target);
      session.process?.send({ type: 'browserDispatch', callId: message.callId, ...(refusal === undefined ? {} : { refusal }) });
      return;
    }
    if (message.type === 'authorize') {
      if (!job || message.callId !== job.call.callId || job.authController !== undefined) {
        void this.#finish(session, 'backend_failed', 'The runner sent an unexpected authorize request');
        return;
      }
      const controller = new AbortController();
      job.authController = controller;
      void job.call.authorize({
        ...(message.grantScope === undefined ? {} : { grantScope: message.grantScope }),
        target: message.target,
        highRisk: message.highRisk,
        summary: message.summary,
      }, controller.signal).then(
        verdict => {
          if (job.authController === controller) job.authController = undefined;
          if (session.state !== 'ready' || session.current !== job || controller.signal.aborted) return;
          session.process?.send({
            type: 'authorization',
            callId: message.callId,
            approved: verdict.approved,
            ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
          });
        },
        () => {
          if (job.authController === controller) job.authController = undefined;
          if (session.state !== 'ready' || session.current !== job || controller.signal.aborted) return;
          session.process?.send({
            type: 'authorization',
            callId: message.callId,
            approved: false,
            reason: 'Tool authorization is unavailable',
          });
        },
      );
      return;
    }

    if (message.type !== 'result' || !job || message.result.callId !== job.call.callId) {
      void this.#finish(session, 'backend_failed', `The runner wrote an unexpected ${message.type} message`);
      return;
    }
    const problem = toolCallReportProblem(message.result);
    if (problem) {
      void this.#finish(session, 'backend_failed', problem);
      return;
    }
    session.current = undefined;
    job.done({ kind: 'result', report: message.result });
  }

  #abort(session: Session, job: QueuedCall): void {
    const queued = session.queue.indexOf(job);
    if (queued !== -1) {
      session.queue.splice(queued, 1);
      job.done({ kind: 'not_run', code: 'aborted', message: 'The tool call was cancelled before it ran' });
      this.#options.changed();
      return;
    }
    if (session.current !== job) return;
    job.authController?.abort();
    job.authController = undefined;
    session.process?.send({ type: 'abort', callId: job.call.callId });
    job.abortTimer = setTimeout(() => {
      if (session.current === job) void this.#finish(session, 'aborted', 'The tool call did not stop after it was cancelled');
    }, this.#options.abortGraceMs ?? ABORT_GRACE_MS);
  }

  async #close(session: Session, reason: string): Promise<void> {
    if (session.state === 'ended' || session.state === 'closing') return session.ended;
    const wasOpen = session.process?.alive === true && session.state === 'ready';
    session.state = 'closing';
    if (this.#leases.get(session.name) === session) this.#leases.delete(session.name);
    if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = undefined; }
    this.#options.changed();
    if (wasOpen) {
      session.process!.send({ type: 'close' });
      await Promise.race([session.process!.exited, delay(this.#options.closeGraceMs ?? CLOSE_GRACE_MS)]);
    }
    await this.#finish(session, 'aborted', reason);
  }

  async #finish(session: Session, code: EffectErrorCode, reason: string): Promise<void> {
    if (session.state === 'ended') return session.ended;
    session.state = 'ended';
    if (this.#leases.get(session.name) === session) this.#leases.delete(session.name);
    if (session.idleTimer) { clearTimeout(session.idleTimer); session.idleTimer = undefined; }
    const current = session.current;
    const queue = session.queue;
    session.current = undefined;
    session.queue = [];
    current?.authController?.abort();
    current?.done({ kind: 'lost', message: reason });
    for (const job of queue) job.done({ kind: 'not_run', code, message: reason });
    try {
      await session.openingCleanup?.catch(() => undefined);
      await session.process?.kill();
      if (session.runtimeReady && session.config?.backend === 'agent-browser') {
        session.runtimeReady = false;
        const platform = this.#options.platform ?? process.platform;
        if (platform !== 'win32') {
          const browser = session.config;
          await cleanupBrowserSession({
            session: browser.session,
            runtimeDir: browser.runtimeDir,
            executable: browser.executable,
            stateDir: browser.stateDir,
            platform,
            ...(this.#options.env === undefined ? {} : { env: this.#options.env }),
            ...(this.#options.cleanupGraceMs === undefined ? {} : { graceMs: this.#options.cleanupGraceMs }),
          }).catch((error: unknown) => {
            console.error(`Could not clean up leftover browser session ${browser.session}:`, error);
          });
        }
      }
    } finally {
      if (session.key.kind === 'browser') {
        await this.#options.browserEnded?.().catch(error => console.error('Could not finish browser cleanup:', error));
      }
      this.#all.delete(session);
      session.markEnded();
      this.#options.changed();
    }
  }
}
