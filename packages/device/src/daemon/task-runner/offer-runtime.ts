// `TaskRunner` members that select the runtime adapter and prepare its operation for an offer.
import path from 'node:path';
import { type ExecutionTarget } from '@byok-sdk/wire';
import { harnessSelectionNeedsModel, harnessSupportsTarget } from '@byok-sdk/wire/internal';
import { AccountRulesSyncError, syncAccountUserRules } from '../../accounts/account-rules.js';
import { RuntimeEnvironmentUnavailableError } from '@byok-sdk/platform';
import { startMcpLoopbackGateway, type McpLoopbackGatewayUpstream } from '../../mcp/loopback-gateway.js';
import { GRANTABLE_TOOL_NAME, type McpToolsetServerObservation } from '@byok-sdk/runtime';
import { bindMcpToolsetServerObservation } from '@byok-sdk/runtime/internal';
import type { McpServerToolCall } from '../../mcp-server/index.js';
import { accountEnvironment } from '@byok-sdk/runtime/internal';
import { detectedRuntimeCapabilities, observeAdmissionDetection } from '@byok-sdk/runtime/internal';
import { driverHostOf } from '../driver-adapter.js';
import {
  AGENT_USER_CONTEXT_WINDOWS_REMEDY,
  runtimeUnavailableForDetection,
  runtimeUnavailableRetryable,
} from '@byok-sdk/runtime/internal';
import { AGENT_MESSAGE_MCP_SERVER_NAME, AGENT_RESULT_MCP_SERVER_NAME } from '@byok-sdk/runtime/internal';
import type { ToolAuthorizationVerdict } from '@byok-sdk/runtime';
import { type McpServerConfig, type ProjectedSkill, freezeRuntimeAdapterDescriptor } from '@byok-sdk/runtime';
import type { RuntimeAdapter, RuntimeAdapterDescriptor } from '@byok-sdk/runtime/internal';
import { isMcpHttpServerConfig } from '@byok-sdk/runtime/internal';
import { awaitAdmission } from '../admission-wait.js';
import { MCP_TOOLSET_PROBE_ADMISSION_TIMEOUT_MS, McpAuthorityError, probeMcpServer } from '../mcp-tools-probe.js';
import { outboundErrorMessage } from '../outbound-error.js';
import type { ExecutionScratch } from '@byok-sdk/platform';
import { projectResolvedSkills } from '../skill-projection.js';
import { recordProbedToolsets } from '../toolset-registry.js';
import { requestApproval } from './approvals.js';
import type { TaskRunnerContext } from './context.js';
import { createHostMcpPermissions } from './host-mcp-permissions.js';
import {
  closeTaskMcpGateway,
  withAgentMemoryMcp,
  withAgentMessageMcp,
  withAgentResultMcp,
  withHostToolsetContext,
} from './mcp-contexts.js';
import {
  DEFAULT_RUNTIME_PREFERENCE,
  errorMessage,
  orderByPreference,
  requirementPhrases,
  runtimeTaskInput,
  taskTearingDown,
  unmetRequirements,
  type OfferPhaseContext,
  type OfferRuntimeInput,
  type PickResult,
  type RuntimeRequirements,
} from './support.js';

export async function prepareOfferRuntime(ctx: TaskRunnerContext, phase: OfferPhaseContext, input: OfferRuntimeInput) {
  const { taskId, decline, admissionWithdrawn } = phase;
  const {
    payload, agentRef, preparation, preparedMemorySelected, ordinaryMemoryMode, ordinaryMemoryMcp, messageRequirement, resultContract,
    readerAttempt, requiredToolsets, resolvedMcp, resolvedSkills, localOptions, blobAbort,
  } = input;
  const offered = runtimeTaskInput(payload);
  const { target } = payload;
  const requiresAgentMemoryMcp = preparation === undefined && ordinaryMemoryMcp;
  const mcpToolApprovals = resolvedMcp?.ok ? resolvedMcp.mcpToolApprovals : undefined;
  let pick: PickResult;
  try {
    pick = await pickAdapter(
      ctx,
      target,
      {
        mcpToolsets: resolvedMcp?.ok === true
          || (preparation === undefined && (messageRequirement !== undefined || resultContract !== undefined))
          || requiresAgentMemoryMcp || preparedMemorySelected,
        skills: resolvedSkills !== undefined,
        resume: offered.sessionRef !== undefined,
        preparedInput: preparation !== undefined,
      },
      descriptor => descriptor.onlyWithoutAsking === true && !localOptions.runWithoutAsking
        && !(payload.coordinator && descriptor.coordinator === 'tools-off'),
      descriptor => coordinatorRefusal(payload, descriptor),
      blobAbort.signal,
    );
  } catch (error) {
    if (!admissionWithdrawn()) decline({ reason: `runtime detection failed: ${outboundErrorMessage(error)}`, retryable: true });
    return undefined;
  }
  if (admissionWithdrawn()) return undefined;
  if (!pick.ok) {
    decline({
      reason: pick.reason,
      retryable: pick.retryable,
      code: pick.runtimeUnavailable === undefined ? pick.code : 'runtime_unavailable',
      ...(pick.runtimeUnavailable === undefined ? {} : { runtimeUnavailable: pick.runtimeUnavailable }),
    });
    return undefined;
  }
  const disableNativeWriteTools = payload.coordinator === true && pick.descriptor.coordinator === 'tools-off';
  const withoutAsking = localOptions.runWithoutAsking && !disableNativeWriteTools;
  const { resourceFolders } = localOptions;
  if (resourceFolders.length > 0 && (!readerAttempt || preparation !== undefined || pick.descriptor.readerResourceFolders !== true)) {
    decline({ reason: `runtime ${pick.descriptor.id} cannot run this offer with reader resource folders`,
      retryable: false, code: 'unsupported_input' });
    return undefined;
  }
  let hostMcpPermissions: ReturnType<typeof createHostMcpPermissions> | undefined;
  let authorizeActiveMcpCall: ((server: string, call: McpServerToolCall) => Promise<ToolAuthorizationVerdict>) | undefined;
  const mediateMcp = resolvedMcp?.ok === true && (readerAttempt || disableNativeWriteTools
    || localOptions.mcpToolRules !== undefined || localOptions.authorizeMcpToolCall !== undefined
    || resolvedMcp.connections.size > 0);
  if (mediateMcp && (preparation !== undefined || payload.nativeSessions !== undefined || pick.descriptor.mcpLoopbackGateway !== true)) {
    decline({ reason: `runtime ${pick.descriptor.id} cannot enforce Host MCP permissions for this offer`,
      retryable: false, code: 'tool_authorization_unsupported' });
    return undefined;
  }
  const gatewayApprovals = !mediateMcp && preparation === undefined && pick.descriptor.mcpLoopbackGateway === true
    && pick.descriptor.mcpToolApprovals !== true ? mcpToolApprovals : undefined;
  if (mediateMcp || gatewayApprovals !== undefined) {
    try {
      const readerDefaultContextServers = new Set<string>();
      if (readerAttempt && resolvedMcp?.ok) {
        for (const [server, toolset] of resolvedMcp.toolsetIdByServer) {
          if (resolvedMcp.taskContextServers.has(server) && ctx.deps.readerToolsetDefaults?.includes(toolset)) {
            readerDefaultContextServers.add(server);
          }
        }
      }
      const rules = localOptions.mcpToolRules ?? Object.entries(gatewayApprovals ?? {}).flatMap(([server, tools]) =>
        tools.map(tool => ({ server, tool, decision: 'allow' as const })));
      // Coordinator offers expose only Host-classified read tools.
      hostMcpPermissions = createHostMcpPermissions(rules, disableNativeWriteTools,
        (summary, signal) => requestApproval(ctx, taskId, summary, signal, 'tool-authorization'), readerDefaultContextServers);
    } catch {
      decline({ reason: 'Host MCP tool rules are invalid', retryable: false, code: 'invalid_request' });
      return undefined;
    }
  }
  if (resolvedMcp?.ok === true && pick.descriptor.mcpLoopbackGateway !== true
    && Object.values(resolvedMcp.servers).some(isMcpHttpServerConfig)) {
    decline({ reason: `runtime "${pick.descriptor.id}" does not support HTTP MCP servers`, retryable: false });
    return undefined;
  }
  if (payload.images !== undefined && (preparation !== undefined || pick.descriptor.capabilities.images === false || ctx.deps.inputImages === undefined)) {
    decline({ reason: 'selected execution lane does not support image input', code: 'bad_request', retryable: false });
    return undefined;
  }
  if (preparation !== undefined && (offered.effort !== undefined || offered.serviceTier !== undefined)) {
    const option = offered.serviceTier === undefined ? 'effort' : 'service tier';
    decline({ reason: `invalid_request: per-task ${option} cannot change a frozen prepared request`, code: 'bad_request', retryable: false });
    return undefined;
  }
  if (payload.nativeSessions !== undefined && pick.descriptor.memoryLane === undefined) {
    decline({ reason: 'native_sessions_unsupported', retryable: false, code: 'native_sessions_unsupported' });
    return undefined;
  }
  if (readerAttempt && pick.descriptor.capabilities.durableLane === true) {
    decline({ reason: 'durable Pi runs only in the canonical Agent home; it does not run memory-reader Attempts', retryable: false });
    return undefined;
  }
  if (payload.agentMemoryCommit !== undefined && pick.descriptor.capabilities.durableLane === true) {
    decline({ reason: 'agentMemoryCommit does not run on the durable lane', retryable: false, code: 'agent_memory_commit_unavailable' });
    return undefined;
  }
  const account = target.lane === 'harness' ? target.account : undefined;
  const accountConfigDir = account === undefined ? undefined : ctx.deps.accountConfigDir?.(pick.descriptor.id, account);
  if (account !== undefined && accountConfigDir === undefined) {
    decline({ reason: `account_unavailable: runtime "${pick.descriptor.id}" has no account ${account} on this device`, retryable: false, code: 'bad_request' });
    return undefined;
  }
  let runtimeEnv: Record<string, string>;
  try {
    ({ env: runtimeEnv } = await pick.adapter.runtimeEnvironment());
    const targetEnv = accountEnvironment({ descriptor: () => ({ id: pick.descriptor.id, ...(pick.descriptor.accounts === undefined ? {} : { accounts: pick.descriptor.accounts }) }) as never }, runtimeEnv, accountConfigDir);
    if (accountConfigDir !== undefined) {
      await syncAccountUserRules(pick.descriptor.id, runtimeEnv, accountConfigDir);
    }
    runtimeEnv = targetEnv;
  } catch (error) {
    if (error instanceof AccountRulesSyncError) {
      if (!admissionWithdrawn()) {
        decline({ reason: `account_rules_unavailable: ${error.reason}`, retryable: false, code: 'runtime_unavailable' });
      }
      return undefined;
    }
    if (!(error instanceof RuntimeEnvironmentUnavailableError)) throw error;
    decline({
      reason: `runtime environment unavailable: ${error.reason}`,
      retryable: false,
      code: 'runtime_unavailable',
      runtimeUnavailable: { cause: 'environment_unavailable', code: error.reason },
    });
    return undefined;
  }
  if (admissionWithdrawn()) return undefined;
  let scratch: ExecutionScratch;
  try {
    scratch = await input.acquireScratch();
  } catch (error) {
    if (!admissionWithdrawn()) decline({ reason: `execution scratch unavailable: ${outboundErrorMessage(error)}`, retryable: true });
    return undefined;
  }
  if (admissionWithdrawn()) return undefined;
  const projectedSkillsRoot = resolvedSkills === undefined ? undefined : path.join(scratch.sdkDir, 'skills');
  let projectedSkills: readonly ProjectedSkill[] | undefined;
  if (resolvedSkills !== undefined) {
    try {
      projectedSkills = await projectResolvedSkills(resolvedSkills, projectedSkillsRoot!);
    } catch (error) {
      const refusal = { reason: `required skill projection failed: ${outboundErrorMessage(error)}`, retryable: false };
      if (!admissionWithdrawn(refusal)) decline(refusal);
      return undefined;
    }
    if (admissionWithdrawn()) return undefined;
  }
  const env: Record<string, string> = { ...runtimeEnv, ...scratch.env };
  if (localOptions.cliSkills.length > 0) {
    const pathKey = process.platform === 'win32'
      ? Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'PATH' : 'PATH';
    const prefix = localOptions.cliSkills.map(entry => entry.binDir).join(path.delimiter);
    env[pathKey] = env[pathKey] ? `${prefix}${path.delimiter}${env[pathKey]}` : prefix;
  }
  const mcpEnv = pick.adapter.projectMcpEnvironment?.(env) ?? env;
  if (resolvedMcp?.ok && resolvedMcp.taskContextServers.size > 0 && ctx.deps.prepareHostTaskContext) {
    await ctx.deps.prepareHostTaskContext(taskId, blobAbort.signal);
    if (admissionWithdrawn()) return undefined;
  }
  let taskMcpServers: Readonly<Record<string, McpServerConfig>> | undefined;
  try {
    if (resolvedMcp?.ok) {
      taskMcpServers = await withHostToolsetContext(ctx, resolvedMcp, taskId, agentRef, scratch, preparation !== undefined);
    }
    if (preparation === undefined) {
      taskMcpServers = await withAgentMessageMcp(ctx, taskMcpServers, taskId, messageRequirement, scratch);
    }
    taskMcpServers = await withAgentResultMcp(ctx, taskMcpServers, taskId, resultContract, scratch);
  } catch (error) {
    if (!admissionWithdrawn()) decline({ reason: `execution scratch unavailable: ${outboundErrorMessage(error)}`, retryable: true });
    return undefined;
  }
  const needsToolsetObservation = resolvedMcp?.ok === true
    && pick.descriptor.requiresMcpToolsetToolObservation === true;
  if (preparation === undefined && messageRequirement !== undefined && ctx.deps.agentMessageMcpPreflight !== undefined) {
    try {
      const preflight = ctx.deps.agentMessageMcpPreflight;
      const messageServer = taskMcpServers![AGENT_MESSAGE_MCP_SERVER_NAME]!;
      if (isMcpHttpServerConfig(messageServer)) throw new Error('Agent message helper must be a stdio server');
      await phase.admission.time('messageHelperPreflightMs', () => preflight(messageServer, mcpEnv));
    } catch (error) {
      decline({ reason: `required Agent message helper preflight failed: ${outboundErrorMessage(error)}`, retryable: false });
      return undefined;
    }
  }
  if (preparation === undefined && resultContract !== undefined && ctx.deps.agentResultMcpPreflight !== undefined) {
    try {
      const preflight = ctx.deps.agentResultMcpPreflight;
      const resultServer = taskMcpServers![AGENT_RESULT_MCP_SERVER_NAME]!;
      if (isMcpHttpServerConfig(resultServer)) throw new Error('Agent result helper must be a stdio server');
      await phase.admission.time('resultHelperPreflightMs', () => preflight(resultServer, mcpEnv));
    } catch (error) {
      decline({ reason: `required Agent result helper preflight failed: ${outboundErrorMessage(error)}`, retryable: false });
      return undefined;
    }
  }
  if (requiresAgentMemoryMcp && ordinaryMemoryMode !== 'none') {
    try {
      taskMcpServers = await withAgentMemoryMcp(ctx, taskMcpServers, taskId, agentRef, ordinaryMemoryMode, ctx.deps.agentMemoryMcpBin!, 'granted', scratch);
    } catch (error) {
      decline({ reason: `Agent memory MCP configuration failed: ${errorMessage(error)}`, retryable: false });
      return undefined;
    }
  }
  const gatewayWrapped = new Set<string>();
  const mediatedMcpServers = new Set<string>();
  if (preparation === undefined && resolvedMcp?.ok === true && pick.descriptor.mcpLoopbackGateway === true && taskMcpServers !== undefined) {
    const upstreams: Record<string, McpLoopbackGatewayUpstream> = {};
    for (const serverName of resolvedMcp.toolsetIdByServer.keys()) {
      const connection = resolvedMcp.connections.get(serverName);
      const permissions = mediateMcp || gatewayApprovals?.[serverName] !== undefined ? hostMcpPermissions : undefined;
      const toolsetId = resolvedMcp.toolsetIdByServer.get(serverName);
      const definitionRevision = toolsetId === undefined ? undefined : resolvedMcp.definitionRevisions[toolsetId];
      const onListed = needsToolsetObservation || toolsetId === undefined || definitionRevision === undefined ? undefined
        : (names: readonly string[]) => ctx.deps.recordMcpToolsetObservedTools?.(toolsetId, definitionRevision,
          { [serverName]: names.filter(name => GRANTABLE_TOOL_NAME.test(name)) }, new Date().toISOString());
      const policy = permissions && {
        exposeTool: (name: string) => permissions.expose(serverName, name),
        authorize: async (call: McpServerToolCall): Promise<ToolAuthorizationVerdict> => authorizeActiveMcpCall?.(serverName, call) ?? {
          decision: 'deny', code: 'tool_authorization_unavailable', reason: 'Task is not active',
        },
      };
      if (connection) {
        if (!policy || connection.signal.aborted) {
          decline({ reason: 'Required MCP connection unavailable', retryable: false, code: 'unsupported_input' });
          return undefined;
        }
        upstreams[serverName] = { kind: 'connection', connection, onListed, ...policy };
      } else {
        const server = taskMcpServers[serverName];
        if (server === undefined) continue;
        const warmObservationViaGateway = needsToolsetObservation && ctx.deps.mcpToolsetToolsProbe === undefined;
        if (!policy && !warmObservationViaGateway && !isMcpHttpServerConfig(server) && !Object.keys(server.env ?? {}).length) continue;
        upstreams[serverName] = {
          spec: server,
          onListed,
          ...policy,
        };
      }
      gatewayWrapped.add(serverName);
      if (permissions !== undefined) mediatedMcpServers.add(serverName);
    }
    if (gatewayWrapped.size > 0) {
      let gateway;
      try {
        gateway = await startMcpLoopbackGateway({
          servers: upstreams,
          baseEnv: mcpEnv,
          schemaDialect: pick.descriptor.mcpSchemaDialect ?? 'preserve',
        });
      } catch (error) {
        if (!admissionWithdrawn()) {
          decline({ reason: `MCP loopback gateway unavailable: ${outboundErrorMessage(error)}`, retryable: true });
        }
        return undefined;
      }
      if (admissionWithdrawn()) {
        await gateway.close().catch(() => {});
        return undefined;
      }
      closeTaskMcpGateway(ctx, taskId);
      ctx.mcpGatewaysByTask.set(taskId, gateway);
      taskMcpServers = Object.freeze({ ...taskMcpServers, ...gateway.servers });
    }
  }
  let mcpToolsetTools: Record<string, McpToolsetServerObservation> | undefined;
  if (needsToolsetObservation) {
    const customProbe = ctx.deps.mcpToolsetToolsProbe;
    const probe = customProbe ?? probeMcpServer;
    const entries = Object.entries(resolvedMcp!.servers).map(([serverName, server]) => [
      serverName,
      customProbe === undefined && gatewayWrapped.has(serverName) ? taskMcpServers![serverName]! : server,
    ] as const);
    for (const serverName of resolvedMcp!.connections.keys()) {
      entries.push([serverName, taskMcpServers![serverName]!]);
    }
    const settled = await phase.admission.time('toolsetProbeMs', () => Promise.allSettled(entries.map(async ([serverName, server]) => {
      const observation = await probe(serverName, server, {
        label: `MCP toolset server "${serverName}"`,
        timeoutMs: MCP_TOOLSET_PROBE_ADMISSION_TIMEOUT_MS,
        env: mcpEnv,
      });
      if (observation.tools.length === 0 && !disableNativeWriteTools) throw new Error('tools/list reported no tools');
      const toolsetId = resolvedMcp!.toolsetIdByServer.get(serverName);
      if (toolsetId === undefined) {
        throw new Error('observed a server that belongs to no projected toolset');
      }
      return bindMcpToolsetServerObservation(observation, toolsetId);
    })));
    const observed: Record<string, McpToolsetServerObservation> = {};
    const emptyReadOnlyServers = new Set<string>();
    const failedToolsets = new Set<string>();
    let failure: { serverName: string; error: unknown } | undefined;
    for (let index = 0; index < entries.length; index += 1) {
      const serverName = entries[index]![0];
      const result = settled[index]!;
      if (result.status === 'fulfilled') {
        if (disableNativeWriteTools && result.value.tools.length === 0) emptyReadOnlyServers.add(serverName);
        else observed[serverName] = result.value;
        continue;
      }
      const toolsetId = resolvedMcp!.toolsetIdByServer.get(serverName);
      if (toolsetId !== undefined) failedToolsets.add(toolsetId);
      if (failure === undefined) failure = { serverName, error: result.reason };
    }
    const record = ctx.deps.recordMcpToolsetObservedTools;
    if (record && !disableNativeWriteTools) recordProbedToolsets(observed, resolvedMcp!.definitionRevisions, failedToolsets, record);
    if (failure !== undefined) {
      decline({
        reason: `required MCP toolset server "${failure.serverName}" could not be observed: ${outboundErrorMessage(failure.error)}`,
        retryable: !(failure.error instanceof McpAuthorityError),
      });
      return undefined;
    }
    if (emptyReadOnlyServers.size > 0) {
      taskMcpServers = Object.freeze(Object.fromEntries(Object.entries(taskMcpServers ?? {})
        .filter(([name]) => !emptyReadOnlyServers.has(name))));
    }
    mcpToolsetTools = Object.freeze(observed);
  }
  const { adapter, descriptor, detected: admitted } = pick;
  let prepared: Awaited<ReturnType<RuntimeAdapter['prepare']>>;
  try {
    prepared = await awaitAdmission(() => adapter.prepare({
      signal: blobAbort.signal,
      offer: offered,
      descriptor,
      detected: admitted,
      requiredToolsetIds: requiredToolsets ?? [],
      ...(taskMcpServers === undefined ? {} : { mcpServers: taskMcpServers }),
      ...(mcpToolsetTools === undefined ? {} : { mcpToolsetTools }),
    }), blobAbort.signal);
  } catch (error) {
    if (!admissionWithdrawn()) decline({ reason: `runtime preparation failed: ${outboundErrorMessage(error)}`, retryable: true });
    return undefined;
  }
  if (admissionWithdrawn()) return undefined;
  if (prepared.kind === 'reject') {
    decline({ reason: prepared.reason, retryable: prepared.retryable,
      ...(prepared.code === undefined ? {} : { code: prepared.code }) });
    return undefined;
  }
  const detected = prepared.detected;
  if (detected?.versionVerdict?.state === 'block') {
    const token = (detected.version ?? detected.versionVerdict.minimumVersion).replace(/[\r\n\t]/g, ' ').slice(0, 256);
    decline({
      reason: `runtime "${pick.descriptor.id}" version ${token} is blocked by the device version policy`,
      retryable: runtimeUnavailableRetryable('version_blocked'),
      code: 'runtime_unavailable',
      runtimeUnavailable: { cause: 'version_blocked' },
    });
    return undefined;
  }
  return {
    scratch, offered, pick, env, mcpEnv, taskMcpServers, mcpToolsetTools, projectedSkills, projectedSkillsRoot,
    mcpToolApprovals: pick.descriptor.mcpToolApprovals === true ? mcpToolApprovals : undefined,
    prepared, disableNativeWriteTools, withoutAsking, resourceFolders, mediatedMcpServers,
    bindMcpPermissionContext(waitForLaunch: Promise<void>) {
      const permissions = hostMcpPermissions;
      if (permissions === undefined) return;
      const liveAuthorize = localOptions.authorizeMcpToolCall;
      authorizeActiveMcpCall = async (server, call) => {
        await waitForLaunch;
        const active = ctx.tasks.get(taskId);
        if (active === undefined || call.signal.aborted || taskTearingDown(ctx, taskId)) {
          return { decision: 'deny', code: 'tool_authorization_unavailable', reason: 'Task is not active' };
        }
        const liveCheck = liveAuthorize === undefined ? undefined : async () => {
          const current = ctx.tasks.get(taskId);
          if (current === undefined || call.signal.aborted || taskTearingDown(ctx, taskId)) {
            return { decision: 'deny' as const, code: 'tool_authorization_unavailable' as const, reason: 'Task is not active' };
          }
          return await liveAuthorize(Object.freeze({
            taskId,
            agentRef,
            server,
            tool: call.name,
            arguments: Object.freeze({ ...(call.arguments ?? {}) }),
            signal: call.signal,
          }));
        };
        return permissions.authorize(server, call.name, call.arguments ?? {}, active.workspaceDir, call.signal, liveCheck);
      };
    },
  };
}

function descriptorSupportsTarget(descriptor: RuntimeAdapterDescriptor, target: ExecutionTarget): boolean {
  return harnessSupportsTarget({ id: descriptor.id, capabilities: {
    selectionModes: descriptor.selectionModes,
    defaultModelModes: descriptor.defaultModelModes,
    effort: descriptor.supportsEffort === true,
    serviceTier: descriptor.supportsServiceTier === true,
    serviceTierFallback: descriptor.supportsServiceTierFallback === true,
    accounts: descriptor.accounts !== undefined,
    byokProviderId: descriptor.byokProviderId,
  } }, target);
}

/**
 * Why this runtime may not take the offer of a coordinator. One that may not even change the memory of its Agent can change
 * nothing at all, and only a runtime without its own write tools keeps that. An offer that names no memory gets the default
 * of a writer, which may.
 */
function coordinatorRefusal(
  { coordinator, agentMemory }: OfferRuntimeInput['payload'], descriptor: RuntimeAdapterDescriptor,
): Extract<PickResult, { ok: false }> | undefined {
  if (!coordinator || descriptor.coordinator === 'tools-off') return undefined;
  const mayChange = agentMemory === undefined || agentMemory === 'read-write' || agentMemory === 'read-write-if-admitted';
  if (descriptor.coordinator !== undefined && mayChange) return undefined;
  return {
    ok: false, retryable: false, code: 'coordinator_unsupported',
    reason: descriptor.coordinator === undefined
      ? `runtime ${descriptor.id} does not support coordinator offers`
      : `runtime ${descriptor.id} cannot switch off its own write tools, and this offer may change nothing`,
  };
}

function withheldRuntime(id: string): PickResult {
  return {
    ok: false, retryable: false, code: 'tool_authorization_unsupported',
    reason: `runtime "${id}" can run a tool call that the user's own rules do not allow, and the user on this device does not let agents run without asking`,
  };
}

export async function pickAdapter(
  ctx: TaskRunnerContext,
  target: ExecutionTarget,
  requirements: RuntimeRequirements,
  withheld: (descriptor: RuntimeAdapterDescriptor) => boolean,
  refusal: (descriptor: RuntimeAdapterDescriptor) => PickResult | undefined,
  signal: AbortSignal,
): Promise<PickResult> {
  const allowlist = ctx.deps.runtimeAllowlist;
  const advertised = ctx.deps.advertisedHarnesses();

  if (target.lane === 'harness') {
    const requestedRuntime = target.harnessId;
    if (allowlist && !allowlist.includes(requestedRuntime)) {
      return {
        ok: false,
        reason: `runtime "${requestedRuntime}" is not in this device's runtime allowlist`,
        retryable: runtimeUnavailableRetryable('runtime_not_allowed'),
        runtimeUnavailable: { cause: 'runtime_not_allowed' },
      };
    }
    const adapter = ctx.deps.adapters.find((a) => a.descriptor.id === requestedRuntime);
    if (!adapter) {
      return {
        ok: false,
        reason: `unknown runtime "${requestedRuntime}"`,
        retryable: runtimeUnavailableRetryable('runtime_not_configured'),
        runtimeUnavailable: { cause: 'runtime_not_configured' },
      };
    }
    const descriptor = freezeRuntimeAdapterDescriptor(adapter.descriptor);
    const refused = refusal(descriptor);
    if (refused !== undefined) return refused;
    const unmet = unmetRequirements(descriptor, requirements);
    const isWithheld = withheld(descriptor);

    const harness = advertised.find(harness => harness.id === requestedRuntime);
    if ((harness?.capabilities.selectionModes ?? descriptor.selectionModes).includes(target.selection.mode)
      && ((harness !== undefined && harnessSelectionNeedsModel(target.selection, harness.capabilities.defaultModelModes))
        || harnessSelectionNeedsModel(target.selection, descriptor.defaultModelModes))) {
      return { ok: false, code: 'invalid_request', reason: 'the requested harness selection requires a model ID', retryable: false };
    }
    if ((!isWithheld && harness === undefined)
      || (harness !== undefined && !harnessSupportsTarget(harness, target))
      || !descriptorSupportsTarget(descriptor, target)) {
      const requested = target.serviceTier === undefined ? 'selection or effort' : 'selection or service tier';
      return { ok: false, reason: `runtime "${requestedRuntime}" has no advertised support for the requested ${requested}`, retryable: false };
    }
    if (unmet.length > 0) {
      return {
        ok: false,
        reason: `runtime "${requestedRuntime}" cannot ${requirementPhrases[unmet[0]!]}`,
        retryable: false,
      };
    }
    const detected = await awaitAdmission(() => observeAdmissionDetection(driverHostOf(adapter) as never, signal), signal);
    if (detected.kind === 'available' && detected.versionVerdict?.state === 'block') {
      const token = (detected.version ?? detected.versionVerdict.minimumVersion).replace(/[\r\n\t]/g, ' ').slice(0, 256);
      return {
        ok: false,
        reason: `runtime "${requestedRuntime}" version ${token} is blocked by the device version policy`,
        retryable: runtimeUnavailableRetryable('version_blocked'),
        runtimeUnavailable: { cause: 'version_blocked' },
      };
    }
    if (detected.kind !== 'available') {
      const runtimeUnavailable = runtimeUnavailableForDetection(detected);
      return {
        ok: false,
        reason: detected.kind === 'refused' && detected.reason === 'platform_unsupported'
          ? `platform_unsupported: runtime "${requestedRuntime}" does not support ${process.platform}`
          : detected.kind === 'refused' && detected.reason === 'agent_user_context_unavailable'
            ? `agent_user_context_unavailable: runtime "${requestedRuntime}" cannot keep user context out on this device. ${AGENT_USER_CONTEXT_WINDOWS_REMEDY}`
            : detected.kind === 'refused' && detected.reason === 'version_unsupported'
              ? `version_unsupported: runtime "${requestedRuntime}" version ${detected.unsupportedVersion?.installedVersion ?? '(unknown)'} is below minimum ${detected.unsupportedVersion?.requiredVersion ?? 'required'}`
              : `runtime "${requestedRuntime}" is not installed/available on this device`,
        retryable: runtimeUnavailableRetryable(runtimeUnavailable.cause),
        runtimeUnavailable,
      };
    }
    if (isWithheld) return withheldRuntime(requestedRuntime);
    if (!ctx.deps.advertisedHarnesses().some(harness => harnessSupportsTarget(harness, target))) {
      return { ok: false, reason: `runtime "${requestedRuntime}" is no longer advertised for this target`, retryable: true };
    }
    return { ok: true, adapter, detected, descriptor: freezeRuntimeAdapterDescriptor({ ...descriptor, capabilities: detectedRuntimeCapabilities(descriptor, detected) }) };
  }

  const targetAdapters = ctx.deps.adapters.filter(({ descriptor }) =>
    (allowlist === undefined || allowlist.includes(descriptor.id)) && descriptorSupportsTarget(descriptor, target));
  const isAdvertised = ({ descriptor }: RuntimeAdapter) =>
    advertised.some(harness => harness.id === descriptor.id && harnessSupportsTarget(harness, target));
  const allowlistedTargetAdapters = targetAdapters.filter(({ descriptor }) => refusal(descriptor) === undefined);
  const eligible = allowlistedTargetAdapters.filter(isAdvertised);
  const onlyRefused = eligible.length === 0 ? targetAdapters.find(isAdvertised) : undefined;
  if (onlyRefused !== undefined) return refusal(onlyRefused.descriptor)!;
  const skillCapable = requirements.skills ? eligible.filter(({ descriptor }) => descriptor.capabilities.skills === true) : eligible;
  const candidates = orderByPreference(skillCapable, ctx.deps.runtimePreference ?? DEFAULT_RUNTIME_PREFERENCE);
  let capabilityEligible = 0;
  for (const adapter of candidates) {
    const descriptor = freezeRuntimeAdapterDescriptor(adapter.descriptor);
    if (unmetRequirements(descriptor, requirements).length > 0) continue;
    if (withheld(descriptor)) continue;
    capabilityEligible += 1;
    const detected = await awaitAdmission(() => observeAdmissionDetection(driverHostOf(adapter) as never, signal), signal);
    if (detected.kind !== 'available' || detected.versionVerdict?.state === 'block'
      || !ctx.deps.advertisedHarnesses().some(harness => harness.id === descriptor.id && harnessSupportsTarget(harness, target))) continue;
    return { ok: true, adapter, detected, descriptor: freezeRuntimeAdapterDescriptor({ ...descriptor, capabilities: detectedRuntimeCapabilities(descriptor, detected) }) };
  }
  const probedWithheld = new Map<RuntimeAdapter, Awaited<ReturnType<typeof observeAdmissionDetection>>>();
  const probeWithheldAvailable = async (adapter: RuntimeAdapter): Promise<boolean> => {
    let detected = probedWithheld.get(adapter);
    if (detected === undefined) {
      detected = await awaitAdmission(() => observeAdmissionDetection(driverHostOf(adapter) as never, signal), signal);
      probedWithheld.set(adapter, detected);
    }
    return detected.kind === 'available' && detected.versionVerdict?.state !== 'block';
  };
  if (capabilityEligible === 0) {
    const withheldCandidates = orderByPreference(
      allowlistedTargetAdapters.filter(({ descriptor }) => !requirements.skills || descriptor.capabilities.skills === true),
      ctx.deps.runtimePreference ?? DEFAULT_RUNTIME_PREFERENCE,
    );
    for (const adapter of withheldCandidates) {
      const descriptor = freezeRuntimeAdapterDescriptor(adapter.descriptor);
      if (unmetRequirements(descriptor, requirements).length > 0 || !withheld(descriptor)) continue;
      if (await probeWithheldAvailable(adapter)) {
        return withheldRuntime(descriptor.id);
      }
    }
  }
  const phrases = (Object.keys(requirementPhrases) as (keyof RuntimeRequirements)[]).filter((key) => requirements[key]).map((key) => requirementPhrases[key]);
  let hasEligibleRuntime = eligible.some(({ descriptor }) => !withheld(descriptor));
  if (!hasEligibleRuntime && phrases.length > 0 && capabilityEligible === 0) {
    for (const adapter of allowlistedTargetAdapters) {
      const descriptor = freezeRuntimeAdapterDescriptor(adapter.descriptor);
      if (!withheld(descriptor)) continue;
      if (await probeWithheldAvailable(adapter)) {
        hasEligibleRuntime = true;
        break;
      }
    }
  }
  const capabilityMismatch = phrases.length > 0 && hasEligibleRuntime && capabilityEligible === 0;
  return {
    ok: false,
    reason: phrases.length > 0
      ? `no available runtime on this device can ${phrases.join(' and ')}`
      : 'no available runtime on this device',
    retryable: requirements.skills && capabilityMismatch ? false : runtimeUnavailableRetryable('none_available'),
    ...(capabilityMismatch ? {} : { runtimeUnavailable: { cause: 'none_available' as const } }),
  };
}
