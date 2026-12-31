import { constants as fsConstants, promises as fs } from 'node:fs';
import path, { isAbsolute } from 'node:path';
import type { HarnessSelection } from '@byok-sdk/runtime';
import { serializeFileScopeGrant } from '../../file-scope-serialization.js';
import { mcpEventIdentities } from '@byok-sdk/runtime/internal';
import { RuntimeExecutionFailure, isRuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { startToolAuthorizationIpc } from '../../tool-authorization-ipc.js';
import type { RuntimeOperationStartInput } from '@byok-sdk/runtime';
import type { DriverSession } from '../runtime-session.js';
import type { PiSessionRetentionLease } from '../../util/pi-session-retention.js';
import { requireImageInput } from '../input-images.js';
import { parsePiResourcePaths, type PiAgentResources } from './agent-resources.js';
import { parsePiHostReadyEvent, warnPiHostDiagnostic } from './host-ready.js';
import type { PiByokLauncherConfig } from './pi-adapter.js';
import { authorityFailure, disposePiStartup, errorMessage, piImageFields, piPromptDisposition, startupExit } from './pi-config.js';
import { PiSession, resolveAuthoritativeSessionId } from './pi-session.js';
import { PiRpcClient, type PiRpcMessage, type SpawnFn } from './rpc-client.js';
import { serializePiHostConfig } from './runtime-host-binding.js';
import { piLaunchCommand, type PiRuntimeLaunchResources } from './runtime-launch.js';
import { startAborted } from './start-signal.js';

/** How long Pi may take to stop a memory run before its process tree is ended. */
const MEMORY_LANE_ABORT_TIMEOUT_MS = 10_000;

export interface PiRpcLaunchInput {
  readonly startInput: Extract<RuntimeOperationStartInput, { readonly kind: 'instruction' }>;
  /** The gate of `startInput` is the rule of a device that does not let agents work without asking. */
  readonly commandsRefused: boolean;
  readonly runtimeLaunch: PiRuntimeLaunchResources;
  readonly resources: PiAgentResources;
  readonly mcpEnv: Readonly<Record<string, string>>;
  readonly manifestSelection: HarnessSelection | undefined;
  readonly nativeModel: { provider: string; id: string } | undefined;
  readonly effort: string | undefined;
  readonly byokLauncher: PiByokLauncherConfig | undefined;
  readonly launcherArgs: string[] | undefined;
  readonly sessionDir: string | undefined;
  readonly getSessionLease: () => PiSessionRetentionLease | undefined;
  readonly acquireSessionLease: (sessionRef: string) => Promise<PiSessionRetentionLease | undefined>;
  readonly nativeAssetRoot: string | undefined;
  readonly spawnFn: SpawnFn | undefined;
}

export async function startPiRpcOperation(input: PiRpcLaunchInput): Promise<DriverSession> {
  const { startInput, runtimeLaunch, resources, mcpEnv, manifestSelection, nativeModel, effort, launcherArgs, sessionDir } = input;
  if (typeof startInput.instruction !== 'string') {
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'non-retryable',
      reason: 'prepared pi operation requires a resolved string instruction',
    });
  }
  const memoryLane = startInput.memoryLane !== undefined;
  if (memoryLane && (startInput.memoryLane!.mode !== 'memory' || startInput.manifest.sessionRef !== undefined
    || startInput.memoryLane!.home.path !== startInput.manifest.lease?.canonicalHome
    || Object.keys(startInput.mcpServers ?? {}).length > 0 || startInput.toolAuthorization !== undefined
    || (startInput.skills?.length ?? 0) > 0)) {
    throw authorityFailure('invalid Pi memory-only launch');
  }
  const skillPaths = parsePiResourcePaths((startInput.skills ?? []).map(skill => skill.dir), 'skillPaths');
  if (skillPaths.length > 0) {
    const canonicalSdkDir = await fs.realpath(startInput.scratch.sdkDir).catch((cause: unknown) => {
      throw authorityFailure('Pi execution scratch path is unavailable', cause);
    });
    for (const skillPath of skillPaths) {
      const relative = path.relative(canonicalSdkDir, skillPath);
      if (path.normalize(skillPath) !== skillPath || relative === '' || relative === '..'
        || relative.startsWith(`..${path.sep}`) || isAbsolute(relative)) {
        throw authorityFailure('Pi skill path must be inside execution scratch');
      }
      const canonical = await fs.realpath(skillPath).catch((cause: unknown) => {
        throw authorityFailure('Pi skill path is missing or unreadable', cause);
      });
      if (canonical !== skillPath) throw authorityFailure('Pi skill path must be canonical inside execution scratch');
      await fs.access(canonical, fsConstants.R_OK).catch((cause: unknown) => {
        throw authorityFailure('Pi skill path is missing or unreadable', cause);
      });
    }
  }
  const resumeSessionId = startInput.manifest.sessionRef;
  const heldSessionLease = input.getSessionLease();
  if (startInput.sessionLease !== undefined && (startInput.sessionLease !== heldSessionLease || heldSessionLease?.sessionRef !== resumeSessionId)) {
    throw authorityFailure("Pi start requires this operation's exact session retention lease");
  }
  if (heldSessionLease !== undefined) {
    if (startInput.sessionLease !== heldSessionLease) throw authorityFailure('Pi resume lease was not passed to start');
    heldSessionLease.assertHeld();
  } else if (resumeSessionId !== undefined) {
    // Standalone callers have no daemon handoff stage, but share its retention authority.
    await input.acquireSessionLease(resumeSessionId);
  }
  let mcpConfigDir: string | undefined;
  const runtimeEnv = { ...runtimeLaunch.env };
  const taskMcpServers = startInput.mcpServers ?? {};
  let hostConfigDigest: string;
  let hostConfigPath: string;
  let scratch = Object.freeze({ ...startInput.scratch, release: async () => {
    await startInput.scratch.release();
    // An admission caller owns its token through terminal persistence;
    // standalone/fresh starts own theirs through runtime disposal.
    if (startInput.sessionLease === undefined) await input.getSessionLease()?.release();
  } });
  try {
    // Excluded user context keeps only the Agent home's instruction
    // files, so the home must be the lease's sealed canonical home.
    let agentHome: string | null = null;
    if (resources.agentUserContext === 'excluded') {
      const lease = startInput.manifest.lease;
      const home = lease?.canonicalHome;
      if (!home || !lease.leaseId || !path.isAbsolute(home) || path.resolve(home) !== home) {
        throw authorityFailure('Pi Agent user-context exclusion requires a sealed canonical-home lease');
      }
      agentHome = home;
    }
    const gate = startInput.toolAuthorization === undefined ? undefined : await startToolAuthorizationIpc(startInput.toolAuthorization);
    // The daemon bound the resolved grant to this attempt's gate. A
    // scope that does not name the manifest's canonical home is a
    // different authority, not something to paper over: refuse before
    // writing a launch that would scope the wrong directory.
    if (gate?.fileScope !== undefined && gate.fileScope.home.path !== startInput.manifest.lease?.canonicalHome) {
      throw authorityFailure('Pi file scope home does not match the manifest lease');
    }
    // A memory reader's scope writes only its run root, which is the
    // manifest cwd; a writer's scope has no run root.
    if (gate?.fileScope !== undefined && (startInput.manifest.homeAccess === 'memory-reader'
      ? gate.fileScope.run?.lexicalPath !== startInput.manifest.cwd
      : gate.fileScope.run !== undefined)) {
      throw authorityFailure('Pi file scope run root does not match the manifest attempt');
    }
    const retainedScratch = scratch;
    if (gate !== undefined) scratch = Object.freeze({ ...scratch, release: async () => {
      await gate.close();
      await retainedScratch.release();
    } });
    // The scratch's sdk directory is created 0700. Launch files in it are
    // created 0600 ('wx': a new file, so the mode applies at creation)
    // and removed on every start failure and on close. The host config holds
    // `mcpEnv`, which already has no provider credential names
    // (`projectPiMcpEnvironment`).
    mcpConfigDir = startInput.scratch.sdkDir;
    hostConfigPath = path.join(mcpConfigDir, 'rpc-launch.json');
    // The daemon's observation travels WITH the servers: the extension
    // registers exactly the tools named here and discovers nothing of
    // its own, so the tools the model is shown are the tools this task
    // was admitted with.
    //
    // What is written is the START observation, already compared
    // with the one this operation was admitted with.
    const serialized = serializePiHostConfig({
      format: 'byok.pi.rpc-launch', version: 14,
      disableNativeWriteTools: startInput.disableNativeWriteTools === true,
      commandsRefused: input.commandsRefused,
      // Digest-bound, as in the prepared lane: under `keys-profile`
      // the host takes the provider key over the launcher's private
      // IPC channel and refuses to start without it.
      credentialSource: runtimeLaunch.credentialSource,
      cwd: runtimeLaunch.sessionCwd,
      agentUserContext: memoryLane ? 'excluded' : resources.agentUserContext,
      agentHome: memoryLane ? startInput.manifest.lease!.canonicalHome : agentHome,
      skillPaths,
      agentExtensionPaths: memoryLane ? [] : resources.extensionPaths,
      toolAuthorization: gate?.config ?? null,
      fileScope: memoryLane ? serializeFileScopeGrant(startInput.memoryLane!)
        : gate?.fileScope === undefined ? null : serializeFileScopeGrant(gate.fileScope),
      mcp: {
        mcpEnv: memoryLane ? {} : mcpEnv,
        mcpServers: taskMcpServers,
        observation: startInput.mcpToolsetTools ?? {},
        // The servers start in the session cwd, as in OAR.
        launchCwd: runtimeLaunch.sessionCwd,
      },
    });
    hostConfigDigest = serialized.digest;
    await fs.writeFile(hostConfigPath, serialized.bytes, { mode: 0o600, flag: 'wx' });
  } catch (cause) {
    await scratch.release();
    // A typed authority refusal (for example a file-scope grant that
    // does not name the manifest's home) must stay non-retryable.
    if (isRuntimeExecutionFailure(cause)) throw cause;
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'retryable',
      reason: 'pi task-scoped MCP configuration could not be created',
    }, { cause });
  }
  const piArgs = ['--config', hostConfigPath, '--mode', 'rpc',
    ...(nativeModel === undefined ? [] : ['--provider', nativeModel.provider, '--model', nativeModel.id, '--exact-model', 'true']),
    ...(effort === undefined ? [] : ['--thinking', effort]),
    ...(resumeSessionId === undefined ? [] : ['--session', resumeSessionId])];
  const launch = piLaunchCommand(runtimeLaunch, 'pi-rpc', hostConfigDigest, piArgs,
    launcherArgs === undefined ? undefined : {
      command: input.byokLauncher!.command,
      args: input.byokLauncher!.args ?? [],
      profileArgs: launcherArgs,
    });
  let rpc: PiRpcClient;
  let readyCount = 0;
  let readySessionId: string | undefined;
  let readiness: Promise<void> = Promise.resolve();
  // Whether Pi stopped the run itself. Never rejects: `rpc.dispose()` awaits it
  // before it ends the process tree, so a failure here would keep the process.
  let abortReceipt: Promise<boolean> | undefined;
  const requestMemoryLaneAbort = (): Promise<boolean> => abortReceipt ??= (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        rpc.send({ type: 'abort' }).then(response => response.success !== false, () => false),
        new Promise<boolean>(resolve => { timer = setTimeout(resolve, MEMORY_LANE_ABORT_TIMEOUT_MS, false); }),
      ]);
    } finally { clearTimeout(timer); }
  })();
  const abortMemoryLane = async (): Promise<void> => {
    if (!rpc.processExited && !await requestMemoryLaneAbort()) await rpc.dispose();
  };
  try {
    rpc = new PiRpcClient({
      command: launch.command,
      args: launch.args,
      cwd: runtimeLaunch.cwd,
      env: runtimeEnv,
      nativeAssetRoot: input.nativeAssetRoot, spawnFn: input.spawnFn,
      ...(memoryLane ? { beforeDispose: async () => { await requestMemoryLaneAbort(); } } : {}),
      onFrame: frame => {
        if (frame.type === 'byok_host_diagnostic') { warnPiHostDiagnostic(frame); return; }
        if (!memoryLane || frame.type !== 'byok_host_ready') return;
        // Only memory-lane admission consumes the pre-prompt receipt.
        readiness = readiness.then(async () => {
          const event = parsePiHostReadyEvent(frame);
          readyCount++;
          readySessionId = event.sessionId;
        });
        void readiness.catch(() => undefined);
      },
    });
  } catch (cause) {
    await disposePiStartup(undefined, scratch, cause);
    if (cause instanceof RuntimeExecutionFailure) throw cause;
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'retryable',
      reason: 'pi runtime process could not be spawned',
    }, { cause });
  }

  // The host owns its writer lease before serving get_state. The parent
  // retains admission too, before allowing the first prompt.
  let sessionRef: string;
  let imagesSupported: boolean;
  try {
    ({ sessionRef, images: imagesSupported } = await resolveAuthoritativeSessionId(rpc, startInput.signal, effort));
    requireImageInput(startInput.images, imagesSupported);
    await readiness;
    if (memoryLane && (readyCount !== 1 || readySessionId !== sessionRef)) throw authorityFailure('memory_lane_tool_set_mismatch');
    if (resumeSessionId !== undefined && sessionRef !== resumeSessionId) {
      throw authorityFailure('pi resumed a different authoritative session than requested');
    }
    if (!memoryLane && sessionDir !== undefined && input.getSessionLease() === undefined) await input.acquireSessionLease(sessionRef);
  } catch (cause) {
    await disposePiStartup(rpc, scratch, cause);
    throw cause;
  }
  let response: PiRpcMessage;
  let promptFrames = 0;
  try {
    startInput.signal?.throwIfAborted();
    let onAbort: (() => void) | undefined;
    try {
      const interrupted = new Promise<never>((_resolve, reject) => {
        if (startInput.signal === undefined) return;
        onAbort = memoryLane ? () => { void abortMemoryLane().then(
          () => reject(authorityFailure('Pi memory startup aborted')),
          reject,
        ); } : () => reject(startAborted());
        startInput.signal.addEventListener('abort', onAbort, { once: true });
        if (startInput.signal.aborted) onAbort();
      });
      const imageFields = await piImageFields(startInput.images);
      startInput.signal?.throwIfAborted();
      // `followUp`: a run an extension started is not a refusal; the
      // input joins that run, and its settlement ends this turn.
      response = await Promise.race([rpc.send({ type: 'prompt', message: startInput.instruction, streamingBehavior: 'followUp', ...imageFields },
        count => { promptFrames = count; }), interrupted]);
      if (memoryLane && startInput.signal?.aborted) {
        await abortMemoryLane();
        throw authorityFailure('Pi memory startup aborted');
      }
    } finally { if (onAbort !== undefined) startInput.signal?.removeEventListener('abort', onAbort); }
  } catch (cause) {
    const failure = startupExit(rpc);
    await disposePiStartup(rpc, scratch);
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'retryable',
      reason: `pi initial prompt transport failed: ${errorMessage(cause)}`, failure,
    }, { cause });
  }
  if (response.success === false) {
    await disposePiStartup(rpc, scratch);
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'non-retryable',
      reason: typeof response.error === 'string' ? response.error : 'pi rejected the initial prompt',
    });
  }
  const disposition = piPromptDisposition(response);
  if (disposition === undefined) {
    await disposePiStartup(rpc, scratch);
    throw new RuntimeExecutionFailure({
      phase: 'start', retry: 'non-retryable',
      reason: 'pi accepted the initial prompt without a started, queued or handled disposition',
    });
  }

  return new PiSession(sessionRef, rpc, manifestSelection, scratch, disposition === 'handled' ? 'handled' : promptFrames,
    undefined, mcpEventIdentities(startInput.mcpToolsetTools, startInput.mcpServers), memoryLane ? abortMemoryLane : undefined, effort, imagesSupported);
}
