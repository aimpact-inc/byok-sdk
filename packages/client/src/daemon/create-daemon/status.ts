import { toControlSkillRegistryStatus, type ControlStorageStatus, type ControlStatusResult, type ControlActiveTask } from '../control-protocol.js';
import { TASK_TRANSITIONS } from '@byok-sdk/protocol';
import type { AgentHomeExecutionStatus } from '../../agent-home.js';
import type { OutboundStatus } from '../outbound-settlement.js';
import type { DaemonStatus } from '../create-daemon.js';
import type { DaemonScope } from './scope.js';
import { presentRunWithoutAsking } from './support.js';

/** The daemon status and the control-socket status (#926). */

// -------------------------------------------------------------------------
// M4 Phase 2: control socket method registry (`control-server.ts` is
// daemon-agnostic; this is the glue that closes over THIS daemon
// instance's own state). Built once; every handler below reads `runner`/
// `connection`/`lifecycle`/`auth` fresh at CALL time via normal JS
// closure semantics, so it stays correct across this daemon's own
// start()/stop() cycles.
// -------------------------------------------------------------------------

export function buildStorageStatus(daemonScope: DaemonScope): ControlStorageStatus {
  const { retentionSweeper, storageConfig, storagePressure } = daemonScope;
  const snapshot = retentionSweeper.snapshot();
  return { ...snapshot, ...(storageConfig.budget === undefined ? {} : { budget: {
    budgetBytes: storageConfig.budget.maxStoreBytes, pressureState: storagePressure.state,
  } }) };
}

export function buildControlStatus(daemonScope: DaemonScope): ControlStatusResult {
  const {
    buildStorageStatus, observer, approvalRegistry, localAgentRelease, daemonState,
    operationalHealth, outboundStatus, toolsetRegistry, skillRegistry, agentHomeExecutionStatus,
  } = daemonScope;
  const storageStatus = buildStorageStatus();
  const activeTasks: ControlActiveTask[] = observer
    .tasks()
    .filter((task) => TASK_TRANSITIONS[task.state].length > 0) // non-terminal only — see the `status` method's own doc comment (control-protocol.ts)
    .map((task) => ({ taskId: task.taskId, state: task.state }));
  // computed once and reused for both `approvals` (the actual
  // entries, so `status`'s live section can render approvalIds without a
  // second control-socket round trip) and `approvalsPending` (the same
  // list's count) — same source `approvals.list` itself calls.
  const pendingApprovals = approvalRegistry.list();
  const clockSkew = daemonState.auth.clockSkew();
  const stuckStartups = daemonState.runner?.getStuckStartups() ?? [];
  return {
    localAgentRelease,
    pid: process.pid,
    uptimeMs: daemonState.startedAt !== undefined ? Date.now() - daemonState.startedAt : 0,
    paired: daemonState.auth.deviceId !== undefined,
    deviceId: daemonState.auth.deviceId,
    lifecycle: daemonState.lifecycle,
    activeTasks,
    environment: { ...daemonState.resolvedEnvironment },
    ...(daemonState.environmentResolvedAt === undefined ? {} : { environmentResolvedAt: daemonState.environmentResolvedAt }),
    runtimes: daemonState.runtimeObservations.map(observation => ({ ...observation })),
    // M4 Phase 4 (part B.3): queue watermarks come from TaskRunner's own
    // active-task map (distinct from `observer.tasks()` above, which is
    // derived from the envelope feed) — see `TaskRunner.getQueueWatermarks`'s
    // own doc comment for why this is a progress-batcher-backlog +
    // in-flight-approval-count proxy rather than the adapter's own event
    // queue depth.
    queueWatermarks: daemonState.runner?.getQueueWatermarks() ?? [],
    approvals: pendingApprovals,
    approvalsPending: pendingApprovals.length,
    // S3b (L-003): the storage section, present only when a policy is
    // configured AND a measurement has actually happened. An engine that has
    // never ticked reports nothing rather than a zeroed snapshot — "not
    // measured" and "measured, and empty" are different facts, and a status
    // surface that conflates them is how an operator concludes a full disk is
    // fine.
    storage: storageStatus,
    operationalHealth: operationalHealth.snapshot(),
    outbound: outboundStatus(),
    toolsets: toolsetRegistry.status(),
    skills: toControlSkillRegistryStatus(skillRegistry.status()),
    // WP0: same counts `Daemon.status()` reports, from the same reader.
    agentHomeExecution: agentHomeExecutionStatus(),
    ...(clockSkew === undefined ? {} : { clockSkew }),
    ...(stuckStartups.length === 0 ? {} : { stuckStartups }),
  };
}

/**
 * WP0: the one place both status surfaces read the per-home Attempt counts
 * from, so `Daemon.status()` and the authenticated control status can never
 * disagree. A daemon with no Agent home configured reports the limit and
 * zeroes rather than omitting the section — "capped, nothing active" is a
 * fact worth stating.
 */
export function agentHomeExecutionStatus(daemonScope: DaemonScope): AgentHomeExecutionStatus {
  const { agentHomeManager, agentHomeReaderLimit } = daemonScope;
  const summary = agentHomeManager?.executionLeaseManager.activeAttemptSummary();
  return {
    maxConcurrentReaderAttemptsPerAgentHome: agentHomeReaderLimit,
    activeHomes: summary?.homes ?? 0,
    activeAttempts: summary?.attempts ?? 0,
    activeReaderAttempts: summary?.readerAttempts ?? 0,
  };
}

export function outboundStatus(daemonScope: DaemonScope): OutboundStatus {
  const { outbound } = daemonScope;
  return { ...outbound, rejectedByReason: { ...outbound.rejectedByReason }, ...(outbound.lastRejection === undefined ? {} : { lastRejection: { ...outbound.lastRejection } }) };
}

export function status(daemonScope: DaemonScope): DaemonStatus {
  const {
    daemonState, buildStorageStatus, localAgentRelease, terminalCommits, config, operationalHealth,
    outboundStatus, toolsetRegistry, skillRegistry, agentHomeExecutionStatus, agentMemoryMcpAdmission, effectiveConfig,
  } = daemonScope;
  const stuckStartups = daemonState.runner?.getStuckStartups() ?? [];
  return {
    environment: { ...daemonState.resolvedEnvironment },
    ...(daemonState.environmentResolvedAt === undefined ? {} : { environmentResolvedAt: daemonState.environmentResolvedAt }),
    runtimes: daemonState.runtimeObservations.map(observation => ({ ...observation })),
    runWithoutAsking: presentRunWithoutAsking(config.runWithoutAsking),
    storage: buildStorageStatus(),
    localAgentRelease,
    paired: daemonState.auth.deviceId !== undefined,
    lifecycle: daemonState.lifecycle,
    deviceId: daemonState.auth.deviceId,
    activeTaskCount: daemonState.runner?.activeTaskCount ?? 0,
    pendingTerminalCommits: terminalCommits.pendingCount,
    branding: config.branding,
    operationalHealth: operationalHealth.snapshot(),
    outbound: outboundStatus(),
    toolsets: toolsetRegistry.status(),
    skills: skillRegistry.status(),
    egress: daemonState.agentEgress.status(),
    agentHomeExecution: agentHomeExecutionStatus(),
    agentMemoryMcp: agentMemoryMcpAdmission,
    ...(stuckStartups.length === 0 ? {} : { stuckStartups }),
    config: effectiveConfig,
  };
}
