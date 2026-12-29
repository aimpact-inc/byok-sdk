import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '@byok-sdk/platform/internal';
import { formatToml, parseToml, TomlSyntaxError, type TomlTable, type TomlValue } from './toml.js';

/**
 * Single source of truth for projecting the user's own agent rules from the
 * default configuration folder into a managed account's folder before each task
 * (#3561).
 *
 * Shared across accounts (projected fresh before every task, never copied once):
 * - Claude Code (`settings.json`): `permissions` (allow/ask/deny/additionalDirectories/
 *   defaultMode/disableBypassPermissionsMode), `sandbox`, `hooks`, `disableAllHooks`.
 * - Codex (`config.toml`, `hooks.json`, `rules/`): `sandbox_mode`,
 *   `sandbox_workspace_write`, `approval_policy`, `approvals_reviewer`,
 *   `auto_review`, `default_permissions`, `permissions`, `windows`, `hooks`,
 *   sandbox/hook keys under `features`, plus `hooks.json` and a link to `rules/`.
 *
 * Never shared between accounts:
 * - Logins, tokens, credential stores, org/workspace locks (`auth.json`,
 *   `.claude.json`, `.credentials.json`, macOS Keychain, `apiKeyHelper`, `env`,
 *   `forceLoginMethod`, `forceLoginOrgUUID`, `cli_auth_credentials_store`,
 *   `forced_login_method`, `forced_chatgpt_workspace_id`, `chatgpt_base_url`,
 *   `openai_base_url`, `model_providers`, `mcp_servers`).
 * - Account model/tier/profile choices (`model`, `review_model`, `model_provider`,
 *   `model_reasoning_effort`, `service_tier`, `effortLevel`, `profile`, `profiles`).
 * - Per-folder trust (`projects`), user instructions (`CLAUDE.md`, `AGENTS.md`),
 *   session histories, and memories.
 */

export const CLAUDE_SHARED_SETTINGS_KEYS = Object.freeze([
  'permissions',
  'sandbox',
  'hooks',
  'disableAllHooks',
] as const);

export const CODEX_SHARED_CONFIG_KEYS = Object.freeze([
  'sandbox_mode',
  'sandbox_workspace_write',
  'approval_policy',
  'approvals_reviewer',
  'auto_review',
  'default_permissions',
  'permissions',
  'windows',
  'hooks',
] as const);

export const CODEX_SHARED_FEATURE_KEYS = Object.freeze([
  'elevated_windows_sandbox',
  'experimental_windows_sandbox',
  'enable_experimental_windows_sandbox',
  'windows_sandbox_service',
  'use_legacy_landlock',
  'use_linux_sandbox_bwrap',
  'hooks',
  'codex_hooks',
] as const);

export class AccountRulesSyncError extends Error {
  constructor(
    readonly code: 'account_rules_invalid' | 'account_rules_unreadable',
    /** Closed, path-free operator reason suitable for wire decline reporting. */
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(reason, options);
    this.name = 'AccountRulesSyncError';
  }
}

export interface ResolveUserConfigDirOptions {
  readonly platform?: NodeJS.Platform;
  readonly homedir?: () => string;
}

export interface ProjectAccountRulesOptions {
  readonly userConfigDir?: string;
  readonly platform?: NodeJS.Platform;
}

const POSIX_SAFE_UNQUOTED = /^[A-Za-z0-9_./:@%+=,-]+$/u;
const IDENT_CHAR = /^[A-Za-z0-9_]$/u;

function formatPosixUnquoted(dir: string): string {
  return POSIX_SAFE_UNQUOTED.test(dir) ? dir : `'${dir.replaceAll("'", "'\\''")}'`;
}

function formatPosixDoubleQuoted(dir: string): string {
  return dir.replace(/[\\"$`]/gu, '\\$&');
}

function formatWindowsValue(dir: string, inDoubleQuotes: boolean): string {
  if (inDoubleQuotes) return dir;
  return /[\s&|<>^%]/u.test(dir) ? `"${dir}"` : dir;
}

/** Finds the closing `}` of `${VAR}`, `${VAR:-...}`, or `${VAR-...}`, respecting nested `${...}` and quotes. */
function matchBracedExpansion(src: string, start: number, envVar: string, caseInsensitive: boolean, inDoubleQuotes: boolean): number {
  const nameStart = start + 2;
  const candidate = src.slice(nameStart, nameStart + envVar.length);
  if (caseInsensitive ? candidate.toLowerCase() !== envVar.toLowerCase() : candidate !== envVar) return -1;
  let pos = nameStart + envVar.length;
  if (src[pos] === '}') return pos + 1;
  if (src[pos] === ':' && src[pos + 1] === '-') pos += 2;
  else if (src[pos] === '-') pos += 1;
  else return -1;
  let depth = 1;
  let quote: "'" | '"' | null = null;
  while (pos < src.length) {
    const ch = src[pos]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      pos += 1;
      continue;
    }
    if (ch === '\\' && pos + 1 < src.length) {
      pos += 2;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      pos += 1;
      continue;
    }
    if (ch === '"' || (!inDoubleQuotes && ch === "'")) {
      quote = ch;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return pos + 1;
    }
    pos += 1;
  }
  return -1;
}

/**
 * Rewrites primary-directory environment references (`$CLAUDE_CONFIG_DIR` /
 * `$CODEX_HOME`, `${VAR}`, `${VAR:-...}`, and on Windows `%VAR%` / `$env:VAR`)
 * in a projected hook command to `primaryDir`, so user hook scripts keep
 * resolving from the primary config folder while the runtime's own env stays
 * pointed at the secondary account directory.
 */
export function rewriteHookCommand(
  command: string,
  envVar: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  primaryDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const isWin = platform === 'win32';
  const envVarLower = envVar.toLowerCase();
  const format = (inDoubleQuotes: boolean) =>
    isWin ? formatWindowsValue(primaryDir, inDoubleQuotes) : (inDoubleQuotes ? formatPosixDoubleQuoted(primaryDir) : formatPosixUnquoted(primaryDir));
  let out = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length;) {
    const ch = command[i]!;
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      i += 1;
      continue;
    }
    if (!isWin && ch === '\\' && i + 1 < command.length) {
      const next = command[i + 1]!;
      if (quote === null || next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
        out += ch + next;
        i += 2;
        continue;
      }
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      out += ch;
      i += 1;
      continue;
    }
    if (isWin && ch === '%') {
      const end = i + 1 + envVar.length;
      if (command[end] === '%' && command.slice(i + 1, end).toLowerCase() === envVarLower) {
        out += format(quote === '"');
        i = end + 1;
        continue;
      }
    }
    if (ch === '$') {
      if (isWin && command.slice(i + 1, i + 5).toLowerCase() === 'env:') {
        const end = i + 5 + envVar.length;
        const next = command[end];
        if (command.slice(i + 5, end).toLowerCase() === envVarLower && (next === undefined || !IDENT_CHAR.test(next))) {
          out += format(quote === '"');
          i = end;
          continue;
        }
      }
      if (isWin && command.slice(i + 1, i + 6).toLowerCase() === '{env:') {
        const end = i + 6 + envVar.length;
        if (command[end] === '}' && command.slice(i + 6, end).toLowerCase() === envVarLower) {
          out += format(quote === '"');
          i = end + 1;
          continue;
        }
      }
      if (command[i + 1] === '{') {
        const end = matchBracedExpansion(command, i, envVar, isWin, quote === '"');
        if (end !== -1) {
          out += format(quote === '"');
          i = end;
          continue;
        }
      } else {
        const end = i + 1 + envVar.length;
        const next = command[end];
        const slice = command.slice(i + 1, end);
        const matches = isWin ? slice.toLowerCase() === envVarLower : slice === envVar;
        if (matches && (next === undefined || !IDENT_CHAR.test(next))) {
          out += format(quote === '"');
          i = end;
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function rewriteHookCommandsDeep<T>(
  value: T,
  envVar: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME',
  primaryDir: string,
  platform: NodeJS.Platform,
): T {
  if (Array.isArray(value)) {
    return value.map(item => rewriteHookCommandsDeep(item, envVar, primaryDir, platform)) as T;
  }
  if (!isPlainObject(value)) return value;
  const copy = (Object.getPrototypeOf(value) === null ? Object.create(null) : {}) as Record<string, unknown>;
  const isCommandHook = typeof value.command === 'string' && (value.type === undefined || value.type === 'command');
  for (const key of Object.keys(value)) {
    const entry = value[key];
    copy[key] = key === 'command' && isCommandHook
      ? rewriteHookCommand(entry as string, envVar, primaryDir, platform)
      : rewriteHookCommandsDeep(entry, envVar, primaryDir, platform);
  }
  return copy as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Resolves the user's primary configuration folder using the runtime's own env rules. */
export function resolveUserRuntimeConfigDir(
  runtime: 'claude' | 'codex',
  env: Readonly<Record<string, string | undefined>>,
  options: ResolveUserConfigDirOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const envVar = runtime === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  const explicit = env[envVar];
  if (explicit !== undefined && explicit !== '') {
    if (!p.isAbsolute(explicit)) {
      throw new AccountRulesSyncError('account_rules_invalid', `user ${runtime} ${envVar} must be an absolute path`);
    }
    return explicit;
  }
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || (options.homedir ?? os.homedir)();
  if (!home || !p.isAbsolute(home)) {
    throw new AccountRulesSyncError('account_rules_invalid', `user ${runtime} home directory is unavailable`);
  }
  return p.join(home, runtime === 'claude' ? '.claude' : '.codex');
}

/** Projects only the shared rule/sandbox/hook settings from a parsed Claude `settings.json`. */
export function projectClaudeAccountSettings(raw: unknown, options: ProjectAccountRulesOptions = {}): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new AccountRulesSyncError('account_rules_invalid', 'user Claude settings.json must contain a JSON object');
  }
  const platform = options.platform ?? process.platform;
  const projected: Record<string, unknown> = {};
  for (const key of CLAUDE_SHARED_SETTINGS_KEYS) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue;
    const value = raw[key];
    if (key === 'disableAllHooks') {
      if (typeof value !== 'boolean') {
        throw new AccountRulesSyncError('account_rules_invalid', 'user Claude settings.json has a non-boolean disableAllHooks');
      }
      projected[key] = value;
      continue;
    }
    if (!isPlainObject(value)) {
      throw new AccountRulesSyncError('account_rules_invalid', `user Claude settings.json has a non-object ${key}`);
    }
    projected[key] = key === 'hooks' && options.userConfigDir !== undefined
      ? rewriteHookCommandsDeep(value, 'CLAUDE_CONFIG_DIR', options.userConfigDir, platform)
      : value;
  }
  return projected;
}

/** Projects only the shared rule/sandbox/approval/hook settings from a parsed Codex `config.toml`. */
export function projectCodexAccountConfig(raw: TomlTable, options: ProjectAccountRulesOptions = {}): Record<string, TomlValue> {
  const platform = options.platform ?? process.platform;
  const projected: Record<string, TomlValue> = Object.create(null) as Record<string, TomlValue>;
  for (const key of CODEX_SHARED_CONFIG_KEYS) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
      projected[key] = key === 'hooks' && options.userConfigDir !== undefined
        ? rewriteHookCommandsDeep(raw[key]!, 'CODEX_HOME', options.userConfigDir, platform)
        : raw[key]!;
    }
  }
  if (Object.hasOwn(raw, 'features') && raw.features !== undefined) {
    if (!isPlainObject(raw.features)) {
      throw new AccountRulesSyncError('account_rules_invalid', 'user Codex config.toml has a non-table features section');
    }
    const features = raw.features as TomlTable;
    const sharedFeatures: Record<string, TomlValue> = Object.create(null) as Record<string, TomlValue>;
    let hasFeatures = false;
    for (const key of CODEX_SHARED_FEATURE_KEYS) {
      if (Object.hasOwn(features, key) && features[key] !== undefined) {
        sharedFeatures[key] = features[key]!;
        hasFeatures = true;
      }
    }
    if (hasFeatures) projected.features = sharedFeatures;
  }
  return projected;
}

const syncQueues = new Map<string, Promise<unknown>>();

function serializeByDir<T>(dir: string, work: () => Promise<T>): Promise<T> {
  const key = path.resolve(dir);
  const previous = syncQueues.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  const cleanup = next.then(() => undefined, () => undefined);
  syncQueues.set(key, cleanup);
  void cleanup.finally(() => {
    if (syncQueues.get(key) === cleanup) syncQueues.delete(key);
  });
  return next;
}

async function sameDirectory(a: string, b: string): Promise<boolean> {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (resolvedA === resolvedB) return true;
  try {
    return (await fs.realpath(resolvedA)) === (await fs.realpath(resolvedB));
  } catch {
    return false;
  }
}

async function removeStaleEntry(filePath: string): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new AccountRulesSyncError('account_rules_unreadable', 'managed account rule file could not be inspected', { cause: error });
  }
  try {
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      await fs.unlink(filePath);
    } else {
      await fs.rm(filePath, { recursive: true, force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new AccountRulesSyncError('account_rules_unreadable', 'managed account rule file could not be removed', { cause: error });
  }
}

async function writeProjectedBytes(filePath: string, data: Buffer): Promise<void> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      const existing = await fs.readFile(filePath);
      if (existing.equals(data)) return;
    } else if (stat.isDirectory()) {
      await fs.rm(filePath, { recursive: true, force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AccountRulesSyncError('account_rules_unreadable', 'managed account rule file could not be inspected', { cause: error });
    }
  }
  try {
    await atomicWriteFile(filePath, data, { mode: 0o600 });
  } catch (error) {
    throw new AccountRulesSyncError('account_rules_unreadable', 'managed account rule file could not be written', { cause: error });
  }
}

async function readOptionalSourceFile(filePath: string, label: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new AccountRulesSyncError('account_rules_unreadable', `user ${label} could not be read`, { cause: error });
  }
}

async function syncClaudeAccountRules(userConfigDir: string, accountConfigDir: string, platform: NodeJS.Platform): Promise<void> {
  const targetFile = path.join(accountConfigDir, 'settings.json');
  const rawBytes = await readOptionalSourceFile(path.join(userConfigDir, 'settings.json'), 'Claude settings.json');
  if (rawBytes === undefined) {
    await removeStaleEntry(targetFile);
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8').replace(/^\uFEFF/u, ''));
    } catch (error) {
      throw new AccountRulesSyncError('account_rules_invalid', 'user Claude settings.json is not valid JSON', { cause: error });
    }
    const projected = projectClaudeAccountSettings(parsed, { userConfigDir, platform });
    if (Object.keys(projected).length === 0) {
      await removeStaleEntry(targetFile);
    } else {
      await writeProjectedBytes(targetFile, Buffer.from(`${JSON.stringify(projected, null, 2)}\n`, 'utf8'));
    }
  }
  await syncLinkedDirectory(userConfigDir, accountConfigDir, 'hooks', 'Claude hooks', platform);
}

async function syncLinkedDirectory(
  userConfigDir: string,
  accountConfigDir: string,
  name: string,
  label: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const sourceDir = path.resolve(userConfigDir, name);
  const targetLink = path.join(accountConfigDir, name);
  let sourceIsDir = false;
  try {
    sourceIsDir = (await fs.stat(sourceDir)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AccountRulesSyncError('account_rules_unreadable', `user ${label} directory could not be read`, { cause: error });
    }
  }
  if (!sourceIsDir) {
    await removeStaleEntry(targetLink);
    return;
  }
  try {
    const stat = await fs.lstat(targetLink);
    if (stat.isSymbolicLink()) {
      const currentTarget = await fs.readlink(targetLink);
      if (path.resolve(path.dirname(targetLink), currentTarget) === sourceDir) return;
    }
    await removeStaleEntry(targetLink);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new AccountRulesSyncError('account_rules_unreadable', `managed account ${label} link could not be inspected`, { cause: error });
    }
  }
  try {
    await fs.symlink(sourceDir, targetLink, platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    throw new AccountRulesSyncError('account_rules_unreadable', `managed account ${label} link could not be created`, { cause: error });
  }
}

async function syncCodexAccountRules(userConfigDir: string, accountConfigDir: string, platform: NodeJS.Platform): Promise<void> {
  const targetConfig = path.join(accountConfigDir, 'config.toml');
  const rawConfig = await readOptionalSourceFile(path.join(userConfigDir, 'config.toml'), 'Codex config.toml');
  if (rawConfig === undefined) {
    await removeStaleEntry(targetConfig);
  } else {
    let parsed: TomlTable;
    try {
      parsed = parseToml(rawConfig.toString('utf8'));
    } catch (error) {
      const reason = error instanceof TomlSyntaxError
        ? 'user Codex config.toml is not valid TOML'
        : 'user Codex config.toml could not be parsed';
      throw new AccountRulesSyncError('account_rules_invalid', reason, { cause: error });
    }
    const projected = projectCodexAccountConfig(parsed, { userConfigDir, platform });
    const formatted = formatToml(projected);
    if (formatted.length === 0) {
      await removeStaleEntry(targetConfig);
    } else {
      await writeProjectedBytes(targetConfig, Buffer.from(formatted, 'utf8'));
    }
  }

  const targetHooks = path.join(accountConfigDir, 'hooks.json');
  const rawHooks = await readOptionalSourceFile(path.join(userConfigDir, 'hooks.json'), 'Codex hooks.json');
  if (rawHooks === undefined) {
    await removeStaleEntry(targetHooks);
  } else {
    let parsedHooks: unknown;
    try {
      parsedHooks = JSON.parse(rawHooks.toString('utf8').replace(/^\uFEFF/u, ''));
      if (!isPlainObject(parsedHooks)) {
        throw new AccountRulesSyncError('account_rules_invalid', 'user Codex hooks.json must contain a JSON object');
      }
    } catch (error) {
      if (error instanceof AccountRulesSyncError) throw error;
      throw new AccountRulesSyncError('account_rules_invalid', 'user Codex hooks.json is not valid JSON', { cause: error });
    }
    const rewritten = rewriteHookCommandsDeep(parsedHooks, 'CODEX_HOME', userConfigDir, platform);
    await writeProjectedBytes(targetHooks, Buffer.from(`${JSON.stringify(rewritten, null, 2)}\n`, 'utf8'));
  }

  await syncLinkedDirectory(userConfigDir, accountConfigDir, 'rules', 'Codex rules', platform);
  await syncLinkedDirectory(userConfigDir, accountConfigDir, 'hooks', 'Codex hooks', platform);
}

/**
 * Projects the user's own rules from their primary runtime configuration folder
 * into a managed account's folder fresh before a task runs.
 *
 * `env` must be the runtime's base environment *before* `accountEnvironment()`
 * redirects `CLAUDE_CONFIG_DIR` / `CODEX_HOME` to `accountConfigDir`.
 */
export async function syncAccountUserRules(
  runtime: string,
  env: Readonly<Record<string, string | undefined>>,
  accountConfigDir: string,
  options: ResolveUserConfigDirOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (!p.isAbsolute(accountConfigDir)) {
    throw new TypeError('account configuration directory must be an absolute path');
  }
  if (runtime !== 'claude' && runtime !== 'codex') return;
  const userConfigDir = resolveUserRuntimeConfigDir(runtime, env, options);
  if (await sameDirectory(userConfigDir, accountConfigDir)) return;
  await serializeByDir(accountConfigDir, async () => {
    if (runtime === 'claude') {
      await syncClaudeAccountRules(userConfigDir, accountConfigDir, platform);
    } else {
      await syncCodexAccountRules(userConfigDir, accountConfigDir, platform);
    }
  });
}
