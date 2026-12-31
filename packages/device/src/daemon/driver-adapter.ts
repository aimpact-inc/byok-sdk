import {
  OpenError,
  freezeRuntimeAdapterDescriptor,
  type Event,
  type Launch,
  type McpServer,
  type Runtime,
} from '@byok-sdk/runtime';
import {
  RuntimeExecutionFailure,
  brandInputPreparationCompiler,
  inputPreparationCompilerOf,
  runtimeUnavailableRetryable,
  type DriverSession,
  type RuntimeAdapter,
  type RuntimeAdapterDescriptor,
  type RuntimeDetectResult,
} from '@byok-sdk/runtime/internal';
import type { AgentEvent } from '@byok-sdk/wire';
import { startMcpLoopbackGateway, type McpLoopbackGateway, type McpLoopbackGatewayUpstream } from '../mcp/loopback-gateway.js';

interface DriverHost {
  readonly driverDescriptor: RuntimeAdapterDescriptor;
  detect(signal?: AbortSignal): Promise<RuntimeDetectResult>;
  prepare: RuntimeAdapter['prepare'];
  runtimeEnvironment?: RuntimeAdapter['runtimeEnvironment'];
  projectMcpEnvironment?: RuntimeAdapter['projectMcpEnvironment'];
  listModels?: RuntimeAdapter['listModels'];
  accountUsage?: RuntimeAdapter['accountUsage'];
}

const driverHosts = new WeakMap<object, object>();

/** Returns the underlying adapter instance so WeakMap-backed detection caches keep exact identity. */
export function driverHostOf(adapter: object): object {
  return driverHosts.get(adapter) ?? adapter;
}

export function isDriverHost(runtime: Runtime): runtime is Runtime & DriverHost {
  const candidate = runtime as Partial<DriverHost>;
  return candidate.driverDescriptor !== undefined
    && typeof candidate.detect === 'function'
    && typeof candidate.prepare === 'function';
}

function emptyEnvironment(): ReturnType<RuntimeAdapter['runtimeEnvironment']> {
  return Promise.resolve({ env: {}, report: { names: [], removed: [] } });
}

function mapUnavailableToDetect(error: OpenError): RuntimeDetectResult {
  const cause = error.unavailable?.cause;
  if (cause === 'not_installed') return { kind: 'not-found' };
  if (cause === 'not_executable') return { kind: 'not-executable' };
  if (cause === 'timed_out') return { kind: 'timeout' };
  if (cause === 'too_old') return { kind: 'refused', reason: 'version_unsupported' };
  return { kind: 'probe-failed' };
}

function projectRuntimeEvent(event: Event, toolNames: Map<string, string>): AgentEvent | undefined {
  switch (event.kind) {
    case 'text':
      return { type: 'progress', text: event.delta };
    case 'tool_started':
      toolNames.set(event.call, event.name);
      return {
        type: 'tool_use',
        tool: event.name,
        toolCallId: event.call,
        ...(event.input?.kind === 'whole' ? { input: event.input.text } : {}),
      };
    case 'tool_ended':
      return {
        type: 'tool_result',
        tool: toolNames.get(event.call) ?? event.call,
        toolCallId: event.call,
        isError: event.failed,
        ...(event.output?.kind === 'whole' ? { output: event.output.text } : {}),
      };
    case 'usage':
      return undefined;
    case 'turn_ended':
      if (event.end.kind === 'failed') {
        throw new Error(event.end.message);
      }
      return { type: 'turn_end' };
  }
}

function adaptPublicRuntime(runtime: Runtime): RuntimeAdapter {
  const flat = runtime.descriptor();
  const descriptor = freezeRuntimeAdapterDescriptor({
    id: flat.id,
    capabilities: {
      steer: flat.steer,
      resume: flat.resume,
      approvalInteractive: flat.toolGate,
      mcpToolsets: flat.mcpServers,
      toolAuthorizationAuto: flat.toolGate,
      images: flat.images,
      skills: flat.skills,
      preparedLane: flat.prepareInput,
    },
    selectionModes: [
      'device-default',
      ...(flat.subscription ? ['subscription' as const] : []),
      ...(flat.provider ? ['byok-profile' as const] : []),
    ],
    ...(flat.readOnly ? { coordinator: 'tools-off' as const } : {}),
    ...(flat.onlyWithoutAsking ? { onlyWithoutAsking: true } : {}),
  });

  const view: RuntimeAdapter = {
    descriptor,
    async detect(signal): Promise<RuntimeDetectResult> {
      try {
        const found = await runtime.probe({
          cwd: process.cwd(),
          scratch: process.cwd(),
          state: process.cwd(),
          env: {},
          subscription: flat.subscription,
          mcpServers: [],
          readOnly: false,
          withoutAsking: flat.onlyWithoutAsking,
          images: flat.images,
          skills: [],
          ...(signal === undefined ? {} : { signal }),
        });
        return {
          kind: 'available',
          executablePath: found.executable,
          executableSource: 'path',
          ...(found.version === undefined ? {} : { version: found.version }),
        };
      } catch (error) {
        if (error instanceof OpenError && error.kind === 'unavailable') {
          return mapUnavailableToDetect(error);
        }
        return { kind: 'probe-failed' };
      }
    },
    async prepare(input) {
      const resumeRef = input.offer.sessionRef;
      return {
        kind: 'prepared',
        operation: {
          async start(startInput): Promise<DriverSession> {
            if (startInput.kind === 'prepared') throw OpenError.unsupported('prepared');
            const env: Record<string, string> = {};
            for (const [key, value] of Object.entries(startInput.env)) {
              if (value !== undefined) env[key] = value;
            }
            const mcpServers: McpServer[] = [];
            const stdioUpstreams: Record<string, McpLoopbackGatewayUpstream> = {};
            for (const [name, cfg] of Object.entries(startInput.mcpServers ?? {})) {
              if ('url' in cfg) mcpServers.push({ name, url: cfg.url });
              else stdioUpstreams[name] = { spec: cfg };
            }
            let gateway: McpLoopbackGateway | undefined;
            if (Object.keys(stdioUpstreams).length > 0) {
              gateway = await startMcpLoopbackGateway({ servers: stdioUpstreams, baseEnv: env, schemaDialect: 'preserve' });
              for (const [name, cfg] of Object.entries(gateway.servers)) {
                mcpServers.push({ name, url: cfg.url });
              }
            }
            const cwd = startInput.manifest.cwd ?? startInput.scratch.runtimeDir;
            const launch: Launch = {
              cwd,
              scratch: startInput.scratch.runtimeDir,
              state: cwd,
              env,
              ...(startInput.kind === 'instruction' ? { instructions: startInput.instruction } : {}),
              ...(resumeRef === undefined ? {} : { resume: resumeRef }),
              subscription: flat.subscription,
              mcpServers,
              ...(startInput.toolAuthorization === undefined ? {} : {
                toolGate: {
                  authorize: async (call) => {
                    let parsedInput: unknown;
                    try {
                      parsedInput = JSON.parse(call.arguments || '{}');
                    } catch {
                      return { kind: 'deny' as const, reason: 'invalid JSON tool arguments' };
                    }
                    if (parsedInput === null || typeof parsedInput !== 'object' || Array.isArray(parsedInput)) {
                      return { kind: 'deny' as const, reason: 'tool arguments must be a JSON object' };
                    }
                    const verdict = await startInput.toolAuthorization!.authorize({
                      toolCallId: call.name,
                      toolName: call.name,
                      input: parsedInput as Record<string, unknown>,
                      cwd,
                    });
                    return verdict.decision === 'allow'
                      ? { kind: 'allow' as const }
                      : { kind: 'deny' as const, reason: verdict.reason ?? 'denied' };
                  },
                },
              }),
              readOnly: startInput.disableNativeWriteTools === true,
              withoutAsking: startInput.withoutAsking === true,
              images: flat.images,
              skills: (startInput.skills ?? []).map(({ id, name, description, dir }) => ({
                id,
                name,
                dir,
                ...(description === undefined ? {} : { description }),
              })),
              ...(startInput.signal === undefined ? {} : { signal: startInput.signal }),
            };
            let session;
            try {
              session = await runtime.start(launch, startInput.signal);
            } catch (error) {
              await gateway?.close().catch(() => {});
              if (error instanceof OpenError && error.kind === 'unavailable') {
                const wireCause = error.unavailable?.cause === 'timed_out' ? 'probe_timeout'
                  : error.unavailable?.cause === 'too_old' ? 'version_blocked'
                  : error.unavailable?.cause === 'unrecognized' ? 'probe_failed'
                  : error.unavailable?.cause ?? 'probe_failed';
                const retry = runtimeUnavailableRetryable(wireCause) ? 'retryable' : 'non-retryable';
                throw new RuntimeExecutionFailure({ phase: 'start', retry, reason: error.message }, { cause: error });
              }
              throw error;
            }
            const toolNames = new Map<string, string>();
            return {
              sessionRef: session.control.sessionRef(),
              events: (async function* () {
                for await (const event of session.events) {
                  const mapped = projectRuntimeEvent(event, toolNames);
                  if (mapped !== undefined) yield mapped;
                }
              })(),
              steer: (text, options) => session.control.steer({ text, images: options?.images?.map((img) => img.path) ?? [] }),
              followUp: (task) => session.control.followUp({
                text: typeof task.instruction === 'string' ? task.instruction : '',
                images: task.images?.map((img) => img.path) ?? [],
              }),
              interrupt: () => session.control.interrupt(),
              close: async () => {
                try {
                  await session.control.close();
                } finally {
                  await gateway?.close().catch(() => {});
                }
              },
            };
          },
        },
      };
    },
    runtimeEnvironment: emptyEnvironment,
  };
  return view;
}

/**
 * Projects any SDK `Runtime` onto the engine's internal `RuntimeAdapter` contract.
 * Worker driver hosts preserve WeakMap identity for detection caches and Pi input
 * preparation; pure public `Runtime` implementations are adapted directly.
 */
export function driverAdapterFromRuntime(runtime: Runtime): RuntimeAdapter {
  if (!isDriverHost(runtime)) return adaptPublicRuntime(runtime);
  const host = runtime;
  const view: RuntimeAdapter = {
    get descriptor(): RuntimeAdapterDescriptor {
      return host.driverDescriptor;
    },
    detect: (signal) => host.detect(signal),
    prepare: (input) => host.prepare(input),
    runtimeEnvironment: host.runtimeEnvironment === undefined
      ? emptyEnvironment
      : () => host.runtimeEnvironment!(),
    ...(host.projectMcpEnvironment === undefined ? {} : { projectMcpEnvironment: (env) => host.projectMcpEnvironment!(env) }),
    ...(host.listModels === undefined ? {} : { listModels: (opts) => host.listModels!(opts) }),
    ...(host.accountUsage === undefined ? {} : { accountUsage: (opts) => host.accountUsage!(opts) }),
  };
  const compiler = inputPreparationCompilerOf(host);
  if (compiler !== undefined) brandInputPreparationCompiler(view, compiler);
  driverHosts.set(view, host);
  return view;
}
