import { checkDaemonConfig, type DaemonConfigCheck } from '../../daemon/config-schema/check.js';
import type { DaemonEffectiveConfig } from '@byok-sdk/device';
import { formatRunWithoutAsking } from '../../diagnostics/format.js';
import { readConfigFile } from '../config.js';
import { OFFICIAL_LOCAL_AGENT_RELEASE } from '../official-release.js';
import { type BrainEnvironmentPolicy } from '@byok-sdk/brain';
import { assertBrainEnvironmentPolicy } from '@byok-sdk/brain/internal';

export interface ConfigCheckOptions {
  readonly json: boolean;
}

export interface ConfigCheckDeps {
  log?: (line: string) => void;
}

/**
 * `byok-agent config check` (#1094): validates a config file with the shared
 * validator, as `start` would load it, and prints the effective values the
 * daemon would run with. Returns the exit code: 1 on any issue, an unknown
 * field included; otherwise 0.
 *
 * #1095: the check prints the file's top-level `brainEnvironment` policy,
 * the default of every brain `start` builds; #1759: it also prints each
 * built brain's effective policy, `brains.<id>.brainEnvironment` where
 * set. The names they yield come from the user's login shell, which a check
 * never runs: `doctor` reads them from the running daemon.
 */
export function runConfigCheckCommand(configPath: string, options: ConfigCheckOptions, deps: ConfigCheckDeps = {}): number {
  const log = deps.log ?? ((line: string) => console.log(line));
  const { $schema: _schema, ...input } = readConfigFile(configPath);
  const check = checkDaemonConfig(input, { source: 'cli', localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE });
  const { ok } = check;
  const brainEnvironment = check.effective === undefined ? undefined : effectiveBrainEnvironmentPolicy(input.brainEnvironment);
  if (options.json) {
    log(JSON.stringify({
      ok, config: configPath, issues: check.issues,
      ...(check.effective === undefined ? {} : { effective: check.effective }),
      ...(brainEnvironment === undefined ? {} : { brainEnvironment }),
    }, null, 2));
  } else {
    for (const line of formatConfigCheck(configPath, check)) log(line);
    if (brainEnvironment !== undefined) log(`  brain environment: ${formatBrainEnvironmentPolicy(brainEnvironment)}`);
  }
  return ok ? 0 : 1;
}

export function formatConfigCheck(configPath: string, check: DaemonConfigCheck): string[] {
  const lines = [`config: ${configPath}`];
  for (const issue of check.issues) lines.push(`  ${issue.path === '' ? '(root)' : issue.path}: ${issue.message}`);
  const errors = check.issues.length;
  lines.push(`result: ${check.ok ? 'ok' : 'invalid'} (${errors} error${errors === 1 ? '' : 's'})`);
  if (check.effective !== undefined) lines.push(...formatEffectiveConfig(check.effective));
  return lines;
}

/** The validated policy with its base spelled out. The check passed, so the adapters built from it accepted it. */
function effectiveBrainEnvironmentPolicy(value: unknown): BrainEnvironmentPolicy {
  const policy = assertBrainEnvironmentPolicy(value, 'brainEnvironment');
  return policy.base === 'allowlist' ? policy : { base: 'login-shell', ...policy };
}

function formatBrainEnvironmentPolicy(policy: BrainEnvironmentPolicy): string {
  const list = (names: readonly string[] | undefined): string => names === undefined || names.length === 0 ? '(none)' : names.join(',');
  const allow = policy.base === 'allowlist' ? ` allow=${list(policy.allow)}` : '';
  return `base=${policy.base ?? 'login-shell'}${allow} pass=${list(policy.pass)} (names: byok-agent doctor, from the running daemon)`;
}

function formatEffectiveConfig(effective: DaemonEffectiveConfig): string[] {
  const { directories, memory, toolAuthorization } = effective;
  const scratch = directories.scratchRoot;
  const budget = scratch.socketPathMaximumBytes === undefined
    ? `${scratch.socketPathBytes} bytes, no socket path limit`
    : `${scratch.socketPathBytes} of at most ${scratch.socketPathMaximumBytes} bytes for brain sockets`;
  const helper = memory.helper.state === 'resolved' ? `resolved ${memory.helper.path}`
    : memory.helper.state === 'missing' ? `missing: ${memory.helper.reason}` : memory.helper.state;
  const lines = [
    `effective values (schema v${effective.schemaVersion}):`,
    `  storeDir:          ${directories.storeDir.path} (${directories.storeDir.source})`,
    `  hostStorageRoot:   ${directories.hostStorageRoot ?? '(no agentHome)'}`,
    ...(directories.agentHomes === undefined ? [] : [`  Agent homes:       ${directories.agentHomes}`]),
    `  scratch root:      ${scratch.path} (${scratch.source}; ${budget})`,
    `  memory MCP:        ${memory.mcp} (helper: ${helper})`,
    '  MCP servers:',
    ...effective.mcpServers.map((server) => `    ${server.name} [${server.kind}] ${server.mount}: ${server.detail}`),
    '  brains:',
    ...effective.brains.map((brain) => {
      const isolation = brain.isolation === undefined ? '' : ` ${Object.entries(brain.isolation).map(([key, value]) => `${key}=${value}`).join(' ')}`;
      const line = `    ${brain.id} [${brain.source}] auto ${brain.toolAuthorizationAuto ? 'supported' : 'unsupported'}${isolation}`;
      return brain.brainEnvironment === undefined ? [line] : [line, `      environment: ${formatBrainEnvironmentPolicy(brain.brainEnvironment)}`];
    }).flat(),
    `  tool authorization: ${toolAuthorization.mode} (local tool approval: ${toolAuthorization.localToolApproval})`,
    ...formatRunWithoutAsking(effective.runWithoutAsking === true, effective.brains).map(line => `  ${line}`),
  ];
  return lines;
}
