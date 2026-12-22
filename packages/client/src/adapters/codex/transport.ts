import type { Socket } from 'node:net';
import { RuntimeExecutionFailure } from '../../runtime-failure.js';
import type { CredentialRedactor } from '../../runtime/credential-redactor.js';
import { asRecord, type JsonRecord } from '../../runtime/json-record.js';
import type { spawnOwnedLineProcess } from '../../runtime/owned-line-process.js';
import { openCommandPipe } from '../npm-acp/transport.js';
import { oarStartClassifier, runtimeStartFailure } from '../runtime-start-failure.js';
import type { CodexNativeReply } from './native-interactions.js';
import type { CodexOpenOptions, RawCodexSession } from './npm-driver.js';
import type { CodexRecord } from './projection.js';
import {
  CodexDraftRedactor,
  createCodexSecretAnswers,
  redactCodexNotificationParams,
  redactDiagnosticText,
  redactDiagnosticValue,
  redactJsonRpcError,
} from './redaction.js';
import { CodexTurnProcessTracker } from './turn-processes.js';

const npmCodex = () => import('#byok-npm-codex');

export async function codexSessionCapabilities(command: string): Promise<{ readonly steer: boolean; readonly images: boolean }> {
  return (await npmCodex()).sessionCapabilities(command);
}

/** One JSON-RPC request issued directly by the relay on the session's own app-server process. */
export type CodexOpenStepRequest = (method: string, params: JsonRecord) => Promise<JsonRecord>;

export type CodexAppServerChild = ReturnType<typeof spawnOwnedLineProcess>;

export interface CodexRelayHost {
  readonly cwd: string;
  readonly codexHome?: string;
  readonly expectedSessionRef?: string;
  readonly serverRequestTimeoutMs?: number;
  readonly redactor: CredentialRedactor;
  spawnAppServer(args: readonly string[]): CodexAppServerChild;
  beforeOpen?: (request: CodexOpenStepRequest, params: JsonRecord) => Promise<JsonRecord>;
  afterOpen?: (request: CodexOpenStepRequest, threadId: string) => Promise<void>;
  onServerRequest?: (id: string | number, method: string, params: JsonRecord, reply: CodexNativeReply) => void;
  onNativeIdentity?: (method: string, identity: JsonRecord) => void;
  failed(error: unknown): void;
}

const DEFAULT_SERVER_REQUEST_TIMEOUT_MS = 1_000;

function effortIn(value: JsonRecord | null): string | null {
  const effort = value?.reasoningEffort ?? value?.effort;
  return typeof effort === 'string' && effort.length > 0 ? effort : null;
}

/**
 * Only npm OAR's untyped effort refusals translate to `UnsupportedOptionError('effort', ...)`.
 * Classified errors (`ModelConfirmationError`, `RuntimeFailureError`, ...) and earlier readback
 * refusals (`serviceTier`, `additionalDirectories`, ...) stay as they are.
 */
function isCodexEffortRefusal(error: unknown, requestedEffort: string | undefined): error is Error {
  if (requestedEffort === undefined || !(error instanceof Error)) return false;
  if (Object.getPrototypeOf(error) !== Error.prototype) return false;
  const { message } = error;
  return (
    (message.startsWith('codex thread/start ') && message.endsWith(` although effort ${requestedEffort} was requested`))
    || message.startsWith(`codex thread/settings/update effort=${requestedEffort} failed: `)
    || (message.startsWith('codex thread/settings/update left effort ') && message.endsWith(` although ${requestedEffort} was requested`))
  );
}

/**
 * Private-pipe JSON-RPC relay keeping the real `codex app-server` under BYOK's process owner
 * while published `@botiverse/oar` drives the session protocol.
 *
 * Relay responsibilities:
 * - Fail-closed argument validation before spawning the real binary
 * - `beforeOpen` / `afterOpen` RPCs using disjoint relay-owned request IDs invisible to OAR
 * - Server-request interception (native user-input interactions or schema-specific refusals) with write deadlines
 * - Secret-answer scrubbing and protocol-aware credential redaction before frames reach OAR
 * - Stale root-turn filtering and root/child thread disambiguation across redaction
 * - POSIX turn-process tracking on the real app-server PID for aborted turns
 */
export class CodexAppServerTransport {
  private npm?: Awaited<ReturnType<typeof npmCodex>>;
  private endpoint?: Awaited<ReturnType<typeof openCommandPipe>>;
  private acquiringEndpoint?: Promise<Awaited<ReturnType<typeof openCommandPipe>> | undefined>;
  private endpointDisposal?: Promise<void>;
  private child?: CodexAppServerChild;
  private socket?: Socket;
  private closed = false;
  private opened = false;
  private openStepError?: unknown;
  private childExitError?: Error;
  private refusedEffort = false;
  private rootThreadId?: string;
  private activeTurnId?: string;
  private openInFlight?: { readonly id: string | number; readonly method: string };
  private effortUpdateId?: string | number;
  private sawEffortUpdate = false;
  private turnStartId?: string | number;
  private interruptInFlight?: { readonly id: string | number; readonly turnId: string };
  private afterOpenRunning = false;
  private readonly postOpenBuffer: string[] = [];
  private relaySeq = 0;
  private readonly relayPending = new Map<string, {
    readonly method: string;
    resolve(result: JsonRecord): void;
    reject(error: Error): void;
  }>();
  private readonly redactedChildren = new Map<string, string>();
  private readonly draftRedactor = new CodexDraftRedactor();
  private readonly turnProcesses = new CodexTurnProcessTracker(() => this.child?.pid);
  private readonly serverReplyTimers = new Set<ReturnType<typeof setTimeout>>();

  async start(
    host: CodexRelayHost,
    options: Omit<CodexOpenOptions, 'cwd'>,
    session: {
      own(child: CodexAppServerChild): void;
      bind(raw: RawCodexSession): void;
      ready(id: string): void;
      record(record: CodexRecord): void;
      exited(): void;
      readonly halted?: Error;
    },
  ): Promise<RawCodexSession> {
    if (this.closed) throw new Error('codex relay disposed during open');
    const npm = this.npm = await npmCodex();
    if (this.closed) throw new Error('codex relay disposed during open');
    const expectedArgs = ['app-server', ...(options.launchArgs ?? []), '--listen', 'stdio://'];
    const serverRequestTimeoutMs = host.serverRequestTimeoutMs ?? DEFAULT_SERVER_REQUEST_TIMEOUT_MS;
    const secretAnswers = createCodexSecretAnswers(host.redactor.add);
    const safeRedact = (text: string): string => redactDiagnosticText(host.redactor, text);

    let outboundChain: Promise<void> = Promise.resolve();
    const failTransport = (error: unknown, isOpenStep = false): void => {
      const clean = redactDiagnosticValue(host.redactor, error);
      if (isOpenStep) this.openStepError ??= clean;
      this.rejectRelayPending(clean instanceof Error ? clean : new Error(String(clean)));
      this.postOpenBuffer.length = 0;
      this.child?.kill();
      this.socket?.destroy();
      if (!this.closed && !isOpenStep && this.opened) host.failed(clean);
    };

    const relayRequest: CodexOpenStepRequest = (method, params) => {
      const child = this.child;
      if (child === undefined || this.closed) {
        return Promise.reject(new Error('codex app-server is not running'));
      }
      const id = `byok-relay:${++this.relaySeq}`;
      return new Promise<JsonRecord>((resolve, reject) => {
        this.relayPending.set(id, { method, resolve, reject });
        try {
          child.write(`${JSON.stringify({ id, method, params })}\n`);
        } catch (error) {
          this.relayPending.delete(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    };

    const writeServerReply = (payload: JsonRecord): Promise<void> => {
      const child = this.child;
      if (child === undefined || this.closed) {
        return Promise.reject(new Error('codex app-server is not writable'));
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        child.writeAcknowledged(`${JSON.stringify(payload)}\n`),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('codex native reply write deadline exceeded')), serverRequestTimeoutMs);
          this.serverReplyTimers.add(timer);
        }),
      ]).finally(() => {
        if (timer !== undefined) {
          clearTimeout(timer);
          this.serverReplyTimers.delete(timer);
        }
      });
    };

    const handleServerRequest = (id: string | number, method: string, params: JsonRecord): void => {
      if (host.onServerRequest !== undefined) {
        let claimed = false;
        const claim = (): void => {
          if (claimed) throw new Error('codex native request already answered');
          claimed = true;
        };
        const sendReply = async (write: () => Promise<void>): Promise<void> => {
          claim();
          try {
            await write();
          } catch (error) {
            failTransport(error);
            throw error;
          }
        };
        try {
          host.onServerRequest(id, method, params, {
            respond: (value, freeTextAnswers) => sendReply(() => {
              if (method === 'item/tool/requestUserInput') secretAnswers.recordAnswer(params, freeTextAnswers);
              return writeServerReply({ id, result: value });
            }),
            reject: (code, message) => sendReply(() => writeServerReply({ id, error: { code, message } })),
            cancelled: () => { claimed = true; },
          });
        } catch (error) {
          failTransport(error);
        }
        return;
      }

      // Non-interactive session: answer immediately with schema-specific refusals and a bounded write deadline.
      const refusal: JsonRecord =
        method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval'
          ? { id, result: { decision: 'decline' } }
          : method === 'item/permissions/requestApproval'
            ? { id, result: { permissions: {} } }
            : { id, error: { code: -32601, message: `unsupported codex server request: ${method}` } };
      void writeServerReply(refusal).catch(error => failTransport(error));
    };

    const forwardToOar = (socket: Socket, frame: JsonRecord): void => {
      if (this.closed || socket.destroyed) return;
      socket.write(`${JSON.stringify(frame)}\n`);
    };

    const forwardResponseToOar = (socket: Socket, message: JsonRecord): void => {
      if (message.error !== undefined && message.error !== null) {
        forwardToOar(socket, { id: message.id, error: redactJsonRpcError(host.redactor, message.error) });
        return;
      }
      const cleanFrame = host.redactor.hasProtectedValues()
        ? { ...(asRecord(host.redactor.redactValue(message)) ?? {}), id: message.id }
        : message;
      forwardToOar(socket, cleanFrame);
    };

    const redactOpenReply = (result: JsonRecord, rawThreadId: string | undefined): JsonRecord => {
      if (!host.redactor.hasProtectedValues()) return result;
      const safe = asRecord(host.redactor.redactValue(result)) ?? {};
      // Preserve the authoritative thread id for OAR's sessionId and outbound RPC correlation.
      if (rawThreadId !== undefined) {
        const safeThread = asRecord(safe.thread);
        return { ...safe, thread: { ...(safeThread ?? {}), id: rawThreadId } };
      }
      return safe;
    };

    const childAliasFor = (rawChildId: string): string => {
      let alias = this.redactedChildren.get(rawChildId);
      if (alias === undefined) {
        alias = `redacted-child-${this.redactedChildren.size + 1}`;
        this.redactedChildren.set(rawChildId, alias);
      }
      return alias;
    };

    const processInboundLine = (socket: Socket, text: string): void => {
      if (this.closed || socket.destroyed || session.halted !== undefined) return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      const message = asRecord(parsed);
      if (message === null) return;

      // 1. Relay-owned RPC response (beforeOpen / afterOpen): never reaches OAR.
      if (typeof message.id === 'string' && this.relayPending.has(message.id)) {
        const waiter = this.relayPending.get(message.id)!;
        this.relayPending.delete(message.id);
        if (message.error !== undefined && message.error !== null) {
          const native = redactJsonRpcError(host.redactor, message.error);
          const reason = typeof native.message === 'string' ? native.message : 'app-server error';
          waiter.reject(new Error(reason, { cause: { method: waiter.method, native } }));
        } else {
          waiter.resolve(asRecord(message.result) ?? {});
        }
        return;
      }

      // 2. Buffer any post-open frames arriving while afterOpen runs.
      if (this.afterOpenRunning) {
        this.postOpenBuffer.push(text);
        return;
      }

      const hasId = typeof message.id === 'number' || typeof message.id === 'string';

      // 3. Server request (Codex -> App): handled by BYOK, never reaches OAR.
      if (typeof message.method === 'string' && hasId) {
        handleServerRequest(message.id as string | number, message.method, asRecord(message.params) ?? {});
        return;
      }

      // 4. Open reply (thread/start or thread/resume).
      if (this.openInFlight !== undefined && message.method === undefined && message.id === this.openInFlight.id) {
        const { method } = this.openInFlight;
        this.openInFlight = undefined;
        if (message.error !== undefined && message.error !== null) {
          forwardResponseToOar(socket, message);
          return;
        }
        const result = asRecord(message.result) ?? {};
        const threadId = asRecord(result.thread)?.id;
        const rawThreadId = typeof threadId === 'string' ? threadId : undefined;
        if (rawThreadId !== undefined && host.expectedSessionRef !== undefined && rawThreadId !== host.expectedSessionRef) {
          failTransport(new RuntimeExecutionFailure({
            phase: 'start', retry: 'non-retryable', reason: 'codex resume returned a different thread id',
          }), true);
          return;
        }
        if (method === 'thread/start' && options.effort !== undefined && effortIn(result) !== options.effort) {
          this.refusedEffort = true;
        }
        this.rootThreadId = rawThreadId;
        const cleanReply: JsonRecord = { id: message.id, result: redactOpenReply(result, rawThreadId) };
        if (rawThreadId !== undefined && host.afterOpen !== undefined) {
          this.afterOpenRunning = true;
          void host.afterOpen(relayRequest, rawThreadId).then(
            () => {
              this.afterOpenRunning = false;
              if (this.closed || socket.destroyed) return;
              forwardToOar(socket, cleanReply);
              const queued = this.postOpenBuffer.splice(0);
              for (const line of queued) processInboundLine(socket, line);
            },
            error => {
              this.afterOpenRunning = false;
              failTransport(error, true);
            },
          );
          return;
        }
        forwardToOar(socket, cleanReply);
        return;
      }

      // 5. Resume effort update reply (thread/settings/update).
      if (this.effortUpdateId !== undefined && message.method === undefined && message.id === this.effortUpdateId) {
        this.effortUpdateId = undefined;
        const err = asRecord(message.error);
        if (err !== null) {
          const msg = typeof err.message === 'string' ? err.message : '';
          const outdated = err.code === -32_600 && msg.startsWith('Invalid request: unknown variant `thread/settings/update`');
          if (!outdated) this.refusedEffort = true;
        }
        forwardResponseToOar(socket, message);
        return;
      }

      // 6. Prompt reply (turn/start).
      if (this.turnStartId !== undefined && message.method === undefined && message.id === this.turnStartId) {
        this.turnStartId = undefined;
        if (message.error !== undefined && message.error !== null) {
          this.turnProcesses.promptFailed();
        } else {
          const turnId = asRecord(asRecord(message.result)?.turn)?.id;
          if (typeof turnId === 'string') {
            this.activeTurnId = turnId;
            this.turnProcesses.turnStarted(turnId);
          } else {
            this.turnProcesses.promptFailed();
          }
        }
        forwardResponseToOar(socket, message);
        return;
      }

      // 7. Interrupt reply (turn/interrupt).
      if (this.interruptInFlight !== undefined && message.method === undefined && message.id === this.interruptInFlight.id) {
        const { turnId } = this.interruptInFlight;
        this.interruptInFlight = undefined;
        if (message.error !== undefined && message.error !== null) this.turnProcesses.interruptRefused(turnId);
        forwardResponseToOar(socket, message);
        return;
      }

      // 8. Notifications (Codex -> App).
      if (typeof message.method === 'string') {
        const method = message.method;
        const rawParams = asRecord(message.params) ?? {};
        const rawThreadId = typeof rawParams.threadId === 'string' ? rawParams.threadId : undefined;
        const isRoot = rawThreadId === undefined || this.rootThreadId === undefined || rawThreadId === this.rootThreadId;
        const wireTurn = asRecord(rawParams.turn)?.id;
        const wireTurnId = method === 'turn/started' || method === 'turn/completed'
          ? (typeof wireTurn === 'string' ? wireTurn : undefined)
          : (typeof rawParams.turnId === 'string' ? rawParams.turnId : undefined);
        if (isRoot && method === 'turn/started' && wireTurnId !== undefined) {
          this.activeTurnId = wireTurnId;
          this.turnProcesses.turnStarted(wireTurnId);
        }
        const isStaleTurn = isRoot && wireTurnId !== undefined && this.activeTurnId !== undefined && wireTurnId !== this.activeTurnId;
        // Retain active turn state if a stale completion arrives late.
        if (isStaleTurn && method === 'turn/completed') return;

        if (isRoot && !isStaleTurn && (method === 'turn/started' || method === 'turn/completed' || method === 'serverRequest/resolved')) {
          host.onNativeIdentity?.(method, {
            threadId: this.rootThreadId ?? '',
            ...(wireTurnId !== undefined ? { turn: { id: wireTurnId } } : {}),
            ...(typeof rawParams.requestId === 'string' || typeof rawParams.requestId === 'number'
              ? { requestId: rawParams.requestId }
              : {}),
          });
        }

        if (isRoot && method === 'thread/settings/updated' && options.effort !== undefined && this.sawEffortUpdate && !this.opened) {
          if (effortIn(asRecord(rawParams.threadSettings)) !== options.effort) {
            this.refusedEffort = true;
          }
        }

        const rawStatus = method === 'turn/completed' ? asRecord(rawParams.turn)?.status : undefined;
        if (isRoot && method === 'turn/completed') {
          this.turnProcesses.turnCompleted(wireTurnId, typeof rawStatus === 'string' ? rawStatus : undefined);
          this.activeTurnId = undefined;
        }

        const scrubbed = secretAnswers.scrubNotification(method, rawParams);
        const draftTurn = wireTurnId ?? (isRoot ? this.activeTurnId : undefined);
        const draft = this.draftRedactor.process(method, scrubbed, {
          session: rawThreadId ?? this.rootThreadId ?? '',
          turnId: draftTurn,
          isStaleTurn,
          redactor: host.redactor,
        });

        const buildThreadField = (): { readonly threadId?: string } => {
          if (rawThreadId === undefined) return {};
          if (isRoot) {
            // Omit secret-bearing root threadId so OAR treats the notification as root without retaining the raw secret.
            return host.redactor.redact(rawThreadId) !== rawThreadId ? {} : { threadId: rawThreadId };
          }
          const redactedChild = host.redactor.redact(rawThreadId);
          const redactedRoot = this.rootThreadId === undefined ? undefined : host.redactor.redact(this.rootThreadId);
          if (redactedChild === this.rootThreadId || (redactedRoot !== undefined && redactedChild === redactedRoot)) {
            return { threadId: childAliasFor(rawThreadId) };
          }
          return { threadId: redactedChild };
        };

        if (draft.flushDelta !== undefined) {
          const itemId = asRecord(scrubbed.item)?.id;
          forwardToOar(socket, {
            method: 'item/agentMessage/delta',
            params: {
              ...buildThreadField(),
              ...(typeof scrubbed.turnId === 'string' ? { turnId: host.redactor.redact(scrubbed.turnId) } : {}),
              ...(typeof itemId === 'string' ? { itemId: host.redactor.redact(itemId) } : {}),
              delta: draft.flushDelta,
            },
          });
        }

        const redacted = redactCodexNotificationParams(method, draft.params, host.redactor, draft.normalizedDraft);
        let cleanParams: JsonRecord;
        if (redacted.withheld || typeof redacted.params === 'string') {
          const originalTurn = method === 'turn/completed' ? asRecord(rawParams.turn) : null;
          cleanParams = {
            ...buildThreadField(),
            ...(method === 'turn/completed' && (rawStatus === 'completed' || rawStatus === 'interrupted' || rawStatus === 'failed')
              ? {
                turn: {
                  status: rawStatus,
                  ...(originalTurn?.error === undefined ? {} : { error: host.redactor.redactValue(originalTurn.error) }),
                },
              }
              : {}),
          };
        } else {
          const { threadId: _dropped, ...rest } = redacted.params;
          cleanParams = { ...rest, ...buildThreadField() };
        }
        forwardToOar(socket, { method, params: cleanParams });
        return;
      }

      // 9. Any other response frame (initialize, turn/steer, thread/name/set, ...).
      forwardResponseToOar(socket, message);
    };

    const acquiring = openCommandPipe((socket, args) => {
      if (this.closed) {
        socket.destroy();
        return undefined;
      }
      if (args.length !== expectedArgs.length || !args.every((arg, index) => arg === expectedArgs[index])) {
        throw new Error('Invalid codex app-server relay arguments');
      }
      this.socket = socket;
      const child = this.child = host.spawnAppServer(args);
      session.own(child);
      void child.exited.then(
        () => {
          secretAnswers.clear();
          this.draftRedactor.clear();
          this.turnProcesses.clear();
          const exitErr = child.exitError();
          this.childExitError = new Error(safeRedact(exitErr.message));
          this.rejectRelayPending(this.childExitError);
          socket.end();
        },
        error => {
          secretAnswers.clear();
          this.draftRedactor.clear();
          this.turnProcesses.clear();
          const clean = redactDiagnosticValue(host.redactor, error);
          this.childExitError = clean instanceof Error ? clean : new Error(String(clean));
          this.rejectRelayPending(this.childExitError);
          socket.destroy();
          if (!this.closed) host.failed(clean);
        },
      );
      child.onLine(text => processInboundLine(socket, text));
      outboundChain = child.spawned;

      return line => {
        const frame = asRecord(JSON.parse(line));
        if (frame === null) throw new Error('Invalid codex relay frame');
        outboundChain = outboundChain.then(async () => {
          if (this.closed || socket.destroyed) return;
          if (frame.method === 'thread/start' || frame.method === 'thread/resume') {
            if (typeof frame.id !== 'number' && typeof frame.id !== 'string') {
              throw new Error('Codex open request missing id');
            }
            const rawParams = asRecord(frame.params) ?? {};
            let params = rawParams;
            if (host.beforeOpen !== undefined) {
              try {
                params = await host.beforeOpen(relayRequest, rawParams);
              } catch (error) {
                failTransport(error, true);
                return;
              }
            }
            if (this.closed || socket.destroyed) return;
            this.openInFlight = { id: frame.id, method: frame.method };
            child.write(`${JSON.stringify({ ...frame, params })}\n`);
            return;
          }
          if (frame.method === 'thread/settings/update' && (typeof frame.id === 'number' || typeof frame.id === 'string')
            && options.effort !== undefined && asRecord(frame.params)?.effort === options.effort) {
            this.effortUpdateId = frame.id;
            this.sawEffortUpdate = true;
          }
          if (frame.method === 'turn/start' && (typeof frame.id === 'number' || typeof frame.id === 'string')) {
            this.turnStartId = frame.id;
            this.turnProcesses.beforePrompt();
          }
          if (frame.method === 'turn/interrupt' && (typeof frame.id === 'number' || typeof frame.id === 'string')) {
            const turnId = String(asRecord(frame.params)?.turnId ?? '');
            this.interruptInFlight = { id: frame.id, turnId };
            this.turnProcesses.beforeInterrupt(turnId);
          }
          child.write(`${line}\n`);
        }).catch(error => failTransport(error));
      };
    }, error => {
      const clean = redactDiagnosticValue(host.redactor, error);
      if (!this.opened) this.openStepError ??= clean;
      if (!this.closed) host.failed(clean);
    });
    const pending = acquiring.then(
      acquired => {
        this.endpoint = acquired;
        return acquired;
      },
      () => undefined,
    );
    this.acquiringEndpoint = pending;
    let endpoint: Awaited<ReturnType<typeof openCommandPipe>>;
    try {
      endpoint = await acquiring;
    } finally {
      if (this.acquiringEndpoint === pending) this.acquiringEndpoint = undefined;
    }
    if (this.closed) {
      await this.disposeEndpoint(endpoint).catch(() => {});
      throw new Error('codex relay disposed during open');
    }

    const safeCodexHome = host.codexHome !== undefined && host.redactor.redact(host.codexHome) === host.codexHome
      ? host.codexHome
      : undefined;

    let raw: RawCodexSession;
    try {
      raw = await npm.openSession(
        { pipe: endpoint.pipe, nonce: endpoint.nonce, ...(safeCodexHome === undefined ? {} : { codexHome: safeCodexHome }) },
        { cwd: host.cwd, ...options },
      );
    } catch (error) {
      this.closed = true;
      this.socket?.destroy();
      if (this.openStepError !== undefined) {
        await this.child?.exited.catch(() => {});
      } else {
        this.child?.kill();
      }
      await this.disposeEndpoint(endpoint).catch(() => {});
      if (this.openStepError !== undefined) throw this.openStepError;
      if (this.refusedEffort && isCodexEffortRefusal(error, options.effort)) {
        throw new npm.errors.UnsupportedOptionError('effort', safeRedact(error.message));
      }
      throw redactDiagnosticValue(host.redactor, error);
    }

    if (this.closed || this.openStepError !== undefined) {
      await raw.dispose().catch(() => {});
      this.child?.kill();
      await this.child?.exited.catch(() => {});
      await this.disposeEndpoint(endpoint).catch(() => {});
      throw this.openStepError ?? new Error('codex relay disposed during open');
    }
    this.opened = true;
    session.bind(raw);
    session.ready(raw.id);
    npm.observe(raw, record => session.record(record), () => session.exited());
    if (session.halted !== undefined) throw session.halted;
    return raw;
  }

  startFailure(
    error: unknown,
    context: {
      readonly exitedOnItsOwn: boolean;
      readonly serviceTier?: string;
      readonly resume?: string;
    },
  ): RuntimeExecutionFailure {
    const candidate = this.openStepError ?? (context.exitedOnItsOwn && this.childExitError !== undefined ? this.childExitError : error);
    const classify = this.npm ? oarStartClassifier(this.npm.errors) : undefined;
    return runtimeStartFailure(candidate, {
      classify: current => {
        const typed = classify?.(current);
        if (typed !== undefined || context.serviceTier === undefined || !(current instanceof Error)) return typed;
        const method = context.resume === undefined ? 'thread/start' : 'thread/resume';
        const cause = asRecord(current.cause);
        const native = asRecord(cause?.native);
        const unknownTier = cause?.method === method && native?.code === -32_600 && typeof native.message === 'string'
          && native.message.startsWith(`Invalid request: unknown variant \`${context.serviceTier}\`, expected `);
        const readbackMismatch = current.message.startsWith(`codex ${method} reports serviceTier `)
          && current.message.endsWith(' was requested');
        if (unknownTier || readbackMismatch) {
          return { retry: 'non-retryable', failure: { class: 'invalid_request' } };
        }
        return undefined;
      },
      exitedOnItsOwn: context.exitedOnItsOwn,
      runtime: 'codex',
    });
  }

  private rejectRelayPending(error: Error): void {
    for (const waiter of this.relayPending.values()) waiter.reject(error);
    this.relayPending.clear();
  }

  /** Synchronously stop delivering inbound frames/requests when the owning session begins closing. */
  stop(): void {
    this.closed = true;
    for (const timer of this.serverReplyTimers) clearTimeout(timer);
    this.serverReplyTimers.clear();
    this.rejectRelayPending(new Error('codex relay closed'));
    this.postOpenBuffer.length = 0;
    this.draftRedactor.clear();
    this.turnProcesses.clear();
    this.socket?.destroy();
  }

  private disposeEndpoint(endpoint: Awaited<ReturnType<typeof openCommandPipe>> | undefined): Promise<void> {
    if (endpoint === undefined) return Promise.resolve();
    if (this.endpointDisposal !== undefined) return this.endpointDisposal;
    const attempt = endpoint.dispose().then(
      () => {
        if (this.endpoint === endpoint) this.endpoint = undefined;
      },
      error => {
        if (this.endpointDisposal === attempt) this.endpointDisposal = undefined;
        throw error;
      },
    );
    this.endpointDisposal = attempt;
    return attempt;
  }

  async dispose(): Promise<void> {
    this.stop();
    const acquired = await this.acquiringEndpoint;
    await this.disposeEndpoint(this.endpoint ?? acquired);
  }
}
