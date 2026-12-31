import { DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME } from '@byok-sdk/kernel/internal';
import { resolveAgentEgressPolicy } from '../agent-egress-policy.js';
import type { ProgressBatcherOptions } from '../progress-batcher.js';
import { resolveDaemonOperationalConfig } from './operational-config.js';
import { DeviceStore, type DeviceRecord } from '../store.js';
import { SkillRegistry } from '../skill-registry.js';
import { resolveStorageConfig } from '../retention/config.js';
import { ScratchRoot } from '@byok-sdk/platform/internal';
import { StoragePressure } from '../retention/pressure.js';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';
import { createPreparedToolSurfaceAssembler } from '../prepared-tool-surface.js';
import { isAgentMemorySecureFilesystemAvailable } from '../agent-memory.js';
import * as path from 'node:path';
import { isWithin } from '../../agent-home-fs.js';
import { foldNameAliases } from '@byok-sdk/platform/internal';
import { DeviceCredentialStoreError } from '../device-credential-store.js';
import { createDeviceCredentialStore, createDeviceMemberCustody, createDeviceMemberStateStore, readDeviceCredentialConfig } from '../device-credential-provider.js';
import { DeviceMemberRecords } from '../device-member-custody.js';
import type { DeviceMemberKeyring } from '../e2ee-keyring.js';
import type { DaemonInputs } from './scope.js';
import type { DaemonConfigScope } from './config.js';

/**
 * The second stage of `buildDaemonWithAdapters` (#926): resolves the
 * operational bounds (Agent-home reader attempts, egress batching, presence
 * cadence, device-assertion audiences and TTL), then builds the store paths,
 * the storage budget and scratch root, the input-preparation limits and
 * prepared tool surface, the device store and the member
 * records.
 */
export function composeDaemonStores(input: Pick<DaemonInputs & DaemonConfigScope, 'config' | 'overrides' | 'agentMemoryMcpEnabled' | 'resolveAgentMemoryFilesystemHelperBin' | 'toolsetRegistry' | 'agentMemoryDescribeBin'> & { adapters: readonly RuntimeAdapter[] }) {
  const { config, overrides, agentMemoryMcpEnabled, resolveAgentMemoryFilesystemHelperBin, toolsetRegistry, agentMemoryDescribeBin } = input;
  // Resolved exactly once so the admission gate and the status readback below
  // can never report different numbers.
  const agentHomeReaderLimit = config.maxConcurrentReaderAttemptsPerAgentHome
    ?? DEFAULT_MAX_CONCURRENT_READER_ATTEMPTS_PER_AGENT_HOME;
  const egressPolicy = resolveAgentEgressPolicy(config.agentEgress?.policy);
  const egressBatcherOptions: ProgressBatcherOptions | undefined = config.agentEgress === undefined
    ? config.progressBatch
    : {
        ...config.progressBatch,
        flushIntervalMs: Math.min(config.progressBatch?.flushIntervalMs ?? 250, egressPolicy.activity.maxCoalesceMs),
      };

  const { presenceCadence, deviceAssertionAudiences, deviceAssertionTtlMs, inputPreparationLimits } =
    resolveDaemonOperationalConfig(config);

  const storeDir = DeviceStore.resolveDir(config.productId, config.storeDir);
  const skillRegistry = new SkillRegistry(config.skills);
  const storageConfig = resolveStorageConfig(storeDir, config.storage);
  const retentionClock = overrides.retention?.clock ?? (() => new Date());
  const scratchRoot = new ScratchRoot(storageConfig.scratchRoot, retentionClock);
  const storagePressure = new StoragePressure(storageConfig.budget);

  /**
   * The ONE prepared-tool-surface entry, bound to this daemon's registry
   * (`./prepared-tool-surface.ts`).
   *
   * There is deliberately no second path: both
   * the local `input_preparation.prepare` control call and the remote
   * `agent.input.preparation` envelope reach this assembler through
   * `InputPreparationService.prepare`, so a preparation's fingerprints and an
   * offer's admission bind the same facts.
   *
   * The runtime environment is the Pi adapter's, resolved PER CALL exactly
   * as the offer path builds it — a value captured at construction would
   * miss a later change.
   */
  const piAdapter = input.adapters.find((adapter) => adapter.descriptor.id === 'pi');
  const preparedToolSurface = createPreparedToolSurfaceAssembler({
    memoryAvailable: () => agentMemoryMcpEnabled && isAgentMemorySecureFilesystemAvailable(resolveAgentMemoryFilesystemHelperBin !== undefined),
    toolsetRegistry,
    ...(piAdapter === undefined ? {} : {
      runtimeEnv: async () => (await piAdapter.runtimeEnvironment()).env,
      ...(piAdapter.projectMcpEnvironment === undefined ? {} : {
        projectMcpEnvironment: (env: Readonly<Record<string, string>>) => piAdapter.projectMcpEnvironment!(env),
      }),
    }),
    ...(agentMemoryDescribeBin === undefined ? {} : { agentMemoryDescribe: agentMemoryDescribeBin }),
  });

  const deviceCredentials = overrides.deviceCredentials === undefined && config.deviceCredentials !== undefined
    ? readDeviceCredentialConfig(config.deviceCredentials)
    : undefined;
  if (
    deviceCredentials?.filePath !== undefined &&
    path.isAbsolute(deviceCredentials.filePath) &&
    !/[\u0000\r\n]/u.test(deviceCredentials.filePath)
  ) {
    const resolvedCredentialFile = foldNameAliases(deviceCredentials.filePath);
    if (
      config.agentHome !== undefined &&
      isWithin(foldNameAliases(path.join(config.agentHome.hostStorageRoot, 'agents')), resolvedCredentialFile)
    ) {
      throw new DeviceCredentialStoreError('deviceCredentials.filePath must not be located inside agentHome.hostStorageRoot/agents');
    }
    if (isWithin(foldNameAliases(storageConfig.scratchRoot), resolvedCredentialFile)) {
      throw new DeviceCredentialStoreError('deviceCredentials.filePath must not be located inside storage.scratchRoot');
    }
  }
  const store = new DeviceStore(config.productId, storeDir, overrides.deviceCredentials === undefined ? createDeviceCredentialStore({
    productId: config.productId, storeDir, deviceCredentials, nativeAssetRoot: config.nativeAssetRoot,
  }) : overrides.deviceCredentials);
  // #654 E2d-1: the member entries live in the same OS custody as the
  // enrollment. An injected enrollment backend has no member custody, so such
  // a daemon refuses an E2EE pairing rather than split one device's secrets
  // across two custodians.
  const memberRecords = overrides.deviceCredentials === undefined
    ? new DeviceMemberRecords(
        createDeviceMemberCustody({ productId: config.productId, storeDir, deviceCredentials, nativeAssetRoot: config.nativeAssetRoot }),
        createDeviceMemberStateStore({ storeDir }),
      )
    : undefined;
  const sealIdentityOf = (record: DeviceRecord, member: DeviceMemberKeyring | undefined): string | undefined => {
    const memberId = member?.session?.member.memberId;
    return memberId === undefined ? undefined : JSON.stringify([record.tenantId, record.deviceId, memberId]);
  };
  return {
    agentHomeReaderLimit, egressPolicy, egressBatcherOptions, presenceCadence, deviceAssertionAudiences,
    deviceAssertionTtlMs, storeDir, skillRegistry, storageConfig, retentionClock, scratchRoot, storagePressure,
    inputPreparationLimits, preparedToolSurface, store, memberRecords, sealIdentityOf,
  };
}

export type DaemonStoreScope = ReturnType<typeof composeDaemonStores>;
