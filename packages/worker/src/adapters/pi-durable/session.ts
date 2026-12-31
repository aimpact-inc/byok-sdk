import { assertDurableShellOwner, disposeDurableShellGroups } from './process-groups.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AgentEvent } from '@byok-sdk/runtime';
import type { RuntimeOperationInstructionStartInput } from '@byok-sdk/runtime';
import type { DriverSession } from '../runtime-session.js';
import { piLaunchCommand, type PiRuntimeLaunchResources } from '../pi/runtime-launch.js';
import type { PiByokLauncherConfig } from '../pi/pi-adapter.js';
import { serializePiHostConfig } from '../pi/runtime-host-binding.js';
import { startToolAuthorizationIpc } from '../../tool-authorization-ipc.js';
import { PiRpcClient, type SpawnFn } from '../pi/rpc-client.js';
import { untilStartAborted } from '../pi/start-signal.js';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { AsyncQueue } from '../../util/async-queue.js';
import { admitReplica, resetReplica } from './replica.js';
import { DurableRecovery } from './recovery.js';
import { PI_MODEL_UNAVAILABLE_REASON } from '../pi/events.js';

export interface DurableStart {
  nativeAssetRoot?: string;
  input: RuntimeOperationInstructionStartInput;
  runtimeLaunch: PiRuntimeLaunchResources;
  replicaRoot: string;
  launcher: PiByokLauncherConfig;
  launcherArgs: readonly string[];
  spawnFn?: SpawnFn;
}
/**
 * Every start failure is typed. Reasons are fixed SDK text: a worker error can
 * carry runtime output. A worker that ended on its own before its start
 * receipt is `runtime_exited` (#869); any other start failure is `unknown`.
 */
const startFailure = (reason = 'durable runtime start failed', exited = false, cause?: unknown) =>
  new RuntimeExecutionFailure({ phase: 'start', retry: 'non-retryable', reason,
    failure: { class: exited ? 'runtime_exited' : 'unknown' } }, { cause });
export async function startDurablePi(options: DurableStart): Promise<DriverSession> {
  const { input, runtimeLaunch, launcher } = options;
  const context = input.durableContext;
  const manifest = input.manifest;
  if (!context || !manifest.agentRef || !manifest.lease || runtimeLaunch.credentialSource !== 'keys-profile' || runtimeLaunch.kind !== 'pi-durable'
    || manifest.cwd !== manifest.lease.canonicalHome || input.signal?.aborted) throw startFailure('durable requires current Agent lease and credential custody');
  const selection = manifest.selection;
  if (selection?.mode !== 'byok-profile') throw startFailure('durable requires an exact provider profile');
  const binding = { agentRef: { ...manifest.agentRef, tenantId: context.tenantId }, taskId: manifest.taskId, leaseId: manifest.lease.leaseId, canonicalHome: manifest.lease.canonicalHome };
  const configDir = input.scratch.sdkDir;
  const configPath = path.join(configDir, 'config.json');
  const { profileRef } = selection.providerProfile;
  let serialized: ReturnType<typeof serializePiHostConfig>;
  let file: Awaited<ReturnType<typeof admitReplica>>;
  // One gate serves every worker of this execution, so a respawn asks the same
  // task's approvals.
  let gate: Awaited<ReturnType<typeof startToolAuthorizationIpc>> | undefined;
  try {
    gate = input.toolAuthorization === undefined ? undefined : await startToolAuthorizationIpc(input.toolAuthorization);
    serialized = serializePiHostConfig({ format: 'byok.pi.durable-launch', version: 6,
      replica: binding, replicaRoot: options.replicaRoot,
      profileRef, model: selection.modelId ?? null, instruction: input.instruction,
      mcp: { mcpEnv: input.mcpEnv, mcpServers: input.mcpServers ?? {}, observation: input.mcpToolsetTools ?? {},
        launchCwd: binding.canonicalHome },
      toolAuthorization: gate?.config ?? null,
    });
    file = await admitReplica(options.replicaRoot, binding);
  } catch (error) {
    await gate?.close();
    if (error instanceof RuntimeExecutionFailure) throw error;
    throw startFailure(undefined, false, error);
  }
  const shellGroups = new Set<number>();
  let workerPid: number | undefined;
  const queue = new AsyncQueue<AgentEvent>();
  const recovery = new DurableRecovery(context.lifecycle);
  let rpc: PiRpcClient | undefined;
  let closing = false, completed = false;
  let failure: RuntimeExecutionFailure | undefined;
  let projectionDigest: string | undefined;
  const seenUsage = new Set<string>();
  let disposal: Promise<void> | undefined;
  let pump: Promise<void> | undefined;
  /** The latest spawned worker ended on its own before its start receipt. */
  let exitedBeforeReceipt = false;
  /** `signal` bounds only the task's own start; a recovery respawn runs under the lease. */
  const spawn = async (resume: boolean, signal?: AbortSignal) => {
    exitedBeforeReceipt = false;
    if (closing || !context.lifecycle.ownsLease()) throw new Error('durable lease ended before spawn');
    const launch = piLaunchCommand(runtimeLaunch, 'pi-durable', serialized.digest, ['--config', configPath],
      { command: launcher.command, args: launcher.args ?? [], profileArgs: options.launcherArgs });
    const child = new PiRpcClient({ command: launch.command, args: launch.args,
      cwd: runtimeLaunch.cwd, env: { ...runtimeLaunch.env }, spawnFn: options.spawnFn, nativeAssetRoot: options.nativeAssetRoot });
    rpc = child;
    let receipt: Awaited<ReturnType<PiRpcClient['send']>>;
    // Read before any disposal: the SDK's own kill also closes the client.
    try { receipt = await untilStartAborted(child.send({ type: 'start', resume, ...(resume ? { projectionDigest } : {}) }), signal); }
    catch (error) { exitedBeforeReceipt = child.processExited; throw error; }
    if (receipt.success !== true || typeof receipt.projectionDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(receipt.projectionDigest) || (resume && receipt.projectionDigest !== projectionDigest)) throw new Error('durable worker refused start or changed provider projection');
    if(typeof receipt.workerPid !== 'number'||!Number.isSafeInteger(receipt.workerPid)||receipt.workerPid<=1)throw new Error('durable worker identity missing');
    workerPid=receipt.workerPid;
    projectionDigest = receipt.projectionDigest;
    return child;
  };
  const close = async () => {
    if (disposal) return disposal;
    closing = true; recovery.stop();
    const attempt = (async () => {
      try {
        try { if (rpc) await rpc.dispose(); } finally { await disposeDurableShellGroups(shellGroups); }
        if (pump) await pump; // owned tree receipt before replica cleanup or lease release
        await resetReplica(file);
      } finally { await gate?.close(); } // a failed teardown never leaves the loopback gate listening
      await input.scratch.release();
      await runtimeLaunch.release(); queue.end();
    })();
    disposal = attempt.catch(error => { disposal = undefined; throw error; });
    return disposal;
  };
  // A typed start failure claims cleanup: everything after admission is disposed through close().
  try {
    await fs.chmod(configDir, 0o700);
    await fs.writeFile(configPath, serialized.bytes, { mode: 0o600 });
    const first = await spawn(false, input.signal);
    pump = (async () => {
      let child = first;
      /** A worker ended on its own, and its recovery is in progress or was refused. */
      let crashed = false;
      /** The run ended because the worker stopped during a model request, not because the model failed. */
      let interrupted = false;
      let modelUnavailable = false;
      /** An acknowledgement the worker's own exit rejected ends the run as that exit. */
      const ack = (message: Parameters<PiRpcClient['send']>[0]) => child.send(message).catch((error: unknown) => {
        crashed = child.processExited;
        throw error;
      });
      try {
        for (;;) {
          let fatal = false;
          for await (const frame of child.events) {
            if (closing) return;
            if(frame.type==='tool_process'){
              if(typeof frame.pid!=='number'||workerPid===undefined||closing||!context.lifecycle.ownsLease())throw new Error('durable shell ownership refused');
              assertDurableShellOwner(frame.pid,workerPid);shellGroups.add(frame.pid);
              if(closing||!context.lifecycle.ownsLease())throw new Error('durable shell lease ended');
              await ack({ type: 'shell_ack', pid: frame.pid });
            } else if(frame.type==='tool_process_closed'){
              if(typeof frame.pid!=='number'||!shellGroups.delete(frame.pid))throw new Error('invalid durable shell disposal receipt');
            } else if (frame.type === 'tool_intent') {
              if (typeof frame.toolCallId !== 'string') throw new Error('invalid durable tool intent');
              await recovery.beforeTool(frame.toolCallId);
              await ack({ type: 'tool_ack', toolCallId: frame.toolCallId });
            } else if (frame.type === 'tool_committed') {
              if (typeof frame.toolCallId !== 'string') throw new Error('invalid durable tool receipt');
              await recovery.committedTool(frame.toolCallId);
            } else if (frame.type === 'agent_event') {
              const event = frame.event as AgentEvent;
              if (!event || typeof event !== 'object' || !['progress','tool_use','tool_result','usage','error'].includes(event.type)) throw new Error('invalid durable event');
              if (event.type === 'usage') {
                if (typeof frame.usageId !== 'string') throw new Error('durable usage missing entry identity');
                if (seenUsage.has(frame.usageId)) continue;
                seenUsage.add(frame.usageId);
              }
              if (event.type === 'error') { fatal = true; break; }
              queue.push(event);
            } else if (frame.type === 'durable_complete') {
              // The terminal rule is the daemon's: a result-document outcome
              // was staged through submit_result, never carried by this frame.
              completed = true; recovery.stop(); queue.push({ type: 'turn_end' }); queue.end(); return;
            } else if (frame.type === 'durable_failed') {
              fatal = true;
              interrupted = frame.interrupted === true;
              modelUnavailable = frame.code === 'model_unavailable';
              break;
            }
            else throw new Error('unknown durable frame');
          }
          // Read before disposal: the SDK's own kill also closes the client.
          const exited = !fatal && child.processExited;
          try { await child.dispose(); } finally { await disposeDurableShellGroups(shellGroups); } // native lock may be reused only after confirmed tree death
          if (closing || completed) return;
          if (fatal) throw new Error('durable worker failed');
          crashed = exited;
          await recovery.crash();
          crashed = false;
          child = await spawn(true);
        }
      } catch (error) {
        if (!closing) {
          recovery.stop();
          failure = new RuntimeExecutionFailure({ phase: 'run', retry: 'non-retryable',
            reason: modelUnavailable ? PI_MODEL_UNAVAILABLE_REASON
              : interrupted ? 'durable runtime was interrupted during a model request' : 'durable runtime failed or recovery was refused',
            failure: { class: modelUnavailable ? 'model_unavailable'
              : interrupted || crashed || exitedBeforeReceipt ? 'runtime_exited' : 'unknown' } }, { cause: error });
          queue.push({ type: 'error', message: failure.message }); queue.end();
        }
      }
    })();
  } catch (error) {
    const exited = exitedBeforeReceipt;
    await close();
    throw startFailure(undefined, exited, error);
  }
  return { sessionRef: manifest.taskId, events: (async function*(){for await(const event of queue)yield event;if(failure)throw failure;})(),
    steer: async () => { throw new Error('durable steering is outside slice 1'); },
    followUp: async () => { throw new Error('durable continuation requires a new Host execution'); },
    interrupt: async () => { closing = true; recovery.stop(); rpc?.kill(); try { if(rpc)await rpc.dispose(); } finally { await disposeDurableShellGroups(shellGroups); } queue.end(); }, close,
  };
}
