import type { AgentEvent } from '@byok-sdk/protocol';
import { mcpEventIdentities } from '../../mcp/event-identity.js';
import type { AcpRecord, StartAcpSession } from '../../runtime/acp-session-runtime.js';
import { sessionCredentialRedactor } from '../../runtime/claude-session-runtime.js';
import { runWithByokOarHost } from '../../runtime/oar-host.js';
import { createOwnedLineProcessSpawn } from '../../runtime/owned-line-process.js';
import { RuntimeExecutionFailure, runtimeFailureClassOf } from '../../runtime-failure.js';
import { offerSelection, PolicyUnsupportedError, SteerUnsupportedError, type MessageDraftDelta, type RuntimeInputImage,
  type RuntimeOperationInstructionStartInput, type RuntimeTaskInput } from '../../types.js';
import { AcpBaseSession } from '../acp-dialect.js';
import { AcpTurnBuffer } from '../acp-turn-buffer.js';
import { resolveRuntimeInvocation, runtimeInvocationHost } from '../runtime-invocation.js';
import { haltGate, oarCancelSettled, raceDeadline } from '../session-kit.js';
import { objectRecord, toOarMcpServers } from '../shared-rules.js';
import type { CursorAdapterOptions } from './cursor-adapter.js';
import { prepareCursorExecutionEnvironment } from './cursor-execution-environment.js';
import { CURSOR_LOGIN_REQUIRED, isCursorBlockedInteractionMethod, unsupportedCursorOption, type CursorBlockedInteractionMethod } from './cursor-policy.js';

type UnapprovedInteraction = CursorBlockedInteractionMethod | 'session/request_permission';

export class CursorSession extends AcpBaseSession<AgentEvent | MessageDraftDelta> {
  private readonly projection = new AcpTurnBuffer();
  private readonly identities;
  private turn?: { readonly ended: PromiseWithResolvers<void>; sending?: Promise<void>; unapprovedInteraction?: UnapprovedInteraction };
  private interrupting = false;

  constructor(
    private readonly input: RuntimeOperationInstructionStartInput,
    private readonly cwd: string,
    private readonly model: string | undefined,
    private readonly effort: string | undefined,
    interruptTimeoutMs: number,
  ) {
    super('cursor', input.scratch, interruptTimeoutMs);
    this.identities = mcpEventIdentities(input.mcpToolsetTools, input.mcpServers, 'cursor');
  }

  async open(start: StartAcpSession, command: string, options: CursorAdapterOptions, retainedBytes: number): Promise<void> {
    const { manifest, mcpServers, signal } = this.input;
    signal?.throwIfAborted();
    const env = await prepareCursorExecutionEnvironment({
      env: { ...this.input.env, ...this.input.scratch.env },
      sdkDir: this.input.scratch.sdkDir,
      canonicalHome: manifest.lease?.canonicalHome,
      sessionRef: manifest.sessionRef,
    });
    signal?.throwIfAborted();
    const servers = toOarMcpServers(mcpServers);
    const redactor = sessionCredentialRedactor({ env, mcpServers: servers });
    const spawn = createOwnedLineProcessSpawn({ nativeAssetRoot: options.nativeAssetRoot, spawnFn: options.spawnFn, label: 'cursor acp', stderrRedactor: redactor });
    const raw = await runWithByokOarHost({
      spawnLineProcess: (bin, args, opts) => {
        signal?.throwIfAborted();
        const invocation = resolveRuntimeInvocation(bin, runtimeInvocationHost(opts.env));
        const child = spawn(invocation.command, [...invocation.args, ...args], opts);
        this.own(child);
        void child.exited.then(() => this.fail(this.runError('cursor acp exited', { class: 'runtime_exited' })), error => this.fail(error));
        const exited = new Promise<number | null>(resolve => child.onExit(resolve));
        return { ...haltGate(child, () => this.failure !== undefined), exited };
      },
      ...(signal === undefined ? {} : { startupSignal: signal }),
      onReady: id => {
        if (manifest.sessionRef !== undefined && manifest.sessionRef !== id) {
          throw new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', reason: 'Cursor resume returned a different session ID' });
        }
        this.sessionRef = id;
      },
      onRecord: record => this.record(record),
    }, () => start({ kind: 'available', via: 'executable', command }, {
      cwd: this.cwd, env, retainedBytes, model: this.model, effort: this.effort, resume: manifest.sessionRef, mcpServers: servers,
    }));
    this.bind(raw);
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
  }

  private record(record: AcpRecord): void {
    if (this.failure || !this.turn) return;
    const body = objectRecord(record.body);
    if (record.kind === 'request' && body?.kind === 'native' && body.type === 'session/request_permission') {
      this.turn.unapprovedInteraction ??= 'session/request_permission';
      return;
    }
    if (record.kind === 'frame' && isCursorBlockedInteractionMethod(body?.type)) {
      this.turn.unapprovedInteraction ??= body.type;
    }
    if (record.kind !== 'frame' || record.sessionId !== this.sessionRef || record.agentPath.length !== 0) return;
    if (!Array.isArray(body?.events)) return;
    try {
      const emit = (event: AgentEvent) => { this.queue.push(event); };
      const ended = this.projection.consume(body.events, objectRecord(objectRecord(body.native)?.update), emit, {
        mcp: tool => this.identities.get(tool),
        draft: text => this.queue.push({ type: 'message_draft_delta', text, startsMessage: false }),
      });
      if (ended === undefined) return;
      const unapproved = this.turn.unapprovedInteraction;
      this.projection.end(emit, ended.kind === 'aborted');
      this.projection.flushUsage(emit);
      this.settleTurn();
      if (ended.kind === 'failed') {
        const classification = ended.fromText === true ? 'unknown' : runtimeFailureClassOf(ended.failure);
        const reason = classification === 'auth' ? CURSOR_LOGIN_REQUIRED : ended.reason;
        this.fail(this.runError(typeof reason === 'string' ? reason : 'Cursor turn failed', { class: classification }));
      } else if (ended.kind === 'aborted' && !this.interrupting && !this.stopping) {
        this.fail(this.runError('Cursor cancelled the turn'));
      } else if (ended.kind === 'completed' && unapproved !== undefined && !this.stopping) {
        this.fail(this.runError(`Cursor ended turn after unapproved ${unapproved} request`));
      } else {
        this.queue.push({ type: 'turn_end' });
      }
    } catch (error) { this.fail(error); }
  }

  private settleTurn(): void {
    this.turn?.ended.resolve();
    this.turn = undefined;
  }

  override fail(error: unknown): void {
    if (this.stopping) return;
    this.failure ??= error instanceof RuntimeExecutionFailure ? error : this.runError('Cursor ACP stream failed');
    this.settleTurn();
    this.queue.end();
  }

  protected override beforeQueueEnd(): void { this.settleTurn(); }

  async prompt(text: string, images?: readonly RuntimeInputImage[]): Promise<void> {
    if (this.failure) throw this.failure;
    if (!this.raw || this.stopping) throw this.runError('Cursor session is closed');
    if (this.turn || this.interrupting) throw this.runError('Cursor turn is already active');
    this.requireImages(images);
    const active: NonNullable<CursorSession['turn']> = { ended: Promise.withResolvers<void>() };
    this.turn = active;
    active.sending = this.raw.prompt(text, { images }).then(({ response: { body } }) => {
      if (body.kind !== 'accepted') throw this.runError(body.reason ?? 'Cursor prompt refused');
    });
    try { await active.sending; }
    catch (error) {
      if (this.turn === active) this.settleTurn();
      throw error;
    }
  }

  async followUp(task: RuntimeTaskInput): Promise<void> {
    if (typeof task.instruction !== 'string') throw new PolicyUnsupportedError('Cursor requires a string instruction');
    const unsupported = unsupportedCursorOption(task) ?? unsupportedCursorOption(task.target);
    if (unsupported !== undefined) throw new PolicyUnsupportedError(`Cursor does not support ${unsupported}`);
    const selection = offerSelection(task.target);
    if (task.target.lane === 'harness' && (task.target.harnessId !== 'cursor' ||
      (selection?.mode !== 'device-default' && selection?.mode !== 'adapter-model'))) {
      throw new PolicyUnsupportedError('Cursor cannot change the session runtime or credential source');
    }
    const model = selection?.mode === 'adapter-model' ? selection.modelId : undefined;
    if ((model !== undefined && model !== this.model) || (task.modelId !== undefined && task.modelId !== this.model) ||
      (task.effort !== undefined && task.effort !== this.effort)) {
      throw new PolicyUnsupportedError('Cursor cannot change model or effort on a persistent session');
    }
    await this.prompt(task.instruction, task.images);
  }

  async steer(): Promise<void> { throw new SteerUnsupportedError('cursor', 'Cursor ACP has no steering channel'); }

  async interrupt(): Promise<void> {
    const { turn, raw } = this;
    if (!raw || !turn || this.interrupting || this.stopping) return;
    this.interrupting = true;
    try {
      const cancelled = async () => {
        await turn.sending;
        if (this.turn === turn && !this.stopping) await oarCancelSettled(raw.abort(), turn.ended.promise, 'cursor');
      };
      await raceDeadline(cancelled(), this.interruptMs, () => this.runError('Cursor interrupt timed out'));
    } catch (error) {
      this.fail(error);
      await this.close();
      throw error;
    } finally { this.interrupting = false; }
  }
}
