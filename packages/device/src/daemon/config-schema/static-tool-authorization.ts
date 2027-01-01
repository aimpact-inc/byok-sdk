import { toolAuthorizationMode } from '@byok-sdk/brain/internal';
import type { BrainAdapter } from '@byok-sdk/brain/internal';
import type { DaemonConfig } from '../create-daemon.js';
import type { DaemonEffectiveBrain } from './effective.js';
import type { DaemonConfigIssue } from './validate.js';

/**
 * The construction checks of a `DaemonConfig.toolAuthorization` policy
 * (#1094), which need the daemon's adapters. Daemon construction throws
 * them as a `DaemonConfigInvalidError`; `checkDaemonConfig` reports them.
 *
 * - A `byBrain` key must name a brain of this daemon: it is a permission
 *   setting, and a misspelled key would leave that runtime on `default`.
 * - A brain whose mode resolves to `auto` must declare
 *   `toolAuthorizationAuto`; otherwise every offer to it would be declined.
 *   A brain with no selection mode receives no offer, so its mode is not
 *   checked.
 */
export function toolAuthorizationIssues(
  config: Pick<DaemonConfig, 'toolAuthorization'>,
  adapters: readonly BrainAdapter[],
  brainSource: DaemonEffectiveBrain['source'],
): DaemonConfigIssue[] {
  const policy = config.toolAuthorization;
  if (policy === undefined) return [];
  const issues: DaemonConfigIssue[] = [];
  const ids = adapters.map((adapter) => adapter.descriptor.id);
  for (const key of Object.keys(policy.byBrain ?? {})) {
    if (ids.includes(key)) continue;
    const path = `toolAuthorization.byBrain.${key}`;
    issues.push({
      code: 'invalid_value', path,
      message: `DaemonConfig.${path} names no brain of this daemon (brains: ${ids.length === 0 ? 'none' : ids.join(', ')})`,
    });
  }
  for (const adapter of adapters) {
    if (adapter.descriptor.selectionModes.length === 0) continue;
    const id = adapter.descriptor.id;
    const mode = toolAuthorizationMode(policy, id);
    const path = policy.byBrain !== undefined && Object.hasOwn(policy.byBrain, id) ? `toolAuthorization.byBrain.${id}` : 'toolAuthorization.default';
    if (mode !== 'auto' || adapter.descriptor.capabilities.toolAuthorizationAuto === true) continue;
    const remove = brainSource === 'sdk-built' ? `remove ${id} from brainAllowlist` : `do not pass the ${id} adapter`;
    issues.push({
      code: 'invalid_value', path,
      message: `DaemonConfig.${path} gives brain ${id} the auto mode, which ${id} does not support (no toolAuthorizationAuto); set toolAuthorization.byBrain.${id} to "all" or ${remove}`,
    });
  }
  return issues;
}
