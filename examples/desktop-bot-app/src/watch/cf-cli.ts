/**
 * Cloudflare `cf` CLI provisioning, native device-code login (`cf auth login --no-browser`), status (`cf auth whoami`),
 * logout (`cf auth logout`), and Worker deployment / secret changes for the custody role (ADR-058 D1, D5, D7).
 *
 * Invariants:
 * - No Cloudflare API token is ever accepted, stored, or forwarded by this module. `cf` owns its own login state.
 * - `cf` requires Node (`npm install --global cf@<pinned>`), never Bun.
 * - Secret values passed to `putSecret` travel only on child stdin (never argv) and are scrubbed from every error message.
 */
import { execFile, spawn } from 'node:child_process';
import { constants, existsSync, readFileSync } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WatchTemplate } from '@byok-sdk/watch-worker/custody';
import { CLOUDFLARE_CLI_SKILL_ID } from '../host/settings/skills-controller.ts';
import { npmNodeInvocation } from '../host/tools/npm-cli.ts';
import type { CloudflareAccountInfo, CloudflareAuthState } from '../host/watch/types.ts';
import cfPin from './cf-pin.json' with { type: 'json' };
import { ACCOUNT_ID, CloudflareCustodyError } from './custody/protocol.ts';

export { CLOUDFLARE_CLI_SKILL_ID, npmNodeInvocation };

const runFile = promisify(execFile);

/** Pinned npm package and exact version for the Host-installed `cf` CLI (`src/watch/cf-pin.json`). */
export const CF_CLI_PIN: { readonly package: string; readonly version: string } = cfPin;

/** Dashboard link for removing the Worker manually after disconnect (ADR-058 D5). */
export const CLOUDFLARE_DASHBOARD_WORKERS_URL = 'https://dash.cloudflare.com/?to=/:account/workers-and-pages';

/** Usage note written into the Host-owned `cloudflare-cli` skill directory for reader Turns. */
export const CLOUDFLARE_CLI_SKILL_MD = `---
name: ${CLOUDFLARE_CLI_SKILL_ID}
description: Use the Host-installed Cloudflare cf CLI for Cloudflare Workers and account tasks.
---
The Host installs the official Cloudflare CLI (\`cf\`) on \`PATH\`.

- Check sign-in status with \`cf auth whoami\`.
- Run read-only commands (\`cf cli search\`, listing resources, inspecting Workers) freely.
- Never run \`cf auth login\` or \`cf auth logout\` or try to read credentials; direct the owner to Settings > Connectors > Cloudflare.
- Mutating Cloudflare operations (deploying Workers, updating secrets, deleting resources) require owner approval.
`;

/** How the Host or custody role launches `cf` (or a fake `cf` in tests). */
export interface CfCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
}

/** Host-owned install layout for `cf` and its usage skill under `hostStorageRoot`. */
export interface CfInstallLayout {
  readonly prefix: string;
  readonly binDir: string;
  readonly executable: string;
  readonly packageJson: string;
  readonly skillDir: string;
  readonly skillFile: string;
}

export function cfInstallLayout(hostStorageRoot: string, platform: NodeJS.Platform = process.platform): CfInstallLayout {
  const prefix = path.join(hostStorageRoot, 'host', 'tools', 'cf');
  const binDir = platform === 'win32' ? prefix : path.join(prefix, 'bin');
  const executable = path.join(binDir, platform === 'win32' ? 'cf.cmd' : 'cf');
  const packageJson = platform === 'win32'
    ? path.join(prefix, 'node_modules', CF_CLI_PIN.package, 'package.json')
    : path.join(prefix, 'lib', 'node_modules', CF_CLI_PIN.package, 'package.json');
  const skillDir = path.join(hostStorageRoot, 'host', 'skills', CLOUDFLARE_CLI_SKILL_ID);
  return { prefix, binDir, executable, packageJson, skillDir, skillFile: path.join(skillDir, 'SKILL.md') };
}

/** Ensures the Host-owned `cloudflare-cli` skill directory and `SKILL.md` exist with safe permissions. */
export async function ensureCloudflareSkill(skillDir: string): Promise<string> {
  await mkdir(skillDir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(skillDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Cloudflare skill path ${skillDir} is not a real directory`);
  }
  const skillFile = path.join(skillDir, 'SKILL.md');
  const existing = await readFile(skillFile, 'utf8').catch(() => undefined);
  if (existing !== CLOUDFLARE_CLI_SKILL_MD) {
    await writeFile(skillFile, CLOUDFLARE_CLI_SKILL_MD, { mode: 0o600 });
  }
  return skillDir;
}

async function readInstalledPackageVersion(packageJsonPath: string): Promise<string | undefined> {
  const manifest = await readFile(packageJsonPath, 'utf8').then(text => JSON.parse(text) as { version: string }, () => undefined);
  return manifest?.version;
}

/**
 * Provisions the pinned `cf` (`CF_CLI_PIN`) via `npm install --global --prefix <prefix> cf@<version>` into the
 * Host-owned prefix if missing or at a different version, and writes the `cloudflare-cli` skill note. Needs Node
 * `npm`, never Bun (ADR-058 D5).
 */
export async function ensureCloudflareCli(
  hostStorageRoot: string,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly env?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
    readonly run?: (command: string, args: readonly string[], opts: { env: NodeJS.ProcessEnv; timeout: number; signal?: AbortSignal }) => Promise<unknown>;
  } = {},
): Promise<{ readonly binDir: string; readonly executable: string; readonly skillId: string; readonly skillDir: string }> {
  options.signal?.throwIfAborted();
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const layout = cfInstallLayout(hostStorageRoot, platform);
  await ensureCloudflareSkill(layout.skillDir);
  const mode = platform === 'win32' ? constants.F_OK : constants.X_OK;
  const present = await access(layout.executable, mode).then(() => true, () => false);
  const installedVersion = present ? await readInstalledPackageVersion(layout.packageJson) : undefined;
  if (!present || installedVersion !== CF_CLI_PIN.version) {
    await mkdir(layout.prefix, { recursive: true, mode: 0o700 });
    const npm = npmNodeInvocation(env, platform);
    const runner = options.run ?? ((cmd, args, opts) => runFile(cmd, [...args], { ...opts, windowsHide: true }));
    options.signal?.throwIfAborted();
    const spec = `${CF_CLI_PIN.package}@${CF_CLI_PIN.version}`;
    await runner(
      npm.command,
      [...npm.args, 'install', '--global', '--prefix', layout.prefix, '--no-audit', '--no-fund', '--no-progress', spec],
      { env, timeout: 180_000, ...(options.signal === undefined ? {} : { signal: options.signal }) },
    );
    await access(layout.executable, mode);
  }
  return { binDir: layout.binDir, executable: layout.executable, skillId: CLOUDFLARE_CLI_SKILL_ID, skillDir: layout.skillDir };
}

export type CloudflareCliInstallation = Awaited<ReturnType<typeof ensureCloudflareCli>>;

type CloudflareCliState =
  | { readonly status: 'installing' | 'unavailable' }
  | { readonly status: 'ready'; readonly installation: CloudflareCliInstallation };

/** One installation attempt for this Host, published only after the binary and skill are both ready. */
export function cloudflareCliProvisioning(install: (signal: AbortSignal) => Promise<CloudflareCliInstallation>) {
  let state: CloudflareCliState = { status: 'installing' };
  let started = false;
  let resolve!: () => void;
  const settled = new Promise<void>(done => { resolve = done; });
  return {
    get state(): CloudflareCliState { return state; },
    settled,
    start(signal: AbortSignal): void {
      if (started || signal.aborted) return;
      started = true;
      void Promise.resolve().then(() => install(signal)).then(installation => {
        state = { status: 'ready', installation };
      }, () => {
        state = { status: 'unavailable' };
        if (!signal.aborted) console.error('Cloudflare CLI preinstall failed. It will be retried on the next Host start.');
      }).then(() => resolve());
    },
  };
}

export type CloudflareCliProvisioning = ReturnType<typeof cloudflareCliProvisioning>;

export class CloudflareCliNotReadyError extends CloudflareCustodyError {
  constructor(status: 'installing' | 'unavailable') {
    super(`cloudflare_cli_${status}`, status === 'installing'
      ? 'Cloudflare CLI (cf) is still installing. Try again when it is ready.'
      : 'Cloudflare CLI (cf) is unavailable. Restart the Host to retry installation.');
  }
}

export function requireCloudflareCli(provisioning: CloudflareCliProvisioning | undefined): CloudflareCliInstallation {
  const state = provisioning?.state;
  if (state?.status === 'ready') return state.installation;
  throw new CloudflareCliNotReadyError(state?.status ?? 'unavailable');
}

/**
 * Resolves the direct invocation for `cf` from a Host-installed `binDir`.
 * On Windows, invokes Node with the package's JS entry directly rather than spawning a `.cmd` shim (ADR-058 D7).
 */
export function cfCommandOf(
  binDir: string,
  options: { readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv } = {},
): CfCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env;
  if (platform === 'win32') {
    const pkgPath = path.join(binDir, 'node_modules', 'cf', 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin?: string | Record<string, string> };
        const rel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.cf;
        if (typeof rel === 'string' && rel.length > 0) {
          const entry = path.resolve(path.dirname(pkgPath), rel);
          if (existsSync(entry)) return { command: process.execPath, args: [entry], ...(env ? { env } : {}) };
        }
      } catch { /* fall through to binDir/cf.cmd */ }
    }
    return { command: path.join(binDir, 'cf.cmd'), args: [], ...(env ? { env } : {}) };
  }
  return { command: path.join(binDir, 'cf'), args: [], ...(env ? { env } : {}) };
}

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (text: string): string => text.replace(ANSI_ESCAPE, '');

const HTTPS_URL = /https:\/\/[^\s"'<>)\]]+/g;
const LABELED_CODE = /(?:one[- ]time\s+code|verification\s+code|user\s+code|enter(?:\s+the)?\s+code|code)\s*[:=]\s*([A-Z0-9]{4}(?:-[A-Z0-9]{4})+|[A-Z0-9]{6,12})\b/i;
const STANDALONE_HYPHEN_CODE = /^\s*([A-Z0-9]{4}-[A-Z0-9]{4})\s*$/m;

/**
 * Parses the verification URL and one-time user code printed by `cf auth login --no-browser` (ADR-058 D5).
 * Fails closed: returns undefined until both a valid `https://` URL and a code are present.
 */
export function parseDeviceCodePrompt(raw: string): { readonly verificationUrl: string; readonly userCode: string } | undefined {
  const clean = stripAnsi(raw);
  const urls = clean.match(HTTPS_URL)?.map(match => match.replace(/[.,;:!?]+$/, '')) ?? [];
  const verificationUrl = urls.find(candidate => {
    try { return new URL(candidate).protocol === 'https:'; } catch { return false; }
  });
  if (verificationUrl === undefined) return undefined;

  let userCode: string | undefined;
  try {
    const queryCode = new URL(verificationUrl).searchParams.get('user_code')?.trim();
    if (queryCode && /^[A-Za-z0-9-]{4,32}$/.test(queryCode)) userCode = queryCode;
  } catch { /* ignore */ }
  if (userCode === undefined) {
    const labeled = LABELED_CODE.exec(clean);
    if (labeled?.[1]) userCode = labeled[1].trim();
  }
  if (userCode === undefined) {
    const standalone = STANDALONE_HYPHEN_CODE.exec(clean);
    if (standalone?.[1]) userCode = standalone[1].trim();
  }
  if (userCode === undefined) return undefined;
  return { verificationUrl, userCode };
}

const NOT_LOGGED_IN = /not\s+(?:logged\s+in|authenticated)|unauthenticated|no\s+active\s+(?:session|login)|run\s+[`'"]?cf\s+auth\s+login/i;
const EMAIL_LINE = /(?:^|\n)\s*(?:email|user)\s*[:|]\s*([^\s@|]+@[^\s@|]+)/i;
const ACCOUNT_ID_GLOBAL = /\b([0-9a-f]{32})\b/gi;

function parseWhoamiJson(value: unknown, checkedAt: number): CloudflareAuthState | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  if (obj.authenticated === false || obj.loggedIn === false) return { status: 'signed_out', checkedAt };
  const accounts: CloudflareAccountInfo[] = [];
  const seen = new Set<string>();
  const pushAccount = (id: unknown, name?: unknown) => {
    if (typeof id !== 'string') return;
    const normalized = id.toLowerCase();
    if (!ACCOUNT_ID.test(normalized) || seen.has(normalized)) return;
    seen.add(normalized);
    accounts.push({ id: normalized, ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}) });
  };
  if (Array.isArray(obj.accounts)) {
    for (const item of obj.accounts) {
      if (typeof item === 'object' && item !== null) {
        const row = item as Record<string, unknown>;
        pushAccount(row.id ?? row.account_id ?? row.accountId, row.name ?? row.account_name ?? row.accountName);
      }
    }
  }
  pushAccount(obj.account_id ?? obj.accountId, obj.account_name ?? obj.accountName);
  const userObj = typeof obj.user === 'object' && obj.user !== null ? obj.user as Record<string, unknown> : undefined;
  const emailRaw = typeof obj.email === 'string' ? obj.email : typeof userObj?.email === 'string' ? userObj.email : undefined;
  const email = emailRaw?.trim() || undefined;
  if (obj.authenticated !== true && obj.loggedIn !== true && accounts.length === 0 && email === undefined) return undefined;
  return { status: 'signed_in', accounts, ...(email === undefined ? {} : { email }), checkedAt };
}

/** Parses `cf auth whoami` output (JSON or human-readable text) into a non-secret auth view (ADR-058 D5). */
export function parseCloudflareWhoami(raw: string, checkedAt: number = Date.now()): CloudflareAuthState {
  const clean = stripAnsi(raw).trim();
  if (!clean || NOT_LOGGED_IN.test(clean)) return { status: 'signed_out', checkedAt };
  if (clean.startsWith('{')) {
    try {
      const parsed = parseWhoamiJson(JSON.parse(clean), checkedAt);
      if (parsed !== undefined) return parsed;
    } catch { /* fall through to text parser */ }
  }
  const email = EMAIL_LINE.exec(clean)?.[1]?.trim();
  const accounts: CloudflareAccountInfo[] = [];
  const seen = new Set<string>();
  for (const line of clean.split('\n')) {
    for (const match of line.matchAll(ACCOUNT_ID_GLOBAL)) {
      const id = match[1]!.toLowerCase();
      if (seen.has(id)) continue;
      seen.add(id);
      const before = line.slice(0, match.index).replace(/[│|]/g, ' ').replace(/^\s*(?:account(?:\s+id)?\s*[:=-]?\s*)/i, '').trim();
      const name = before && !/^[-\s()[\]]+$/.test(before) ? before.replace(/[\s(:=-]+$/, '').trim() : undefined;
      accounts.push({ id, ...(name ? { name } : {}) });
    }
  }
  if (accounts.length === 0 && email === undefined) return { status: 'signed_out', checkedAt };
  return { status: 'signed_in', accounts, ...(email ? { email } : {}), checkedAt };
}

/** Scrubs secret values from CLI diagnostics before they cross a process or error boundary. */
export function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = stripAnsi(text);
  for (const secret of secrets) {
    if (secret.length > 0) out = out.split(secret).join('[REDACTED]');
  }
  return out.trim().slice(0, 500);
}

/** Runs `cf auth whoami` and returns the current Cloudflare sign-in state (ADR-058 D5). */
export async function readCloudflareAuth(
  cf: CfCommand,
  options: { readonly timeoutMs?: number; readonly now?: () => number } = {},
): Promise<CloudflareAuthState> {
  const checkedAt = (options.now ?? Date.now)();
  try {
    const { stdout, stderr } = await runFile(cf.command, [...cf.args, 'auth', 'whoami'], {
      env: cf.env ?? process.env,
      timeout: options.timeoutMs ?? 15_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
    return parseCloudflareWhoami(`${stdout}\n${stderr}`, checkedAt);
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (err.code === 'ENOENT') {
      return { status: 'cli_missing', message: 'Cloudflare CLI (cf) is not installed on this device' };
    }
    const combined = `${err.stdout ?? ''}\n${err.stderr ?? ''}`;
    if (NOT_LOGGED_IN.test(combined)) return { status: 'signed_out', checkedAt };
    return { status: 'signed_out', checkedAt };
  }
}

/** Runs `cf auth logout` to sign out of Cloudflare on this device (ADR-058 D5). */
export async function logoutCloudflare(cf: CfCommand, options: { readonly timeoutMs?: number } = {}): Promise<void> {
  try {
    await runFile(cf.command, [...cf.args, 'auth', 'logout'], {
      env: cf.env ?? process.env,
      timeout: options.timeoutMs ?? 15_000,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === 'ENOENT') {
      throw new CloudflareCustodyError('cloudflare_cli_missing', 'Cloudflare CLI (cf) is not installed on this device');
    }
    const detail = scrubSecrets(err.stderr || err.message || 'cf auth logout failed', []);
    throw new CloudflareCustodyError('cloudflare_logout_failed', detail);
  }
}

export interface CloudflareLoginHandle {
  cancel(): void;
  readonly finished: Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }>;
}

const LOGIN_OUTPUT_MAX_CHARS = 64 * 1024;

/**
 * Starts `cf auth login --no-browser` (default device-code flow) or `cf auth login` (local browser convenience),
 * streaming output to extract the verification URL and one-time code for the UI (ADR-058 D5).
 */
export function startCloudflareLogin(
  cf: CfCommand,
  mode: 'device-code' | 'browser',
  handlers: {
    readonly onChallenge: (challenge: { readonly verificationUrl: string; readonly userCode: string }) => void;
  },
  options: { readonly timeoutMs?: number } = {},
): CloudflareLoginHandle {
  const args = mode === 'device-code' ? [...cf.args, 'auth', 'login', '--no-browser'] : [...cf.args, 'auth', 'login'];
  const timeoutMs = options.timeoutMs ?? 300_000;
  let cancelled = false;
  let challengeEmitted = false;
  let output = '';
  let child: ReturnType<typeof spawn>;

  let resolveFinished!: (result: { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }) => void;
  const finished = new Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }>(resolve => {
    resolveFinished = resolve;
  });

  let done = false;
  const finish = (result: { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string }) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    resolveFinished(result);
  };

  try {
    child = spawn(cf.command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cf.env ?? process.env,
      windowsHide: true,
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    finish({
      ok: false,
      code: err.code === 'ENOENT' ? 'cloudflare_cli_missing' : 'cloudflare_login_failed',
      message: err.code === 'ENOENT' ? 'Cloudflare CLI (cf) is not installed on this device' : err.message,
    });
    return { cancel: () => {}, finished };
  }

  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    finish({ ok: false, code: 'cloudflare_login_timeout', message: 'Cloudflare sign-in timed out before approval completed' });
  }, timeoutMs);
  timer.unref();

  const onChunk = (chunk: string) => {
    if (output.length < LOGIN_OUTPUT_MAX_CHARS) {
      output += chunk.slice(0, LOGIN_OUTPUT_MAX_CHARS - output.length);
    }
    if (!challengeEmitted && mode === 'device-code') {
      const prompt = parseDeviceCodePrompt(output);
      if (prompt !== undefined) {
        challengeEmitted = true;
        handlers.onChallenge(prompt);
      }
    }
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', onChunk);
  child.stderr?.on('data', onChunk);
  child.once('error', error => {
    const err = error as NodeJS.ErrnoException;
    finish({
      ok: false,
      code: err.code === 'ENOENT' ? 'cloudflare_cli_missing' : 'cloudflare_login_failed',
      message: err.code === 'ENOENT' ? 'Cloudflare CLI (cf) is not installed on this device' : err.message,
    });
  });
  child.once('close', code => {
    if (cancelled) {
      finish({ ok: false, code: 'cloudflare_login_cancelled', message: 'Cloudflare sign-in was cancelled' });
      return;
    }
    if (code === 0) {
      finish({ ok: true });
      return;
    }
    const detail = scrubSecrets(output, []) || `cf auth login exited with code ${code}`;
    finish({ ok: false, code: 'cloudflare_login_failed', message: detail });
  });

  return {
    cancel: () => {
      if (done) return;
      cancelled = true;
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    },
    finished,
  };
}

/** Shared deployment inputs for uploading a prebuilt watch Worker via `cf deploy --prebuilt`. */
export interface WatchWorkerDeployInput {
  readonly accountId: string;
  readonly scriptName: string;
  readonly bindingId: string;
  readonly generation: number;
  readonly templateDigest: string;
  readonly template: WatchTemplate;
}

/** Worker deploy and secret operations executed inside the `byok-cloudflare-custody` role via `cf` (ADR-058 D5). */
export interface CloudflareCliRunner {
  /** Initial connect deploy: uploads the prebuilt Worker, writes initial secrets, and requires its `workers.dev` URL. */
  connectWorker(input: WatchWorkerDeployInput & {
    /** Initial secret values to write into the Worker on first connect (generation 1). */
    readonly secrets: Readonly<Record<string, string>>;
  }): Promise<{ readonly url: string }>;
  /** Upgrade deploy of an existing Worker: uploads the prebuilt Worker and keeps its already-verified URL and secrets. */
  upgradeWorker(input: WatchWorkerDeployInput): Promise<void>;
  putSecret(input: {
    readonly accountId: string;
    readonly scriptName: string;
    readonly name: string;
    readonly value: string;
  }): Promise<void>;
  deleteSecret(input: {
    readonly accountId: string;
    readonly scriptName: string;
    readonly name: string;
  }): Promise<void>;
}

const UNAUTHORIZED_PATTERN = /not\s+(?:logged\s+in|authenticated)|unauthenticated|unauthorized|authentication\s+error|\b401\b|\b403\b|\b10000\b/i;

function parseWorkersDevUrl(output: string, scriptName: string): string | undefined {
  const escaped = scriptName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`https://${escaped}\\.[a-z0-9-]+\\.workers\\.dev\\b`, 'i').exec(stripAnsi(output));
  return match?.[0].toLowerCase();
}

function classifyCfError(error: unknown, secrets: readonly string[], action: string): CloudflareCustodyError {
  const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
  if (err.code === 'ENOENT') {
    return new CloudflareCustodyError('cloudflare_cli_missing', 'Cloudflare CLI (cf) is not installed on this device');
  }
  const combined = scrubSecrets(`${err.stderr ?? ''}\n${err.stdout ?? ''}\n${err.message ?? ''}`, secrets);
  if (UNAUTHORIZED_PATTERN.test(combined)) {
    return new CloudflareCustodyError('cloudflare_unauthorized', `Sign in with Cloudflare (cf auth login) first: ${combined || action}`);
  }
  return new CloudflareCustodyError('cloudflare_api_error', combined || `${action} failed`);
}

function runCfWithInput(
  cf: CfCommand,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env: NodeJS.ProcessEnv; readonly stdin?: string; readonly timeoutMs: number },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cf.command, [...cf.args, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(Object.assign(new Error('cf timed out'), { code: 'ETIMEDOUT', stdout, stderr })));
    }, options.timeoutMs);
    timer.unref();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { if (stdout.length < 256 * 1024) stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { if (stderr.length < 256 * 1024) stderr += chunk; });
    child.once('error', error => finish(() => reject(error)));
    child.once('close', code => finish(() => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(Object.assign(new Error(`cf exited with code ${code}`), { stdout, stderr }));
    }));
    if (options.stdin !== undefined) child.stdin.end(options.stdin);
    else child.stdin.end();
  });
}

/** Durable Object binding and class names expected by `@byok-sdk/watch-worker` (`packages/watch-worker/src/env.ts`). */
const WATCH_HUB_BINDING = 'BYOK_WATCH_HUB';
const WATCH_HUB_CLASS = 'WatchHub';

/**
 * Writes Build Output Specification v1 for an already-bundled watch Worker so `cf deploy --prebuilt`
 * uploads it directly without invoking a dev-server build. Uses the `cf` 1.0 schema: `env` bindings,
 * declarative `exports` for the SQLite Durable Object class, and a `complete` bundle manifest.
 */
export async function writePrebuiltWatchWorker(
  workDir: string,
  input: Pick<WatchWorkerDeployInput, 'scriptName' | 'bindingId' | 'generation' | 'templateDigest' | 'template'>,
): Promise<void> {
  const mainModule = input.template.mainModule ?? 'worker.js';
  const outputRoot = path.join(workDir, '.cloudflare', 'output', 'v1');
  const workerDir = path.join(outputRoot, 'workers', 'default');
  const bundleFile = path.join(workerDir, 'bundle', mainModule);
  await mkdir(path.dirname(bundleFile), { recursive: true, mode: 0o700 });
  await writeFile(bundleFile, input.template.bytes, { mode: 0o600 });
  await writeFile(
    path.join(outputRoot, 'config.json'),
    JSON.stringify({ buildContext: { isPreview: false } }),
    { mode: 0o600 },
  );
  await writeFile(
    path.join(workerDir, 'worker.config.json'),
    JSON.stringify({
      name: input.scriptName,
      compatibilityDate: input.template.compatibilityDate,
      workersDev: true,
      env: {
        BYOK_WATCH_BINDING_ID: { type: 'text', value: input.bindingId },
        BYOK_WATCH_GENERATION: { type: 'text', value: String(input.generation) },
        BYOK_WATCH_TEMPLATE_DIGEST: { type: 'text', value: input.templateDigest },
        [WATCH_HUB_BINDING]: { type: 'durable-object', worker: input.scriptName, exportName: WATCH_HUB_CLASS },
      },
      exports: {
        [WATCH_HUB_CLASS]: { type: 'durable-object', storage: 'sqlite' },
      },
      manifest: {
        type: 'complete',
        mainModule,
        modules: { [mainModule]: { type: 'esm' } },
      },
    }),
    { mode: 0o600 },
  );
}

/**
 * Default Worker deployer and secret manager for `byok-cloudflare-custody` (ADR-058 D5).
 * Uses `cf`'s native sign-in.
 */
export function createCloudflareCliRunner(
  cf: CfCommand,
  options: { readonly timeoutMs?: number } = {},
): CloudflareCliRunner {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const envFor = (accountId: string): NodeJS.ProcessEnv => ({
    ...(cf.env ?? process.env),
    CLOUDFLARE_ACCOUNT_ID: accountId,
  });

  const putSecret: CloudflareCliRunner['putSecret'] = async ({ accountId, scriptName, name, value }) => {
    try {
      await runCfWithInput(
        cf,
        ['workers', 'secrets', 'update', name, '--worker', scriptName, '--type', 'secret_text'],
        { env: envFor(accountId), stdin: value, timeoutMs },
      );
    } catch (error) {
      throw classifyCfError(error, [value], `cf workers secrets update ${name}`);
    }
  };

  const deleteSecret: CloudflareCliRunner['deleteSecret'] = async ({ accountId, scriptName, name }) => {
    try {
      await runCfWithInput(
        cf,
        ['workers', 'secrets', 'delete', name, '--worker', scriptName, '--force'],
        { env: envFor(accountId), timeoutMs },
      );
    } catch (error) {
      throw classifyCfError(error, [], `cf workers secrets delete ${name}`);
    }
  };

  const runPrebuiltDeploy = async (
    input: WatchWorkerDeployInput,
    secretsToScrub: readonly string[],
  ): Promise<{ readonly stdout: string; readonly stderr: string }> => {
    const work = await mkdtemp(path.join(os.tmpdir(), 'byok-cf-deploy-'));
    try {
      await writePrebuiltWatchWorker(work, input);
      return await runCfWithInput(cf, ['deploy', '--prebuilt'], { cwd: work, env: envFor(input.accountId), timeoutMs });
    } catch (error) {
      throw classifyCfError(error, secretsToScrub, 'cf deploy --prebuilt');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  };

  const connectWorker: CloudflareCliRunner['connectWorker'] = async input => {
    const { stdout, stderr } = await runPrebuiltDeploy(input, Object.values(input.secrets));
    const url = parseWorkersDevUrl(`${stdout}\n${stderr}`, input.scriptName);
    if (url === undefined) {
      throw new CloudflareCustodyError('connect_incomplete',
        `Worker ${input.scriptName} was deployed, but its workers.dev URL was not reported`);
    }
    try {
      for (const [name, value] of Object.entries(input.secrets)) {
        await putSecret({ accountId: input.accountId, scriptName: input.scriptName, name, value });
      }
    } catch (error) {
      const detail = error instanceof CloudflareCustodyError ? `${error.code}: ${error.message}` : String(error);
      throw new CloudflareCustodyError('connect_incomplete',
        `Worker ${input.scriptName} was deployed, but writing its credentials failed: ${detail}`);
    }
    return { url };
  };

  const upgradeWorker: CloudflareCliRunner['upgradeWorker'] = async input => {
    await runPrebuiltDeploy(input, []);
  };

  return { connectWorker, upgradeWorker, putSecret, deleteSecret };
}
