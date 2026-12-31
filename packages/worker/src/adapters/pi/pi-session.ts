import type { AgentEvent, HarnessSelection } from '@byok-sdk/runtime';
import { boundRuntimeFailureReason } from '@byok-sdk/runtime/internal';
import type { ExecutionScratch } from '@byok-sdk/platform';
import type { McpEventIdentities } from '@byok-sdk/runtime/internal';
import {
  RuntimeExecutionFailure,
  type RuntimeRetryDisposition,
  isRuntimeExecutionFailure,
} from '@byok-sdk/runtime/internal';
import type {
  RuntimeInputOptions,
  RuntimeTaskInput,
  SessionEvidence,
} from '@byok-sdk/runtime';
import type { DriverSession } from '../runtime-session.js';
import { PolicyUnsupportedError, offerSelection } from '@byok-sdk/runtime/internal';
import { SteerNotDeliveredError } from '@byok-sdk/runtime/internal';
import { requireImageInput } from '../input-images.js';
import { isPiModelUnavailable, mapPiContextUsage, mapPiMessageToAgentEvent, piAssistantError, PI_MODEL_UNAVAILABLE_REASON, ROUTINE_PI_EVENT_TYPES } from './events.js';
import { abortPiRpcAndSettle } from './interrupt-settlement.js';
import { authorityFailure, errorMessage, piImageFields, piPromptDisposition, samePiProfile, startupExit } from './pi-config.js';
import type { PiRpcClient, PiRpcMessage } from './rpc-client.js';
import { untilStartAborted } from './start-signal.js';
import { newestPiSteer, piSettledSince, type QueuedPiSteer } from './steer-delivery.js';
import { PI_SUBAGENTS_TOOL_CONFLICT_PREFIX } from './subagent-tool-ownership.js';

function extractPiSubagentsToolConflict(message: string): string | undefined {
  const prefix = 'byok-pi-rpc: ';
  const start = message.indexOf(`${prefix}${PI_SUBAGENTS_TOOL_CONFLICT_PREFIX}`);
  if (start < 0) return undefined;
  const detail = message.slice(start + prefix.length);
  const end = detail.indexOf(' | ');
  return (end < 0 ? detail : detail.slice(0, end)).trim();
}

/**
 * Learn pi's own real session id for a freshly-started (non-resume) run, so
 * `Session.sessionRef` reports something a *future* follow-up can actually
 * resume via `--session <id>`. `get_state.data.sessionId` is populated from
 * the moment pi's RPC process boots (confirmed live: present even before
 * any prompt is sent, with `messageCount: 0`), so this is called
 * before the initial prompt. The host already holds its writer lease.
 *
 * Fail closed if pi does not return an authoritative session id: never
 * fabricate an id pi does not know about.
 */
export async function resolveAuthoritativeSessionId(rpc: PiRpcClient, signal: AbortSignal | undefined, effort: string | undefined): Promise<{ sessionRef: string; images: boolean }> {
  let state: PiRpcMessage;
  try {
    state = await untilStartAborted(rpc.send({ type: 'get_state' }), signal);
  } catch (err) {
    if (isRuntimeExecutionFailure(err)) throw err;
    if (rpc.processExited && errorMessage(err).includes(`byok-pi-rpc: ${PI_MODEL_UNAVAILABLE_REASON}`)) {
      throw new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable',
        reason: PI_MODEL_UNAVAILABLE_REASON, failure: { class: 'model_unavailable' } });
    }
    const subagentsConflict = rpc.processExited ? extractPiSubagentsToolConflict(errorMessage(err)) : undefined;
    if (subagentsConflict !== undefined) {
      throw new RuntimeExecutionFailure({
        phase: 'start',
        retry: 'non-retryable',
        reason: subagentsConflict,
      }, { cause: err });
    }
    throw new RuntimeExecutionFailure({
      phase: 'start',
      retry: 'retryable',
      reason: `pi transport ended before yielding an authoritative session id: ${errorMessage(err)}`,
      failure: startupExit(rpc),
    }, {
      cause: err,
    });
  }

  if (state.success === false) {
    const reason = typeof state.error === 'string' ? state.error : 'get_state reported failure';
    throw new RuntimeExecutionFailure({
      phase: 'start',
      retry: 'non-retryable',
      reason: `pi did not yield an authoritative session id: ${reason}`,
    });
  }

  const data = state.data as { sessionId?: unknown; thinkingLevel?: unknown; model?: { input?: unknown } } | undefined;
  if (effort !== undefined && data?.thinkingLevel !== effort) {
    throw new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable',
      reason: 'pi did not confirm the requested effort', failure: { class: 'invalid_request' } });
  }
  if (typeof data?.sessionId === 'string' && data.sessionId.length > 0) {
    return { sessionRef: data.sessionId, images: Array.isArray(data.model?.input) && data.model.input.includes('image') };
  }

  throw new RuntimeExecutionFailure({
    phase: 'start',
    retry: 'non-retryable',
    reason: 'pi get_state reported no authoritative session id',
  });
}

/** A Host retry creates a new task that can repeat a tool's effects even after its result arrived. */
export function piTransportRetry(rpc: PiRpcClient, firstFrame: number | undefined): RuntimeRetryDisposition {
  return firstFrame !== undefined && rpc.sawToolStartSince(firstFrame) ? 'non-retryable' : 'retryable';
}

/**
 * One Pi process can carry runs this task did not start: an extension may
 * start one from `session_start`, a timer or its own hooks. Pi RPC events
 * name no run and no prompt, so a turn is the window from this task's own
 * `prompt` response to the first `agent_settled` read after it; frames outside
 * that window belong to another run and are not the task's.
 *
 * The window depends on the pinned Pi implementation order.
 * `pi-rpc-bootstrap.test.ts` verifies it against the installed Pi.
 * - `AgentSession.isStreaming` reads `_isAgentRunActive`. While active,
 *   `prompt()` queues into the run or refuses it. During settlement, `prompt()`
 *   and a triggering `sendCustomMessage` wait until after `agent_settled`.
 * - `AgentSession._startRun` marks the run active before the preflight
 *   callback writes the `started` response. The RPC host writes that response
 *   before `agent_start`, on the same stdout as the events.
 * - a `queued` response is written while the run it joined is active, so that
 *   run's settlement ends the turn, with the rest of that run's output.
 */
export class PiSession implements DriverSession {
  readonly capabilities: { readonly images: boolean };
  private pendingTurnEnd: boolean;
  private closeAttempt: Promise<void> | undefined;
  /** Keep each prompt's first frame until settlement so unread events have the same owner. */
  private readonly turnStarts: number[] = [];
  private framesRead = 0;
  /** Settles once Pi has answered every steer sent so far, delivered or not. */
  private steersAnswered: Promise<unknown> = Promise.resolve();
  /** Tool calls that started inside the current turn. */
  private readonly turnToolCalls = new Set<string>();

  constructor(
    public readonly sessionRef: string,
    private readonly rpc: PiRpcClient,
    private readonly selection: HarnessSelection | undefined,
    /** Task-scoped isolated MCP extension configuration, removed in close(). */
    private readonly scratch: ExecutionScratch,
    /** Where the first turn starts in `rpc.events`, or `handled` when Pi consumed the input without a run. */
    firstTurn: number | 'handled',
    private readonly hostContextWindow?: number,
    private readonly identities?: McpEventIdentities,
    private readonly abortMemoryLane?: () => Promise<void>,
    private readonly effort?: string,
    images = false,
  ) {
    this.capabilities = { images };
    this.pendingTurnEnd = firstTurn === 'handled';
    if (firstTurn !== 'handled') this.turnStarts.push(firstTurn);
  }

  /** Is the frame at `index` this task's? */
  private owns(index: number): boolean {
    const start = this.turnStarts[0];
    return start !== undefined && start <= index;
  }

  /** The task's run settled at `index`: prompts accepted before it were queued into that run. */
  private closeTurn(index: number): void {
    this.turnToolCalls.clear();
    while (this.turnStarts[0] !== undefined && this.turnStarts[0] <= index) this.turnStarts.shift();
  }

  get events(): AsyncIterable<AgentEvent> {
    const rpc = this.rpc;
    const hostContextWindow = this.hostContextWindow;
    const session = this;
    return {
      [Symbol.asyncIterator](): AsyncIterator<AgentEvent> {
        const inner = rpc.events[Symbol.asyncIterator]();
        let terminalFailure: RuntimeExecutionFailure | undefined;
        let providerError: string | undefined;
        return {
          async next(): Promise<IteratorResult<AgentEvent>> {
            for (;;) {
              if (session.pendingTurnEnd) { session.pendingTurnEnd = false; return { value: { type: 'turn_end' }, done: false }; }
              if (terminalFailure) throw terminalFailure;
              let result: IteratorResult<PiRpcMessage>;
              try {
                result = await inner.next();
              } catch (cause) {
                throw new RuntimeExecutionFailure({
                  phase: 'run',
                  retry: piTransportRetry(rpc, session.turnStarts[0]),
                  reason: 'pi runtime event transport failed',
                }, { cause });
              }
              const { value, done } = result;
              const index = session.framesRead;
              if (!done) {
                session.framesRead += 1;
                // Pi names neither the prompt nor the run of an extension_error; one
                // from this task's own preflight (its input or before_agent_start
                // hooks) is written before the prompt response, so none is dropped.
                if (!session.owns(index) && value.type !== 'extension_error') continue; // another run's frame
              }
              if (done) {
                throw new RuntimeExecutionFailure({
                  phase: 'run',
                  retry: piTransportRetry(rpc, session.turnStarts[0]),
                  reason: 'pi runtime process ended before agent_settled',
                  failure: { class: rpc.processExited ? 'runtime_exited' : 'unknown' },
                }, { cause: rpc.terminalError });
              }
              if (value.type === 'agent_settled') {
                session.closeTurn(index);
                // Native abort is terminal authority before optional statistics.
                // A failed statistics read must not make an aborted run retryable.
                const abortFailure = value.aborted === true ? new RuntimeExecutionFailure({
                  phase: 'run', retry: 'non-retryable',
                  reason: 'pi run aborted before completion',
                }) : undefined;
                terminalFailure = abortFailure ?? (providerError === undefined ? undefined : new RuntimeExecutionFailure({
                  phase: 'run', retry: 'non-retryable',
                  ...(session.selection?.mode === 'byok-profile' && isPiModelUnavailable(providerError)
                    ? { reason: PI_MODEL_UNAVAILABLE_REASON, failure: { class: 'model_unavailable' } }
                    : { reason: boundRuntimeFailureReason(providerError) }),
                }));
                // Read after settlement and deliver before turn_end, where the consumer stops.
                let timer: ReturnType<typeof setTimeout> | undefined;
                let stats: PiRpcMessage | undefined;
                try {
                  stats = await Promise.race([rpc.send({ type: 'get_session_stats' }),
                    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RuntimeExecutionFailure({
                      phase: 'run', retry: 'retryable',
                      reason: 'pi get_session_stats response timed out',
                    })), 1000); }),
                  ]);
                } catch {
                  // Statistics are telemetry: a timeout or transport error leaves context usage
                  // unknown and never decides the settled run's outcome.
                } finally { if (timer !== undefined) clearTimeout(timer); }
                if (!terminalFailure) session.pendingTurnEnd = true;
                return { value: mapPiContextUsage(stats?.success === false ? undefined : stats?.data, hostContextWindow), done: false };
              }
              const mapped = mapPiMessageToAgentEvent(value, session.identities);
              if (mapped?.type === 'tool_use' && mapped.toolCallId !== undefined) session.turnToolCalls.add(mapped.toolCallId);
              // A queued prompt joins a run mid-way: a call that started before the
              // turn opened belongs to that run's earlier part, and so does its result.
              if (mapped?.type === 'tool_result' && mapped.toolCallId !== undefined && !session.turnToolCalls.has(mapped.toolCallId)) continue;
              if (value.type === 'message_end' && mapped?.type === 'usage') {
                providerError = piAssistantError(value);
                // A model refusal with no usage is not a metered prepared call.
                // Let the settled failure reach the daemon's terminal path.
                if (session.selection?.mode === 'byok-profile' && isPiModelUnavailable(providerError)
                  && (mapped.inputTokens ?? 0) === 0) continue;
              }
              if (value.type === 'auto_retry_end' && value.success === false) {
                terminalFailure = new RuntimeExecutionFailure({
                  phase: 'run',
                  retry: 'non-retryable',
                  ...(session.selection?.mode === 'byok-profile' && isPiModelUnavailable(value.finalError ?? providerError)
                    ? { reason: PI_MODEL_UNAVAILABLE_REASON, failure: { class: 'model_unavailable' } }
                    : { reason: 'pi exhausted its native retry policy' }),
                });
              }
              if (mapped) return { value: mapped, done: false };
              // Unmapped pi message: routine bookkeeping (compaction/retry/
              // session events — see ROUTINE_PI_EVENT_TYPES) is silently
              // ignored; anything else is flagged via recordUnmappedFrame.
              if (!ROUTINE_PI_EVENT_TYPES.has(value.type)) {
                rpc.recordUnmappedFrame(value.type);
              }
            }
          },
        };
      },
    };
  }

  /** Resolves once the text is in the conversation; rejects with `SteerNotDeliveredError` when the turn ends first. */
  async steer(text: string, options?: RuntimeInputOptions): Promise<void> {
    if (this.abortMemoryLane !== undefined) throw authorityFailure('memory lane cannot steer');
    requireImageInput(options?.images, this.capabilities.images);
    const command = { type: 'steer', message: text, ...await piImageFields(options?.images) };
    // One at a time up to Pi's answer: Pi handles input lines concurrently, and
    // only the order of its frames tells which queued text a response is for.
    const answered = this.steersAnswered.then(() => this.queueSteer(command));
    this.steersAnswered = answered.catch(() => undefined);
    await (await answered)?.delivery.promise;
  }

  /** The queued steer, or nothing when an extension's input handler consumed the text. */
  private async queueSteer(command: { type: string; message: string }): Promise<QueuedPiSteer | undefined> {
    // An idle Pi also queues a steer, for a run that never comes.
    if (!this.turnOpen()) throw new SteerNotDeliveredError();
    const before = newestPiSteer(this.rpc);
    let queued: QueuedPiSteer | undefined;
    // Read with the response: the delivery and the settle can follow in the same chunk.
    let openWhenQueued = false;
    let response: PiRpcMessage;
    try {
      response = await this.rpc.send(command, () => {
        queued = newestPiSteer(this.rpc);
        openWhenQueued = this.turnOpen();
      });
    } catch (cause) {
      throw new SteerNotDeliveredError({ cause });
    }
    if (response.success === false) throw new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason: 'pi rejected the steer' });
    const disposition = piPromptDisposition(response);
    if (disposition === 'handled') return undefined;
    if (disposition !== 'queued' || queued === undefined || queued === before) {
      throw new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable', reason: 'pi accepted the steer without queueing it' });
    }
    if (!openWhenQueued) throw new SteerNotDeliveredError();
    return queued;
  }

  /** Is a run of this task still to settle? Read from the decoded frames, which the `events` consumer can be behind. */
  private turnOpen(): boolean {
    return this.turnStarts.some(start => !piSettledSince(this.rpc, start));
  }

  async followUp(task: RuntimeTaskInput): Promise<void> {
    if (typeof task.instruction !== 'string') {
      throw new PolicyUnsupportedError('pi adapter only supports string instructions in M0 (no blob-ref fetch yet)');
    }
    if (task.effort !== undefined && task.effort !== this.effort) {
      throw new PolicyUnsupportedError('pi persistent session cannot change effort');
    }
    const requestedSelection = offerSelection(task.target);
    const selection = this.selection;
    if (requestedSelection !== undefined) {
      const sameSelection = selection?.mode === 'byok-profile'
        ? samePiProfile(requestedSelection, selection.providerProfile, selection.modelId)
        : ((selection === undefined || selection.mode === 'device-default') && requestedSelection.mode === 'device-default')
          || (selection?.mode === 'adapter-model' && requestedSelection.mode === 'adapter-model' && requestedSelection.modelId === selection.modelId);
      if (!sameSelection) {
        throw new PolicyUnsupportedError(selection?.mode === 'byok-profile'
          ? 'pi persistent session cannot change its authoritative BYOK provider/model selection'
          : 'pi persistent session cannot change its native model selection');
      }
    }
    if (this.abortMemoryLane !== undefined) throw authorityFailure('memory lane cannot follow up');
    requireImageInput(task.images, this.capabilities.images);
    await this.rpc.send({ type: 'prompt', message: task.instruction, streamingBehavior: 'followUp', ...await piImageFields(task.images) },
      (count, message) => {
        // Recorded as the response is decoded, before any later frame is read. A
        // `handled` follow-up starts no run, so it opens no turn.
        const disposition = message.success === false ? undefined : piPromptDisposition(message);
        if (disposition === 'started' || disposition === 'queued') this.turnStarts.push(count);
      });
  }

  async interrupt(): Promise<void> {
    if (this.abortMemoryLane !== undefined) await this.abortMemoryLane();
    else await abortPiRpcAndSettle(this.rpc);
  }

  async close(): Promise<void> {
    if (!this.closeAttempt) {
      const attempt = (async () => {
        await this.rpc.dispose();
        await this.scratch.release();
      })();
      this.closeAttempt = attempt.catch((error: unknown) => {
        this.closeAttempt = undefined;
        throw error;
      });
    }
    await this.closeAttempt;
  }

  /** Pi reports every tool result itself; this adapter never makes one up. */
  evidence(): SessionEvidence {
    return { decodeDropped: this.rpc.decodeDropped, unmappedFrames: this.rpc.unmappedFrames, syntheticToolResults: 0 };
  }
}
