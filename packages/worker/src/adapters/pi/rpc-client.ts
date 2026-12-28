import { sessionCredentialRedactor } from '../../runtime/credential-redactor.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { AsyncQueue } from '../../util/async-queue.js';
import { createJsonlLineDecoder } from '@byok-sdk/platform/internal';
import { observePiRpcSettlement, closePiRpcSettlement } from './interrupt-settlement.js';
import { closePiSteers, observePiSteers } from './steer-delivery.js';
import {
  adoptOwnedProcessTree,
  disposeOwnedProcessTree,
  requestOwnedProcessTreeTermination,
  withOwnedProcessTree,
} from '@byok-sdk/platform/internal';
import { assertNoNulSpawnInput, spawnStartError } from '@byok-sdk/platform/internal';

export type SpawnFn = typeof spawn;

/**
 * A pi RPC-mode message: either a `{type:"response", id, success, ...}` reply
 * to a command we sent, or an unsolicited event/extension-UI-request. Field
 * shapes vary by `type` (see docs.md / this task's live probes), so this
 * stays a loose bag rather than a full discriminated union — M0 only needs
 * a handful of fields off of each.
 */
export interface PiRpcMessage {
  type: string;
  id?: string;
  [key: string]: unknown;
}

export interface PiRpcClientOptions {
  /** Memory-only IO may drain before process-tree termination begins. Must settle in bounded time and not reject. */
  beforeDispose?: () => Promise<void>;
  nativeAssetRoot?: string;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  /** Explicit GUI-owned interaction lane; omission retains unattended cancellation. */
  extensionUi?: { mode: 'hold'; onRequest: (request: PiRpcMessage) => void };
  /** Synchronous observation before command receipts resolve, for an owned relay. */
  onFrame?: (frame: PiRpcMessage) => void;
  /**
   * DI seam scoped to ADOPTION only (`../process-tree.ts`'s
   * `adoptOwnedProcessTree`), so the win32 job-object branch is exercisable
   * from POSIX. Disposal keeps `process.platform` as its own authority — this
   * must never silently reroute the taskkill sweep on a real host.
   */
  platform?: NodeJS.Platform;
  /** DI seam for the win32 job-object backstop; see `../win32-job-object.ts`. `release()` is called by this client's disposal once the tree is proved gone. */
  jobObject?: { assign(pid: number): Promise<{ release(): void }> };
}

/** Bound on retained stderr lines (see `onStderr`/`buildExitError`) — enough to show a real crash reason without an unbounded footprint for a long-lived process that's merely chatty on stderr. */
const STDERR_RING_CAPACITY = 20;
// Allow close to deliver the exit reason, even when stdin fails first, but bound the wait if pi stays alive.
const WRITE_ERROR_GRACE_MS = 2_000;

/**
 * pi's 4 blocking "dialog" extension-UI methods (rpc.md's "Extension UI
 * Protocol": `select`/`confirm`/`input`/`editor` emit an
 * `extension_ui_request` and BLOCK pi's whole run until a matching
 * `extension_ui_response` arrives). The other 5 methods
 * (`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`) are
 * fire-and-forget and must never get a reply (rpc.md: "Responses are sent
 * for dialog methods only") — see `respondToExtensionUiRequest`.
 */
const DIALOG_UI_METHODS = new Set(['select', 'confirm', 'input', 'editor']);

/**
 * JSONL request/response + event-stream client for `pi --mode rpc`.
 *
 * Framing per pi's own docs/rpc.md: strict JSONL, LF (`\n`) as the only
 * record delimiter, a trailing `\r` stripped. It is the SDK's one line
 * framing (`../../util/jsonl-lines.ts`), never `node:readline`, which pi's
 * docs call out as non-compliant because it also splits on U+2028/U+2029 —
 * valid inside JSON strings.
 *
 * Responses are correlated by `id`, never by arrival order: empirically,
 * pi's responses do not preserve request order (an immediate parse-failure
 * response can overtake a slower in-flight command's response).
 */
export class PiRpcClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly inputRedactor = sessionCredentialRedactor({});
  private hasImageInput = false;
  private readonly lines = createJsonlLineDecoder({ onLine: (line) => this.onLine(line) });
  private nextId = 1;
  private readonly pending = new Map<
    string,
    { resolve: (msg: PiRpcMessage) => void; reject: (err: Error) => void; framesBefore?: (count: number, response: PiRpcMessage) => void }
  >();
  private readonly failedWrites = new Set<(error: Error) => void>();
  private readonly eventQueue = new AsyncQueue<PiRpcMessage>();
  /** Frames handed to `events` so far, counted in stdout order. */
  private eventFrames = 0;
  private lastToolStartFrame: number | undefined;
  private closed = false;
  private exitError: Error | undefined;
  private exited = false;
  private readonly closedPromise: Promise<void>;
  private resolveClosed!: () => void;
  private disposalAttempt: Promise<void> | undefined;
  /** Resolves once this tree is backstopped (see `adoptOwnedProcessTree`); rejects with the adoption failure, having already terminated the tree. */
  private readonly adopted: Promise<void>;
  /** Set before the fail-closed termination starts, so it — not the exit code of the kill we ourselves requested — becomes this client's exit error. */
  private adoptionFailure: Error | undefined;
  /** Bounded tail of recent stderr lines — pi discarded this entirely before (nothing ever read `child.stderr`), which is exactly why finding #1 (`Error: Unknown option: --session-id`, exit 1) had to be root-caused by hand instead of reading it off a thrown error. See `buildExitError`. */
  private readonly stderrRing: string[] = [];
  /** Count of pi RPC message types `PiSession` (pi-adapter.ts) has told us have no `AgentEvent` mapping and aren't routine bookkeeping — see `recordUnmappedFrame`. */
  private readonly unmappedFrameCounts = new Map<string, number>();
  /** Stdout lines that were not a JSON object, plus a last line the process never terminated — see `onLine` and `onClosed`. */
  private decodeDroppedLines = 0;

  constructor(private readonly options: PiRpcClientOptions) {
    const spawnFn = options.spawnFn ?? spawn;
    assertNoNulSpawnInput(options.command, options.args, options.env, options.cwd);
    try {
      this.child = spawnFn(options.command, options.args, withOwnedProcessTree({
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })) as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw spawnStartError(error);
    }
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
    this.adopted = this.adoptOwnedTree(options);
    // The rejection is consumed by `send()`; this keeps a client that is
    // constructed and then abandoned from raising an unhandled rejection.
    this.adopted.catch(() => {});

    // Write callbacks and close carry the outcome; headless UI replies can also emit a stream error.
    this.child.stdin.on('error', () => {});
    this.child.stdout.on('data', (chunk: Buffer | string) => this.lines.push(chunk));

    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => this.onStderr(chunk));

    // `close` (not `exit`): `exit` can fire before stdio streams finish
    // flushing, which matters a lot for finding #1's "instant exit" shape —
    // `close` is Node's guarantee that every stdout/stderr byte the process
    // ever wrote has already been delivered to our listeners, so the error
    // built below always has the complete stderr tail, not a truncated one.
    this.child.on('close', (code, signal) => {
      this.onClosed(this.buildExitError(code, signal), true);
    });
    this.child.on('error', (err) => {
      this.onClosed(spawnStartError(err), false);
    });
  }

  /**
   * Send a command, resolved with its correlated `response` message.
   *
   * Adoption is awaited FIRST — this is `PiAdapter.start()`'s first awaited
   * operation, so an unbackstopped tree never receives the initial prompt and
   * never yields a session. The wait costs one settled-promise turn once the
   * tree is adopted; every later command sees it already resolved.
   */
  /**
   * `framesBefore` runs synchronously when the response is decoded, with the
   * number of `events` frames that preceded it on stdout: the frames a consumer
   * reads at that index or later were written after this response.
   */
  async send(command: Record<string, unknown> & { type: string; id?: string }, framesBefore?: (count: number, response: PiRpcMessage) => void): Promise<PiRpcMessage> {
    await this.adopted;
    if (this.closed) {
      throw this.exitError ?? new Error('pi process is closed');
    }
    const id = command.id ?? `req-${this.nextId++}`;
    if (Array.isArray(command.images) && command.images.length > 0) {
      this.hasImageInput = true;
      this.stderrRing.length = 0;
      for (const image of command.images) this.inputRedactor.addImage(image.data);
    }
    const full = { ...command, id };
    const waiter = Promise.withResolvers<PiRpcMessage>();
    this.pending.set(id, { resolve: waiter.resolve, reject: waiter.reject, framesBefore });
    try {
      this.child.stdin.write(`${JSON.stringify(full)}\n`, (err) => {
        if (err) this.rejectAfterWriteError(err, waiter);
      });
      return await waiter.promise;
    } finally {
      if (this.pending.get(id)?.reject === waiter.reject) this.pending.delete(id);
    }
  }

  /** Every non-response, non-`extension_ui_request` line — the latter is answered directly by this client (see `respondToExtensionUiRequest`) and never enqueued. */
  get events(): AsyncIterable<PiRpcMessage> {
    return this.eventQueue;
  }

  /** Uses the same zero-based positions as the response callback in send(). */
  sawToolStartSince(firstFrame: number): boolean {
    return this.lastToolStartFrame !== undefined && this.lastToolStartFrame >= firstFrame;
  }

  /** Local transport diagnostic retained when the process closes; consumers must classify it explicitly. */
  get terminalError(): Error | undefined {
    return this.exitError;
  }

  /** The child process closed on its own (a `close` event, not a spawn error), and no adoption failure outranked that exit; consumers classify it at the session boundary. */
  get processExited(): boolean {
    return this.exited;
  }

  /**
   * Stdout frames this client dropped because it could not decode them: a
   * complete line that is not a JSON object, or the unterminated last line of
   * a process that ended mid-write. Pi writes every RPC frame as one JSON
   * object and LF, and its stdout guard sends ordinary writes to stderr, so
   * there is no expected noise to exclude (Octop T0).
   */
  get decodeDropped(): number {
    return this.decodeDroppedLines;
  }

  /** Total of the frames `recordUnmappedFrame` counted, across every type. */
  get unmappedFrames(): number {
    let total = 0;
    for (const count of this.unmappedFrameCounts.values()) total += count;
    return total;
  }

  /**
   * Record a pi RPC message `type` that `PiSession` (pi-adapter.ts) decided
   * has no `AgentEvent` mapping and isn't routine bookkeeping (see
   * `events.ts`'s `ROUTINE_PI_EVENT_TYPES`) — i.e. genuinely unexpected
   * traffic. Logs once per distinct type (not per occurrence, so a
   * repeating unmapped type can't spam stdout); the running tally is also
   * folded into this client's exit-time error message (`buildExitError`) so
   * a post-mortem on a failed/hung task has it without separate log scraping.
   */
  recordUnmappedFrame(type: string): void {
    const next = (this.unmappedFrameCounts.get(type) ?? 0) + 1;
    this.unmappedFrameCounts.set(type, next);
    if (next === 1) {
      console.warn(
        `[byok/pi-adapter] pi emitted a frame type with no AgentEvent mapping: "${type}" (further occurrences of this type won't be logged individually)`,
      );
    }
  }

  /**
   * Immediate process-tree termination request. `dispose()` is the settlement
   * receipt, so this stays fire-and-forget: an interrupt must not block on a
   * terminator. A request that could not be spawned is left unrecorded, so
   * `dispose()` re-issues it and raises the typed `stage:'signal'` failure —
   * swallowing it here loses nothing.
   */
  kill(): void {
    void requestOwnedProcessTreeTermination(this.processTreeOptions()).catch(() => {});
  }

  dispose(): Promise<void> {
    if (!this.disposalAttempt) {
      const attempt = (async () => {
        await this.options.beforeDispose?.();
        await disposeOwnedProcessTree(this.processTreeOptions());
      })();
      this.disposalAttempt = attempt.catch((error: unknown) => {
        this.disposalAttempt = undefined;
        throw error;
      });
    }
    return this.disposalAttempt;
  }

  private processTreeOptions() {
    return {
      child: this.child,
      waitClosed: () => this.closedPromise,
      isClosed: () => this.closed,
      label: 'pi',
      // On SIGTERM, Pi's RPC mode awaits the extensions' `session_shutdown`
      // hooks; give them OAR's 10 s budget before SIGKILL.
      termGraceMs: 10_000,
    };
  }

  /**
   * Backstop this tree, or tear it down. Adoption failure is a start-time
   * precondition, not a degraded mode: the child is terminated through the one
   * disposal authority and the failure is re-thrown, which is what makes the
   * first `send()` — and therefore `PiAdapter.start()` — fail before any
   * session is published. Both cleanup attempts are best-effort because the
   * adoption failure, not a terminator's own complaint, is the reason to report.
   */
  private async adoptOwnedTree(options: PiRpcClientOptions): Promise<void> {
    try {
      await adoptOwnedProcessTree({
        child: this.child,
        label: 'pi',
        platform: options.platform,
        jobObject: options.jobObject,
        nativeAssetRoot: options.nativeAssetRoot,
      });
    } catch (cause) {
      const failure = cause instanceof Error ? cause : new Error(String(cause));
      this.adoptionFailure = failure;
      await requestOwnedProcessTreeTermination(this.processTreeOptions()).catch(() => {});
      await disposeOwnedProcessTree(this.processTreeOptions()).catch(() => {});
      throw failure;
    }
  }

  private onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.decodeDroppedLines += 1; // not an RPC frame; see `decodeDropped`
      return;
    }
    const msg = this.inputRedactor.redactValue(parsed as PiRpcMessage);
    this.options.onFrame?.(msg);
    if (msg.type === 'response' && typeof msg.id === 'string' && this.pending.has(msg.id)) {
      const waiter = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      waiter?.framesBefore?.(this.eventFrames, msg);
      waiter?.resolve(msg);
      return;
    }
    if (msg.type === 'extension_ui_request' && typeof msg.id === 'string' && typeof msg.method === 'string') {
      // Answered here, not enqueued — see `respondToExtensionUiRequest`. If
      // left unanswered this blocks pi's entire run (process alive, waiting
      // on stdin forever), so every blocking dialog is handled here.
      if (this.options.extensionUi?.mode === 'hold') this.options.extensionUi.onRequest(msg);
      else this.respondToExtensionUiRequest(msg.id, msg.method);
      return;
    }
    // A prepared run may use a tool before get_state returns. Queue overflow
    // can also prevent a consumer from ever reading this frame.
    if (msg.type === 'tool_execution_start') this.lastToolStartFrame = this.eventFrames;
    observePiSteers(this, msg, this.eventFrames);
    this.eventFrames += 1;
    this.eventQueue.push(msg);
    observePiRpcSettlement(this, msg.type);
  }

  /** Write an explicit host-owned response; completion is a transport receipt only. */
  async respondExtensionUi(response: { id: string; cancelled?: true; confirmed?: boolean; value?: string }): Promise<void> {
    if (this.options.extensionUi?.mode !== 'hold') throw new Error('Pi interactions are not host-owned');
    await this.adopted;
    if (this.exitError) throw this.exitError;
    const receipt = Promise.withResolvers<void>();
    this.child.stdin.write(`${JSON.stringify({ type: 'extension_ui_response', ...response })}\n`, error => {
      if (error) this.rejectAfterWriteError(error, receipt);
      else receipt.resolve();
    });
    return receipt.promise;
  }

  private rejectAfterWriteError<T>(error: Error, waiter: PromiseWithResolvers<T>): void {
    if (this.exitError) {
      waiter.reject(this.exitError);
      return;
    }
    this.failedWrites.add(waiter.reject);
    const timer = setTimeout(() => waiter.reject(error), WRITE_ERROR_GRACE_MS);
    const clear = () => {
      clearTimeout(timer);
      this.failedWrites.delete(waiter.reject);
    };
    void waiter.promise.then(clear, clear);
  }

  /**
   * Answer pi's extension-UI blocking protocol headlessly (rpc.md's
   * "Extension UI Protocol"). Fail-closed policy, stated explicitly because
   * it's a security-relevant default, not an incidental one: this NEVER
   * approves or picks a value on the caller's behalf — every dialog method
   * (`select`/`confirm`/`input`/`editor`) gets `{cancelled: true}`, the one
   * response shape rpc.md documents as valid for all four uniformly
   * ("Dismiss any dialog method... the extension receives `undefined` (for
   * select/input/editor) or `false` (for confirm)"). An extension asking
   * e.g. `confirm("Delete everything?")` gets a firm decline, never a
   * guessed approval — this adapter has no human in the loop to ask, and
   * silently approving would defeat any extension that uses these dialogs
   * specifically as a permission gate. Fire-and-forget methods
   * (`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`) get no
   * reply at all — sending one would itself violate rpc.md ("Responses are
   * sent for dialog methods only").
   */
  private respondToExtensionUiRequest(id: string, method: string): void {
    if (!DIALOG_UI_METHODS.has(method)) return; // fire-and-forget — no response expected or sent
    this.child.stdin.write(`${JSON.stringify({ type: 'extension_ui_response', id, cancelled: true })}\n`);
  }

  private onStderr(chunk: string): void {
    // Chunks can split an echoed base64 string. Do not retain them for image turns.
    if (this.hasImageInput) return;
    for (const rawLine of chunk.split('\n')) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      this.stderrRing.push(line);
      if (this.stderrRing.length > STDERR_RING_CAPACITY) this.stderrRing.shift();
    }
  }

  /**
   * finding #1 ("bad flag → instant exit", e.g. the `--session-id`/
   * `--exclude-tools` bugs this task fixes): the daemon used to report only
   * `pi process exited (code=1, signal=null)` — accurate but useless for
   * diagnosing *why* without re-running pi by hand with a raw JSONL logger,
   * exactly as this task's own root-cause investigation had to. Folding in
   * the stderr tail and any unmapped-frame tally makes that self-diagnosing
   * from the thrown error alone.
   */
  private buildExitError(code: number | null, signal: NodeJS.Signals | null): Error {
    const parts = [`pi process exited (code=${code}, signal=${signal})`];
    if (this.stderrRing.length > 0) {
      parts.push(`stderr: ${this.stderrRing.join(' | ')}`);
    }
    if (this.unmappedFrameCounts.size > 0) {
      const summary = [...this.unmappedFrameCounts.entries()].map(([type, count]) => `${type}×${count}`).join(', ');
      parts.push(`unmapped frame types seen: ${summary}`);
    }
    return new Error(parts.join('; '));
  }

  private onClosed(err: Error, exited: boolean): void {
    if (this.closed) return;
    this.closed = true;
    // `close` delivers every stdout byte first, so a non-empty buffer here is
    // a frame the process never finished writing.
    if (this.lines.pendingBytes > 0) this.decodeDroppedLines += 1;
    this.lines.stop();
    // An adoption failure outranks the exit status of the termination it
    // itself requested: reporting `exit code=null, signal=SIGKILL` would bury
    // the only reason anyone can act on.
    const terminal = this.adoptionFailure ?? err;
    this.exitError = terminal;
    this.exited = exited && terminal === err;
    this.resolveClosed();
    for (const [, waiter] of this.pending) waiter.reject(terminal);
    this.pending.clear();
    for (const reject of this.failedWrites) reject(terminal);
    closePiRpcSettlement(this, terminal);
    closePiSteers(this, terminal);
    this.eventQueue.end();
  }
}
