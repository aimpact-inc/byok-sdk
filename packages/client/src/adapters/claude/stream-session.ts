import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AsyncQueue } from '../../util/async-queue.js';
import { RuntimeExecutionFailure } from '../../runtime-failure.js';
import type { RuntimeInputImage, RuntimeTaskInput } from '../../types.js';
import type { createOwnedLineProcessSpawn } from '../../runtime/owned-line-process.js';
import type { CredentialRedactor } from '../../runtime/credential-redactor.js';
import { openCommandPipe } from '../npm-acp/transport.js';
import { objectRecord as object } from '../shared-rules.js';
import type { NpmClaudeSession, NpmClaudeSessionOptions } from './npm-driver.js';
import { ClaudeRawProjection, claudeServiceTierEvent, type ClaudeFrame, type ClaudeRecord, type ClaudeStreamMessage } from './projection.js';
import { ClaudeStreamRedactor, type ClaudeTextTail } from './redact-stream.js';

/** The SDK stdio handshake answers within this deadline or the start fails. */
const INITIALIZE_TIMEOUT_MS = 60_000;
/** Claude answers `mcp_status` from memory; a slow answer only leaves `mcp` absent. */
const MCP_STATUS_TIMEOUT_MS = 5_000;

type OwnedLineProcess = ReturnType<ReturnType<typeof createOwnedLineProcessSpawn>>;

export interface ClaudeControl {
  readonly response: { readonly body: { readonly kind: string; readonly code?: string | number | null; readonly reason?: string } };
}

export interface RawClaudeSession {
  readonly id: string;
  readonly capabilities: { readonly images: boolean };
  prompt(input: string, options?: { readonly inputId?: string; readonly images?: readonly RuntimeInputImage[] }): Promise<ClaudeControl>;
  queue(input: string, options?: { readonly inputId?: string; readonly images?: readonly RuntimeInputImage[] }): Promise<ClaudeControl>;
  withdraw(inputId: string): Promise<ClaudeControl>;
  abort(): Promise<ClaudeControl>;
  records(): readonly ClaudeRecord[];
  dispose(): Promise<void>;
}

/** One runtime request: the native `control_request` and the reply writer. */
export type ClaudeAppRequest = (message: ClaudeStreamMessage, respond: (reply: Record<string, unknown>) => Promise<void>) => void;

type ClaudeExecutionOptions = Pick<RuntimeTaskInput, 'effort' | 'serviceTier' | 'serviceTierFallback'>;

export interface ClaudeStreamSessionOptions extends ClaudeExecutionOptions {
  readonly cwd?: string;
  readonly model?: string;
  /** The requested `--resume` id; a fresh session learns its id from `system/init`. */
  readonly resume?: string;
  readonly disallowedTools?: readonly string[];
  readonly additionalDirectories?: readonly string[];
  readonly launchArgs?: readonly string[];
  readonly userQuestions?: 'host';
  readonly installationVersion?: string;
  readonly home?: string;
  readonly claudeConfigDir?: string;
  /** Single 0600 settings file path to merge with any `--settings` JSON OAR supplies. */
  readonly settings?: {
    readonly path: string;
    readonly userContext?: Record<string, unknown>;
  };
  /** The kernel's retention limit: past it the oldest native payloads are elided. */
  readonly maxRetainedBytes: number;
  /** `initialize` with these SDK callback hooks; absent when no native control is in use. */
  readonly initialize?: { readonly hooks: Readonly<Record<string, unknown>> | null };
  readonly onAppRequest: ClaudeAppRequest;
  /** Every recorded native frame but a runtime request, in order, before the event consumer reads it. */
  onFrame(frame: ClaudeStreamMessage): void;
  /** The process exited: the bridges end their requests. */
  onExit(): void;
}

/** Either an already-created owned process (unit tests) or a launcher invoked with OAR's argv. */
export type ClaudeChildTarget = OwnedLineProcess | { readonly spawn: (args: readonly string[]) => OwnedLineProcess };

interface PendingControl { readonly id: string; settle(response: Record<string, unknown> | undefined): void }
interface PromptWriteWaiter {
  readonly promise: Promise<Error | undefined>;
  resolve(syncError?: Error): void;
  reject(error: Error): void;
}

interface InterruptEntry {
  state: 'pending' | 'answered';
  written: boolean;
  bufferedResponse?: Record<string, unknown>;
}
interface PendingOarQuestion {
  readonly nativeId: string;
  readonly meta: readonly { readonly id: string; readonly labels: ReadonlySet<string> }[] | undefined;
  registeredInOar: boolean;
  answering: boolean;
  pendingAnswer?: ReturnType<typeof toOarQuestionAnswer>;
  mirroring: boolean;
}

const npmClaude = () => import('#byok-npm-claude');

export async function claudeNpmCapabilities(command: string, version?: string): Promise<{ readonly images: boolean }> {
  return (await npmClaude()).sessionCapabilities(command, version);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isOwnedChild(target: ClaudeChildTarget): target is OwnedLineProcess {
  return !('spawn' in target);
}

function isRootFrame(message: Record<string, unknown>): boolean {
  return typeof message.parent_tool_use_id !== 'string' || message.parent_tool_use_id.length === 0;
}

/** Merge any `--settings` JSON emitted by OAR with BYOK's single 0600 settings file; never emit duplicate `--settings`. */
function prepareClaudeArgs(args: readonly string[], settings: ClaudeStreamSessionOptions['settings']): string[] {
  let oarSettings: Record<string, unknown> | undefined;
  const merged: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--settings' || arg.startsWith('--settings=')) {
      const raw = arg === '--settings' ? args[++i] : arg.slice('--settings='.length);
      if (typeof raw === 'string') {
        const parsed = object(JSON.parse(raw));
        if (parsed !== undefined) oarSettings = { ...oarSettings, ...parsed };
      }
      continue;
    }
    merged.push(arg);
  }
  if (settings !== undefined) {
    writeFileSync(settings.path, JSON.stringify({ ...settings.userContext, ...oarSettings }), { mode: 0o600 });
    merged.push('--settings', settings.path);
  } else if (oarSettings !== undefined) {
    merged.push('--settings', JSON.stringify(oarSettings));
  }
  return merged;
}

function statusSessionId(response: Record<string, unknown> | undefined): string | undefined {
  const payload = object(response?.response);
  const sections = Array.isArray(payload?.sections) ? payload.sections : [];
  for (const section of sections) {
    const rows = object(section)?.rows;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const entry = object(row);
      if (entry?.label === 'Session ID' && typeof entry.value === 'string' && entry.value.length > 0) return entry.value;
    }
  }
  return undefined;
}

function toOarQuestionAnswer(
  reply: Record<string, unknown>,
  oarQuestions: readonly { readonly id: string; readonly labels: ReadonlySet<string> }[] | undefined,
): { readonly kind: 'declined'; readonly reason?: string } | { readonly kind: 'answered'; readonly answers: Record<string, { readonly selected?: readonly string[]; readonly text?: string }> } {
  const body = object(object(reply.response)?.response);
  if (body?.behavior !== 'allow') {
    return { kind: 'declined', ...(typeof body?.message === 'string' ? { reason: body.message } : {}) };
  }
  const rawAnswers = object(object(body.updatedInput)?.answers);
  const answers: Record<string, { readonly selected?: readonly string[]; readonly text?: string }> = {};
  if (rawAnswers !== undefined && oarQuestions !== undefined) {
    const entries = Object.values(rawAnswers);
    for (const [index, question] of oarQuestions.entries()) {
      const value = entries[index];
      const parts = Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : typeof value === 'string' ? [value] : [];
      const selected = parts.filter(part => question.labels.has(part));
      const free = parts.filter(part => !question.labels.has(part));
      answers[question.id] = {
        ...(selected.length > 0 ? { selected } : {}),
        ...(free.length > 0 ? { text: free.join(', ') } : {}),
      };
    }
  }
  return { kind: 'answered', answers };
}

function extractOarQuestions(frame: Record<string, unknown>): readonly { readonly id: string; readonly labels: ReadonlySet<string> }[] | undefined {
  const questions = object(object(frame.request)?.input)?.questions;
  if (!Array.isArray(questions)) return undefined;
  const parsed: Array<{ readonly id: string; readonly labels: ReadonlySet<string> }> = [];
  for (const item of questions) {
    const entry = object(item);
    if (typeof entry?.question !== 'string' || entry.question.trim() === '') return undefined;
    const options = Array.isArray(entry.options) ? entry.options : [];
    const labels = new Set<string>();
    for (const option of options) {
      const label = object(option)?.label;
      if (typeof label === 'string' && label.trim() !== '') labels.add(label);
    }
    parsed.push({ id: entry.question, labels });
  }
  return parsed;
}

/**
 * Claude stream-json session driven by published `@botiverse/oar` (`claudeRuntime.withPlacement('isolated')`)
 * over BYOK's private command relay, keeping the real `claude` process tree under BYOK's process owner.
 */
export class ClaudeStreamSession {
  readonly frames = new AsyncQueue<ClaudeFrame>();
  readonly sessionRef: Promise<string>;
  readonly projection = new ClaudeRawProjection();
  hooksApplied: boolean | undefined;
  redactDiagnostic = (text: string): string => this.credentials.redact(text);

  #target: ClaudeChildTarget;
  #ownedChild: OwnedLineProcess | undefined;
  #npmRaw: NpmClaudeSession | undefined;
  #raw: RawClaudeSession | undefined;
  #openingEndpoint: Promise<Awaited<ReturnType<typeof openCommandPipe>>> | undefined;
  #endpoint: Awaited<ReturnType<typeof openCommandPipe>> | undefined;
  #endpointDisposing: Promise<void> | undefined;
  #openingRaw: Promise<NpmClaudeSession> | undefined;
  #rawDisposing: Promise<void> | undefined;
  #socket: Socket | undefined;
  #ownedDisposal: Promise<void> | undefined;
  #childReady: PromiseWithResolvers<OwnedLineProcess> | undefined;
  #redactor: ClaudeStreamRedactor;
  #relayAttribution = new ClaudeRawProjection();
  #executionOptions: ClaudeExecutionOptions = {};
  #initialServiceTier: ReturnType<typeof claudeServiceTierEvent>;

  /** Input ids of follow-ups OAR holds for after a Claude-own turn; an interrupt withdraws them first. */
  #held = new Set<string>();
  #promptWrites = new Map<string, PromptWriteWaiter>();
  #privateControls = new Map<string, PendingControl>();
  #interrupts = new Map<string, InterruptEntry>();
  #heldFromChild: string[] | null = null;
  #options: ClaudeStreamSessionOptions | undefined;
  #pendingTextTails: { assistant: Array<ClaudeTextTail | undefined>; result: Array<ClaudeTextTail | undefined> } = {
    assistant: [],
    result: [],
  };
  #nativeToOarQuestionId = new Map<string, string>();
  #oarQuestions = new Map<string, PendingOarQuestion>();
  #suppressedOarReplies = new Set<string>();
  #oarInitId: string | undefined;
  #oarStatusId: string | undefined;
  #initSent = false;
  #oarInitError = false;
  #resumeMismatch = false;
  #fallbackKilled = false;
  #childExited = false;
  #relayExited = false;
  #disposing = false;
  #terminated = false;
  #exitNotified = false;
  #fatal: Error | undefined;
  #relayExitError: Error | undefined;
  #initModel: string | undefined;
  #results = 0;
  #resultWaiters = new Set<() => void>();
  #unmapped = new Map<string, number>();
  #resolveRef!: (sessionRef: string) => void;
  #rejectRef!: (error: Error) => void;
  #onExitCallback: (() => void) | undefined;

  constructor(target: ClaudeChildTarget, readonly credentials: CredentialRedactor) {
    this.#target = target;
    if (isOwnedChild(target)) this.#ownedChild = target;
    this.#redactor = new ClaudeStreamRedactor(credentials);
    this.sessionRef = new Promise<string>((resolve, reject) => { this.#resolveRef = resolve; this.#rejectRef = reject; });
    void this.sessionRef.catch(() => {});
  }

  get child(): OwnedLineProcess | undefined { return this.#ownedChild; }
  get effort() { return this.#executionOptions.effort; }
  get serviceTier() { return this.#executionOptions.serviceTier; }
  get serviceTierFallback() { return this.#executionOptions.serviceTierFallback; }

  takeInitialServiceTier(): ReturnType<typeof claudeServiceTierEvent> {
    const tier = this.#initialServiceTier;
    this.#initialServiceTier = undefined;
    return tier;
  }

  /** Opens npm OAR `claudeRuntime`, attaches the owned `claude` process through the relay, and runs the handshake. */
  async open(options: ClaudeStreamSessionOptions): Promise<void> {
    const { effort, serviceTier, serviceTierFallback } = options;
    this.#executionOptions = { effort, serviceTier, serviceTierFallback };
    this.#options = options;
    this.#onExitCallback = options.onExit;
    if (this.#fatal !== undefined || this.#disposing || this.#terminated) {
      throw this.#fatal ?? new Error('claude session closed before open');
    }

    const npm = await npmClaude();
    if (this.#fatal !== undefined || this.#disposing || this.#terminated) {
      throw this.#fatal ?? new Error('claude session closed before open');
    }

    const childReady = Promise.withResolvers<OwnedLineProcess>();
    void childReady.promise.catch(() => {});
    this.#childReady = childReady;

    const openingEndpoint = openCommandPipe((socket, args) => {
      if (this.#fatal !== undefined || this.#disposing || this.#terminated) {
        socket.destroy();
        this.#rejectChildReady(this.#fatal ?? new Error('claude session closed before relay connected'));
        return undefined;
      }
      this.#socket = socket;
      let owned: OwnedLineProcess;
      try {
        owned = isOwnedChild(this.#target)
          ? this.#target
          : this.#target.spawn(prepareClaudeArgs(args, options.settings));
      } catch (cause) {
        const spawnError = new RuntimeExecutionFailure({
          phase: 'start', retry: 'retryable',
          reason: 'claude runtime process could not be spawned',
        }, { cause });
        this.#finish({ error: spawnError, stopOwned: false });
        socket.destroy();
        return undefined;
      }
      this.#ownedChild = owned;
      const failTransport = (error: unknown) => {
        if (!this.#disposing && !this.#childExited) {
          this.#finish({ error: error instanceof Error ? error : new Error(errorMessage(error)), stopOwned: true });
        } else {
          socket.destroy();
        }
      };
      void owned.spawned.then(
        () => {
          this.#childReady = undefined;
          childReady.resolve(owned);
        },
        error => {
          const err = error instanceof Error ? error : new Error(errorMessage(error));
          this.#finish({ error: err, stopOwned: true });
        },
      );
      this.#attachOwnedChild(owned, socket, options);
      return line => this.#onOarLine(owned, socket, line, options, failTransport);
    }, error => {
      if (!this.#disposing) {
        const err = error instanceof Error ? error : new Error(errorMessage(error));
        this.#finish({ error: err, stopOwned: true });
      }
    });
    this.#openingEndpoint = openingEndpoint;
    void openingEndpoint.catch(() => {});

    let endpoint: Awaited<ReturnType<typeof openCommandPipe>>;
    try {
      endpoint = await openingEndpoint;
    } finally {
      if (this.#openingEndpoint === openingEndpoint) this.#openingEndpoint = undefined;
    }
    this.#endpoint = endpoint;

    if (this.#disposing || this.#fatal !== undefined || this.#terminated) {
      await this.#disposeEndpoint();
      throw this.#fatal ?? new Error('claude session disposed during open');
    }

    const requestedCwd = options.cwd ?? process.cwd();
    const relayCwd = existsSync(requestedCwd)
      ? requestedCwd
      : (process.platform === 'win32' ? os.tmpdir() : path.dirname(endpoint.pipe));
    const oarOptions: NpmClaudeSessionOptions = {
      cwd: relayCwd,
      retainedBytes: options.maxRetainedBytes,
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(effort === undefined ? {} : { effort }),
      ...(serviceTier === undefined ? {} : { serviceTier }),
      ...(serviceTierFallback === undefined ? {} : { serviceTierFallback }),
      ...(options.resume === undefined ? {} : { resume: options.resume }),
      ...(options.disallowedTools === undefined || options.disallowedTools.length === 0 ? {} : { disallowedTools: [...options.disallowedTools] }),
      ...(options.additionalDirectories === undefined || options.additionalDirectories.length === 0
        ? {}
        : { additionalDirectories: options.additionalDirectories.map(dir => path.resolve(requestedCwd, dir)) }),
      ...(options.launchArgs === undefined || options.launchArgs.length === 0 ? {} : { launchArgs: [...options.launchArgs] }),
      ...(options.userQuestions === undefined ? {} : { userQuestions: options.userQuestions }),
    };

    const openingRaw = npm.openSession({
      pipe: endpoint.pipe,
      nonce: endpoint.nonce,
      ...(options.installationVersion === undefined ? {} : { version: options.installationVersion }),
      home: options.home,
      claudeConfigDir: options.claudeConfigDir,
    }, oarOptions);
    this.#openingRaw = openingRaw;
    void openingRaw.catch(() => {});

    let raw: NpmClaudeSession;
    try {
      raw = await openingRaw;
    } catch (cause) {
      const classified = await this.#classifyOpenFailure(cause, npm.errors, options);
      if (this.#ownedChild?.exitedOnItsOwn !== true) this.#relayExitError ??= classified;
      this.#finish({ stopOwned: true });
      if (this.#ownedChild === undefined) await this.#disposeEndpoint();
      throw classified;
    } finally {
      if (this.#openingRaw === openingRaw) this.#openingRaw = undefined;
    }

    if (this.#disposing || this.#fatal !== undefined || this.#terminated) {
      this.#npmRaw = raw;
      await this.#disposeRaw();
      await this.#disposeEndpoint();
      throw this.#fatal ?? new Error('claude session disposed during open');
    }

    this.#npmRaw = raw;
    this.#raw = this.#wrapRaw(raw);

    // Subscribe immediately from seq 0 so open-time records and synchronous abort requests are observed.
    raw.rawEvents(record => this.#onRawRecord(record as ClaudeRecord, options.onFrame), { sessionId: raw.id, afterSeq: -1 });

    // Wait for the relay connection and owned process adoption before any private handshake or prompt.
    await childReady.promise;
    if (this.#fatal !== undefined || this.#terminated) throw this.terminalError;

    // When OAR did not send `initialize` (fresh session without serviceTier), run BYOK's private handshake.
    if (!this.#initSent && options.initialize !== undefined) {
      const response = await this.#privateControl({ subtype: 'initialize', hooks: options.initialize.hooks }, INITIALIZE_TIMEOUT_MS);
      if (response?.subtype !== 'success') {
        throw new RuntimeExecutionFailure({
          phase: 'start', retry: 'retryable',
          reason: 'Claude native control initialization failed',
          failure: this.startupExit(),
        });
      }
      const applied = object(response.response)?.hooks_applied;
      this.hooksApplied = typeof applied === 'boolean' ? applied : undefined;
    }
  }

  async #classifyOpenFailure(
    cause: unknown,
    errors: Awaited<ReturnType<typeof npmClaude>>['errors'],
    options: ClaudeStreamSessionOptions,
  ): Promise<Error> {
    if (this.#fatal !== undefined) return this.#fatal;
    if (this.#resumeMismatch) {
      return new RuntimeExecutionFailure({
        phase: 'start', retry: 'non-retryable',
        reason: 'claude --resume echoed a different session id than requested',
      }, { cause });
    }
    // Missing-resume `result/error_during_execution` can arrive milliseconds before the child close event settles.
    if (cause instanceof errors.SessionNotFoundError && this.#ownedChild !== undefined && !this.#childExited) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.#ownedChild.exited.catch(() => undefined),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 250); timer.unref(); }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    const message = errorMessage(cause);
    if (cause instanceof errors.SessionNotFoundError) {
      return new RuntimeExecutionFailure({
        phase: 'start', retry: 'retryable',
        reason: this.credentials.redact(message),
        failure: this.startupExit(),
      }, { cause });
    }
    if (options.resume !== undefined && /claude opened session .+?, not .+ as requested/.test(message)) {
      return new RuntimeExecutionFailure({
        phase: 'start', retry: 'non-retryable',
        reason: 'claude --resume echoed a different session id than requested',
      }, { cause });
    }
    if (options.serviceTier !== undefined && /claude cannot apply serviceTier\b/.test(message)) {
      return new RuntimeExecutionFailure({
        phase: 'start', retry: 'non-retryable',
        reason: 'claude_service_tier_unsupported',
        failure: { class: 'invalid_request' },
      }, { cause });
    }
    if (options.serviceTier !== undefined && !this.#oarInitError && /fast_mode_state/.test(message)) {
      return new RuntimeExecutionFailure({
        phase: 'start', retry: 'non-retryable',
        reason: this.credentials.redact(message),
        failure: { class: 'invalid_request' },
      }, { cause });
    }
    if (this.#oarInitError || (this.#initSent && /before answering initialize|initialize:/i.test(message))) {
      return new RuntimeExecutionFailure({
        phase: 'start', retry: 'retryable',
        reason: 'Claude native control initialization failed',
        failure: this.startupExit(),
      }, { cause });
    }
    if (cause instanceof errors.UnsupportedOptionError) {
      return new RuntimeExecutionFailure({
        phase: 'start', retry: 'non-retryable',
        reason: this.credentials.redact(message),
        failure: { class: 'invalid_request' },
      }, { cause });
    }
    return cause instanceof Error ? cause : new Error(message);
  }

  #wrapRaw(raw: NpmClaudeSession): RawClaudeSession {
    const withdraw = raw.withdraw?.bind(raw);
    if (withdraw === undefined) throw new Error('claude stream-json session has no withdraw');
    return {
      id: raw.id,
      capabilities: { images: raw.capabilities.images === true },
      prompt: (input, opts) => raw.prompt(input, opts),
      queue: (input, opts) => raw.queue(input, opts),
      withdraw,
      abort: () => raw.abort(),
      records: () => raw.records() as readonly ClaudeRecord[],
      dispose: () => raw.dispose(),
    };
  }

  /** Sends a prompt through OAR and resolves only once the owned `claude` stdin write completes. */
  async prompt(input: string, images?: readonly RuntimeInputImage[]): Promise<ClaudeControl> {
    if (this.#fatal !== undefined || this.#terminated) throw this.terminalError;
    const inputId = randomUUID();
    const waiter = this.#registerPromptWrite(inputId);
    const prompted = await this.raw.prompt(input, { inputId, images });
    if (prompted.response.body.kind !== 'accepted') {
      this.#promptWrites.delete(inputId);
      return prompted;
    }
    const syncError = await waiter.promise;
    if (syncError !== undefined) {
      return { response: { body: { kind: 'rejected', code: 'error', reason: errorMessage(syncError) } } };
    }
    return prompted;
  }

  /** Input for after a turn Claude runs on its own, held by OAR under an input id the interrupt can withdraw. */
  async queue(input: string, images?: readonly RuntimeInputImage[]): Promise<ClaudeControl> {
    const inputId = randomUUID();
    this.#held.add(inputId);
    const queued = await this.raw.queue(input, { inputId, images });
    if (queued.response.body.kind !== 'accepted') this.#held.delete(inputId);
    return queued;
  }

  get raw(): RawClaudeSession {
    if (this.#raw === undefined) throw new Error('claude stream-json session is not open');
    return this.#raw;
  }

  /** Context window of the latest `result`, by the model its turn's `system/init` named. */
  get initModel(): string | undefined { return this.#initModel; }

  /** The process ended on its own, before any kill, disposal or transport failure. */
  get processExited(): boolean { return this.#fatal === undefined && this.#ownedChild?.exitedOnItsOwn === true; }

  get terminalError(): Error { return this.#fatal ?? this.#exitError(); }

  #exitError(): Error {
    const error = this.#childExited
      ? (this.#ownedChild?.exitError() ?? this.#relayExitError ?? new Error('claude runtime process exited'))
      : (this.#relayExitError ?? this.#ownedChild?.exitError() ?? new Error('claude runtime process exited'));
    return this.credentials.redactValue(error);
  }

  /** A start step Claude's own exit ended is `runtime_exited`. */
  startupExit() { return this.processExited ? { class: 'runtime_exited' as const } : undefined; }

  /** A halted start: nothing more is written, and the failure outranks the exit. The start's owner disposes the process. */
  halt(error: Error): void {
    this.#finish({ error, stopOwned: false, destroySocket: false });
  }

  /** A fatal bridge failure outranks the exit it causes; the event stream ends with it. */
  fail(error: Error): void {
    this.#finish({ error, stopOwned: true, destroySocket: true });
  }

  /** The owned process tree's disposal: the one receipt that the process and its descendants are gone. */
  async dispose(): Promise<void> {
    this.#disposing = true;
    this.#finish({ stopOwned: true });
    const ownedDisposal = this.#stopOwnedChild();
    const openingEndpoint = this.#openingEndpoint;
    const openingRaw = this.#openingRaw;
    const relayTeardown = (async () => {
      await this.#disposeEndpoint();
      const lateEndpoint = openingEndpoint === undefined ? undefined : await openingEndpoint.catch(() => undefined);
      if (lateEndpoint !== undefined && this.#endpoint === undefined) this.#endpoint = lateEndpoint;
      await this.#disposeEndpoint();
      const lateRaw = openingRaw === undefined ? undefined : await openingRaw.catch(() => undefined);
      if (lateRaw !== undefined && this.#npmRaw === undefined) this.#npmRaw = lateRaw;
      await this.#disposeRaw();
    })();
    try {
      await ownedDisposal;
    } catch (error) {
      if (this.#ownedDisposal === ownedDisposal) this.#ownedDisposal = undefined;
      throw error;
    }
    await relayTeardown;
  }

  /** Claude's own `mcp_status` answer, or undefined on failure, timeout or close. */
  async mcpStatus(): Promise<unknown> {
    const response = await this.#privateControl({ subtype: 'mcp_status' }, MCP_STATUS_TIMEOUT_MS);
    return response?.subtype === 'success' ? response.response : undefined;
  }

  /** OAR records the interrupt and its acknowledgement; the ACK and the turn's `result` share the deadline. */
  async interruptAndSettle(timeoutMs: number): Promise<boolean> {
    const held = [...this.#held];
    this.#held.clear();
    for (const inputId of held) await this.raw.withdraw(inputId).catch(() => undefined);
    const seen = this.#results;
    let release!: () => void;
    const result = new Promise<void>(resolve => { release = resolve; });
    this.#resultWaiters.add(release);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.raw.abort().then(async control => {
          if (control.response.body.kind !== 'accepted') return false;
          if (this.#results === seen && !this.#terminated) await result;
          return this.#results > seen;
        }, () => false),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.#resultWaiters.delete(release);
    }
  }

  /** Logs one warning per frame label that has no AgentEvent mapping. */
  recordUnmappedFrame(label: string): void {
    const next = (this.#unmapped.get(label) ?? 0) + 1;
    this.#unmapped.set(label, next);
    if (next === 1) {
      console.warn(`[byok/claude-adapter] claude emitted a frame with no AgentEvent mapping: "${label}" (further occurrences of this label won't be logged individually)`);
    }
  }

  #registerPromptWrite(inputId: string): PromptWriteWaiter {
    let resolve!: (syncError?: Error) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<Error | undefined>((ok, fail) => { resolve = ok; reject = fail; });
    void promise.catch(() => {});
    const waiter: PromptWriteWaiter = {
      promise,
      resolve: syncError => { this.#promptWrites.delete(inputId); resolve(syncError); },
      reject: error => { this.#promptWrites.delete(inputId); reject(error); },
    };
    this.#promptWrites.set(inputId, waiter);
    return waiter;
  }

  #rejectPendingPromptWrites(error: Error): void {
    for (const waiter of [...this.#promptWrites.values()]) waiter.reject(error);
    this.#promptWrites.clear();
  }

  #hasPendingInterrupts(): boolean {
    for (const entry of this.#interrupts.values()) {
      if (entry.state === 'pending') return true;
    }
    return false;
  }

  #writeChild(text: string): void {
    const owned = this.#ownedChild;
    if (owned === undefined || this.#fatal !== undefined || this.#disposing || this.#terminated) return;
    void owned.spawned.then(() => owned.writeAcknowledged(text)).catch(() => {});
  }

  async #writeControlReply(reply: Record<string, unknown>): Promise<void> {
    if (this.#fatal !== undefined) throw this.#fatal;
    const owned = this.#ownedChild;
    if (owned === undefined || this.#childExited || this.#terminated) throw new Error('claude runtime process is not writable');
    await owned.spawned;
    if (this.#fatal !== undefined) throw this.#fatal;
    await owned.writeAcknowledged(`${JSON.stringify(reply)}\n`);
  }

  async #answerNativeQuestion(_nativeId: string, oarId: string, reply: Record<string, unknown>): Promise<void> {
    const entry = this.#oarQuestions.get(oarId);
    if (entry !== undefined) entry.answering = true;
    try {
      await this.#writeControlReply(reply);
    } catch (error) {
      if (entry !== undefined) this.#cancelPendingQuestion(oarId);
      throw error;
    }
    const current = this.#oarQuestions.get(oarId);
    if (current === undefined || current !== entry || this.#terminated) return;
    current.answering = false;
    current.pendingAnswer = toOarQuestionAnswer(reply, current.meta);
    if (current.registeredInOar && !current.mirroring) {
      await this.#mirrorOarQuestionAnswer(oarId, current);
    }
  }

  async #mirrorOarQuestionAnswer(oarId: string, entry: PendingOarQuestion): Promise<void> {
    if (this.#oarQuestions.get(oarId) !== entry || this.#terminated) return;
    const answer = entry.pendingAnswer;
    const answerQuestion = this.#npmRaw?.answerQuestion;
    if (answer === undefined || answerQuestion === undefined) {
      this.#cancelPendingQuestion(oarId);
      return;
    }
    entry.mirroring = true;
    this.#suppressedOarReplies.add(oarId);
    try {
      const result = await answerQuestion(oarId, answer);
      if (result.kind !== 'answered') {
        this.#suppressedOarReplies.delete(oarId);
      }
    } catch {
      this.#suppressedOarReplies.delete(oarId);
    } finally {
      if (this.#oarQuestions.get(oarId) === entry) {
        this.#oarQuestions.delete(oarId);
        if (this.#nativeToOarQuestionId.get(entry.nativeId) === oarId) {
          this.#nativeToOarQuestionId.delete(entry.nativeId);
        }
      }
    }
  }

  #cancelPendingQuestion(oarId: string): void {
    const entry = this.#oarQuestions.get(oarId);
    if (entry === undefined) return;
    this.#oarQuestions.delete(oarId);
    if (this.#nativeToOarQuestionId.get(entry.nativeId) === oarId) {
      this.#nativeToOarQuestionId.delete(entry.nativeId);
    }
    if (!entry.mirroring) this.#suppressedOarReplies.delete(oarId);
  }

  #clearUnansweredQuestions(): void {
    for (const [oarId, entry] of [...this.#oarQuestions]) {
      if (!entry.answering && entry.pendingAnswer === undefined && !entry.mirroring) {
        this.#cancelPendingQuestion(oarId);
      }
    }
  }

  #clearUnregisteredQuestions(): void {
    for (const [oarId, entry] of [...this.#oarQuestions]) {
      if (!entry.registeredInOar && !entry.mirroring) {
        this.#cancelPendingQuestion(oarId);
      }
    }
  }

  #clearQuestionState(): void {
    this.#nativeToOarQuestionId.clear();
    this.#oarQuestions.clear();
    this.#suppressedOarReplies.clear();
  }

  #onOarLine(
    owned: OwnedLineProcess,
    socket: Socket,
    line: string,
    options: ClaudeStreamSessionOptions,
    fail: (error: unknown) => void,
  ): void {
    if (this.#fatal !== undefined || this.#disposing || this.#terminated) return;
    const frame = object(JSON.parse(line));
    if (frame === undefined) throw new Error('Invalid Claude relay frame');

    if (frame.type === 'control_request') {
      const request = object(frame.request);
      const subtype = request?.subtype;
      const requestId = typeof frame.request_id === 'string' ? frame.request_id : undefined;

      if (subtype === 'initialize') {
        this.#oarInitId = requestId;
        this.#initSent = true;
        const outbound = options.initialize === undefined
          ? line
          : JSON.stringify({ ...frame, request: { ...request, hooks: options.initialize.hooks } });
        this.#writeChild(`${outbound}\n`);
        return;
      }
      if (subtype === 'get_status') {
        this.#oarStatusId = requestId;
        this.#writeChild(`${line}\n`);
        return;
      }
      if (subtype === 'interrupt' && requestId !== undefined) {
        let entry = this.#interrupts.get(requestId);
        if (entry === undefined) {
          entry = { state: 'pending', written: false };
          this.#interrupts.set(requestId, entry);
        }
        const rejectInterrupt = (error: unknown) => {
          const current = this.#interrupts.get(requestId);
          if (current === undefined || current.state !== 'pending') return;
          current.state = 'answered';
          current.bufferedResponse = undefined;
          if (!socket.destroyed && !this.#terminated) {
            socket.write(`${JSON.stringify({
              type: 'control_response',
              response: { subtype: 'error', request_id: requestId, error: this.credentials.redact(errorMessage(error)) },
            })}\n`);
          }
          this.#releaseHeldToSocket(owned, socket, options);
        };
        try {
          // Capture descendants before forwarding native interrupt so orphaned tools stay killable at disposal.
          owned.observeDescendants();
        } catch (error) {
          rejectInterrupt(error);
          return;
        }
        void owned.spawned.then(() => {
          try {
            return owned.writeAcknowledged(`${line}\n`);
          } catch (error) {
            return Promise.reject(error);
          }
        }).then(() => {
          entry.written = true;
          if (entry.state === 'pending' && entry.bufferedResponse !== undefined) {
            const buffered = entry.bufferedResponse;
            entry.bufferedResponse = undefined;
            this.#completeWireInterrupt(requestId, buffered, owned, socket, options);
          }
        }, rejectInterrupt);
        return;
      }
      this.#writeChild(`${line}\n`);
      return;
    }

    if (frame.type === 'control_response') {
      const requestId = object(frame.response)?.request_id;
      if (typeof requestId === 'string' && this.#suppressedOarReplies.delete(requestId)) return;
      this.#writeChild(`${line}\n`);
      return;
    }

    if (frame.type === 'user') {
      const content = object(frame.message)?.content;
      if (Array.isArray(content)) {
        for (const item of content) {
          const source = object(object(item)?.source);
          if (typeof source?.data === 'string' && source.data.length > 0) this.credentials.addImage(source.data);
        }
      }
      const uuid = typeof frame.uuid === 'string' ? frame.uuid : undefined;
      if (uuid !== undefined) this.#held.delete(uuid);
      const waiter = uuid === undefined ? undefined : this.#promptWrites.get(uuid);
      void owned.spawned.then(() => {
        let written: Promise<void>;
        try {
          written = owned.writeAcknowledged(`${line}\n`);
        } catch (error) {
          const err = error instanceof Error ? error : new Error(errorMessage(error));
          if (waiter !== undefined) waiter.resolve(err);
          else fail(err);
          return;
        }
        if (waiter !== undefined) {
          written.then(() => waiter.resolve(undefined), error => waiter.reject(error instanceof Error ? error : new Error(errorMessage(error))));
        } else {
          void written.catch(() => {});
        }
      }, error => {
        const err = error instanceof Error ? error : new Error(errorMessage(error));
        if (waiter !== undefined) waiter.reject(err);
        else fail(err);
      });
      return;
    }

    this.#writeChild(`${line}\n`);
  }

  #attachOwnedChild(owned: OwnedLineProcess, socket: Socket, options: ClaudeStreamSessionOptions): void {
    owned.onLine(text => {
      if (this.#disposing || this.#terminated) return;
      this.#onChildLine(owned, socket, text, options);
    });
    owned.onExit(() => {
      this.#childExited = true;
      this.#settlePrivateControls();
      this.#notifyExit();
      const relayCanDrain = !this.#terminated
        && !this.#disposing
        && !this.#relayExited
        && !this.#fallbackKilled
        && this.#fatal === undefined
        && !socket.destroyed
        && !socket.writableEnded;
      if (relayCanDrain) {
        this.#releaseHeldToSocket(owned, socket, options, true);
        socket.end();
        return;
      }
      this.#finish({ stopOwned: false });
    });
  }

  #onChildLine(owned: OwnedLineProcess, socket: Socket, text: string, options: ClaudeStreamSessionOptions, fromHeld = false): void {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch {
      if (!socket.destroyed) socket.write(`${this.credentials.redact(text)}\n`);
      return;
    }
    const message = object(parsed);
    if (message === undefined) {
      if (!socket.destroyed) socket.write(`${this.credentials.redact(text)}\n`);
      return;
    }

    if (message.type === 'control_response') {
      const response = object(message.response);
      const reqId = typeof response?.request_id === 'string' ? response.request_id : undefined;
      if (reqId !== undefined) {
        const pending = this.#privateControls.get(reqId);
        if (pending !== undefined) {
          pending.settle(response);
          return;
        }
        if (reqId === this.#oarInitId) {
          if (response?.subtype !== 'success') {
            this.#oarInitError = true;
          } else {
            const payload = object(response.response);
            this.hooksApplied = typeof payload?.hooks_applied === 'boolean' ? payload.hooks_applied : undefined;
            if (this.#executionOptions.serviceTier !== undefined && payload !== undefined) {
              this.#initialServiceTier = claudeServiceTierEvent(object(this.credentials.redactValue(payload)));
            }
          }
          this.#forwardRedacted(socket, message, []);
          return;
        }
        if (reqId === this.#oarStatusId) {
          const id = statusSessionId(response);
          if (id !== undefined && (this.credentials.redact(id) !== id || this.credentials.matches(id))) {
            this.fail(new RuntimeExecutionFailure({
              phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' },
              reason: 'Claude reported an unsafe session id',
            }));
            return;
          }
          if (id !== undefined && options.resume !== undefined && id !== options.resume) {
            this.#resumeMismatch = true;
          }
          this.#forwardRedacted(socket, message, []);
          return;
        }
        const interrupt = this.#interrupts.get(reqId);
        if (interrupt !== undefined && interrupt.state === 'pending') {
          if (!interrupt.written) {
            // Do not answer OAR until OAR has armed pendingInterrupts and owned.writeAcknowledged has resolved.
            interrupt.bufferedResponse = message;
            return;
          }
          this.#completeWireInterrupt(reqId, message, owned, socket, options);
          return;
        }
      }
    }

    const rootFrame = isRootFrame(message);
    if (!fromHeld && message.type === 'result' && rootFrame) {
      // Notify native bridge of root turn end synchronously so a queued answer is withdrawn before its microtask writes.
      this.#clearUnansweredQuestions();
      if (this.#fatal === undefined) options.onFrame({ type: 'result' });
    }

    // Hold root `result` (and any following non-control_response lines) until every pending interrupt settles.
    if (this.#heldFromChild !== null && message.type !== 'control_response') {
      this.#heldFromChild.push(text);
      return;
    }
    if (message.type === 'result' && rootFrame && this.#hasPendingInterrupts() && !this.#childExited) {
      this.#heldFromChild = [text];
      return;
    }

    if (message.type === 'system' && message.subtype === 'init' && rootFrame) {
      const id = message.session_id;
      if (typeof id === 'string' && id.length > 0) {
        if (this.credentials.redact(id) !== id || this.credentials.matches(id)) {
          this.fail(new RuntimeExecutionFailure({
            phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' },
            reason: 'Claude reported an unsafe session id',
          }));
          return;
        }
        if (options.resume !== undefined && id !== options.resume) {
          this.#resumeMismatch = true;
          this.#finish({
            error: new RuntimeExecutionFailure({
              phase: 'start', retry: 'non-retryable',
              reason: 'claude --resume echoed a different session id than requested',
            }),
            stopOwned: true,
          });
          return;
        }
        if (this.#fatal === undefined) this.#resolveRef(id);
      }
      // Deliver root system/init synchronously so bridges learn sessionRef before any control_request on the next line.
      const { message: redacted } = this.#redactor.redactFrame(message, []);
      if (this.#fatal === undefined) options.onFrame(redacted as ClaudeStreamMessage);
      if (this.#fatal === undefined && !socket.destroyed) socket.write(`${JSON.stringify(redacted)}\n`);
      return;
    }

    if (message.type === 'control_cancel_request') {
      const rawId = typeof message.request_id === 'string' ? message.request_id : undefined;
      if (rawId !== undefined) options.onFrame({ type: 'control_cancel_request', request_id: rawId });
      const oarId = rawId === undefined ? undefined : this.#nativeToOarQuestionId.get(rawId);
      if (oarId !== undefined) this.#cancelPendingQuestion(oarId);
      const outbound = oarId === undefined ? message : { ...message, request_id: oarId };
      this.#forwardRedacted(socket, outbound, []);
      return;
    }

    if (message.type === 'control_request') {
      const request = object(message.request);
      const subtype = request?.subtype;
      if (subtype === 'hook_callback') {
        options.onAppRequest(message as ClaudeStreamMessage, reply => this.#writeControlReply(reply));
        return;
      }
      if (subtype === 'elicitation') {
        this.#forwardRedacted(socket, message, []);
        return;
      }
      if (options.userQuestions === 'host') {
        const isCanUseTool = subtype === 'can_use_tool' && typeof message.request_id === 'string' && message.request_id.length > 0
          && typeof request?.tool_name === 'string' && request.tool_name.length > 0 && object(request.input) !== undefined;
        if (isCanUseTool && request.tool_name !== 'AskUserQuestion') {
          // Non-question can_use_tool is answered before OAR sees it (OAR denies non-questions under userQuestions: "host").
          options.onAppRequest(message as ClaudeStreamMessage, reply => this.#writeControlReply(reply));
          return;
        }
        if (isCanUseTool && request.tool_name === 'AskUserQuestion') {
          const nativeId = message.request_id as string;
          const oarId = this.credentials.matches(nativeId) ? randomUUID() : nativeId;
          const redactedForOar = this.#redactor.redactFrame({ ...message, request_id: oarId }, []).message;
          const meta = extractOarQuestions(redactedForOar);
          const entry: PendingOarQuestion = { nativeId, meta, registeredInOar: false, answering: false, mirroring: false };
          this.#nativeToOarQuestionId.set(nativeId, oarId);
          this.#oarQuestions.set(oarId, entry);
          options.onAppRequest(message as ClaudeStreamMessage, reply => this.#answerNativeQuestion(nativeId, oarId, reply));
          // Fail closed: if validation killed the session, never forward to OAR.
          if (this.#fatal !== undefined || this.#terminated) {
            this.#cancelPendingQuestion(oarId);
            return;
          }
          if (!socket.destroyed) socket.write(`${JSON.stringify(redactedForOar)}\n`);
          return;
        }
        // Any other or malformed control_request fails closed in the native bridge before OAR sees it.
        options.onAppRequest(message as ClaudeStreamMessage, reply => this.#writeControlReply(reply));
        return;
      }
      // Default mode (no userQuestions): redact and forward to OAR (unanswered unless a caller hook handles it).
      this.#forwardRedacted(socket, message, []);
      options.onAppRequest(message as ClaudeStreamMessage, reply => this.#writeControlReply(reply));
      return;
    }

    const agentPath = this.#relayAttribution.attribute(message as ClaudeStreamMessage);
    const { message: redacted, textTail } = this.#redactor.redactFrame(message, agentPath);
    if (!socket.destroyed) {
      if (redacted.type === 'assistant' || redacted.type === 'result') {
        // Push unconditionally (including undefined) to keep strict 1-to-1 FIFO alignment with #onRawRecord.
        this.#pendingTextTails[redacted.type].push(textTail);
      }
      socket.write(`${JSON.stringify(redacted)}\n`);
    }
  }

  #forwardRedacted(socket: Socket, message: Record<string, unknown>, agentPath: readonly string[]): void {
    const { message: redacted } = this.#redactor.redactFrame(message, agentPath);
    if (!socket.destroyed) socket.write(`${JSON.stringify(redacted)}\n`);
  }

  #completeWireInterrupt(
    reqId: string,
    message: Record<string, unknown>,
    owned: OwnedLineProcess,
    socket: Socket,
    options: ClaudeStreamSessionOptions,
  ): void {
    const entry = this.#interrupts.get(reqId);
    if (entry !== undefined) {
      entry.state = 'answered';
      entry.bufferedResponse = undefined;
    }
    this.#forwardRedacted(socket, message, []);
    this.#releaseHeldToSocket(owned, socket, options);
  }

  #releaseHeldToSocket(owned: OwnedLineProcess, socket: Socket, options: ClaudeStreamSessionOptions, onExit = false): void {
    if (this.#heldFromChild === null || (this.#hasPendingInterrupts() && !onExit)) return;
    const lines = this.#heldFromChild;
    this.#heldFromChild = null;
    for (const [index, line] of lines.entries()) {
      const reheld = this.#heldFromChild as string[] | null;
      if (reheld !== null) {
        reheld.push(...lines.slice(index));
        return;
      }
      this.#onChildLine(owned, socket, line, options, true);
    }
  }

  #deliverHeldDirectly(): void {
    const lines = this.#heldFromChild;
    if (lines === null) return;
    this.#heldFromChild = null;
    for (const line of lines) {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; }
      const message = object(parsed);
      if (message === undefined) continue;
      const agentPath = this.#relayAttribution.attribute(message as ClaudeStreamMessage);
      const { message: redacted, textTail } = this.#redactor.redactFrame(message, agentPath);
      const projected = this.projection.observe({
        seq: -1, sessionId: this.#npmRaw?.id ?? '', agentPath, kind: 'frame',
        body: { type: String(redacted.type), native: redacted, events: [] },
      }, textTail);
      if (projected !== undefined) this.#deliverProjected(projected);
    }
  }

  #onRawRecord(record: ClaudeRecord, onFrame: (frame: ClaudeStreamMessage) => void): void {
    if (this.#terminated) return;
    const body = object(record.body);

    if (record.kind === 'request' && record.direction === 'toApp' && typeof record.id === 'string') {
      const oarId = record.id;
      const entry = this.#oarQuestions.get(oarId);
      if (entry !== undefined) {
        entry.registeredInOar = true;
        if (entry.pendingAnswer !== undefined && !entry.mirroring) {
          entry.mirroring = true;
          // Defer one microtask so OAR's streamJsonAppRequest finishes `questions.hold(id, ...)` synchronously first.
          queueMicrotask(() => { void this.#mirrorOarQuestionAnswer(oarId, entry); });
        }
      }
      return;
    }

    // Track OAR abort requests synchronously on record append so an immediate root `result` is held behind the barrier.
    if (record.kind === 'request' && record.direction === 'toRuntime' && body?.kind === 'abort' && typeof record.id === 'string') {
      if (!this.#interrupts.has(record.id)) {
        this.#interrupts.set(record.id, { state: 'pending', written: false });
      }
      this.projection.observe(record);
      return;
    }
    if (record.kind === 'response' && typeof record.requestId === 'string' && this.#interrupts.has(record.requestId)) {
      const entry = this.#interrupts.get(record.requestId)!;
      this.#interrupts.delete(record.requestId);
      this.projection.observe(record);
      if (body?.kind === 'accepted' && entry.state === 'pending' && !this.#disposing && !this.#childExited) {
        // OAR's abortFallback accepted without a wire reply from Claude: stop the owned tree and retain its receipt.
        this.#fallbackKilled = true;
        this.#stopOwnedChild(true);
      } else if (body?.kind === 'rejected' && this.#ownedChild !== undefined && this.#socket !== undefined
        && !this.#hasPendingInterrupts() && this.#heldFromChild !== null && !this.#socket.destroyed && !this.#fallbackKilled
        && this.#options !== undefined) {
        this.#releaseHeldToSocket(this.#ownedChild, this.#socket, this.#options);
      }
      return;
    }

    if (record.kind === 'response' && body?.kind === 'exited') {
      this.#relayExited = true;
      const reason = typeof body.reason === 'string' && body.reason.length > 0 ? body.reason : 'claude relay process exited';
      this.#relayExitError ??= new Error(reason);
      void this.#disposeEndpoint();
      this.#finish({ stopOwned: true });
      return;
    }

    const native = record.kind === 'frame' ? object(body?.native) as ClaudeStreamMessage | undefined : undefined;
    const isRootInit = native !== undefined && native.type === 'system' && native.subtype === 'init' && isRootFrame(native);
    if (native !== undefined && !isRootInit && native.type !== 'result' && native.type !== 'control_request' && native.type !== 'control_cancel_request') {
      onFrame(native);
    }

    if (native !== undefined && native.type === 'result' && isRootFrame(native)) {
      this.#clearUnregisteredQuestions();
    }

    let textTail: ClaudeTextTail | undefined;
    if (native !== undefined && (native.type === 'assistant' || native.type === 'result')) {
      textTail = this.#pendingTextTails[native.type].shift();
    }

    const projected = this.projection.observe(record, textTail);
    if (projected === undefined) return;
    this.#deliverProjected(projected);
  }

  #deliverProjected(projected: ClaudeFrame): void {
    const { native: frame, agentPath } = projected;
    const root = agentPath.length === 0;
    if (frame.type === 'system' && frame.subtype === 'init' && root) {
      if (typeof frame.model === 'string') this.#initModel = frame.model;
    }
    if (frame.type === 'result' && root) {
      this.#results += 1;
      for (const release of this.#resultWaiters) release();
    }
    this.frames.push(projected);
  }

  /** One private control request on stdin, consumed from stdout before OAR sees it. Undefined on timeout, unwritable or close. */
  #privateControl(request: Record<string, unknown>, deadline: number): Promise<Record<string, unknown> | undefined> {
    if (this.#childExited || this.#terminated || this.#fatal !== undefined || this.#ownedChild === undefined) return Promise.resolve(undefined);
    const owned = this.#ownedChild;
    const id = randomUUID();
    return new Promise(resolve => {
      const timer = setTimeout(() => settle(undefined), deadline);
      const settle = (response: Record<string, unknown> | undefined) => {
        if (!this.#privateControls.delete(id)) return;
        clearTimeout(timer);
        resolve(response);
      };
      this.#privateControls.set(id, { id, settle });
      try {
        owned.writeAcknowledged(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`).catch(() => settle(undefined));
      } catch { settle(undefined); }
    });
  }

  #rejectChildReady(error: Error): void {
    const pending = this.#childReady;
    if (pending === undefined) return;
    this.#childReady = undefined;
    pending.reject(error);
  }

  #settlePrivateControls(): void {
    for (const pending of [...this.#privateControls.values()]) pending.settle(undefined);
  }

  #wakeResultWaiters(): void {
    for (const release of [...this.#resultWaiters]) release();
    this.#resultWaiters.clear();
  }

  #notifyExit(): void {
    if (this.#exitNotified) return;
    this.#exitNotified = true;
    this.#onExitCallback?.();
  }

  #stopOwnedChild(signalKill = false): Promise<void> | undefined {
    const owned = this.#ownedChild;
    if (owned === undefined) return undefined;
    if (this.#ownedDisposal === undefined) {
      if (signalKill && !this.#childExited) owned.kill();
      const receipt = owned.dispose();
      void receipt.catch(() => {});
      this.#ownedDisposal = receipt;
    }
    return this.#ownedDisposal;
  }

  #disposeEndpoint(): Promise<void> {
    const endpoint = this.#endpoint;
    if (endpoint === undefined) return Promise.resolve();
    this.#endpointDisposing ??= endpoint.dispose().catch(() => {});
    return this.#endpointDisposing;
  }

  #disposeRaw(raw = this.#npmRaw): Promise<void> {
    if (raw === undefined) return Promise.resolve();
    this.#rawDisposing ??= raw.dispose().catch(() => {});
    return this.#rawDisposing;
  }

  /** Single owner of session termination: (a) deliver held frames once, (b) settle/reject all pending waits, (c) stop owned tree and keep cleanup receipt. */
  #finish(opts: { readonly error?: Error; readonly stopOwned?: boolean; readonly destroySocket?: boolean } = {}): void {
    if (opts.error !== undefined) this.#fatal ??= opts.error;
    const first = !this.#terminated;
    this.#terminated = true;

    if (first) {
      this.#deliverHeldDirectly();
      this.#pendingTextTails.assistant.length = 0;
      this.#pendingTextTails.result.length = 0;
      this.#interrupts.clear();
      this.#clearQuestionState();
      this.frames.end();
    }

    const error = this.terminalError;
    this.#rejectChildReady(error);
    this.#rejectPendingPromptWrites(error);
    this.#rejectRef(error);
    this.#settlePrivateControls();
    this.#wakeResultWaiters();
    this.#notifyExit();

    if (opts.destroySocket !== false) this.#socket?.destroy();
    if (opts.stopOwned !== false && !this.#childExited) {
      this.#stopOwnedChild(true);
    }
  }
}
