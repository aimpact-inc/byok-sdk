import { inputPreparationCompilerOf } from '@byok-sdk/runtime/internal';
import { createInputPreparationService, type InputPreparationService, InputPreparationRequestError } from '../input-preparation-service.js';
import type { InputPreparationResult } from '../control-protocol.js';
import { ControlError } from '../control-protocol.js';
import type { LocalTaskJournal } from '../journal/journal.js';
import { SqliteLocalTaskJournal, JournalHandleCleanupError } from '../journal/sqlite-journal.js';
import { type AgentMemoryBackend, NATIVE_AGENT_MEMORY_BACKEND, helperAgentMemoryBackend } from '../agent-memory-backend.js';
import { isAgentMemorySecureFilesystemAvailable, probeAgentMemoryStrictDirectorySync } from '../agent-memory.js';
import { promises as fs, constants } from 'node:fs';
import { createAgentMemoryCommitStore, type AgentMemoryCommitStore } from '../agent-memory-commit.js';
import { openAgentMemoryFilesystemHelperWithBudget } from '../agent-memory-fs-helper-internal.js';
import { isAgentMemoryHelperTimeout, isAgentMemoryHelperCancellation, agentMemoryHelperExitOutcome, HELPER_PROBE_TIMEOUT_MS } from '../agent-memory-helper-probe.js';
import { backoffCeilingMs } from '../deterministic-jitter.js';
import type { DaemonMemoryBackendProofState } from '../daemon-lifecycle.js';
import type { DaemonScope } from './scope.js';

/** The daemon's lazily initialized local services: input preparation, the owned hosted journal and the Agent memory backend (#926). */

export function initializeInputPreparation(daemonScope: DaemonScope): Promise<void> {
  const { adapters, daemonState, config, inputPreparationLimits, storeDir, preparedToolSurface, overrides } = daemonScope;
  return daemonState.inputPreparationInitialization ??= (async () => {
    if (config.inputPreparation === undefined || inputPreparationLimits === undefined) return;
    const compilerFactory = overrides.inputPreparationCompiler ?? adapters.map(inputPreparationCompilerOf).find(factory => factory !== undefined);
    if (compilerFactory === undefined) {
      throw new ControlError(
        'runtime_identity_unavailable',
        'input preparation requires createDaemon, a PiAdapter, or DaemonOverrides.inputPreparationCompiler',
      );
    }
    const compiler = compilerFactory();
    daemonState.inputPreparationService = createInputPreparationService({
      storeDir, limits: inputPreparationLimits,
      authorityResolver: config.inputPreparation.authorityResolver,
      ...(config.inputPreparation.counter === undefined ? {} : { counter: config.inputPreparation.counter }),
      compiler, toolSurface: preparedToolSurface,
    });
  })();
}

/** Maps this service's typed refusals onto the wire. No refusal is ever widened into a result. */
export async function runInputPreparation(
  daemonScope: DaemonScope,
  call: (service: InputPreparationService) => Promise<InputPreparationResult['receipt']>,
): Promise<InputPreparationResult> {
  const { config, initializeInputPreparation, daemonState } = daemonScope;
  if (config.inputPreparation === undefined) {
    throw new ControlError(
      'input_preparation_unconfigured',
      'this daemon is not configured for input preparation (DaemonConfig.inputPreparation is absent)',
    );
  }
  await initializeInputPreparation();
  if (daemonState.inputPreparationLaneOff !== undefined) {
    throw new ControlError(daemonState.inputPreparationLaneOff.code, daemonState.inputPreparationLaneOff.message);
  }
  if (daemonState.inputPreparationService === undefined) throw new ControlError('runtime_identity_unavailable', 'input preparation initialization did not produce a service');
  if (daemonState.shuttingDown) {
    throw new ControlError('shutting_down', 'this daemon is shutting down and will not prepare new input');
  }
  try {
    return { receipt: await call(daemonState.inputPreparationService) };
  } catch (error) {
    if (error instanceof InputPreparationRequestError) throw new ControlError(error.code, error.message);
    throw error;
  }
}

/** Construct every daemon-owned hosted writer only after ownership exists. */
export function initializeOwnedHostedStorage(daemonScope: DaemonScope): LocalTaskJournal {
  const { daemonState, config, storeDir } = daemonScope;
  if (!daemonState.journal) {
    const tuning = config.storage?.journal;
    try {
      daemonState.ownedJournal = new SqliteLocalTaskJournal({
        storeDir,
        ...(tuning?.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: tuning.busyTimeoutMs }),
        ...(tuning?.maxRecordBytes === undefined ? {} : { maxRecordBytes: tuning.maxRecordBytes }),
      });
    } catch (err) {
      if (err instanceof JournalHandleCleanupError) daemonState.hostedStorageInitializationBarrierComplete = false;
      throw err;
    }
    daemonState.journal = daemonState.ownedJournal;
  }
  return daemonState.journal;
}

/**
 * The one memory backend whose writes are proven durable, or `undefined`. All
 * of: an Agent home, the secure memory filesystem on this platform, a backend
 * whose ledger write is a proven durable barrier, and — for the native backend
 * — runtime evidence that the Agent-home filesystem honors directory fsync (the
 * strict barrier would otherwise fail every write). Commit on success
 * needs it; without it the capability is not advertised.
 */
type MemoryProof = {
  status: 'proven' | 'unproven' | 'refused' | undefined;
  state?: DaemonMemoryBackendProofState | 'verifying';
  backend: AgentMemoryBackend | undefined;
  candidate?: AgentMemoryBackend;
  helper?: Readonly<{ bin: string; root: string }>;
  active?: AbortSignal;
};
const memoryProofs = new WeakMap<DaemonScope, MemoryProof>();

/** Read-only consumers never initiate a probe, including leftover-copy lease settlement. */
export function agentMemoryBackendProof(scope: DaemonScope): MemoryProof {
  let proof = memoryProofs.get(scope);
  if (proof === undefined) {
    proof = { status: undefined, backend: undefined };
    memoryProofs.set(scope, proof);
  }
  return proof;
}

/** Explicit proof state for `whenCapabilitiesSettled` (#2471); never conflates verifying with unsupported/refused. */
export function agentMemoryBackendProofState(scope: DaemonScope): DaemonMemoryBackendProofState | 'verifying' {
  const proof = memoryProofs.get(scope);
  if (proof?.state !== undefined) return proof.state;
  if (proof?.status !== undefined) return proof.status;
  return scope.config.agentHome === undefined ? 'not-configured' : 'verifying';
}

/** Validate configuration and prove native backends before the first hello; only helper volume proof is deferred. */
export async function initializeAgentMemoryBackend(scope: DaemonScope): Promise<void> {
  const proof: MemoryProof = { status: undefined, state: 'verifying', backend: undefined };
  memoryProofs.set(scope, proof);
  const { config, agentHomeManager, resolveAgentMemoryFilesystemHelperBin } = scope;
  if (config.agentHome === undefined || agentHomeManager === undefined) {
    proof.state = 'not-configured';
    return;
  }
  try {
    const helperBin = resolveAgentMemoryFilesystemHelperBin?.();
    if (!isAgentMemorySecureFilesystemAvailable(helperBin !== undefined)) {
      proof.state = 'unsupported';
      return;
    }
    let candidate = NATIVE_AGENT_MEMORY_BACKEND;
    if (helperBin !== undefined) {
      const root = await fs.realpath(agentHomeManager.layout.hostRootInput());
      candidate = helperAgentMemoryBackend(helperBin, root, config.agentMemoryHelperAssetRoot);
      await fs.access(helperBin, constants.X_OK);
      proof.helper = { bin: helperBin, root };
    }
    if (!candidate.strictLedgerBarrier) {
      proof.state = 'unsupported';
      return;
    }
    proof.candidate = candidate;
  } catch (error) {
    proof.status = 'refused';
    proof.state = 'refused';
    console.error(`[byok/client] agent memory backend refused: ${proofFailureKind(error)}`);
    return;
  }
  if (proof.helper === undefined) {
    const backend = proof.candidate;
    if (backend !== undefined && (backend.openFilesystem !== undefined || await probeAgentMemoryStrictDirectorySync(config.agentHome.hostStorageRoot))) proof.backend = backend;
    proof.status = proof.backend === undefined ? 'refused' : 'proven';
    proof.state = proof.status;
  }
}

function proofFailureKind(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.code)) return error.code;
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(kind) ? kind : 'Error';
}

/** The sole probe initiator: this run owns the initial background proof, retries and stop. */
export function recoverAgentMemoryBackend(scope: DaemonScope, signal: AbortSignal, changed: () => void): void {
  const proof = agentMemoryBackendProof(scope);
  if (scope.config.agentHome === undefined || signal.aborted || (proof.active !== undefined && !proof.active.aborted)) return;
  proof.active = signal;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    proof.backend = undefined;
    if (memoryProofs.get(scope) === proof) memoryProofs.delete(scope);
  };
  signal.addEventListener('abort', cancel, { once: true });
  if (proof.helper === undefined || proof.candidate === undefined) return;
  const schedule = () => {
    if (signal.aborted || proof.status !== 'unproven') return;
    timer = setTimeout(() => { void run(); }, Math.min(backoffCeilingMs(attempt++, 1_000), 30_000));
    timer.unref?.();
  };
  const run = async () => {
    if (signal.aborted || memoryProofs.get(scope) !== proof) return;
    let backend: AgentMemoryBackend | undefined;
    let status: 'proven' | 'unproven' | 'refused';
    let failure: string | undefined;
    try {
      backend = await probeAgentMemoryBackend(scope, proof, signal);
      status = backend === undefined ? 'refused' : 'proven';
    } catch (error) {
      if (signal.aborted) return;
      const exit = agentMemoryHelperExitOutcome(error);
      status = isAgentMemoryHelperTimeout(error) || isAgentMemoryHelperCancellation(error) || (exit?.code === null && exit.signal !== null) ? 'unproven' : 'refused';
      failure = exit === undefined ? (status === 'refused' ? proofFailureKind(error) : undefined)
        : exit.code === null ? `signal=${exit.signal}` : `exit_code=${exit.code}`;
    }
    if (signal.aborted) return;
    if (proof.status !== status && (status !== 'proven' || proof.status === 'unproven')) {
      const transition = status === 'proven' && proof.status === 'unproven' ? 'recovered' : status;
      console.error(`[byok/client] agent memory backend ${transition}${failure === undefined ? '' : `: ${failure}`}`);
    }
    proof.backend = backend;
    proof.status = status;
    proof.state = status;
    changed();
    schedule();
  };
  if (proof.status === undefined) void run();
  else schedule();
}

async function probeAgentMemoryBackend(daemonScope: DaemonScope, proof: MemoryProof, signal: AbortSignal): Promise<AgentMemoryBackend | undefined> {
  const { config } = daemonScope;
  signal.throwIfAborted();
  const backend = proof.candidate;
  if (backend === undefined) return undefined;
  if (proof.helper !== undefined) {
    const { bin: helperBin, root: canonicalHome } = proof.helper;
    const stat = await fs.stat(canonicalHome, { bigint: true });
    signal.throwIfAborted();
    // Explicit options cover the entire probe, including close and child reaping.
    const probe = await openAgentMemoryFilesystemHelperWithBudget({ helperBin, assetRoot: config.agentMemoryHelperAssetRoot, ancestorRoot: canonicalHome, canonicalHome, homeIdentity: { dev: stat.dev, ino: stat.ino } }, { timeout: HELPER_PROBE_TIMEOUT_MS, signal });
    await probe.close();
  }
  return backend;
}

/**
 * The commit store shares this daemon's proof. The lease hook can run before
 * startup, and only a home with a leftover copy gets that far. The journal
 * answers for the task; before a start opened it, a leftover copy fails its acquire.
 */
export function agentMemoryCommitStore(daemonScope: DaemonScope): AgentMemoryCommitStore {
  const { daemonState } = daemonScope;
  return createAgentMemoryCommitStore({
    backend: async () => agentMemoryBackendProof(daemonScope).backend,
    taskCompleted: async (taskId) => {
      const { journal, retentionIdentity } = daemonState;
      if (journal === undefined || retentionIdentity === undefined) throw new Error('the task journal is not open');
      return (await journal.readTask(taskId, retentionIdentity))?.localState === 'terminal:complete';
    },
  });
}
