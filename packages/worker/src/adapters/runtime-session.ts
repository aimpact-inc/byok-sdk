/**
 * Worker-internal driver-session bridge onto the `@byok-sdk/runtime` `Runtime`
 * contract (`Session { control, events }`, `Found`, `OpenError`, `AccountUsage`).
 * Kept inside `@byok-sdk/worker` so `@byok-sdk/runtime` stays lean and free of
 * legacy `RuntimeAdapter` bridge code.
 */
import type {
  AccountConfig,
  AccountProbeConfig,
  AccountUsage,
  AgentEvent,
  Control,
  Descriptor,
  Event,
  FailureClass,
  Found,
  Launch,
  MessageDraftDelta,
  PreparedRuntimeOperation,
  Runtime,
  RuntimeAccountUsage,
  RuntimeAdapterPrepareInput,
  RuntimeAdapterPrepareResult,
  Session,
  SessionRef,
  TaskFailure,
  ToolGate,
  ToolText,
  TurnEnd,
  UserInput,
  Verdict,
} from '@byok-sdk/runtime';
import {
  ControlError,
  OpenError,
  StillRunning,
  boundToolText,
  type ToolAuthorizationGate,
  type ToolAuthorizationVerdict,
} from '@byok-sdk/runtime';
import {
  SteerNotDeliveredError,
  SteerUnsupportedError,
  isRuntimeExecutionFailure,
  taskRuntimeTarget,
} from '@byok-sdk/runtime/internal';

export type DriverDescriptor = RuntimeAdapterPrepareInput['descriptor'];
export type DriverDetectResult = NonNullable<RuntimeAdapterPrepareInput['detected']>;
export type DriverSession = Awaited<ReturnType<PreparedRuntimeOperation['start']>>;

/** Internal symbol carrying a TS authorization receipt on a {@link Verdict} without polluting its public shape. */
export const INTERNAL_AUTH_RECEIPT: unique symbol = Symbol('byok.worker.internalAuthReceipt');

const DEFAULT_TOOL_GATE_TIMEOUT_MS = 60_000;

export type ReceiptVerdict = Verdict & { readonly [INTERNAL_AUTH_RECEIPT]?: ToolAuthorizationVerdict };

export interface DriverHost {
  readonly driverDescriptor: DriverDescriptor;
  detect(signal?: AbortSignal): Promise<DriverDetectResult>;
  prepare(input: RuntimeAdapterPrepareInput): Promise<RuntimeAdapterPrepareResult>;
}

export function descriptorFromDriver(
  descriptor: DriverDescriptor,
  overrides: Partial<Omit<Descriptor, 'id'>> = {},
): Descriptor {
  const accounts: AccountConfig | undefined = descriptor.accounts === undefined
    ? overrides.accounts
    : { configDirEnv: descriptor.accounts.configDirEnv, ...overrides.accounts };
  return Object.freeze({
    id: descriptor.id,
    steer: overrides.steer ?? descriptor.capabilities.steer === true,
    resume: overrides.resume ?? descriptor.capabilities.resume === true,
    mcpServers: overrides.mcpServers ?? descriptor.capabilities.mcpToolsets === true,
    toolGate: overrides.toolGate ?? descriptor.capabilities.toolAuthorizationAuto === true,
    providerKey: overrides.providerKey ?? descriptor.selectionModes.includes('byok'),
    effort: overrides.effort ?? descriptor.supportsEffort === true,
    instructions: overrides.instructions ?? true,
    fileScope: overrides.fileScope ?? descriptor.scopedReaderRpc === true,
    readOnly: overrides.readOnly ?? descriptor.coordinator === 'tools-off',
    provider: overrides.provider ?? descriptor.providerProfileBinding === true,
    usagePerRequest: overrides.usagePerRequest ?? descriptor.usageStepGranularity === 'step',
    subscription: overrides.subscription ?? descriptor.selectionModes.includes('subscription'),
    images: overrides.images ?? descriptor.capabilities.images === true,
    skills: overrides.skills ?? descriptor.capabilities.skills === true,
    search: overrides.search ?? false,
    ...(accounts === undefined ? {} : { accounts: Object.freeze({ ...accounts }) }),
    prepareInput: overrides.prepareInput ?? descriptor.capabilities.preparedLane === true,
    onlyWithoutAsking: overrides.onlyWithoutAsking ?? descriptor.onlyWithoutAsking === true,
  });
}

export function unavailableFromDetectResult(
  id: string,
  result: Exclude<DriverDetectResult, { readonly kind: 'available' }>,
): OpenError {
  switch (result.kind) {
    case 'not-found': return OpenError.unavailable('not_installed', `${id}: not installed`);
    case 'not-executable': return OpenError.unavailable('not_executable', `${id}: not executable`);
    case 'timeout': return OpenError.unavailable('timed_out', `${id}: probe timed out`);
    case 'probe-failed': return OpenError.unavailable('unrecognized', `${id}: probe failed`);
    case 'refused':
      return result.reason === 'version_unsupported'
        ? OpenError.unavailable('too_old', `${id}: ${result.reason}`)
        : OpenError.unavailable('unrecognized', `${id}: ${result.reason}`);
  }
}

export function foundFromDetectResult(
  id: string,
  result: DriverDetectResult,
  fallbackExecutable?: string,
): Found {
  if (result.kind !== 'available') throw unavailableFromDetectResult(id, result);
  const executable = result.executablePath ?? fallbackExecutable;
  if (!executable) throw OpenError.unavailable('unrecognized', `${id}: executable path missing`);
  return { executable, ...(result.version === undefined ? {} : { version: result.version }) };
}

export function accountUsageFromDriver(usage: RuntimeAccountUsage): AccountUsage {
  switch (usage.kind) {
    case 'available':
      return {
        kind: 'available',
        ...(usage.plan === undefined ? {} : { plan: usage.plan }),
        ...(usage.email === undefined ? {} : { email: usage.email }),
        ...(usage.displayName === undefined ? {} : { displayName: usage.displayName }),
        rateLimited: usage.rateLimited,
        windows: usage.windows.map((w) => ({
          label: w.label,
          usedRatio: w.usedRatio,
          ...(w.resetsAt === undefined ? {} : { resetsAt: w.resetsAt }),
          ...(w.id === undefined ? {} : { id: w.id }),
          ...(w.durationMs === undefined ? {} : { durationMs: w.durationMs }),
          ...(w.scope === undefined ? {} : { scope: w.scope }),
        })),
        ...(usage.credits === undefined ? {} : { credits: usage.credits }),
      };
    case 'reauth_required':
      return { kind: 'reauth_required', ...(usage.reason === undefined ? {} : { reason: usage.reason }) };
    case 'unavailable':
      return { kind: 'unavailable', reason: usage.reason };
    case 'unsupported':
      return { kind: 'unsupported', reason: usage.reason ?? 'capability_unavailable' };
  }
}

export function failureClassFromTaskFailure(failure: TaskFailure | undefined): FailureClass {
  if (failure === undefined) return { kind: 'unknown' };
  if (failure.class === 'quota') {
    return { kind: 'quota', ...(failure.resetsAt === undefined ? {} : { resetsAt: failure.resetsAt }) };
  }
  return { kind: failure.class };
}

export function accountProbeConfigDir(
  descriptor: Descriptor,
  config?: AccountProbeConfig,
): string | undefined {
  const envKey = descriptor.accounts?.configDirEnv;
  return config?.configDir ?? (envKey !== undefined ? config?.env?.[envKey] : undefined);
}

class EventQueue {
  private readonly items: Event[] = [];
  private readonly waiters: Array<(result: IteratorResult<Event>) => void> = [];
  private ended = false;

  push(event: Event): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter({ value: event, done: false });
    else this.items.push(event);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    while (this.waiters.length > 0) this.waiters.shift()!({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<Event> {
    return {
      next: (): Promise<IteratorResult<Event>> => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

const serializePayload = (payload: unknown): ToolText | undefined => {
  if (payload === undefined) return undefined;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return text === undefined ? undefined : boundToolText(text);
};

function mapAgentEvent(event: AgentEvent): Event | undefined {
  if (event.type === 'progress') return { kind: 'text', delta: event.text };
  if (event.type === 'tool_use') {
    const input = serializePayload(event.input);
    return { kind: 'tool_started', call: event.toolCallId ?? '', name: event.tool, ...(input === undefined ? {} : { input }) };
  }
  if (event.type === 'tool_result') {
    const output = serializePayload(event.output);
    return { kind: 'tool_ended', call: event.toolCallId ?? '', failed: event.isError === true, ...(output === undefined ? {} : { output }) };
  }
  if (event.type === 'usage') {
    return {
      kind: 'usage',
      ...(event.inputTokens === undefined ? {} : { inputTokens: event.inputTokens }),
      ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }),
      ...(event.cachedInputTokens === undefined ? {} : { cacheReadTokens: event.cachedInputTokens }),
      ...(event.cacheWriteInputTokens === undefined ? {} : { cacheWriteTokens: event.cacheWriteInputTokens }),
    };
  }
  return undefined;
}

const toStillRunning = (error: unknown): StillRunning =>
  error instanceof StillRunning ? error : new StillRunning(error instanceof Error ? error.message : String(error), { cause: error });

const failureFromUnknown = (error: unknown): TurnEnd => isRuntimeExecutionFailure(error)
  ? { kind: 'failed', message: error.message, class: failureClassFromTaskFailure(error.failure) }
  : { kind: 'failed', message: error instanceof Error ? error.message : String(error), class: { kind: 'unknown' } };

const toImages = (enabled: boolean, paths: readonly string[]) =>
  enabled && paths.length > 0 ? paths.map((imgPath) => ({ path: imgPath })) : undefined;

const mapSteerError = (error: unknown): never => {
  if (error instanceof SteerUnsupportedError) throw new ControlError('unsupported', error.message);
  if (error instanceof SteerNotDeliveredError) throw new ControlError('not_running', error.message);
  throw error;
};

function pumpEvents(
  source: AsyncIterable<AgentEvent | MessageDraftDelta>,
  queue: EventQueue,
  isActive: () => boolean,
  isInterrupted: () => boolean,
  endTurn: (end: TurnEnd) => void,
  endQueueOnFinish: boolean,
): Promise<void> {
  return (async () => {
    try {
      for await (const raw of source) {
        if (raw.type === 'message_draft_delta') continue;
        if (raw.type === 'turn_end') {
          endTurn(isInterrupted() ? { kind: 'interrupted' } : { kind: 'completed' });
          continue;
        }
        const mapped = mapAgentEvent(raw);
        if (mapped !== undefined) queue.push(mapped);
      }
      if (isActive()) endTurn(isInterrupted() ? { kind: 'interrupted' } : { kind: 'completed' });
    } catch (error) {
      if (isActive()) endTurn(isInterrupted() ? { kind: 'interrupted' } : failureFromUnknown(error));
    } finally {
      if (endQueueOnFinish) queue.end();
    }
  })();
}

function bridgeToolGate(gate: ToolGate): ToolAuthorizationGate {
  return {
    timeoutMs: DEFAULT_TOOL_GATE_TIMEOUT_MS,
    async authorize(call) {
      const verdict = await gate.authorize({ name: call.toolName, arguments: JSON.stringify(call.input ?? {}) }) as ReceiptVerdict;
      const receipt = verdict[INTERNAL_AUTH_RECEIPT];
      if (receipt !== undefined) return receipt;
      return verdict.kind === 'allow'
        ? { decision: 'allow' }
        : { decision: 'deny', code: 'tool_authorization_denied', reason: verdict.reason };
    },
  };
}

export function driverSessionToSession(
  driver: DriverSession,
  options: { readonly initialTurnActive?: boolean } = {},
): Session {
  const queue = new EventQueue();
  let closed = false;
  let turnActive = options.initialTurnActive ?? true;
  let interruptRequested = false;
  let closePromise: Promise<void> | undefined;
  const endTurn = (end: TurnEnd): void => {
    if (!turnActive) return;
    turnActive = false;
    interruptRequested = false;
    queue.push({ kind: 'turn_ended', end });
  };
  void pumpEvents(driver.events, queue, () => turnActive, () => interruptRequested, endTurn, true);

  const followUpTurn = async (input: UserInput): Promise<void> => {
    if (closed) throw new ControlError('closed');
    if (turnActive) throw new ControlError('busy');
    turnActive = true;
    interruptRequested = false;
    try {
      await driver.followUp({ instruction: input.text, target: { lane: 'auto' } });
    } catch (error) {
      turnActive = false;
      mapSteerError(error);
    }
  };

  const control: Control = {
    sessionRef: () => driver.sessionRef,
    prompt: followUpTurn,
    followUp: followUpTurn,
    async steer(input: UserInput): Promise<void> {
      if (closed) throw new ControlError('closed');
      if (!turnActive) throw new ControlError('not_running');
      try { await driver.steer(input.text); } catch (error) { mapSteerError(error); }
    },
    async interrupt(): Promise<void> {
      if (closed) throw new ControlError('closed');
      if (!turnActive) throw new ControlError('not_running');
      interruptRequested = true;
      await driver.interrupt();
    },
    close(): Promise<void> {
      closed = true;
      return closePromise ??= driver.close()
        .catch((error) => { closePromise = undefined; throw toStillRunning(error); })
        .finally(() => queue.end());
    },
  };
  return { control, events: queue };
}

export interface StartDriverOptions {
  /** Optional env var name receiving {@link Launch.providerKey} (omitted from `manifest.forwardedEnvironmentNames`). */
  readonly providerKeyEnv?: string;
}

export async function startDriverSession(
  host: DriverHost,
  launch: Launch,
  signal?: AbortSignal,
  options: StartDriverOptions = {},
): Promise<Session> {
  const queue = new EventQueue();
  let closed = false;
  let turnActive = false;
  let interruptRequested = false;
  let sessionRef: SessionRef = launch.resume ?? '';
  let activeDriver: DriverSession | undefined;
  let closePromise: Promise<void> | undefined;
  let pumpPromise: Promise<void> | undefined;
  const effectiveSignal = signal ?? launch.signal;

  const endTurn = (end: TurnEnd): void => {
    if (!turnActive) return;
    turnActive = false;
    interruptRequested = false;
    queue.push({ kind: 'turn_ended', end });
  };

  const ensureOpen = async (input: UserInput): Promise<void> => {
    const legacyDesc = host.driverDescriptor;
    if (launch.providerKey !== undefined && options.providerKeyEnv === undefined) {
      throw OpenError.unsupported('provider_key');
    }
    const selection = launch.provider !== undefined
      ? { mode: 'byok' as const, providerId: launch.provider.vendor ?? launch.provider.protocol, modelId: launch.provider.model }
      : launch.model !== undefined
        ? { mode: 'adapter-model' as const, modelId: launch.model }
        : launch.subscription ? { mode: 'subscription' as const, modelId: '' } : undefined;
    const target = selection !== undefined
      ? { lane: 'harness' as const, harnessId: legacyDesc.id, selection, ...(launch.effort === undefined ? {} : { effort: launch.effort }) }
      : taskRuntimeTarget(legacyDesc);
    const instruction = launch.instructions ? `${launch.instructions}\n\n${input.text}` : input.text;
    const images = toImages(launch.images, input.images);
    const prepared = await host.prepare({
      signal: effectiveSignal,
      offer: {
        target,
        instruction,
        ...(launch.effort === undefined ? {} : { effort: launch.effort }),
        ...(images === undefined ? {} : { images }),
        ...(launch.resume === undefined ? {} : { sessionRef: launch.resume }),
      },
      descriptor: legacyDesc,
      requiredToolsetIds: [],
    });
    if (prepared.kind === 'reject') throw OpenError.failed(prepared.reason);
    const env: NodeJS.ProcessEnv = { ...launch.env };
    if (launch.executable !== undefined) env[`BYOK_${legacyDesc.id.toUpperCase()}_BIN`] = launch.executable;
    const forwardedEnvironmentNames = Object.keys(env);
    if (launch.providerKey !== undefined && options.providerKeyEnv !== undefined) {
      env[options.providerKeyEnv] = launch.providerKey.expose();
    }
    const resourceFolders = launch.fileScope && launch.fileScope.length > 0 ? launch.fileScope.map((r) => r.path) : undefined;
    const readOnlyFolders = launch.fileScope ? launch.fileScope.filter((r) => !r.writable).map((r) => r.path) : [];
    const mcpServers = launch.mcpServers.length === 0 ? undefined : Object.fromEntries(launch.mcpServers.map((s) => [s.name, { url: s.url }]));
    activeDriver = await prepared.operation.start({
      kind: 'instruction',
      instruction,
      ...(images === undefined ? {} : { images }),
      signal: effectiveSignal,
      scratch: { token: 'runtime-launch', sdkDir: launch.scratch, runtimeDir: launch.scratch, env: { TMPDIR: launch.scratch, TEMP: launch.scratch, TMP: launch.scratch }, release: async () => {} },
      manifest: {
        taskId: 'runtime-session',
        runtimeId: legacyDesc.id,
        descriptor: legacyDesc,
        requiredToolsetIds: [],
        requiredSkillIds: launch.skills.map((s) => s.id),
        ...(selection === undefined ? {} : { selection }),
        ...(launch.effort === undefined ? {} : { effort: launch.effort }),
        ...(launch.resume === undefined ? {} : { sessionRef: launch.resume }),
        cwd: launch.cwd,
        ...(launch.state ? { lease: { leaseId: 'runtime-launch', canonicalHome: launch.state } } : {}),
        workspace: { workspaceDir: launch.cwd },
        forwardedEnvironmentNames,
      },
      env,
      ...(resourceFolders === undefined ? {} : { resourceFolders }),
      ...(readOnlyFolders.length === 0 ? {} : { readOnlyFolders }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
      ...(launch.skills.length === 0 ? {} : { skills: launch.skills.map((s) => ({ ...s, description: s.description ?? '' })) }),
      ...(launch.readOnly ? { disableNativeWriteTools: true } : {}),
      ...(launch.withoutAsking ? { withoutAsking: true } : {}),
      ...(launch.toolGate === undefined ? {} : { toolAuthorization: bridgeToolGate(launch.toolGate) }),
    });
    sessionRef = activeDriver.sessionRef;
    pumpPromise = pumpEvents(activeDriver.events, queue, () => turnActive, () => interruptRequested, endTurn, false);
  };

  const control: Control = {
    sessionRef: () => activeDriver?.sessionRef ?? sessionRef,
    async prompt(input: UserInput): Promise<void> {
      if (closed) throw new ControlError('closed');
      if (turnActive) throw new ControlError('busy');
      turnActive = true;
      interruptRequested = false;
      try {
        if (activeDriver === undefined) await ensureOpen(input);
        else {
          const images = toImages(launch.images, input.images);
          await activeDriver.followUp({ instruction: input.text, ...(images === undefined ? {} : { images }), target: { lane: 'auto' } });
        }
      } catch (error) {
        turnActive = false;
        mapSteerError(error);
      }
    },
    async steer(input: UserInput): Promise<void> {
      if (closed) throw new ControlError('closed');
      if (!turnActive || activeDriver === undefined) throw new ControlError('not_running');
      const images = toImages(launch.images, input.images);
      try { await activeDriver.steer(input.text, images === undefined ? undefined : { images }); } catch (error) { mapSteerError(error); }
    },
    async followUp(input: UserInput): Promise<void> {
      return control.prompt(input);
    },
    async interrupt(): Promise<void> {
      if (closed) throw new ControlError('closed');
      if (!turnActive || activeDriver === undefined) throw new ControlError('not_running');
      interruptRequested = true;
      await activeDriver.interrupt();
    },
    close(): Promise<void> {
      closed = true;
      return closePromise ??= (async () => {
        try {
          if (activeDriver !== undefined) await activeDriver.close();
          await pumpPromise;
        } catch (error) {
          closePromise = undefined;
          throw toStillRunning(error);
        } finally {
          queue.end();
        }
      })();
    },
  };
  return { control, events: queue };
}

export type ReaderHost = Pick<Runtime, 'descriptor'>;
