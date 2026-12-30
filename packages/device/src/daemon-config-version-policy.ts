import { DAEMON_CONFIG_RUNTIME_IDS } from './daemon-config-runtime-ids.generated.js';
import { type DaemonConfigIssue } from '@byok-sdk/runtime';
import { versionPolicyConfigIssuesFor } from '@byok-sdk/runtime/internal';

/**
 * Semantic checks the generated JSON schema cannot express (#1103): a
 * component-boundary prefix, no duplicate spec, and - should a descriptor
 * default ever be configured here - no SDK-level block. `config check` and
 * daemon construction share this one function.
 */
export function versionPolicyConfigIssues(config: unknown): DaemonConfigIssue[] {
  return versionPolicyConfigIssuesFor(config, DAEMON_CONFIG_RUNTIME_IDS);
}
