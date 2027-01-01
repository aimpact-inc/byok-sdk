import { type BrainTaskInput } from '@byok-sdk/brain';
import { offerSelection } from '@byok-sdk/brain/internal';
import { isBrainStartupDisposalFailure } from '@byok-sdk/brain';
import { projectPiMcpEnvironment } from '../../adapters/pi/mcp-environment';
import { testExecutionScratch } from '../../../../platform/src/__tests__/fixtures/execution-scratch';
import {
  type McpStdioServerConfig,
  type McpToolsetToolObservation,
  type ProjectedSkill,
  sealBrainOperationManifest,
} from '@byok-sdk/brain';
import type { DriverDetectResult, DriverHost, DriverSession } from '../../adapters/runtime-session.js';
import type { ApprovalChannel } from '../../../../brain/src/types.js';

/** Test-only resources passed to a prepared operation after admission. */
export interface PreparedOperationResources {
  workspaceDir: string;
  skills?: readonly ProjectedSkill[];
  disableNativeWriteTools?: boolean;
  withoutAsking?: boolean;
  resourceFolders?: readonly string[];
  readOnlyFolders?: readonly string[];
  nativeArtifacts?: import('@byok-sdk/brain').NativeArtifactHost;
  scratch?: import('@byok-sdk/platform').ExecutionScratch;
  env: NodeJS.ProcessEnv;
  mcpServers?: Readonly<Record<string, McpStdioServerConfig>>;
  mcpToolApprovals?: Readonly<Record<string, readonly string[]>>;
  /** The servers of `mcpServers` whose calls the daemon's gateway authorizes. */
  mediatedMcpServers?: ReadonlySet<string>;
  /** Stands in for the daemon's `tools/list` observation; required whenever `mcpServers` carries a non-reserved server. */
  mcpToolsetTools?: McpToolsetToolObservation;
  /** The offer's admission observation handed to `prepare()`; omitted, the adapter probes itself. */
  detected?: DriverDetectResult;
  /**
   * A DIFFERENT observation handed to `start()` than the one `prepare()` was
   * admitted with — the drift case an adapter must refuse. Omitted
   * everywhere except those tests, where `mcpToolsetTools` stays the admitted
   * authority and this is the swapped-in one.
   */
  startMcpToolsetTools?: McpToolsetToolObservation;
  /** Test a start whose sealed tier options differ from the admitted offer. */
  startTierOptions?: Pick<BrainTaskInput, 'serviceTier' | 'serviceTierFallback'>;
  approvalChannel?: ApprovalChannel;
  toolAuthorization?: import('@byok-sdk/brain').ToolAuthorizationGate;
  /** Seals a `memory-reader` Agent manifest whose run directory is `workspaceDir`. */
  reader?: { canonicalHome: string };
  /** Seals a canonical writer Agent manifest. */
  agentHome?: string;
  /** The start's cancellation, as the daemon's startup deadline passes it. */
  signal?: AbortSignal;
}

/** Exercise the public descriptor → prepare → sealed-manifest → operation path in adapter unit tests. */
export async function startPreparedOperation(
  adapter: DriverHost,
  offer: BrainTaskInput,
  resources: PreparedOperationResources,
): Promise<DriverSession> {
  const prepared = await adapter.prepare({
    offer,
    descriptor: adapter.driverDescriptor,
    requiredToolsetIds: [],
    ...(resources.mcpServers === undefined ? {} : { mcpServers: resources.mcpServers }),
    ...(resources.mcpToolsetTools === undefined ? {} : { mcpToolsetTools: resources.mcpToolsetTools }),
    ...(resources.detected === undefined ? {} : { detected: resources.detected }),
  });
  if (prepared.kind === 'reject') throw new Error(prepared.reason);
  if (typeof offer.instruction !== 'string') throw new Error('prepared adapter accepted a non-string instruction');
  const manifest = sealBrainOperationManifest({
    taskId: 'adapter-unit-test',
    brainId: adapter.driverDescriptor.id,
    descriptor: adapter.driverDescriptor,
    requiredToolsetIds: [],
    requiredSkillIds: resources.skills?.map(skill => skill.id) ?? [],
    selection: offerSelection(offer.target),
    effort: offer.effort,
    serviceTier: offer.serviceTier,
    serviceTierFallback: offer.serviceTierFallback,
    ...resources.startTierOptions,
    ...(offer.sessionRef === undefined ? {} : { sessionRef: offer.sessionRef }),
    ...(resources.agentHome === undefined ? {} : {
      agentRef: { agentId: 'adapter-unit-agent', profileRevision: 'r1' },
      cwd: resources.workspaceDir,
      lease: { leaseId: 'adapter-unit-lease', canonicalHome: resources.agentHome },
    }),
    ...(resources.reader === undefined ? {} : {
      agentRef: { agentId: 'adapter-unit-agent', profileRevision: 'r1' },
      cwd: resources.workspaceDir,
      homeAccess: 'memory-reader' as const,
      lease: { leaseId: 'adapter-unit-lease', canonicalHome: resources.reader.canonicalHome },
    }),
    workspace: { workspaceDir: resources.workspaceDir },
    forwardedEnvironmentNames: Object.keys(resources.env).sort(),
  });
  const scratch = resources.scratch ?? await testExecutionScratch();
  try {
    const brainLaunch = await prepared.operation.resolveBrainLaunch?.({
      kind: 'instruction', cwd: resources.workspaceDir, env: resources.env, scratch, signal: resources.signal,
      ...(resources.disableNativeWriteTools === undefined ? {} : { disableNativeWriteTools: resources.disableNativeWriteTools }),
      ...(resources.withoutAsking === undefined ? {} : { withoutAsking: resources.withoutAsking }),
      ...(manifest.lease === undefined ? {} : { agentHome: { canonicalHome: manifest.lease.canonicalHome,
        access: manifest.homeAccess ?? 'writer' } }),
    });
    return await prepared.operation.start({ scratch,
      ...(brainLaunch === undefined ? {} : { brainLaunch }),
      kind: 'instruction',
      ...(resources.skills === undefined ? {} : { skills: resources.skills }),
      ...(resources.disableNativeWriteTools === undefined ? {} : { disableNativeWriteTools: resources.disableNativeWriteTools }),
      ...(resources.withoutAsking === undefined ? {} : { withoutAsking: resources.withoutAsking }),
      ...(resources.resourceFolders === undefined ? {} : { resourceFolders: resources.resourceFolders }),
      ...(resources.readOnlyFolders === undefined ? {} : { readOnlyFolders: resources.readOnlyFolders }),
      ...(resources.nativeArtifacts === undefined ? {} : { nativeArtifacts: resources.nativeArtifacts }),
      mcpEnv: projectPiMcpEnvironment(resources.env),
      manifest,
      instruction: offer.instruction,
      ...(offer.images === undefined ? {} : { images: offer.images }),
      env: resources.env,
      ...(resources.mcpServers === undefined ? {} : { mcpServers: resources.mcpServers }),
      ...(resources.mcpToolApprovals === undefined ? {} : { mcpToolApprovals: resources.mcpToolApprovals }),
      ...(resources.mediatedMcpServers === undefined ? {} : { mediatedMcpServers: resources.mediatedMcpServers }),
      ...(resources.startMcpToolsetTools !== undefined
        ? { mcpToolsetTools: resources.startMcpToolsetTools }
        : resources.mcpToolsetTools === undefined ? {} : { mcpToolsetTools: resources.mcpToolsetTools }),
      ...(resources.approvalChannel === undefined ? {} : { approvalChannel: resources.approvalChannel }),
      ...(resources.toolAuthorization === undefined ? {} : { toolAuthorization: resources.toolAuthorization }),
      ...(resources.signal === undefined ? {} : { signal: resources.signal }),
    });
  } catch (error) {
    if (!isBrainStartupDisposalFailure(error)) await scratch.release();
    throw error;
  }
}
