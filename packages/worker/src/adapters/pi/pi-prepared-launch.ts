import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { HarnessSelection } from '@byok-sdk/runtime';
import type { ExecutionScratch } from '@byok-sdk/platform';
import { INPUT_PREPARATION_ARTIFACT_FORMAT, INPUT_PREPARATION_VERSION } from '@byok-sdk/runtime/internal';
import { mcpEventIdentities } from '@byok-sdk/runtime/internal';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { AGENT_MEMORY_MCP_SERVER_NAME, AGENT_RESULT_MCP_SERVER_NAME } from '@byok-sdk/runtime/internal';
import { startToolAuthorizationIpc } from '../../tool-authorization-ipc.js';
import type { ToolAuthorizationGate } from '@byok-sdk/runtime';
import type {
  McpServerConfig,
  McpStdioServerConfig,
  McpToolsetToolObservation,
  RuntimeOperationManifest,
  RuntimePreparedLaunchV1,
} from '@byok-sdk/runtime';
import type { DriverSession } from '../runtime-session.js';
import { isMcpHttpServerConfig } from '@byok-sdk/runtime/internal';
import { resolveSdkReservedHelperBin } from '../../sdk-reserved-helper-host.js';
import { authorityFailure, disposePiStartup, errorMessage, startupExit } from './pi-config.js';
import { PiSession, piTransportRetry } from './pi-session.js';
import { buildPreparedPromptCommand, PREPARED_PROMPT_COMMAND_ID } from './prepared-prompt-frame.js';
import { PiRpcClient, type PiRpcMessage, type SpawnFn } from './rpc-client.js';
import { serializePiHostConfig } from './runtime-host-binding.js';
import { piLaunchCommand, type PiRuntimeLaunchResources } from './runtime-launch.js';
import { untilStartAborted } from './start-signal.js';

/**
 * Everything one prepared pi launch needs, after both lanes' shared authority
 * checks have already passed.
 */
export interface PreparedPiLaunchInput {
  nativeAssetRoot?: string;
  readonly scratch: ExecutionScratch;
  readonly mcpEnv: Readonly<Record<string, string>>;
  readonly runtimeLaunch: PiRuntimeLaunchResources;
  readonly preparation: RuntimePreparedLaunchV1;
  readonly manifest: RuntimeOperationManifest;
  readonly manifestCwd: string;
  readonly manifestSelection: HarnessSelection | undefined;
  readonly env: NodeJS.ProcessEnv;
  /**
   * The credential-custody launcher this operation must be parented by, and
   * the profile flags the adapter already resolved for it. Absent means no
   * BYOK profile was pinned, which is the declared built-in-provider entry —
   * not a fallback, and never a place to invent a launcher.
   */
  readonly launcher?: {
    readonly command: string;
    readonly args: readonly string[];
    readonly profileArgs: readonly string[];
  };
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly mcpToolsetTools?: McpToolsetToolObservation;
  /** The start's cancellation; see {@link untilStartAborted}. */
  readonly signal?: AbortSignal;
  /**
   * The task's `auto` gate. The prepared session has no native file tools, so
   * a file-scoped task needs only the gate: its scope floor asks for every
   * counted tool call. The grant never enters the prepared launch.
   */
  readonly toolAuthorization?: ToolAuthorizationGate;
  readonly spawnFn?: SpawnFn;
}

/**
 * The shipped prepared launch entry.
 *
 * Used only for an explicitly unconfigured dev launch. Configured authorities
 * supply their measured SDK entry through the runtime launch description.
 */
export function preparedPiLaunchBin(): string {
  return resolveSdkReservedHelperBin('pi-prepared').args[0]!;
}

/**
 * Keep the SDK-owned memory helper outside the Host MCP projection. Its
 * descriptor lives on the prepared-memory branch; it cannot acquire a
 * synthetic Host toolset identity by entering the pool map.
 */
function splitPreparedSdkServers(
  servers: Readonly<Record<string, McpServerConfig>> | undefined,
  mode: RuntimePreparedLaunchV1['agentMemory'],
  terminalProjection: RuntimePreparedLaunchV1['terminalProjection'],
): {
  readonly hostServers: Readonly<Record<string, McpStdioServerConfig>>;
  readonly memoryCall: McpStdioServerConfig | null;
  readonly resultCall: McpStdioServerConfig | null;
} {
  const rawMemoryCall = servers?.[AGENT_MEMORY_MCP_SERVER_NAME] ?? null;
  if (rawMemoryCall !== null && isMcpHttpServerConfig(rawMemoryCall)) {
    throw authorityFailure('prepared pi operation requires a stdio Agent memory helper');
  }
  const memoryCall = rawMemoryCall;
  if (mode === 'none') {
    if (memoryCall !== null) throw authorityFailure('prepared pi operation received an Agent memory helper without a sealed memory selection');
  } else if (memoryCall === null) {
    throw authorityFailure('prepared pi operation received no task-bound Agent memory helper for its sealed memory selection');
  }
  const rawResultCall = servers?.[AGENT_RESULT_MCP_SERVER_NAME] ?? null;
  if (rawResultCall !== null && isMcpHttpServerConfig(rawResultCall)) {
    throw authorityFailure('prepared pi operation requires a stdio result helper');
  }
  const resultCall = rawResultCall;
  if (terminalProjection?.mode === 'result-document' ? resultCall === null : resultCall !== null) {
    throw authorityFailure('prepared pi result helper does not agree with its frozen result selection');
  }
  const hostServers: Record<string, McpStdioServerConfig> = {};
  for (const [name, server] of Object.entries(servers ?? {})) {
    if (name === AGENT_MEMORY_MCP_SERVER_NAME || name === AGENT_RESULT_MCP_SERVER_NAME) continue;
    if (isMcpHttpServerConfig(server)) throw authorityFailure('prepared pi operation requires stdio MCP servers');
    hostServers[name] = server;
  }
  return Object.freeze({ hostServers: Object.freeze(hostServers), memoryCall, resultCall });
}

/**
 * Read the retained artifact this operation was counted for.
 *
 * The record's own identity is re-checked against the file: an artifact is
 * addressed by path here, and a path is not an identity. Nothing else about the
 * file is interpreted — the envelope crosses to the native session verbatim,
 * because the native compiler is the only authority on what those bytes mean.
 */
async function readPreparedArtifact(preparation: RuntimePreparedLaunchV1): Promise<unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(preparation.artifactPath, 'utf8'));
  } catch (cause) {
    throw authorityFailure('prepared pi operation could not read its counted artifact', cause);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw authorityFailure('prepared pi operation read an artifact that is not an object');
  }
  const artifact = parsed as Record<string, unknown>;
  if (artifact.format !== INPUT_PREPARATION_ARTIFACT_FORMAT || artifact.version !== INPUT_PREPARATION_VERSION) {
    throw authorityFailure('prepared pi operation read an artifact of an unrecognized format');
  }
  if (artifact.recordId !== preparation.reference.recordId) {
    throw authorityFailure('prepared pi operation read an artifact belonging to a different preparation record');
  }
  if (artifact.envelopeDigest !== preparation.expected.envelopeDigest) {
    throw authorityFailure('prepared pi operation read an artifact whose envelope digest is not the recorded one');
  }
  if (artifact.toolManifestDigest !== preparation.expected.toolManifestDigest) {
    throw authorityFailure('prepared pi operation read an artifact whose tool manifest digest is not the recorded one');
  }
  if (artifact.envelope === undefined) {
    throw authorityFailure('prepared pi operation read an artifact that retains no native envelope');
  }
  return artifact.envelope;
}

/**
 * Launch one prepared Execution.
 *
 * 1. A prepared Execution never resumes (`sessionRef` and a prepared reference
 *    together are refused before any child exists).
 * 2. The counted mode and implementation identities are re-checked fail-closed
 *    against the manifest and launch resources.
 * 3. The task-scoped configuration is written, the in-process host is spawned,
 *    and the frozen envelope is sent as one `prompt_prepared` command.
 */
export async function startPreparedPiOperation(input: PreparedPiLaunchInput): Promise<DriverSession> {
  const { preparation } = input;
  if (input.manifest.sessionRef !== undefined) {
    throw authorityFailure(
      'a prepared pi operation never resumes a session; a sealed sessionRef and a prepared reference are refused'
      + ' together',
    );
  }
  if (input.manifest.agentMemory !== preparation.agentMemory) {
    throw authorityFailure('prepared pi operation received a manifest whose Agent memory selection differs from its sealed preparation');
  }
  const memoryServer = splitPreparedSdkServers(input.mcpServers, preparation.agentMemory, preparation.terminalProjection);

  // The launch resources and the pinned selection must agree about where this
  // operation's credential comes from. `resolvePiRuntimeLaunch` derives
  // `keys-profile` from the keys session directory and the adapter passes that
  // directory for exactly the selections it resolved launcher flags for.
  const credentialSource = input.runtimeLaunch.credentialSource;
  if ((credentialSource === 'keys-profile') !== (input.launcher !== undefined)) {
    throw authorityFailure(
      credentialSource === 'keys-profile'
        ? 'prepared pi BYOK operation requires a configured credential-custody launcher'
        : 'prepared pi operation resolved a credential-custody launcher for a launch that is not keys-profile',
    );
  }

  const envelope = await readPreparedArtifact(preparation);

  let configDir: string | undefined;
  let configPath: string;
  let configDigest: string;
  let scratch = input.scratch;
  try {
    const gate = input.toolAuthorization === undefined ? undefined : await startToolAuthorizationIpc(input.toolAuthorization);
    if (gate !== undefined) scratch = Object.freeze({ ...scratch, release: async () => {
      await gate.close();
      await input.scratch.release();
    } });
    configDir = input.scratch.sdkDir;
    configPath = path.join(configDir, 'prepared-launch.json');
    const serialized = serializePiHostConfig({
      format: 'byok.pi.prepared-launch',
      version: 8,
      // The host's single branch switch, carried inside the digest-bound config.
      credentialSource,
      cwd: input.manifestCwd,
      expected: { model: preparation.expected.model },
      toolBindingDigest: preparation.toolBindingDigest,
      observationDigest: preparation.observationDigest,
      toolsetDefinitionRevisions: preparation.toolsetDefinitionRevisions,
      agentMemory: preparation.agentMemory,
      memory: preparation.memory,
      memoryCall: memoryServer.memoryCall,
      terminalProjection: preparation.terminalProjection ?? null,
      resultCall: memoryServer.resultCall,
      toolAuthorization: gate?.config ?? null,
      // The same task-scoped MCP shape the ordinary extension reads.
      mcp: {
        mcpEnv: input.mcpEnv,
        mcpServers: memoryServer.hostServers,
        observation: input.mcpToolsetTools ?? {},
        launchCwd: input.manifestCwd,
      },
    });
    configDigest = serialized.digest;
    await fs.writeFile(configPath, serialized.bytes, { mode: 0o600 });
  } catch (cause) {
    await scratch.release();
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'retryable',
      reason: 'pi prepared launch configuration could not be created',
    }, { cause });
  }

  let rpc: PiRpcClient;
  try {
    // Without a BYOK profile this is a direct spawn that reads the device's
    // own Pi auth store. With one, the keys launcher sits between this process
    // and the host: it is the only code that opens the device KeyStore.
    const launch = piLaunchCommand(input.runtimeLaunch, 'pi-prepared', configDigest, ['--config', configPath], input.launcher);
    rpc = new PiRpcClient({
      command: launch.command,
      args: launch.args,
      cwd: input.runtimeLaunch.cwd,
      env: input.runtimeLaunch.env,
      nativeAssetRoot: input.nativeAssetRoot,
      ...(input.spawnFn === undefined ? {} : { spawnFn: input.spawnFn }),
    });
  } catch (cause) {
    await disposePiStartup(undefined, scratch, cause);
    if (cause instanceof RuntimeExecutionFailure) throw cause;
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'retryable',
      reason: 'pi prepared runtime process could not be spawned',
    }, { cause });
  }

  let response: PiRpcMessage;
  try {
    // The same builder the preparation service measured against the runtime's
    // RPC frame cap (`daemon/input-preparation-service.ts`).
    response = await untilStartAborted(rpc.send(buildPreparedPromptCommand(envelope, preparation.expected, PREPARED_PROMPT_COMMAND_ID)), input.signal);
  } catch (cause) {
    const failure = startupExit(rpc);
    await disposePiStartup(rpc, scratch);
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: piTransportRetry(rpc, 0),
      reason: `pi prepared request transport failed: ${errorMessage(cause)}`, failure,
    }, { cause });
  }
  if (response.success === false) {
    await disposePiStartup(rpc, scratch);
    // The native code is reported verbatim. Every one of them is terminal for
    // this artifact — nothing here retries, and nothing here may re-send a
    // different input under the same accounting.
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'non-retryable',
      reason: `pi refused the prepared request (${typeof response.code === 'string' ? response.code : 'prepared_failed'})`
        + `: ${typeof response.error === 'string' ? response.error : 'no reason reported'}`,
    });
  }

  const data = response.data as { sessionId?: unknown; preparedDigest?: unknown } | undefined;
  if (typeof data?.sessionId !== 'string' || data.sessionId.length === 0) {
    await disposePiStartup(rpc, scratch);
    throw authorityFailure('pi admitted the prepared request without reporting an authoritative session id');
  }
  if (data.preparedDigest !== preparation.expected.envelopeDigest) {
    await disposePiStartup(rpc, scratch);
    throw authorityFailure('pi admitted a prepared request whose digest is not the one this operation counted');
  }
  const sessionRef = data.sessionId;

  let state: PiRpcMessage;
  try {
    state = await untilStartAborted(rpc.send({ type: 'get_state' }), input.signal);
  } catch (cause) {
    const failure = startupExit(rpc);
    await disposePiStartup(rpc, scratch);
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: piTransportRetry(rpc, 0),
      reason: `pi transport ended before confirming the prepared session id: ${errorMessage(cause)}`, failure,
    }, { cause });
  }
  const stateData = state.data as { sessionId?: unknown } | undefined;
  if (state.success === false || stateData?.sessionId !== sessionRef) {
    await disposePiStartup(rpc, scratch);
    throw authorityFailure('pi reported a different session id than the one that admitted the prepared request');
  }

  // The prepared host writes its own response and starts the run itself, so
  // every frame of this process belongs to the task.
  return new PiSession(sessionRef, rpc, input.manifestSelection, scratch, 0, preparation.expected.model.contextWindow, mcpEventIdentities(input.mcpToolsetTools, input.mcpServers));
}
