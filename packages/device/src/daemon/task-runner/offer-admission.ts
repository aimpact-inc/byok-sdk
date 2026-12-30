// `TaskRunner` members for offer admission before any runtime work, and for sealed offers.
import path from 'node:path';
import { type Envelope, type TaskDeclineCode, requiredReceiverCapabilities } from '@byok-sdk/wire';
import { type SealedDeclineCode, offerSelectionViolation } from '@byok-sdk/wire/internal';
import { AgentHomeBusyError, AgentHomeResolutionError, type AgentHomeExecutionLeaseManager, type AgentHomeLayout, type AgentRef } from '../../agent-home.js';
import { isReaderRunName, type AgentHomeAccessMode } from '../../agent-home-readers.js';
import { outboundErrorMessage } from '../outbound-error.js';
import { SkillRegistry, type ResolvedSkillSnapshot } from '../skill-registry.js';
import { waitHomeChange, type TaskRunnerContext } from './context.js';
import type { AcceptedOfferPayload, TaskRunnerOfferCliSkill, TaskRunnerOfferOptions } from './deps.js';
import type { DeviceOpenFault } from '@byok-sdk/kernel';
import { createDeviceOffer } from './host.js';
import { resolveMcpServers } from './mcp-contexts.js';
import { OfferAdmissionTiming } from './offer-admission-timing.js';
import { hostDeclineSender, offeredPreparation, type OfferPhaseContext } from './support.js';

/**
 * Suppress redelivered offers for owned tasks and recently finished tasks.
 */
export function offerAlreadyHandled(ctx: TaskRunnerContext, taskId: string): boolean {
  return ctx.tasks.has(taskId) || ctx.startupOwnership.has(taskId)
    || ctx.inFlightOffers.has(taskId) || ctx.host.offerSettled(taskId);
}

export function offerHasOwner(ctx: TaskRunnerContext, taskId: string): boolean {
  return offerAlreadyHandled(ctx, taskId) || ctx.sealedOpening.has(taskId)
    || ctx.host.current(taskId) !== undefined;
}

export async function reserveOfferHome(
  ctx: TaskRunnerContext,
  phase: OfferPhaseContext,
  agentRef: AgentRef,
  readerAttempt: boolean,
  sessionRef: string | undefined,
  homeAccess: AgentHomeAccessMode,
): Promise<true | undefined> {
  const { taskId, decline, admissionWithdrawn, admissionSignal, reserveHome } = phase;
  if (readerAttempt && sessionRef === undefined && !isReaderRunName(taskId)) {
    decline({ reason: 'a memory-reader Attempt needs a taskId that is one plain path segment ([A-Za-z0-9._-], at most 128 characters)', retryable: false });
    return undefined;
  }
  const limit = readerAttempt ? ctx.maxConcurrentReaderAttemptsPerAgentHome : 1;
  let canonicalHome: string;
  try {
    // Keep typed locals visible to the architecture flow proof `flow.sdk.offer-home-admission`.
    const layout: AgentHomeLayout = ctx.deps.agentHome!.layout;
    canonicalHome = await layout.canonicalHomePath(agentRef);
  } catch (error) {
    decline({
      reason: `Agent home admission failed: ${outboundErrorMessage(error)}`,
      retryable: !(error instanceof AgentHomeResolutionError),
      ...(error instanceof AgentHomeBusyError
        ? { code: readerAttempt ? 'agent_home_reader_busy' : 'agent_home_writer_busy' }
        : {}),
    });
    return undefined;
  }
  if (admissionWithdrawn()) return undefined;
  const reservationKey = `${homeAccess}\0${canonicalHome}`;
  const leases: AgentHomeExecutionLeaseManager = ctx.deps.agentHome!.executionLeaseManager;
  const countHome = (): number => {
    let unleased = 0;
    for (const holder of ctx.homeHolders.values()) {
      if (holder.reservationKey === reservationKey && !holder.leaseAcquired) unleased += 1;
    }
    return leases.activeAttemptCount(canonicalHome, homeAccess) + unleased;
  };
  // Single `expect_release` rule (T38): wait only while a holder of this home
  // or session has signaled `expectRelease === true` and its release would
  // admit this offer.
  const shouldWait = (): boolean => {
    if (ctx.stoppingOffers) return false;
    const active = countHome();
    let releasingForHome = 0;
    let releasingForSession = false;
    for (const holder of ctx.homeHolders.values()) {
      if (holder.expectRelease !== true) continue;
      if (holder.reservationKey === reservationKey) releasingForHome += 1;
      if (sessionRef !== undefined && holder.canonicalHome === canonicalHome && holder.sessionRef === sessionRef) {
        releasingForSession = true;
      }
    }
    if (active >= limit) return releasingForHome > 0 && active - releasingForHome < limit;
    return releasingForSession;
  };
  if (shouldWait()) {
    await phase.admission.time('agentHomeWaitMs', async () => {
      while (shouldWait() && !admissionSignal.aborted) {
        await waitHomeChange(ctx, admissionSignal);
      }
    });
    if (admissionWithdrawn()) return undefined;
  }
  const active = countHome();
  if (active >= limit) {
    decline({
      reason: `agent home busy: ${active} active ${readerAttempt ? 'reader ' : ''}attempt(s)`,
      retryable: true,
      code: readerAttempt ? 'agent_home_reader_busy' : 'agent_home_writer_busy',
    });
    return undefined;
  }
  reserveHome(reservationKey, canonicalHome, homeAccess);
  return true;
}

export function admitOfferLimits(
  ctx: TaskRunnerContext, phase: OfferPhaseContext, payload: AcceptedOfferPayload, agentRef: AgentRef,
) {
  const { taskId, decline } = phase;
  const guarded = ctx.deps.admissionGuard?.({ taskId, payload });
  if (guarded !== undefined && !guarded.admit) {
    decline({ reason: guarded.reason, retryable: guarded.retryable });
    return undefined;
  }

  if (ctx.stoppingOffers) {
    decline({ reason: 'daemon is shutting down', retryable: true });
    return undefined;
  }

  const deviceTasks = new Set([...ctx.tasks.keys(), ...ctx.deviceTaskReservations]).size;
  if (deviceTasks >= ctx.maxConcurrentTasks) {
    decline({ reason: `device busy: ${deviceTasks} of ${ctx.maxConcurrentTasks} concurrent task(s) in use`, retryable: true });
    return undefined;
  }
  ctx.deviceTaskReservations.add(taskId);

  let localOptions;
  try {
    const consent = ctx.deps.runWithoutAsking;
    const runWithoutAsking = (typeof consent === 'function' ? consent() : consent) === true;
    const options = ctx.deps.resolveOfferOptions?.(Object.freeze({
      taskId, agentRef, ...(payload.homeAccess === undefined ? {} : { homeAccess: payload.homeAccess }),
    }));
    if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))) {
      throw new TypeError('invalid Host offer options');
    }
    const { resourceFolders, mcpToolRules, authorizeMcpToolCall, cliSkills, nativeArtifacts } = options ?? {};
    if (authorizeMcpToolCall !== undefined && typeof authorizeMcpToolCall !== 'function') {
      throw new TypeError('invalid MCP tool authorizer');
    }
    if (nativeArtifacts !== undefined && (typeof nativeArtifacts?.admit !== 'function' || typeof nativeArtifacts.published !== 'function')) {
      throw new TypeError('invalid native artifact Host');
    }
    const ordinaryReader = payload.homeAccess === 'memory-reader' && offeredPreparation(payload) === undefined;
    if (resourceFolders !== undefined && (!Array.isArray(resourceFolders) || resourceFolders.length > 32)) {
      throw new TypeError('invalid resource folders');
    }
    const folders: NonNullable<TaskRunnerOfferOptions['resourceFolders']> = Array.from(resourceFolders ?? [], folder => {
      if (!folder || typeof folder !== 'object' || Array.isArray(folder)) throw new TypeError('invalid resource folder');
      const { path: folderPath, access } = folder;
      if (typeof folderPath !== 'string' || !path.isAbsolute(folderPath) || (access !== 'read' && access !== 'write')) {
        throw new TypeError('invalid resource folder');
      }
      return Object.freeze({ path: folderPath, access });
    });
    if (cliSkills !== undefined && (!Array.isArray(cliSkills) || cliSkills.length > 16)) {
      throw new TypeError('invalid CLI skill bindings');
    }
    const localCliSkills: TaskRunnerOfferCliSkill[] = [];
    for (const binding of cliSkills ?? []) {
      if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
        throw new TypeError('invalid CLI skill binding');
      }
      const { binDir, skillId, skillDir } = binding;
      if (typeof binDir !== 'string' || !path.isAbsolute(binDir) || binDir.includes(path.delimiter)
        || typeof skillId !== 'string' || skillId.length === 0
        || typeof skillDir !== 'string' || !path.isAbsolute(skillDir)) {
        throw new TypeError('invalid CLI skill binding');
      }
      if (ordinaryReader) localCliSkills.push(Object.freeze({ binDir, skillId, skillDir }));
    }
    localOptions = Object.freeze({
      resourceFolders: Object.freeze(folders), mcpToolRules, authorizeMcpToolCall, cliSkills: Object.freeze(localCliSkills), nativeArtifacts, ordinaryReader, runWithoutAsking,
    });
  } catch {
    decline({ reason: 'Host offer options are invalid or unavailable', retryable: false, code: 'invalid_request' });
    return undefined;
  }
  const offerSkills = new Map<string, ResolvedSkillSnapshot>();
  for (const entry of localOptions.cliSkills) {
    try {
      const resolved = new SkillRegistry({ [entry.skillId]: { path: entry.skillDir } }).snapshot().skills.get(entry.skillId);
      if (resolved?.sourceKind !== 'directory') throw new TypeError('CLI skill must be a directory');
      offerSkills.set(resolved.id, resolved);
    } catch {
      decline({ reason: 'Host offer CLI skill is invalid or unavailable', retryable: false, code: 'invalid_request' });
      return undefined;
    }
  }
  const requiredSkills = payload.requiredSkills;
  const localSkills = offerSkills.size === 0 ? requiredSkills : [...new Set([...(requiredSkills ?? []), ...offerSkills.keys()])];
  let resolvedSkills: ResolvedSkillSnapshot[] | undefined;
  if (localSkills !== undefined) {
    const snapshot = requiredSkills === undefined ? undefined : ctx.deps.getSkillSnapshot?.();
    resolvedSkills = [];
    for (const id of localSkills) {
      const skill = offerSkills.get(id) ?? snapshot?.skills.get(id);
      if (skill === undefined) {
        decline({ reason: `required skill ${JSON.stringify(id)} is not configured on this daemon`, retryable: false });
        return undefined;
      }
      resolvedSkills.push(skill);
    }
  }
  const requiredToolsets = payload.requiredToolsets;
  const readerDefaults = ctx.deps.readerToolsetDefaults;
  const defaults = localOptions.ordinaryReader ? readerDefaults : undefined;
  const localToolsets = defaults?.length ? [...new Set([...(requiredToolsets ?? []), ...defaults])] : requiredToolsets;
  const snapshot = localToolsets === undefined ? undefined : ctx.deps.getMcpToolsetSnapshot?.();
  const resolvedMcp = localToolsets === undefined ? undefined : resolveMcpServers(localToolsets, snapshot);
  if (resolvedMcp && !resolvedMcp.ok) {
    decline({ reason: resolvedMcp.reason, retryable: true });
    return undefined;
  }
  if (resolvedMcp?.connections.size && (payload.nativeSessions !== undefined || offeredPreparation(payload) !== undefined)) {
    decline({ reason: 'Host MCP connections require an ordinary task gateway', retryable: false, code: 'unsupported_input' });
    return undefined;
  }
  return { requiredToolsets, resolvedMcp, requiredSkills, resolvedSkills, localOptions };
}

export async function declineOfferMissingCapabilities(ctx: TaskRunnerContext, envelope: Extract<Envelope, { type: 'task.offer' }>, admission: OfferAdmissionTiming): Promise<boolean> {
  const taskId = envelope.task_id;
  const advertised = ctx.deps.advertisedCapabilities();
  const selectionViolated = offerSelectionViolation(envelope.payload) !== undefined;
  const missing = requiredReceiverCapabilities('task.offer', envelope.payload)
    .filter((flag) => !advertised.includes(flag) && !(selectionViolated && flag === 'native-sessions'));
  if (missing.length === 0) return false;
  if (offerAlreadyHandled(ctx, taskId) || ctx.sealedOpening.has(taskId)) return true;
  const { agentRef, sealing } = envelope.payload;
  console.error(`[byok/client] task.offer for task ${taskId} declined: this daemon does not advertise ${missing.join(', ')}`);
  const nativeSessionsMissing = missing.includes('native-sessions');
  if (sealing?.categories.includes('task-output') === true) {
    await declineSealedOffer(ctx, taskId, admission, agentRef, nativeSessionsMissing ? 'native_sessions_unsupported' : 'sealed_key_unavailable');
    return true;
  }
  await declineStrict(ctx, taskId, admission, agentRef, nativeSessionsMissing
    ? { reason: 'native_sessions_unsupported', code: 'native_sessions_unsupported' }
    : { reason: `this daemon does not advertise ${missing.join(', ')}`, code: 'offer_capability_missing' }, false);
  return true;
}

/** Declines a sealed offer whose time limit passed while it waited on the device, unless the runner already has the task. */
export async function declineExpiredSealedOffer(ctx: TaskRunnerContext, { task_id: taskId, payload }: Extract<Envelope, { type: 'task.offer' }>): Promise<void> {
  if (offerAlreadyHandled(ctx, taskId) || ctx.sealedOpening.has(taskId)) return;
  await declineSealedOffer(ctx, taskId, new OfferAdmissionTiming(), payload.agentRef, 'sealed_key_unavailable');
}

const SEALED_OPEN_FAULTS: Readonly<Partial<Record<SealedDeclineCode, DeviceOpenFault>>> = {
  sealed_key_unavailable: 'key_unavailable',
  sealed_open_failed: 'open_failed',
  sealed_content_mac_mismatch: 'content_mismatch',
  sealing_policy_mismatch: 'policy_mismatch',
};

export async function declineStrict(
  ctx: TaskRunnerContext,
  taskId: string,
  admission: OfferAdmissionTiming,
  agentRef: AgentRef | undefined,
  { reason, code }: { readonly reason: string; readonly code: TaskDeclineCode },
  sealed: boolean,
): Promise<void> {
  const host = ctx.host;
  host.beginOffer(taskId, { stage: 'receive', strict: true, sendDecline: hostDeclineSender(ctx, taskId, admission) });
  host.setAgentRef(taskId, agentRef);
  try {
    const offer = createDeviceOffer(taskId, {
      agent: agentRef?.agentId ?? 'agent',
      sealsInput: sealed,
      sealsOutput: sealed,
    });
    await host.dispatch(taskId, { kind: 'offer', offer }, { strict: true });
    const fault = sealed ? SEALED_OPEN_FAULTS[code as SealedDeclineCode] : undefined;
    if (fault !== undefined) {
      await host.dispatch(taskId, { kind: 'unopenable', fault }, { declineCode: code, strict: true });
    } else {
      await host.dispatch(taskId, { kind: 'fail', reason, retryable: false }, { declineCode: code, strict: true });
    }
  } finally {
    host.endOffer(taskId);
  }
}

export async function declineSealedOffer(ctx: TaskRunnerContext, taskId: string, admission: OfferAdmissionTiming, agentRef: AgentRef | undefined, code: SealedDeclineCode): Promise<void> {
  await declineStrict(ctx, taskId, admission, agentRef, { reason: code, code }, true);
}
