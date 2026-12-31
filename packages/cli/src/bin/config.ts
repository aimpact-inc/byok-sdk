import { readFileSync } from 'node:fs';
import type { DeviceEngineOptions } from '@byok-sdk/device';
import { DeviceStore } from '@byok-sdk/device';
import { validateDaemonConfig } from '@byok-sdk/device/internal';
import { OFFICIAL_LOCAL_AGENT_RELEASE } from './official-release.js';

/**
 * Shared CLI plumbing: config-file loading and a tiny hand-rolled arg
 * parser. Deliberately no arg-parsing library — every subcommand in this
 * bin has at most one or two flags, so a generic parser would be more
 * machinery than the surface it serves. See `byok-agent.ts`'s header
 * comment for the overall command/read-model design this supports.
 */

/**
 * Thrown by {@link loadConfig} on a missing/unreadable/invalid config.
 * Never calls `process.exit` itself (unlike the pre-M3-2b bin, which did) —
 * every caller, including tests, controls its own exit behavior; only
 * `byok-agent.ts`'s top-level `main().catch(...)` turns this into a clean
 * stderr message + `exit(1)`.
 */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

type CliConfigInput = Omit<DeviceEngineOptions, 'localAgentRelease' | 'resolveOfferOptions'>;

/**
 * The parsed JSON of a config file, or `{}` without a path. Not validated:
 * {@link loadConfig} and `config check` validate it.
 */
export function readConfigFile(configPath: string | undefined): Record<string, unknown> {
  if (!configPath) return {};
  let raw: string;
  try {
    raw = readFileSync(configPath, 'utf8');
  } catch {
    throw new ConfigError(`could not read config at "${configPath}"; check the path and read permissions`);
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    // SyntaxError.message may quote the config contents; the path and fixed
    // failure category are sufficient for the operator to repair the file.
    throw new ConfigError(`config at "${configPath}" is not valid JSON`);
  }
}

/**
 * Loads a `DaemonConfig` from a JSON file, if given, merged with explicit
 * overrides (e.g. `pair`'s `--server`). Every subcommand in this bin —
 * including the read-only ones (`status`/`runtimes`/`tasks`) — loads
 * config the same way: they all need `productId`/`storeDir`/`branding`/
 * `runtimeAllowlist` from the same one product install, so there is only
 * ever one config shape to reason about.
 *
 * Validated by the shared {@link validateDaemonConfig} as a `cli` config:
 * any issue, an unknown field included, throws a {@link ConfigError}.
 */
export function loadConfig(configPath: string | undefined, overrides: Partial<CliConfigInput> = {}): Omit<DeviceEngineOptions, 'resolveOfferOptions'> {
  const { $schema: _schema, ...base } = readConfigFile(configPath);
  const merged: Record<string, unknown> = { ...base, ...overrides };
  const { issues } = validateDaemonConfig(merged, { source: 'cli' });
  if (issues.length > 0) throw new ConfigError(issues.map((issue) => issue.message).join('; '));
  return { ...merged, localAgentRelease: OFFICIAL_LOCAL_AGENT_RELEASE } as Omit<DeviceEngineOptions, 'resolveOfferOptions'>;
}

/**
 * Same `storeDir` resolution `openDevice` uses internally
 * (`DeviceStore.resolveDir`, whose default is `defaultStoreDir`) — reused
 * here, not reimplemented, so a query
 * subcommand always looks in the exact same place `openCliDevice` would persist to.
 */
export function resolveStoreDir(config: Pick<DeviceEngineOptions, 'storeDir' | 'productId'>): string {
  return DeviceStore.resolveDir(config.productId, config.storeDir);
}

/** Value following `flag` in `args` (e.g. `--config <path>`), or `undefined`. */
export function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  const value = idx >= 0 ? args[idx + 1] : undefined;
  return value !== undefined && !value.startsWith('--') ? value : undefined;
}

/** Whether a bare boolean flag (e.g. `--follow`, `--yes`) is present anywhere in `args`. */
export function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

/**
 * Positional (non-flag) arguments, in order, with a fixed set of known
 * `--flag <value>` pairs removed (flag AND its value). Bare boolean flags
 * (e.g. `--follow`/`--yes`) are handled separately via {@link hasFlag} and
 * don't need to be named here unless they'd otherwise be mistaken for a
 * positional. Order-independent: `pair CODE --server URL` and
 * `pair --server URL CODE` both yield `["CODE"]`.
 */
export function positionalArgs(args: string[], valueFlags: string[] = []): string[] {
  const result: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (valueFlags.includes(arg)) {
      i++; // also skip the value that belongs to this flag
      continue;
    }
    result.push(arg);
  }
  return result;
}
