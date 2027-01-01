/**
 * The programs behind browser use and computer use (ADR-058 D7). The user never installs or picks them: the Host downloads
 * them from the publishers into `<hostStorageRoot>/tools/<kind>`, checks each archive against its
 * published digest, and for the browser runs `agent-browser install` once so Chrome for Testing lands beside it.
 *
 * One install per kind runs at a time. It is built in a staging folder and renamed into place only once complete, with
 * `installed.json` written last, so a folder without that file is never used. The tools live outside `<hostStorageRoot>/host`,
 * so store snapshots and restores never copy them. A release at or above the floor is accepted; the runner's
 * `tools/list` check refuses one whose tools changed.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { backendEnvironment } from '../../effects/runner/environment.ts';
import { readTarballFiles } from './tar.ts';
import type { EffectsBackend, ToolState } from './types.ts';

export interface BrowserTools {
  /** The native `agent-browser` executable. */
  readonly agentBrowser: string;
  /** The Chrome for Testing executable `agent-browser install` downloaded. */
  readonly chrome: string;
}
export interface DesktopTools {
  /** The native Cua Driver MCP executable. */
  readonly cuaDriver: string;
}
export interface InstalledTools {
  readonly browser: BrowserTools;
  readonly desktop: DesktopTools;
}

/** The oldest versions the runner was built against; a newer one is used as published. */
export const TOOL_MINIMUMS = { 'agent-browser': '0.45.0', 'cua-driver': '0.73.0' } as const;

const CUA_RELEASES = 'https://api.github.com/repos/trycua/cua/releases?per_page=100';
const CUA_DOWNLOADS = 'https://github.com/trycua/cua/releases/download';
const CUA_TAG = /^cua-driver-rs-v(\d+\.\d+\.\d+)$/;
const REGISTRY = 'https://registry.npmjs.org';
const METADATA_TIMEOUT_MS = 30_000;
const TARBALL_TIMEOUT_MS = 10 * 60_000;
/** Chrome for Testing is about 150-200 MB. */
const BROWSER_INSTALL_TIMEOUT_MS = 20 * 60_000;
/** Bounds the download of a publisher archive. */
const TARBALL_MAX_BYTES = 256 * 1024 * 1024;
/** Proxy settings `agent-browser install` needs to reach the Chrome for Testing CDN behind a proxy. */
const PROXY_VARIABLES = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy'] as const;

export class ToolInstallError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ToolInstallError';
  }
}

export interface ToolsOptions {
  /** `<hostStorageRoot>/tools`. */
  readonly root: string;
  /** A tool's state changed: the Host's views changed. */
  changed(): void;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  /** Linux only: which C library the host uses; read from the process report by default. */
  readonly libc?: 'glibc' | 'musl';
  readonly fetch?: typeof fetch;
  /** Runs a program to completion; rejects when it fails. The tests replace it. */
  readonly run?: (file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number }) => Promise<void>;
  readonly env?: NodeJS.ProcessEnv;
}

interface Manifest {
  readonly schemaVersion: 1;
  readonly version: string;
  /** Each executable, relative to the kind's folder. */
  readonly files: Readonly<Record<string, string>>;
}

/** `a >= b` for plain `x.y.z` versions; a pre-release or other shape is never at the floor. */
export function atLeast(version: string, floor: string): boolean {
  const parse = (value: string) => /^\d+\.\d+\.\d+$/.test(value) ? value.split('.').map(Number) : undefined;
  const a = parse(version);
  const b = parse(floor);
  if (!a || !b) return false;
  for (let index = 0; index < 3; index += 1) {
    if (a[index]! !== b[index]!) return a[index]! > b[index]!;
  }
  return true;
}

function hostLibc(): 'glibc' | 'musl' {
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return report?.header?.glibcVersionRuntime ? 'glibc' : 'musl';
}

const cpu = (arch: string): 'x64' | 'arm64' | undefined => arch === 'x64' || arch === 'x86_64' ? 'x64' : arch === 'arm64' || arch === 'aarch64' ? 'arm64' : undefined;

/** agent-browser's per-platform npm package and the executable in it (agent-browser `scripts/native.js`). */
export function agentBrowserPackage(platform: NodeJS.Platform, arch: string, libc: 'glibc' | 'musl'): { name: string; file: string } | undefined {
  const key = cpu(arch);
  if (!key) return undefined;
  if (platform === 'darwin') return { name: `@agent-browser/cli-darwin-${key}`, file: 'package/bin/agent-browser' };
  if (platform === 'linux') return { name: `@agent-browser/cli-linux-${key}-${libc === 'musl' ? 'musl' : 'gnu'}`, file: 'package/bin/agent-browser' };
  // Windows on ARM runs the x64 build through the system's emulation, as agent-browser itself does.
  if (platform === 'win32') return { name: '@agent-browser/cli-win32-x64-msvc', file: 'package/bin/agent-browser.exe' };
  return undefined;
}

/** Standalone runtime archives published under the Cua Driver product tag. */
export function cuaDriverArchive(platform: NodeJS.Platform, arch: string, version: string) {
  const key = cpu(arch);
  if (!key) return undefined;
  const machine = key === 'x64' ? 'x86_64' : key;
  const prefix = `cua-driver-rs-${version}`;
  if (platform === 'darwin') return { name: `${prefix}-darwin-universal-binary.tar.gz`, files: ['cua-driver'] };
  if (platform === 'linux') return { name: `${prefix}-linux-${machine}-binary.tar.gz`, files: ['cua-driver'] };
  if (platform === 'win32') return { name: `${prefix}-windows-${machine}-binary.zip`, files: ['cua-driver.exe', 'cua-driver-uia.exe'] };
  return undefined;
}

/** Where `agent-browser install` put the Chrome for Testing executable, under its `~/.agent-browser/browsers`. */
async function findChrome(browsers: string, platform: NodeJS.Platform): Promise<string | undefined> {
  const matches = (dir: string, name: string) => platform === 'darwin'
    ? name === 'Google Chrome for Testing' && path.basename(dir) === 'MacOS'
    : platform === 'win32' ? name.toLowerCase() === 'chrome.exe' && path.basename(dir).startsWith('chrome-win')
    : name === 'chrome' && path.basename(dir).startsWith('chrome-linux');
  const walk = async (dir: string, depth: number): Promise<string | undefined> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => b.name.localeCompare(a.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && matches(dir, entry.name)) return full;
      if (entry.isDirectory() && depth > 0) {
        const found = await walk(full, depth - 1);
        if (found) return found;
      }
    }
    return undefined;
  };
  return walk(browsers, 6);
}

function defaultRun(file: string, args: readonly string[], options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { env: options.env, cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(new ToolInstallError(`${path.basename(file)} ${args.join(' ')} failed: ${String(stderr).trim().slice(-400) || error.message}`, { cause: error }));
      else resolve();
    });
  });
}

interface KindState {
  state: Exclude<ToolState, 'off'>;
  installed?: BrowserTools | DesktopTools;
  pending?: Promise<BrowserTools | DesktopTools>;
}

export class EffectsTools {
  readonly #options: ToolsOptions;
  readonly #platform: NodeJS.Platform;
  readonly #arch: string;
  readonly #fetch: typeof fetch;
  readonly #run: NonNullable<ToolsOptions['run']>;
  readonly #kinds: Record<EffectsBackend, KindState> = { browser: { state: 'missing' }, desktop: { state: 'missing' } };

  constructor(options: ToolsOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
    this.#arch = options.arch ?? process.arch;
    this.#fetch = options.fetch ?? fetch;
    this.#run = options.run ?? defaultRun;
    if (!this.#supported('browser')) this.#kinds.browser.state = 'unsupported';
    if (!this.#supported('desktop')) this.#kinds.desktop.state = 'unsupported';
  }

  /** Reads what an earlier start installed. A folder without a complete `installed.json` counts as not installed. */
  async load(): Promise<void> {
    for (const kind of ['browser', 'desktop'] as const) {
      if (this.#kinds[kind].state === 'unsupported') continue;
      const installed = await this.#read(kind);
      if (installed) this.#kinds[kind] = { state: 'ready', installed };
    }
  }

  state(kind: EffectsBackend): Exclude<ToolState, 'off'> {
    return this.#kinds[kind].state;
  }

  /** The installed programs, or undefined while they are not ready. */
  installed(kind: 'browser'): BrowserTools | undefined;
  installed(kind: 'desktop'): DesktopTools | undefined;
  installed(kind: EffectsBackend): BrowserTools | DesktopTools | undefined {
    return this.#kinds[kind].state === 'ready' ? this.#kinds[kind].installed : undefined;
  }

  /** The installed programs, installing them first when they are missing or the last install failed. */
  ensure(kind: 'browser'): Promise<BrowserTools>;
  ensure(kind: 'desktop'): Promise<DesktopTools>;
  ensure(kind: EffectsBackend): Promise<BrowserTools | DesktopTools> {
    const current = this.#kinds[kind];
    if (current.state === 'ready' && current.installed) return Promise.resolve(current.installed);
    if (current.state === 'unsupported') return Promise.reject(new ToolInstallError(`${kind === 'browser' ? 'Browser' : 'Computer'} use is not available on ${this.#platform}-${this.#arch}`));
    if (current.pending) return current.pending;
    const pending = this.#install(kind).then(installed => {
      this.#kinds[kind] = { state: 'ready', installed };
      this.#options.changed();
      return installed;
    }, (error: unknown) => {
      this.#kinds[kind] = { state: 'failed' };
      this.#options.changed();
      throw error;
    });
    this.#kinds[kind] = { state: 'installing', pending };
    this.#options.changed();
    return pending;
  }

  /** Starts an install in the background when one is needed; its failure only shows as the `failed` state. */
  prepare(kind: EffectsBackend): void {
    const state = this.#kinds[kind].state;
    if (state === 'missing' || state === 'failed') {
      const ready = kind === 'browser' ? this.ensure('browser') : this.ensure('desktop');
      ready.catch((error: unknown) => console.error(`Could not set up ${kind} use:`, error));
    }
  }

  #supported(kind: EffectsBackend): boolean {
    return kind === 'browser'
      ? agentBrowserPackage(this.#platform, this.#arch, 'glibc') !== undefined
      : cuaDriverArchive(this.#platform, this.#arch, TOOL_MINIMUMS['cua-driver']) !== undefined;
  }

  #dir(kind: EffectsBackend): string {
    return path.join(this.#options.root, kind);
  }

  async #read(kind: EffectsBackend): Promise<BrowserTools | DesktopTools | undefined> {
    const dir = this.#dir(kind);
    let manifest: Manifest;
    try {
      manifest = JSON.parse(await readFile(path.join(dir, 'installed.json'), 'utf8')) as Manifest;
    } catch {
      return undefined;
    }
    if (manifest?.schemaVersion !== 1 || typeof manifest.files !== 'object' || manifest.files === null) return undefined;
    const desktop = kind === 'desktop' ? cuaDriverArchive(this.#platform, this.#arch, manifest.version) : undefined;
    if (kind === 'desktop' && (typeof manifest.version !== 'string' || !atLeast(manifest.version, TOOL_MINIMUMS['cua-driver']))) return undefined;
    const names = kind === 'browser' ? ['agentBrowser', 'chrome'] : ['cuaDriver'];
    if (desktop?.files[1] && !(await stat(path.join(dir, desktop.files[1])).catch(() => undefined))?.isFile()) return undefined;
    const files: Record<string, string> = {};
    for (const name of names) {
      const relative = manifest.files[name];
      if (typeof relative !== 'string' || relative === '' || (desktop && relative !== desktop.files[0]) || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) return undefined;
      const file = path.join(dir, relative);
      const info = await stat(file).catch(() => undefined);
      if (!info?.isFile()) return undefined;
      files[name] = file;
    }
    return files as unknown as BrowserTools | DesktopTools;
  }

  async #install(kind: EffectsBackend): Promise<BrowserTools | DesktopTools> {
    const final = this.#dir(kind);
    const staging = path.join(this.#options.root, `.${kind}-${randomUUID()}`);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      const manifest = kind === 'browser' ? await this.#installBrowser(staging) : await this.#installDesktop(staging);
      await writeFile(path.join(staging, 'installed.json'), JSON.stringify(manifest), { mode: 0o600 });
      await rm(final, { recursive: true, force: true });
      await rename(staging, final);
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    const installed = await this.#read(kind);
    if (!installed) throw new ToolInstallError(`The ${kind} tools were installed but could not be read back`);
    return installed;
  }

  async #installBrowser(staging: string): Promise<Manifest> {
    const pkg = agentBrowserPackage(this.#platform, this.#arch, this.#options.libc ?? (this.#platform === 'linux' ? hostLibc() : 'glibc'))!;
    const { version, files } = await this.#fetchPackage(pkg.name, TOOL_MINIMUMS['agent-browser'], [pkg.file]);
    const executable = this.#platform === 'win32' ? 'agent-browser.exe' : 'agent-browser';
    await this.#writeExecutable(path.join(staging, executable), files.get(pkg.file)!);
    // `agent-browser install` downloads Chrome for Testing into `$HOME/.agent-browser/browsers`; HOME is the staging folder.
    const env = backendEnvironment({ stateDir: staging, platform: this.#platform, inherit: PROXY_VARIABLES, ...(this.#options.env ? { source: this.#options.env } : {}) });
    await mkdir(path.join(staging, 'home'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(staging, 'tmp'), { recursive: true, mode: 0o700 });
    await this.#run(path.join(staging, executable), ['install'], { env, cwd: staging, timeoutMs: BROWSER_INSTALL_TIMEOUT_MS });
    const chrome = await findChrome(path.join(staging, 'home', '.agent-browser', 'browsers'), this.#platform);
    if (!chrome) throw new ToolInstallError('agent-browser install finished but no Chrome for Testing was found');
    await rm(path.join(staging, 'tmp'), { recursive: true, force: true });
    return { schemaVersion: 1, version, files: { agentBrowser: executable, chrome: path.relative(staging, chrome) } };
  }

  async #installDesktop(staging: string): Promise<Manifest> {
    type Release = { tag_name?: string; draft?: boolean; assets?: { name?: string; digest?: string }[] };
    const releases: Release[] = JSON.parse(Buffer.from(await this.#get(CUA_RELEASES, METADATA_TIMEOUT_MS)).toString('utf8'));
    // Upstream marks stable driver releases as GitHub prereleases because the repository publishes several products.
    const release = releases.find(item => item.draft === false && typeof item.tag_name === 'string' && CUA_TAG.test(item.tag_name));
    const version = release?.tag_name?.match(CUA_TAG)?.[1];
    if (!version) throw new ToolInstallError('No published Cua Driver release was found');
    const minimum = TOOL_MINIMUMS['cua-driver'];
    if (!atLeast(version, minimum)) throw new ToolInstallError(`Cua Driver ${version} is older than the ${minimum} this app needs`);
    const archive = cuaDriverArchive(this.#platform, this.#arch, version)!;
    const digest = /^sha256:([a-f0-9]{64})$/.exec(release?.assets?.find(asset => asset.name === archive.name)?.digest ?? '')?.[1];
    if (!digest) throw new ToolInstallError(`Cua Driver ${version} has no SHA-256 for ${archive.name}`);
    const bytes = await this.#get(`${CUA_DOWNLOADS}/${release!.tag_name}/${archive.name}`, TARBALL_TIMEOUT_MS);
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      throw new ToolInstallError(`Cua Driver ${version} does not match its release digest`);
    }
    if (this.#platform === 'win32') {
      // Windows ships bsdtar with ZIP support. Extract only the two native programs from the verified archive.
      const env = backendEnvironment({ stateDir: staging, platform: this.#platform, source: this.#options.env ?? process.env });
      const systemRoot = env.SystemRoot ?? env.windir;
      if (!systemRoot || !path.win32.isAbsolute(systemRoot)) throw new ToolInstallError('Windows SystemRoot is unavailable');
      const file = path.join(staging, archive.name);
      await writeFile(file, bytes, { mode: 0o600 });
      await this.#run(path.win32.join(systemRoot, 'System32', 'tar.exe'), ['-xf', file, ...archive.files],
        { env, cwd: staging, timeoutMs: METADATA_TIMEOUT_MS });
      await rm(file);
      for (const name of archive.files) {
        if (!(await stat(path.join(staging, name))).isFile()) throw new ToolInstallError(`Cua Driver ${version} has no ${name}`);
      }
    } else {
      const files = readTarballFiles(bytes, new Set(archive.files));
      for (const name of archive.files) {
        const executable = files.get(name);
        if (!executable?.length) throw new ToolInstallError(`Cua Driver ${version} has no ${name}`);
        await this.#writeExecutable(path.join(staging, name), executable);
      }
    }
    return { schemaVersion: 1, version, files: { cuaDriver: archive.files[0]! } };
  }

  async #writeExecutable(file: string, bytes: Buffer): Promise<void> {
    await writeFile(file, bytes, { mode: 0o755 });
    if (this.#platform !== 'win32') await chmod(file, 0o755);
  }

  /** The `latest` version of a package, at or above the floor, checked against its integrity, with the wanted files. */
  async #fetchPackage(name: string, minimum: string, wanted: readonly string[]): Promise<{ version: string; files: Map<string, Buffer> }> {
    const metadata = await this.#get(`${REGISTRY}/${name.replace('/', '%2f')}/latest`, METADATA_TIMEOUT_MS);
    let latest: { version?: unknown; dist?: { tarball?: unknown; integrity?: unknown } };
    try {
      latest = JSON.parse(Buffer.from(metadata).toString('utf8')) as typeof latest;
    } catch (error) {
      throw new ToolInstallError(`The registry answered ${name} with something that is not JSON`, { cause: error });
    }
    const { version, dist } = latest;
    if (typeof version !== 'string' || typeof dist?.tarball !== 'string' || typeof dist.integrity !== 'string') {
      throw new ToolInstallError(`The registry has no usable latest version of ${name}`);
    }
    if (!atLeast(version, minimum)) throw new ToolInstallError(`${name} ${version} is older than the ${minimum} this app needs`);
    const tarball = new URL(dist.tarball);
    if (tarball.protocol !== 'https:' || tarball.hostname !== new URL(REGISTRY).hostname) {
      throw new ToolInstallError(`${name} ${version} is not served by the npm registry`);
    }
    const integrity = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(dist.integrity.split(/\s+/).find(entry => entry.startsWith('sha512-')) ?? '');
    if (!integrity) throw new ToolInstallError(`${name} ${version} has no sha512 integrity`);
    const bytes = await this.#get(tarball.href, TARBALL_TIMEOUT_MS);
    if (createHash('sha512').update(bytes).digest('base64') !== integrity[1]) {
      throw new ToolInstallError(`${name} ${version} does not match its registry integrity`);
    }
    const files = readTarballFiles(bytes, new Set(wanted));
    const missing = wanted.find(file => !files.has(file) || files.get(file)!.length === 0);
    if (missing) throw new ToolInstallError(`${name} ${version} has no ${missing}`);
    return { version, files };
  }

  async #get(url: string, timeoutMs: number): Promise<Uint8Array> {
    let response: Response;
    try {
      response = await this.#fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    } catch (error) {
      throw new ToolInstallError(`Could not reach ${new URL(url).hostname}`, { cause: error });
    }
    if (!response.ok) throw new ToolInstallError(`${new URL(url).hostname} answered ${response.status}`);
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > TARBALL_MAX_BYTES) throw new ToolInstallError(`${url} is larger than ${TARBALL_MAX_BYTES} bytes`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > TARBALL_MAX_BYTES) throw new ToolInstallError(`${url} is larger than ${TARBALL_MAX_BYTES} bytes`);
    return bytes;
  }
}
