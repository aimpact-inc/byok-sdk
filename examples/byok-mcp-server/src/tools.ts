import type { App, MachineInfo, Runs } from '@byok-sdk/host';
import { type Run, type TenantId, attemptId, installationId, runConclusion, runId } from '@byok-sdk/kernel';
import { RunRefusedError, StoreNotRegisteredError, isCloudError } from '@byok-sdk/store';
import { type BlobRef, type HostOfferPlainPayload, RequiredToolsetsSchema, type RuntimeId } from '@byok-sdk/wire';
import type { ScopedTool } from './http';
import type { BetaLedger, Task } from './ledger';
import { BetaError, invalid, object, runtimeTarget, taskArguments, text, type KeyInfo, type TaskArguments } from './model';

/** The part of an `EmbeddedHost` that the tools use. */
export interface ToolHost {
  readonly tenant: TenantId;
  readonly runs: Runs;
  readonly app: Pick<App, 'listMachines' | 'watch' | 'blobUrl'>;
}
export interface TaskToolOptions {
  readonly host: ToolHost;
  readonly ledger: BetaLedger;
  /** The Host's egress policy for tasks. The device must accept it. */
  readonly egressPolicy: HostOfferPlainPayload['egressPolicy'];
  /** Absolute origin where the Host serves the SDK routes. Blob download paths resolve against it. */
  readonly blobBaseUrl: string;
}

const MAX_STATUS_WAIT_SECONDS = 50;
const MAX_LIST_LIMIT = 50;
const DEFAULT_LIST_LIMIT = 20;
/** A task that no device took by then expires. A task that a device took has no limit here. */
const WAIT_MS = 24n * 60n * 60n * 1000n;

/** What a Bot reads as the state of its task. */
const PHASES = { queued: 'Queued', waiting: 'Waiting', offered: 'Offered', working: 'Running', stopping: 'Stopping' } as const;
const ENDS = { completed: 'Complete', failed: 'Failed', declined: 'Failed', cancelled: 'Cancelled', expired: 'Expired' } as const;
const STATES = [...new Set([...Object.values(PHASES), ...Object.values(ENDS)])];
const stateOf = ({ phase }: Run) => phase.phase === 'ended' ? ENDS[phase.conclusion.kind] : PHASES[phase.phase];

interface Outcome {
  readonly finalMessage?: string | undefined;
  readonly document?: unknown;
  readonly artifacts: readonly BlobRef[];
  readonly reason?: string | undefined;
  readonly code?: string | undefined;
  readonly retryable?: boolean | undefined;
}
/** The device was revoked, or it lacks something that the work needs. */
export function isUnfit(error: unknown): error is Error {
  return error instanceof StoreNotRegisteredError || isCloudError(error, 'agent_capability_missing') || isCloudError(error, 'invalid_request');
}
/** What came out of a run. The last device message has it, for as long as the Host keeps the content of a run. */
export async function outcomeOf({ tenant, runs }: ToolHost, run: Run): Promise<Outcome> {
  const conclusion = runConclusion(run);
  if (conclusion === null) return { artifacts: [] };
  const envelope = run.attempts === 0 ? undefined : (await runs.terminal(tenant, attemptId(`${run.submission.id}.${run.attempts}`)))?.envelope;
  const reason = 'reason' in conclusion ? conclusion.reason || undefined : undefined;
  if (envelope === undefined || envelope.payload.sealed !== undefined) return { artifacts: [], reason };
  if (envelope.type === 'task.complete') {
    const { finalMessage, document, artifactRefs = [] } = envelope.payload;
    return { finalMessage, document, artifacts: artifactRefs };
  }
  if (envelope.type === 'task.cancelled') return { artifacts: [], reason };
  return { artifacts: [], reason, retryable: envelope.payload.retryable, ...(envelope.type === 'task.decline' ? { code: envelope.payload.code } : {}) };
}

export function json(value: unknown): Record<string, unknown> { return { content: [{ type: 'text', text: JSON.stringify(value) }] }; }
export function input(args: Readonly<Record<string, unknown>> | undefined, allowed: readonly string[], required: readonly string[] = []): Record<string, unknown> {
  const value = object(args ?? {});
  if (Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => value[key] === undefined)) invalid();
  return value;
}
export function integer(value: unknown, min: number, max: number, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) invalid();
  return value;
}
const taskIdProperty = { type: 'string', description: 'A taskId that byok_task_submit returned to this key.' } as const;

/** Ranks granted devices: runtime advertised now, then offline (queued work), then online without it. */
export async function selectDevice({ tenant, app }: ToolHost, key: KeyInfo, runtime: RuntimeId): Promise<string> {
  const machines = new Map((await app.listMachines(tenant)).map(machine => [machine.deviceId, machine]));
  const rank = (machine: MachineInfo) => machine.harnesses?.some(fact => fact.id === runtime) ? 0 : machine.connected ? 2 : 1;
  const granted = key.deviceIds.flatMap(id => machines.get(id) ?? []).sort((a, b) => rank(a) - rank(b));
  if (!granted[0]) throw new BetaError('unavailable', 'No granted device is registered', 60);
  return granted[0].deviceId;
}

/** The task tools. Each one reaches a run only when the ledger says that the key of the caller owns it. */
export function createTaskTools(options: TaskToolOptions): ScopedTool[] {
  const { host, ledger } = options;
  const { tenant, runs, app } = host;
  let blobBase: URL;
  try {
    blobBase = new URL(options.blobBaseUrl);
  } catch (error) {
    throw new TypeError('Select the HTTPS or loopback HTTP origin of the SDK routes', { cause: error });
  }
  // Download URLs carry a signature: HTTPS, or loopback HTTP, as for the MCP origin.
  if (blobBase.origin !== options.blobBaseUrl.replace(/\/$/, '') || blobBase.protocol !== 'https:'
    && !(blobBase.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(blobBase.hostname))) {
    throw new TypeError('Select the HTTPS or loopback HTTP origin of the SDK routes');
  }

  const read = async (task: Task): Promise<Run> => (await runs.get(tenant, runId(task.taskId)))!;
  async function view(taskId: string, run: Run) {
    const { artifacts, ...outcome } = await outcomeOf(host, run);
    return { taskId, state: stateOf(run), ...outcome, artifacts: artifacts.map((ref, index) => ({ index, contentType: ref.contentType, size: ref.size })) };
  }
  function submitArguments(args: Readonly<Record<string, unknown>> | undefined): TaskArguments {
    const parsed = taskArguments(args ?? {});
    // Only routines take a result schema. The SDK has no workspace selection.
    if (parsed.resultSchema !== undefined) throw new BetaError('invalid_input', 'resultSchema is not available for beta task dispatch');
    if (parsed.workspace !== undefined) throw new BetaError('invalid_input', 'workspace selection is not available for beta task dispatch');
    if (parsed.toolsets !== undefined && !RequiredToolsetsSchema.safeParse(parsed.toolsets).success) invalid();
    return parsed;
  }

  return [
    {
      scope: 'authenticated',
      definition: { name: 'byok_whoami', description: 'Describe this byok bot key: label, scopes, granted devices and runtimes, and quota use now.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      async call(caller, args) {
        input(args, []);
        const key = await ledger.authorize(caller);
        const machines = new Map((await app.listMachines(tenant)).map(machine => [machine.deviceId, machine]));
        return json({ keyId: key.keyId, label: key.label, scopes: key.scopes, runtimes: key.runtimes,
          devices: key.deviceIds.map(deviceId => {
            const machine = machines.get(deviceId);
            return machine ? { deviceId, name: machine.deviceName, registered: true, connected: machine.connected } : { deviceId, registered: false };
          }),
          quota: { limits: key.quota, now: await ledger.quota(caller) } });
      },
    },
    {
      scope: 'tasks.read',
      definition: { name: 'byok_runtimes', description: 'List the coding-agent runtimes this key may use on each granted device, and whether the device reports them installed now.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
      async call(caller, args) {
        input(args, []);
        const key = await ledger.authorize(caller, 'tasks.read');
        const machines = new Map((await app.listMachines(tenant)).map(machine => [machine.deviceId, machine]));
        return json({ devices: key.deviceIds.map(deviceId => {
          const machine = machines.get(deviceId);
          return { deviceId, registered: machine !== undefined, connected: machine?.connected ?? false,
            runtimes: key.runtimes.map(id => {
              const fact = machine?.harnesses?.find(item => item.id === id);
              // Runtime facts exist only while the device's presence is fresh; otherwise installation is unknown.
              return { id, installed: machine?.harnesses === undefined ? null : fact !== undefined,
                ...(fact?.version === undefined ? {} : { version: fact.version }),
                ...(fact?.authPresent === undefined ? {} : { authPresent: fact.authPresent }) };
            }) };
        }) });
      },
    },
    {
      scope: 'tasks.dispatch',
      definition: { name: 'byok_task_submit',
        description: 'Start a coding task on a paired byok device. Returns at once with a taskId; poll byok_task_status for the result. '
          + 'A retry of the same call returns the same task (deduplicated: true). To run the same instruction again on purpose within 15 minutes, send a new clientRequestId, or the earlier task comes back.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['runtime', 'instruction'], properties: {
          runtime: { type: 'string', description: 'A runtime this key may use (see byok_runtimes).' },
          instruction: { type: 'string', description: 'The task for the coding agent. At most 32 KiB.' },
          toolsets: { type: 'array', items: { type: 'string' }, description: 'Device-configured MCP toolset ids the task needs.' },
          clientRequestId: { type: 'string', description: 'Optional retry key. The same id always returns the same task.' },
        } } },
      async call(caller, args) {
        const parsed = submitArguments(args);
        const earlier = await ledger.findTask(caller, parsed);
        if (earlier) return json({ taskId: earlier.taskId, state: stateOf(await read(earlier)), deduplicated: true });
        const key = await ledger.authorize(caller, 'tasks.dispatch');
        const deviceId = await selectDevice(host, key, parsed.runtime);
        const { task, deduplicated } = await ledger.submitTask(caller, parsed, deviceId, taskId => ({
          run: runId(taskId),
          installation: installationId(deviceId),
          offer: { target: runtimeTarget(parsed.runtime), session: { mode: 'fresh' }, instruction: parsed.instruction, agentRef: key.agentRef!,
            egressPolicy: options.egressPolicy, terminalProjection: { mode: 'none' },
            ...(parsed.toolsets ? { requiredToolsets: [...parsed.toolsets] } : {}) },
          home: { access: 'writer' },
          wait: WAIT_MS,
          // The Bot reads why a task failed and decides itself about another one.
          retry: { delays: [], failures: false },
        })).catch((error: unknown) => {
          throw isUnfit(error) ? new BetaError('unavailable', 'The device cannot take this task') : error;
        });
        return json({ taskId: task.taskId, state: stateOf(await read(task)), deduplicated });
      },
    },
    {
      scope: 'tasks.read',
      definition: { name: 'byok_task_status',
        description: `Read a task's state and outcome. With waitSeconds (0-${MAX_STATUS_WAIT_SECONDS}) it waits until the state changes or the time ends; call it again to keep waiting.`,
        inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: {
          taskId: taskIdProperty, waitSeconds: { type: 'integer', minimum: 0, maximum: MAX_STATUS_WAIT_SECONDS },
        } } },
      async call(caller, args, signal) {
        const value = input(args, ['taskId', 'waitSeconds'], ['taskId']);
        const taskId = text(value.taskId); const waitSeconds = integer(value.waitSeconds, 0, MAX_STATUS_WAIT_SECONDS, 0);
        await ledger.consumeStatusRead(caller, taskId);
        const task = await ledger.requireTask(caller, taskId);
        let run = await read(task);
        if (waitSeconds > 0 && run.ended === null) {
          const initial = stateOf(run);
          const end = AbortSignal.any([signal, AbortSignal.timeout(waitSeconds * 1000)]);
          for await (const seen of (await app.watch(tenant, runId(taskId), { signal: end }))!) {
            if (seen.kind !== 'run') continue;
            run = seen.run;
            if (stateOf(run) !== initial) break;
          }
        }
        return json(await view(taskId, run));
      },
    },
    {
      scope: 'tasks.cancel',
      definition: { name: 'byok_task_cancel', description: 'Cancel a task. Safe to repeat; a finished task keeps its final state. '
          + 'A task that a device works on is Stopping until the device says that it stopped.',
        inputSchema: { type: 'object', additionalProperties: false, required: ['taskId'], properties: {
          taskId: taskIdProperty, reason: { type: 'string', description: 'Optional short reason, at most 512 bytes.' },
        } } },
      async call(caller, args) {
        const value = input(args, ['taskId', 'reason'], ['taskId']);
        const task = await ledger.requireTask(caller, text(value.taskId), 'tasks.cancel');
        const reason = value.reason === undefined ? 'Cancelled by the external Bot' : text(value.reason, 512);
        try {
          await runs.cancel(tenant, runId(task.taskId), reason, BigInt(ledger.now()));
        } catch (error) {
          if (!(error instanceof RunRefusedError) || error.refusal !== 'Ended') throw error;
        }
        return json({ taskId: task.taskId, state: stateOf(await read(task)) });
      },
    },
    {
      scope: 'tasks.read',
      definition: { name: 'byok_task_list', description: 'List the tasks this key submitted, newest first.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {
          cursor: { type: 'string', description: 'nextCursor from the previous page.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIST_LIMIT },
          state: { type: 'string', enum: STATES, description: 'Keep only tasks in this state. A page can then hold fewer than limit items; continue while nextCursor is present.' },
        } } },
      async call(caller, args) {
        const value = input(args, ['cursor', 'limit', 'state']);
        const state = value.state === undefined ? undefined : STATES.find(item => item === value.state) ?? invalid();
        const page = await ledger.listTasks(caller, { limit: integer(value.limit, 1, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT),
          ...(value.cursor === undefined ? {} : { cursor: text(value.cursor) }) });
        const items = await Promise.all(page.tasks.map(async task => ({ taskId: task.taskId, runtime: task.runtime,
          createdAt: new Date(task.createdAt).toISOString(), state: stateOf(await read(task)) })));
        const tasks = items.filter(item => state === undefined || item.state === state);
        return json({ tasks, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) });
      },
    },
    {
      scope: 'artifacts.read',
      definition: { name: 'byok_artifact_url', description: 'Get a short-lived download URL for one artifact of a finished task (index from byok_task_status).',
        inputSchema: { type: 'object', additionalProperties: false, required: ['taskId', 'index'], properties: {
          taskId: taskIdProperty, index: { type: 'integer', minimum: 0 },
        } } },
      async call(caller, args) {
        const value = input(args, ['taskId', 'index'], ['taskId', 'index']);
        const task = await ledger.requireTask(caller, text(value.taskId), 'artifacts.read');
        const index = integer(value.index, 0, 1_000_000);
        // `blobUrl` checks only the tenant. That the blob belongs to a task of this key is checked here.
        const ref = (await outcomeOf(host, await read(task))).artifacts[index];
        const path = ref === undefined ? null : await app.blobUrl(tenant, ref.blobId);
        if (!ref || path === null) throw new BetaError('not_found', 'Resource not found');
        return json({ taskId: task.taskId, index, url: new URL(path, blobBase).href, contentType: ref.contentType, size: ref.size });
      },
    },
  ];
}
