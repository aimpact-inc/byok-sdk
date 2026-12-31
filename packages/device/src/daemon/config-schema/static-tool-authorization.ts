import { toolAuthorizationMode } from '@byok-sdk/runtime/internal';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';
import type { DaemonConfig } from '../create-daemon.js';
import type { DaemonEffectiveRuntime } from './effective.js';
import type { DaemonConfigIssue } from './validate.js';

/**
 * The construction checks of a `DaemonConfig.toolAuthorization` policy
 * (#1094), which need the daemon's adapters. Daemon construction throws
 * them as a `DaemonConfigInvalidError`; `checkDaemonConfig` reports them.
 *
 * - A `byRuntime` key must name a runtime of this daemon: it is a permission
 *   setting, and a misspelled key would leave that runtime on `default`.
 * - A runtime whose mode resolves to `auto` must declare
 *   `toolAuthorizationAuto`; otherwise every offer to it would be declined.
 *   A runtime with no selection mode receives no offer, so its mode is not
 *   checked.
 */
export function toolAuthorizationIssues(
  config: Pick<DaemonConfig, 'toolAuthorization'>,
  adapters: readonly RuntimeAdapter[],
  runtimeSource: DaemonEffectiveRuntime['source'],
): DaemonConfigIssue[] {
  const policy = config.toolAuthorization;
  if (policy === undefined) return [];
  const issues: DaemonConfigIssue[] = [];
  const ids = adapters.map((adapter) => adapter.descriptor.id);
  for (const key of Object.keys(policy.byRuntime ?? {})) {
    if (ids.includes(key)) continue;
    const path = `toolAuthorization.byRuntime.${key}`;
    issues.push({
      code: 'invalid_value', path,
      message: `DaemonConfig.${path} names no runtime of this daemon (runtimes: ${ids.length === 0 ? 'none' : ids.join(', ')})`,
    });
  }
  for (const adapter of adapters) {
    if (adapter.descriptor.selectionModes.length === 0) continue;
    const id = adapter.descriptor.id;
    const mode = toolAuthorizationMode(policy, id);
    const path = policy.byRuntime !== undefined && Object.hasOwn(policy.byRuntime, id) ? `toolAuthorization.byRuntime.${id}` : 'toolAuthorization.default';
    if (mode !== 'auto' || adapter.descriptor.capabilities.toolAuthorizationAuto === true) continue;
    const remove = runtimeSource === 'sdk-built' ? `remove ${id} from runtimeAllowlist` : `do not pass the ${id} adapter`;
    issues.push({
      code: 'invalid_value', path,
      message: `DaemonConfig.${path} gives runtime ${id} the auto mode, which ${id} does not support (no toolAuthorizationAuto); set toolAuthorization.byRuntime.${id} to "all" or ${remove}`,
    });
  }
  return issues;
}
