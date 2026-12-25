import type { LocalAgentReleaseIdentity } from '../../release-identity.js';
import { DaemonConfigInvalidError } from '../../daemon-config-invalid-error.js';
import type { RuntimeAdapter } from '../../types.js';
import { AgentEgressPolicyError, resolveAgentEgressPolicy } from '../agent-egress-policy.js';
import { resolveDaemonConfig } from '../create-daemon/config.js';
import { resolveDaemonOperationalConfig } from '../create-daemon/operational-config.js';
import { duplicateAdapterIdIssues, injectedAdapterConfigConflicts } from '../create-daemon/support.js';
import { buildRuntimeAdapters } from '../../adapters/runtime-adapters.js';
import { runtimeEnvironmentPolicyIssues } from '../../runtime-contract/runtime-config.js';
import type { DaemonConfig } from '../create-daemon.js';
import { resolveStorageConfig } from '../retention/config.js';
import { ScratchRootPathError } from '../retention/scratch.js';
import { DeviceStore } from '../store.js';
import { describeEffectiveDaemonConfig, type DaemonEffectiveConfig } from './effective.js';
import { toolAuthorizationIssues } from './static-tool-authorization.js';
import { validateDaemonConfig, type DaemonConfigIssue, type DaemonConfigSource } from './validate.js';
import { versionPolicyConfigIssues } from '../../daemon-config-version-policy.js';
import { isPairingText, PAIR_REQUEST_DEVICE_NAME_MAX_LENGTH } from '@byok-sdk/protocol';

export interface DaemonConfigCheckOptions {
  readonly source: DaemonConfigSource;
  /**
   * `cli`: the distribution's release identity, added after validation,
   * because a config file must not carry `localAgentRelease`.
   */
  readonly localAgentRelease?: LocalAgentReleaseIdentity;
  /** The adapters a Host passes to `createDaemonWithAdapters`. Absent: the set `createDaemon` builds. */
  readonly adapters?: readonly RuntimeAdapter[];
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
  if (options.adapters !== undefined) {
    const conflicts = injectedAdapterConfigConflicts(input as object);
    if (conflicts.length > 0) {
      return { ok: false, issues: conflicts.map(({ key, message }): DaemonConfigIssue => ({ code: 'invalid_value', path: key, message })) };
    }
    const duplicateIssues = duplicateAdapterIdIssues(options.adapters);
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
    const environmentIssues = runtimeEnvironmentPolicyIssues(config);
    if (environmentIssues.length > 0) return { ok: false, issues: environmentIssues };
    const adapters = options.adapters ?? buildRuntimeAdapters(config, scope.piByokLauncher);
    const runtimeSource = options.adapters === undefined ? 'sdk-built' : 'injected';
    const authorizationIssues = toolAuthorizationIssues(config, adapters, runtimeSource);
    if (authorizationIssues.length > 0) return { ok: false, issues: authorizationIssues };
    const effective = describeEffectiveDaemonConfig({
      config, memoryHelper: scope.memoryHelper,
      agentMemoryMcpAdmission: scope.agentMemoryMcpAdmission, storeDir, scratchRoot: storage.scratchRoot,
      adapters, runtimeSource,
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
