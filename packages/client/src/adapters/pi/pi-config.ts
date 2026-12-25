import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { HarnessSelection, ProviderProfileBinding } from '../../runtime-contract/types.js';
import type { ExecutionScratch } from '../../daemon/retention/scratch.js';
import { McpAuthorityError } from '../../mcp/authority-error.js';
import { projectMcpTools, qualifiedMcpToolName } from '../../mcp/projection.js';
import type { RuntimeEnvironment } from '../../runtime/environment.js';
import { RuntimeExecutionFailure, RuntimeStartupDisposalFailure, isRuntimeStartupDisposalFailure } from '../../runtime-failure.js';
import { isReservedMcpServerName } from '../../sdk-reserved-mcp.js';
import type { McpServerConfig, McpToolsetToolObservation, RuntimeInputImage } from '../../types.js';
import type { PiByokLauncherConfig } from './pi-adapter.js';
import type { ResolvedBin } from './resolve-bin.js';
import type { PiRpcClient, PiRpcMessage } from './rpc-client.js';

const execFileAsync = promisify(execFile);
export const DETECT_TIMEOUT_MS = 5_000;
/** The launcher loads the whole Host bundle before it checks the profile; a slow or busy machine needs more than a version probe does. */
const PROFILE_ADMISSION_TIMEOUT_MS = 30_000;

/** The variable Pi reads its asset root from; the SDK writes it from `PiAdapterOptions.packageDir` only. */
export const PI_PACKAGE_DIR_ENV = 'PI_PACKAGE_DIR';

function isPiPackageDirName(name: string): boolean {
  return (process.platform === 'win32' ? name.toUpperCase() : name) === PI_PACKAGE_DIR_ENV;
}

/** `env` with every `PI_PACKAGE_DIR` replaced by `packageDir`, or removed. */
export function withPiPackageDirEnv<T extends string | undefined>(env: Readonly<Record<string, T>>, packageDir: string | undefined): Record<string, T | string> {
  const result: Record<string, T | string> = Object.fromEntries(Object.entries(env).filter(([name]) => !isPiPackageDirName(name)));
  if (packageDir !== undefined) result[PI_PACKAGE_DIR_ENV] = packageDir;
  return result;
}

/** {@link withPiPackageDirEnv} over a built environment and its report. */
export function withPiPackageDir(environment: RuntimeEnvironment, packageDir: string | undefined): RuntimeEnvironment {
  const env = withPiPackageDirEnv(environment.env, packageDir);
  const names = environment.report.names.filter(({ name }) => !isPiPackageDirName(name));
  const removed = [...environment.report.removed];
  if (packageDir !== undefined) names.push({ name: PI_PACKAGE_DIR_ENV, source: 'sdk' });
  for (const { name } of environment.report.names) {
    if (isPiPackageDirName(name) && !Object.hasOwn(env, name)) removed.push({ name, rule: 'conflict' });
  }
  const byName = (a: { name: string }, b: { name: string }): number => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  return { env, report: { names: names.sort(byName), removed: removed.sort(byName) } };
}

export function validatePiByokLauncherConfig(
  launcher: PiByokLauncherConfig | undefined,
): void {
  if (launcher === undefined) return;

  for (const [field, value] of [
    ['command', launcher.command],
    ['profileDbPath', launcher.profileDbPath],
    ['sessionDir', launcher.sessionDir],
  ] as const) {
    if (value.trim().length === 0 || /[\u0000\r\n]/u.test(value)) {
      throw new Error(`DaemonConfig.piByokLauncher.${field} must be a non-empty single-line string`);
    }
  }
  if (!isAbsolute(launcher.profileDbPath) || !isAbsolute(launcher.sessionDir)) {
    throw new Error(
      'DaemonConfig.piByokLauncher profileDbPath and sessionDir must be absolute paths',
    );
  }
  if (launcher.macosKeychainPath !== undefined && (
    launcher.macosKeychainPath.trim().length === 0 ||
    /[\u0000\r\n]/u.test(launcher.macosKeychainPath)
  )) {
    throw new Error(
      'DaemonConfig.piByokLauncher.macosKeychainPath must be a non-empty single-line string',
    );
  }
  if (launcher.macosKeychainPath !== undefined && !isAbsolute(launcher.macosKeychainPath)) {
    throw new Error(
      'DaemonConfig.piByokLauncher.macosKeychainPath must be an absolute path',
    );
  }
  if (launcher.secretServicePrefix !== undefined && (
    launcher.secretServicePrefix.trim().length === 0 ||
    /[\u0000\r\n]/u.test(launcher.secretServicePrefix)
  )) {
    throw new Error(
      'DaemonConfig.piByokLauncher.secretServicePrefix must be a non-empty single-line string',
    );
  }
  const reserved = new Set([
    '--',
    '--pi-bin',
    '--pi-entry',
    '--pi-cwd',
    '--pi-fixed-args',
    '--pi-projection-dir',
    '--pi-config-digest',
    '--runtime-entry',
    '--profile-db',
    '--session-dir',
    '--macos-keychain-path',
    '--secret-service-prefix',
    '--provider',
    '--model',
    '--profile-revision',
    '--profile-hash',
    '--required-capabilities',
    '--validate-only',
  ]);
  const conflicting = launcher.args?.find((arg) => reserved.has(arg));
  if (conflicting !== undefined) {
    throw new Error(
      `DaemonConfig.piByokLauncher.args must not override reserved launcher argument ${conflicting}`,
    );
  }
  const invalidArg = launcher.args?.find((arg) => arg.length === 0 || /[\u0000\r\n]/u.test(arg));
  if (invalidArg !== undefined) {
    throw new Error('DaemonConfig.piByokLauncher.args must contain only non-empty single-line strings');
  }
}

export async function validateProviderProfileBindingWithLauncher(
  binding: ProviderProfileBinding,
  launcher: PiByokLauncherConfig,
  modelId: string | undefined,
): Promise<void> {
  await execFileAsync(launcher.command, [
    ...(launcher.args ?? []),
    '--pi-bin', process.execPath,
    // Admission runs at prepare(), before either lane is chosen, and it never
    // spawns a child — so it asks the rpc entry's question, which is the
    // profile admission both lanes share. The prepared entry's additional
    // support-set refusals are stated by the launch invocation itself, which
    // passes `--runtime-entry pi-prepared` and refuses before any host exists.
    '--runtime-entry', 'pi-rpc',
    '--profile-db', launcher.profileDbPath,
    '--session-dir', launcher.sessionDir,
    '--provider', binding.profileRef,
    ...(modelId === undefined ? [] : ['--model', modelId]),
    '--profile-revision', binding.profileRevision,
    '--profile-hash', binding.profileHash,
    '--required-capabilities', JSON.stringify(binding.requiredCapabilities),
    '--validate-only', 'true',
    ...(launcher.macosKeychainPath !== undefined
      ? ['--macos-keychain-path', launcher.macosKeychainPath]
      : []),
    ...(launcher.secretServicePrefix
      ? ['--secret-service-prefix', launcher.secretServicePrefix]
      : []),
  ], { timeout: PROFILE_ADMISSION_TIMEOUT_MS });
}

export function buildPiByokLauncherArgs(
  launcher: PiByokLauncherConfig,
  providerProfile: Readonly<Omit<ProviderProfileBinding, 'requiredCapabilities'> & {
    requiredCapabilities: readonly ProviderProfileBinding['requiredCapabilities'][number][];
  }>,
  profileModelId: string | undefined,
): string[] {
  return [
    '--profile-db',
    launcher.profileDbPath,
    '--session-dir',
    launcher.sessionDir,
    ...(launcher.macosKeychainPath !== undefined
      ? ['--macos-keychain-path', launcher.macosKeychainPath]
      : []),
    ...(launcher.secretServicePrefix
      ? ['--secret-service-prefix', launcher.secretServicePrefix]
      : []),
    '--provider', providerProfile.profileRef,
    ...(profileModelId === undefined ? [] : ['--model', profileModelId]),
    '--profile-revision', providerProfile.profileRevision,
    '--profile-hash', providerProfile.profileHash,
    '--required-capabilities', JSON.stringify(providerProfile.requiredCapabilities),
    '--validate-only', 'false',
  ];
}

/** Package scripts require an interpreter; explicit executable overrides do not. */
export function piInvocation(bin: ResolvedBin): { command: string; entry?: string } {
  return bin.source === 'package'
    ? { command: process.execPath, entry: bin.command }
    : { command: bin.command };
}

/** A start request pi's own exit ended is `runtime_exited`. Read before disposal, whose termination also closes the client. */
export function startupExit(rpc: PiRpcClient) {
  return rpc.processExited ? { class: 'runtime_exited' as const } : undefined;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function disposePiStartup(rpc: PiRpcClient | undefined, scratch: ExecutionScratch, cause?: unknown): Promise<void> {
  const retry = async (): Promise<void> => {
    if (isRuntimeStartupDisposalFailure(cause)) await cause.retryDisposal();
    await rpc?.dispose();
    await scratch.release();
  };
  try { await retry(); }
  catch (error) { throw new RuntimeStartupDisposalFailure(retry, { cause: new AggregateError([cause, error], 'Pi startup disposal did not complete') }); }
}

export function authorityFailure(reason: string, cause?: unknown): RuntimeExecutionFailure {
  return new RuntimeExecutionFailure(
    { phase: 'start', retry: 'non-retryable', reason },
    ...(cause === undefined ? [] : [{ cause }]),
  );
}

/**
 * The qualified MCP tool names pi registers for one task, as one comparable
 * string, or the reason the observation cannot be registered.
 *
 * Every projected host toolset server must arrive with a daemon observation,
 * and the observation may name no server the task was not given. SDK-reserved
 * helpers carry their own fixed tools and are never observed.
 */
export function piMcpToolNames(
  servers: Readonly<Record<string, McpServerConfig>> | undefined,
  observation: McpToolsetToolObservation | undefined,
): { readonly ok: true; readonly names: string } | { readonly ok: false; readonly reason: string } {
  const projected = Object.keys(servers ?? {}).filter((name) => !isReservedMcpServerName(name)).sort();
  const observed = observation ?? {};
  const unexpected = Object.keys(observed).filter((name) => !projected.includes(name)).sort();
  if (unexpected.length > 0) {
    return { ok: false, reason: `observed MCP server(s) [${unexpected.join(', ')}] are not projected for this task` };
  }
  const missing = projected.filter((name) => (observed[name]?.tools.length ?? 0) === 0);
  if (missing.length > 0) {
    return { ok: false, reason: `no tools/list observation for projected MCP toolset server(s) [${missing.join(', ')}]` };
  }
  try {
    const names = projectMcpTools(observed).map((tool) => qualifiedMcpToolName(tool.serverName, tool.toolName));
    return { ok: true, names: names.join('\n') };
  } catch (error) {
    if (error instanceof McpAuthorityError) return { ok: false, reason: error.message };
    throw error;
  }
}

export function isPiCatalogRow(value: unknown): value is { provider: string; id: string; name: string } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const { provider, id, name } = value as Record<string, unknown>;
  return typeof provider === 'string' && provider.length > 0 && !provider.includes('/')
    && typeof id === 'string' && id.length > 0 && !id.startsWith('--')
    && [...`${provider}${id}`].every(character => character >= ' ' && character.charCodeAt(0) !== 127) && typeof name === 'string';
}

/** Compares every part of a prepared Pi profile binding. */
export function samePiProfile(selection: HarnessSelection | undefined, profile: Readonly<Omit<ProviderProfileBinding, 'requiredCapabilities'> & {
  requiredCapabilities: readonly ProviderProfileBinding['requiredCapabilities'][number][];
}> | undefined, modelId: string | undefined): boolean {
  if (selection === undefined || profile === undefined) return selection === undefined && profile === undefined;
  if (selection.mode !== 'byok-profile') return false;
  const binding = selection.providerProfile;
  return binding.profileRef === profile.profileRef && binding.profileRevision === profile.profileRevision
    && binding.profileHash === profile.profileHash && selection.modelId === modelId
    && binding.requiredCapabilities.length === profile.requiredCapabilities.length
    && binding.requiredCapabilities.every((capability, index) => capability === profile.requiredCapabilities[index]);
}

export async function piImageFields(images: readonly RuntimeInputImage[] | undefined) {
  if (images === undefined) return {};
  return { images: await Promise.all(images.map(async image => ({
    type: 'image' as const,
    mimeType: image.mediaType,
    data: (await fs.readFile(image.path)).toString('base64'),
  }))) };
}

/** How Pi accepted a `prompt`; undefined for a response that names none of the three. */
export function piPromptDisposition(response: PiRpcMessage): 'started' | 'queued' | 'handled' | undefined {
  const disposition = (response.data as { disposition?: unknown } | undefined)?.disposition;
  return disposition === 'started' || disposition === 'queued' || disposition === 'handled' ? disposition : undefined;
}
