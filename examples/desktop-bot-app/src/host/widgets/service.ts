import { HostSurfaceItem, type HostItemRecord } from '@aimpact-inc/gen-ui-host';
import type { Daemon } from '@byok-sdk/client';
import { HostMcpTaskAssertionError, verifyHostMcpTaskAssertion, type ByokServer } from '@byok-sdk/server';
import {
  buildWidgetCatalog, CORE_WIDGET_CATALOG,
  type Catalog, type ModelArgs, type WidgetDomainAssembly, type WidgetItemId,
} from '../../widgets/spec.ts';
import { translateWidget } from '../../widgets/translate.ts';
import type { RenderWidgetResult, ReportToolOutcome, ToolOutcome, WidgetOutcome } from '../../widgets/types.ts';
import { validateSnapshot, validateWidgetArgs } from '../../widgets/validate.ts';
import { DEFAULT_GENUI_RUNTIME, TASK_OBSERVATION_SOURCE, type GenUiRuntime } from '../genui/config.ts';
import { widgetRefusal } from '../genui/errors.ts';
import type { Conversation } from '../k8/conversation.ts';
import type { ReportToolRead } from '../reports/service.ts';
import { refuseCall, widgetTaskInactive, type HostStore } from '../store/store.ts';
import type { AdmittedWidget, ReportWriteResult, WidgetCaller } from '../store/types.ts';
import { WIDGET_TOOL_ROUTES, WIDGET_TOOLSET_AUDIENCE, WIDGET_TOOLSET_ID, type WidgetToolRoute } from './protocol.ts';
import { type SnapshotSource, resolveSnapshot, snapshotRefUnavailable, snapshotRefUnresolved } from './snapshot.ts';

const SNAPSHOT_WAIT_MS = 5_000;

export interface WidgetRuntimeOptions {
  readonly runtime?: GenUiRuntime;
  readonly widgetAssemblies?: readonly WidgetDomainAssembly[];
}

/**
 * gen-ui's create, or its edit of `current` for a `replaces`, of one validated `render_widget` call. A snapshot-bound
 * widget's binding resolves to `snapshot`, the data tool result that the service already resolved.
 */
export function admitWidget(args: ModelArgs, snapshot: unknown, options?: WidgetRuntimeOptions) {
  const runtime = options?.runtime ?? DEFAULT_GENUI_RUNTIME;
  const assemblies = options?.widgetAssemblies ?? [];
  return (id: WidgetItemId, current: HostItemRecord | undefined): WidgetOutcome<AdmittedWidget> => {
    const submission = translateWidget(args, current === undefined ? 1 : current.rev + 1, assemblies, snapshot);
    const resolver = () => (
      snapshot === undefined ? { ok: false as const, reason: 'unresolved' as const } : { ok: true as const, snapshotRoot: snapshot, sourceId: TASK_OBSERVATION_SOURCE }
    );
    const config = runtime.itemConfig(id, 'card', resolver);
    const model = { components: submission.components, ...(submission.bindings === undefined ? {} : { bindings: submission.bindings }) };
    const request = 'snapshotRef' in args ? args.snapshotRef : null;
    const refusal = (errors: Parameters<typeof widgetRefusal>[0]) => widgetRefusal(errors, { components: submission.components, pointers: submission.pointers });
    if (current === undefined) {
      const created = HostSurfaceItem.create(config, model, { uiInitial: submission.uiInitial });
      return created.ok ? { ok: true, value: { record: created.item.record(), actions: submission.actions, request } } : refusal(created.errors);
    }
    const restored = runtime.restoreCard(id, current, resolver);
    if (!restored.ok) throw new Error(`Stored widget ${id} no longer restores: ${restored.errors[0]?.code}`);
    // gen-ui gives the new rev exactly these initial values; without them its `/ui` starts empty.
    const edited = restored.item.edit({ baseRev: current.rev, submission: model, uiInitial: submission.uiInitial });
    return edited.ok ? { ok: true, value: { record: restored.item.record(), actions: submission.actions, request } } : refusal(edited.errors);
  };
}

/**
 * Writes one validated `render_widget` call. A snapshot-bound call binds the snapshot that its pointer selects in
 * `result`, the data tool result that the service resolved for it; any base call has no result.
 */
export function writeRenderedWidget(
  store: Pick<HostStore, 'writeWidget'>,
  caller: WidgetCaller,
  args: ModelArgs,
  result?: unknown,
  options?: WidgetRuntimeOptions,
): WidgetOutcome<RenderWidgetResult> {
  const target = { component: args.component, replaces: args.replaces };
  if (!('snapshotRef' in args)) return store.writeWidget(caller, target, admitWidget(args, undefined, options));
  const selected = validateSnapshot(args, result, options?.widgetAssemblies);
  return selected.ok ? store.writeWidget(caller, target, admitWidget(args, selected.value, options)) : selected;
}

export type WidgetHandler = (request: Request) => Promise<Response>;

/** A refusal outside the tool result. The child maps 401 to one JSON-RPC error and every other status to another. */
const refused = (status: number, error: string): Response => Response.json({ error }, { status });

/** The handler of each tool's route. */
export type WidgetToolsetHandlers = Readonly<Record<WidgetToolRoute, WidgetHandler>>;

/**
 * The widget toolset's routes on the loopback listener. The k8 domain binds
 * their handlers once the conversation is open. Until then, they answer 503 at once: the listener waits for its
 * requests when it closes, so a waiting one could block the cleanup of a failed start.
 */
export function lateWidgetRoute(): { readonly matches: (request: Request) => boolean; readonly handle: WidgetHandler; bind(handlers: WidgetToolsetHandlers): void } {
  const unavailable: WidgetHandler = async () => refused(503, 'unavailable');
  const routes: ReadonlySet<string> = new Set(Object.values(WIDGET_TOOL_ROUTES));
  let bound: WidgetToolsetHandlers | undefined;
  const pathOf = (request: Request) => new URL(request.url).pathname as WidgetToolRoute;
  return {
    matches: request => request.method === 'POST' && routes.has(pathOf(request)),
    handle: request => (bound?.[pathOf(request)] ?? unavailable)(request),
    bind: handlers => { bound = handlers; },
  };
}

interface Envelope { readonly assertion: unknown; readonly arguments: unknown }

/** Exactly `{ assertion, arguments }`. Any parse error counts as a bad envelope, a `RangeError` too. */
async function envelopeOf(request: Request): Promise<Envelope | undefined> {
  const body: unknown = await request.json().catch(() => undefined);
  if (typeof body !== 'object' || body === null || Object.keys(body).length !== 2) return undefined;
  return Object.hasOwn(body, 'assertion') && Object.hasOwn(body, 'arguments') ? body as Envelope : undefined;
}

export interface WidgetServiceOptions {
  readonly snapshotSources?: readonly SnapshotSource[] | undefined;
  readonly genui?: GenUiRuntime | undefined;
  readonly widgetAssemblies?: readonly WidgetDomainAssembly[] | undefined;
  readonly server: ByokServer;
  readonly daemon: Pick<Daemon, 'readTaskMcpObservations' | 'waitForTaskMcpObservations'>;
  /** The listener's URL. Its origin is the issuer of every accepted assertion. */
  readonly serverUrl: string;
  readonly conversation: Pick<Conversation, 'widgetCaller'>;
  readonly store: Pick<HostStore, 'writeWidget'>;
  readonly composeReport: (args: unknown, caller: WidgetCaller) => ReportToolOutcome<ReportWriteResult>;
  readonly patchReport: (args: unknown, caller: WidgetCaller) => ReportToolOutcome<ReportWriteResult>;
  readonly readReport: (args: unknown, caller: WidgetCaller) => ReportToolOutcome<ReportToolRead>;
  readonly changed: () => void;
  /** Aborts when the Host starts to shut down, which can be long before `close()`. */
  readonly shutdownSignal?: AbortSignal | undefined;
}

/**
 * Authorizes and dispatches the calls of the widget toolset. It never logs, and an error never echoes an assertion, a
 * nonce, a context path, a raw body, or an argument value.
 */
export class WidgetService {
  readonly #options: WidgetServiceOptions;
  readonly #sources: readonly SnapshotSource[];
  readonly #assemblies: readonly WidgetDomainAssembly[];
  readonly #catalog: Catalog<ModelArgs>;
  readonly #runtimeOptions: WidgetRuntimeOptions;
  readonly #calls = new Set<Promise<Response>>();
  #closing = false;

  constructor(options: WidgetServiceOptions) {
    this.#options = options;
    this.#sources = structuredClone(options.snapshotSources ?? []);
    this.#assemblies = options.widgetAssemblies ?? [];
    this.#catalog = this.#assemblies.length === 0
      ? CORE_WIDGET_CATALOG as Catalog<ModelArgs>
      : buildWidgetCatalog(this.#assemblies);
    this.#runtimeOptions = {
      ...(options.genui === undefined ? {} : { runtime: options.genui }),
      widgetAssemblies: this.#assemblies,
    };
  }

  /** `render_widget`. */
  readonly handle: WidgetHandler = request => this.#admit(request, envelope => this.#render(envelope));
  /** `compose_report`. */
  readonly compose: WidgetHandler = request => this.#admit(request, envelope => this.#reportCall(envelope, this.#options.composeReport));
  readonly patch: WidgetHandler = request => this.#admit(request, envelope => this.#reportCall(envelope, this.#options.patchReport));
  readonly read: WidgetHandler = request => this.#admit(request, envelope => this.#reportCall(envelope, this.#options.readReport), false);

  #admit<T, E extends string>(request: Request, run: (envelope: Envelope) => Promise<ToolOutcome<T, E>>, writes = true): Promise<Response> {
    if (this.#closing || this.#options.shutdownSignal?.aborted) return Promise.resolve(refused(503, 'unavailable'));
    const call = this.#answer(request, run, writes).catch(() => refused(500, 'internal'));
    this.#calls.add(call);
    return call.finally(() => this.#calls.delete(call));
  }

  /** Refuses new calls and waits for the admitted ones, so the conversation and the store can close after it. */
  async close(): Promise<void> {
    this.#closing = true;
    await Promise.all(this.#calls);
  }

  async #answer<T, E extends string>(request: Request, run: (envelope: Envelope) => Promise<ToolOutcome<T, E>>, writes: boolean): Promise<Response> {
    const envelope = await envelopeOf(request);
    if (!envelope) return refused(400, 'bad_envelope');
    let outcome: ToolOutcome<T, E | 'WIDGET_TASK_INACTIVE'>;
    try {
      outcome = await run(envelope);
    } catch (error) {
      if (!(error instanceof HostMcpTaskAssertionError)) throw error;
      if (error.code !== 'task_inactive' && error.code !== 'toolset_not_offered') return refused(401, 'unauthorized');
      outcome = widgetTaskInactive();
    }
    if (writes && outcome.ok) this.#options.changed();
    return Response.json(outcome);
  }

  /** The task and Agent of a call: one new assertion, spent once. */
  #verify(envelope: Envelope) {
    const { server, serverUrl } = this.#options;
    return verifyHostMcpTaskAssertion(server, {
      assertion: envelope.assertion, issuer: new URL(serverUrl).origin, audience: WIDGET_TOOLSET_AUDIENCE, toolset: WIDGET_TOOLSET_ID,
    });
  }

  /**
   * After the assertion and attempt read, report operations run in one synchronous step.
   */
  async #reportCall<T>(envelope: Envelope, run: (args: unknown, caller: WidgetCaller) => ReportToolOutcome<T>): Promise<ReportToolOutcome<T>> {
    const { server, conversation } = this.#options;
    const { taskId, agentRef } = await this.#verify(envelope);
    const caller = conversation.widgetCaller(taskId, agentRef);
    const attempt = await server.tasks.attempt(taskId);
    if (!attempt || attempt.cancellation !== undefined || (attempt.status !== 'claimed' && attempt.status !== 'running')) return widgetTaskInactive();
    return run(envelope.arguments, caller);
  }

  async #render(envelope: Envelope): Promise<WidgetOutcome<RenderWidgetResult>> {
    const outcome = await this.#renderChecked(envelope);
    if (outcome.ok || outcome.failure.error !== 'SNAPSHOT_INVALID') return outcome;
    // A validator issue can include the supplied pointer or a key from the data tool result.
    const { reason, truncated } = outcome.failure;
    const safe = refuseCall('SNAPSHOT_INVALID', reason, '', 'The data tool result did not provide a valid snapshot');
    return { ...safe, failure: { ...safe.failure, truncated } };
  }

  async #renderChecked(envelope: Envelope): Promise<WidgetOutcome<RenderWidgetResult>> {
    const { server, conversation, store, daemon, shutdownSignal } = this.#options;
    const { taskId, agentRef } = await this.#verify(envelope);
    const args = validateWidgetArgs(envelope.arguments, this.#catalog);
    if (!args.ok) return args;
    const caller = conversation.widgetCaller(taskId, agentRef);
    let waitSignal: AbortSignal | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      for (;;) {
        const attempt = await server.tasks.attempt(taskId);
        if (!attempt || attempt.cancellation !== undefined || (attempt.status !== 'claimed' && attempt.status !== 'running')) return widgetTaskInactive();
        if (!('snapshotRef' in args.value)) return writeRenderedWidget(store, caller, args.value, undefined, this.#runtimeOptions);
        if (!caller.activeTurn()) return widgetTaskInactive();
        if (shutdownSignal?.aborted) return snapshotRefUnavailable();
        if (waitSignal?.aborted) return snapshotRefUnresolved();

        // Keep the final index read and the store's transactional K8 check and write in one synchronous step.
        const snapshot = resolveSnapshot(daemon.readTaskMcpObservations(taskId), args.value.snapshotRef, taskId, this.#sources);
        if (!('afterRevision' in snapshot)) {
          if (!snapshot.ok) return snapshot;
          // Never persist a task-local selector in a widget, its gen-ui binding or a later rerun request.
          const { snapshotId: _selector, ...request } = args.value.snapshotRef;
          return writeRenderedWidget(store, caller, { ...args.value, snapshotRef: request }, snapshot.value, this.#runtimeOptions);
        }

        if (waitSignal === undefined) {
          const timeout = new AbortController();
          timer = setTimeout(() => timeout.abort(), SNAPSHOT_WAIT_MS);
          waitSignal = shutdownSignal === undefined ? timeout.signal : AbortSignal.any([timeout.signal, shutdownSignal]);
        }
        try {
          await daemon.waitForTaskMcpObservations(taskId, snapshot.afterRevision, waitSignal);
        } catch (error) {
          if (!waitSignal.aborted || error !== waitSignal.reason) throw error;
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
