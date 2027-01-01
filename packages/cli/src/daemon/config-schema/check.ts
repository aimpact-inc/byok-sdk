import type { DaemonConfigSource, DaemonEffectiveConfig, LocalAgentReleaseIdentity } from '@byok-sdk/device';
import { DaemonConfigInvalidError, type DaemonConfigIssue, type Brain } from '@byok-sdk/brain';
import { AgentEgressPolicyError, type DaemonConfig, resolveAgentEgressPolicy } from '@byok-sdk/device/internal';
import { resolveDaemonConfig } from '@byok-sdk/device/internal';
import { resolveDaemonOperationalConfig } from '@byok-sdk/device/internal';
import { duplicateAdapterIdIssues, injectedAdapterConfigConflicts } from '@byok-sdk/device/internal';
import { buildBrains } from '@byok-sdk/worker/internal';
import { brainEnvironmentPolicyIssues } from '@byok-sdk/brain/internal';
import { resolveStorageConfig } from '@byok-sdk/device/internal';
import { ScratchRootPathError } from '@byok-sdk/platform';
import { DeviceStore } from '@byok-sdk/device';
import { describeEffectiveDaemonConfig, driverAdapterFromBrain } from '@byok-sdk/device/internal';
import type { BrainAdapter } from '@byok-sdk/brain/internal';
import { toolAuthorizationIssues } from '@byok-sdk/device/internal';
import { validateDaemonConfig } from '@byok-sdk/device/internal';
import { versionPolicyConfigIssues } from '@byok-sdk/device/internal';
import { PAIR_REQUEST_DEVICE_NAME_MAX_LENGTH, isPairingText } from '@byok-sdk/wire/internal';

export interface DaemonConfigCheckOptions {
  readonly source: DaemonConfigSource;
  /**
   * `cli`: the distribution's release identity, added after validation,
   * because a config file must not carry `localAgentRelease`.
   */
  readonly localAgentRelease?: LocalAgentReleaseIdentity;
  /** The brains a Host passes to `openDevice`. Absent: the set `openCliDevice` builds. */
  readonly brains?: readonly Brain[];
}

export interface DaemonConfigCheck {
  /** No issue. */
  readonly ok: boolean;
  readonly issues: readonly DaemonConfigIssue[];
  /** The effective values, when the config would construct a daemon. */
  readonly effective?: DaemonEffectiveConfig;
}

/**
 * Validates a `DaemonConfig` without constructing a daemon and, when it
 * would construct, reports its effective values (#1094). Literal problems
 * come from {@link validateDaemonConfig}; a value daemon construction would
 * refuse (a range, a cross-field rule, a scratch root past the socket budget,
 * a static tool-authorization mode the adapters cannot run) is an
 * `invalid_value` error. Reads the filesystem (helper assets, store
 * path canonicalization) but writes nothing and starts no process.
 */
export function checkDaemonConfig(input: unknown, options: DaemonConfigCheckOptions): DaemonConfigCheck {
  const { issues } = validateDaemonConfig(input, { source: options.source });
  if (issues.length > 0) return { ok: false, issues };
  const toAdapter = (r: Brain): BrainAdapter => {
    const adapter = driverAdapterFromBrain(r);
    if (adapter !== undefined) return adapter;
    const d = r.descriptor();
    return {
      descriptor: { id: d.id, capabilities: { steer: d.steer, resume: d.resume, approvalInteractive: d.toolGate, mcpToolsets: d.mcpServers, toolAuthorizationAuto: d.toolGate, images: d.images, skills: d.skills, preparedLane: d.prepareInput }, selectionModes: [] },
      detect: async () => ({ kind: 'not-found' }),
      prepare: async () => ({ kind: 'reject', reason: 'brain lacks driver prepare', retryable: false }),
      brainEnvironment: async () => ({ env: {}, report: { names: [], removed: [] } }),
    };
  };
  if (options.brains !== undefined) {
    const conflicts = injectedAdapterConfigConflicts(input as object);
    if (conflicts.length > 0) {
      return { ok: false, issues: conflicts.map(({ key, message }): DaemonConfigIssue => ({ code: 'invalid_value', path: key, message })) };
    }
    const duplicateIssues = duplicateAdapterIdIssues(options.brains.map(toAdapter));
    if (duplicateIssues.length > 0) return { ok: false, issues: duplicateIssues };
  }
  const policyIssues = versionPolicyConfigIssues(input);
  if (policyIssues.length > 0) return { ok: false, issues: policyIssues };
  // Pairing refuses it with PairingInputInvalidError; report it before any pairing.
  const { deviceName } = input as { deviceName?: unknown };
  if (typeof deviceName === 'string' && !isPairingText(deviceName, PAIR_REQUEST_DEVICE_NAME_MAX_LENGTH)) {
    return { ok: false, issues: [{ code: 'invalid_value', path: 'deviceName', message: `deviceName must be 1 to ${PAIR_REQUEST_DEVICE_NAME_MAX_LENGTH} UTF-16 code units of text without control characters` }] };
  }
  const config = (options.localAgentRelease === undefined ? input : { ...(input as object), localAgentRelease: options.localAgentRelease }) as DaemonConfig;
  try {
    const scope = resolveDaemonConfig({ config, overrides: {} });
    if (config.agentEgress !== undefined) resolveAgentEgressPolicy(config.agentEgress.policy);
    resolveDaemonOperationalConfig(config);
    const storeDir = DeviceStore.resolveDir(config.productId, config.storeDir);
    const storage = resolveStorageConfig(storeDir, config.storage);
    const environmentIssues = brainEnvironmentPolicyIssues(config);
    if (environmentIssues.length > 0) return { ok: false, issues: environmentIssues };
    const adapters = (options.brains ?? buildBrains(config, scope.piByokLauncher)).map(toAdapter);
    const brainSource = options.brains === undefined ? 'sdk-built' : 'injected';
    const authorizationIssues = toolAuthorizationIssues(config, adapters, brainSource);
    if (authorizationIssues.length > 0) return { ok: false, issues: authorizationIssues };
    const effective = describeEffectiveDaemonConfig({
      config, memoryHelper: scope.memoryHelper,
      agentMemoryMcpAdmission: scope.agentMemoryMcpAdmission, storeDir, scratchRoot: storage.scratchRoot,
      adapters, brainSource,
    });
    return { ok: true, issues: [], effective };
  } catch (error) {
    if (error instanceof AgentEgressPolicyError) {
      return { ok: false, issues: error.issues.map(({ path, message }): DaemonConfigIssue => ({
        code: 'invalid_value', path: ['agentEgress', 'policy', ...path].join('.'), message,
      })) };
    }
    if (error instanceof DaemonConfigInvalidError) return { ok: false, issues: error.issues };
    const message = error instanceof Error ? error.message : String(error);
    const path = error instanceof ScratchRootPathError ? 'storage.scratchRoot' : '';
    return { ok: false, issues: [{ code: 'invalid_value', path, message }] };
  }
}
