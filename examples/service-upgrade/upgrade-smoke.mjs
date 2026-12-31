// Service smoke (#1097): a real service under this OS's manager (launchd,
// systemd --user, WinSW), installed from a payload through
// createServiceInstallation, once by `byok-agent install --payload` (owner
// `cli`) and once by app-installer.ts (owner `app`). On Windows the app run
// is a `user` scope service (#1337): a Startup `.cmd` and its batch
// launcher, with no SCM registration. Each run:
//
//   install → pair through the service (serviceEnrollment) → running
//   [Windows: taskkill /F the daemon → the SCM (cli) or the launcher (app) restarts it → running]
//   stop → the daemon no longer answers → start → running
//   uninstall → no service, no versions; the store stays
//   clear the enrollment (app: DeviceRoot.open + forget; cli: byok-agent unpair, not on Windows)
//
// On Windows the cli run keeps its store on an 8.3 short-name path and the app
// run on a path longer than 260 characters (#1030).
//
//   node examples/service-upgrade/upgrade-smoke.mjs        (WINSW_BIN=<WinSW-x64.exe> on Windows, for the cli run)
//
// Requires `bun run build`. On Linux the user manager must be running
// (`loginctl enable-linger`); a missing one fails the run.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs, mkdtempSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { sdkNativeAssetTargets } from '@byok-sdk/worker';
import { writeServicePayloadManifest } from '@byok-sdk/cli';
import { byokSdkPackaging } from '@byok-sdk/cli/packaging';
import { listenLoopback, openEmbeddedHost } from '@byok-sdk/host/node';
import { writeKoffiAssetRoot } from '../../scripts/testing/sdk-koffi-asset-root.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const agentCli = path.resolve(here, '../../packages/cli/dist/bin/byok-agent.js');
const installer = path.join(here, 'app-installer.ts');
const isWindows = process.platform === 'win32';
const winswBin = process.env.WINSW_BIN;
if (isWindows && winswBin === undefined) throw new Error('set WINSW_BIN to the WinSW-x64.exe path');
// Unix sockets live under the store; keep the base short outside Windows.
const work = realpathSync(mkdtempSync(path.join(isWindows ? os.tmpdir() : '/tmp', 'byok-upg-')));

function log(line) {
  console.log(`[upgrade-smoke] ${line}`);
}

function run(args, options = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { cwd: here, timeout: options.timeoutMs ?? 300_000, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : error.code ?? 1, stdout, stderr });
    });
  });
}

async function ok(args, options) {
  const result = await run(args, options);
  assert.equal(result.code, 0, `${args.join(' ')}\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

async function writePayload(owner, id, files) {
  const dir = path.join(work, 'payloads', `${owner}-${id}`);
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), content);
  }
  await writeServicePayloadManifest(dir, { id });
  return dir;
}

async function until(read, what, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/** The live daemon pid once `status` reports `phase` (any phase when omitted). */
function livePid(variant, phase = '') {
  return until(async () => {
    const { stdout } = await run([agentCli, 'status', '--config', variant.config]);
    const match = new RegExp(`^live: pid=(\\d+) .*${phase}`, 'mu').exec(stdout);
    return match ? Number(match[1]) : undefined;
  }, `${variant.name} ${phase || 'live'}`);
}

function runningPid(variant) {
  return livePid(variant, '\\brunning\\b');
}

function shortPath(dir) {
  // cmd.exe cannot take a quoted path from execFileSync: Node escapes the quotes as \" and cmd keeps them.
  const literal = dir.replaceAll("'", "''");
  const short = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${literal}').ShortPath`], { encoding: 'utf8' }).trim();
  assert.notEqual(short.toLowerCase(), dir.toLowerCase(), `${dir} has no 8.3 short name on this volume`);
  return short;
}

async function storeFor(owner) {
  if (isWindows && owner === 'cli') {
    const dir = path.join(work, 'store with a long name');
    await fs.mkdir(dir, { recursive: true });
    return path.join(shortPath(dir), 'store');
  }
  if (isWindows) {
    let dir = path.join(work, 'long');
    while (dir.length <= 280) dir = path.join(dir, 'a-directory-name-for-a-path-past-max-path');
    return dir;
  }
  return path.join(work, `${owner}-store`);
}

/** The commands of one run: the CLI drives the `cli` installation, app-installer.ts the `app` one. */
function commands(variant) {
  const service = ['--config', variant.config, '--name', variant.name];
  if (variant.owner === 'cli') {
    const windows = isWindows ? ['--winsw-bin', winswBin, '--winsw-install-dir', variant.winswDir] : [];
    return {
      install: (payload) => [agentCli, 'install', '--payload', payload, '--install-root', variant.installRoot, ...service, ...windows],
      stop: () => [agentCli, 'service-stop', ...service, ...windows],
      status: () => [agentCli, 'service-status', ...service, ...windows],
      start: () => [agentCli, 'service-start', ...service, ...windows],
      uninstall: () => [agentCli, 'uninstall', ...service, ...windows],
    };
  }
  const windows = isWindows ? ['--windows-user'] : [];
  const app = (action, payload) => [installer, action, '--install-root', variant.installRoot, ...service, ...windows, ...(payload ? ['--payload', payload] : [])];
  return { install: (payload) => app('install', payload), stop: () => app('stop'), start: () => app('start'), uninstall: () => app('uninstall') };
}

/** Waits until the daemon's control socket stops answering: a manager may unload the service before its daemon has released the store. */
function untilUnreachable(variant) {
  return until(async () => (/^live status: daemon not reachable/mu.test((await run([agentCli, 'status', '--config', variant.config])).stdout) ? true : undefined),
    `${variant.name} exit`);
}

async function smoke(owner, server, payload) {
  const storeDir = await storeFor(owner);
  const variant = {
    owner, productId: server.productId, name: server.productId, storeDir,
    config: path.join(work, `${owner}.json`),
    installRoot: path.join(work, `${owner}-app`),
    winswDir: path.join(work, `${owner}-winsw`),
  };
  await fs.mkdir(storeDir, { recursive: true });
  // The Windows service is a single-file bundle, so its credential store loads koffi from an asset root.
  const nativeAssetRoot = isWindows ? await writeKoffiAssetRoot(path.join(work, `${owner}-native`), sdkNativeAssetTargets['win32-x64']) : undefined;
  await fs.writeFile(variant.config, JSON.stringify({
    productName: 'Upgrade Smoke', deviceName: 'ci-smoke', productId: server.productId, serverUrl: server.url, storeDir, serviceEnrollment: { enabled: true }, nativeAssetRoot,
  }, null, 2));
  const cmd = commands(variant);
  log(`${owner}: store ${storeDir} (${storeDir.length} chars)`);
  if (isWindows && storeDir.length > 260) await probeLongPathMkdtemp(storeDir);
  try {
    await lifecycle(variant, cmd, server, payload);
  } catch (error) {
    // Printed first: a cleanup failure below must not hide it.
    console.log(`--- ${owner} failure\n${error?.stack ?? error}`);
    await diagnose(variant);
    // Leave no service registered on the machine; the failure stays the result.
    const cleanup = await run(cmd.uninstall());
    if (cleanup.code !== 0) console.log(`--- ${owner} cleanup uninstall exit ${cleanup.code}\n${cleanup.stdout}${cleanup.stderr}`);
    throw error;
  }
}

/** What a failed run leaves to read: the CLI's view and the tail of every service log. */
async function diagnose(variant) {
  const { stdout, stderr } = await run([agentCli, 'status', '--config', variant.config]);
  console.log(`--- ${variant.owner} status\n${stdout}${stderr}`);
  if (isWindows && variant.owner === 'app') {
    // The `user` scope service's stop program: the SDK reports only its exit status.
    const stop = await run([installer, 'stop-daemon', '--config', variant.config, '--install-root', variant.installRoot]);
    console.log(`--- app stop-daemon exit ${stop.code}\n${stop.stdout}${stop.stderr}`);
  }
  const logDir = path.join(variant.storeDir, 'service-logs');
  for (const name of await fs.readdir(logDir).catch(() => [])) {
    const text = await fs.readFile(path.join(logDir, name), 'utf8').catch(() => '');
    console.log(`--- ${variant.owner} ${name}\n${text.split('\n').slice(-40).join('\n')}`);
  }
}

/**
 * A service that never goes live hides why: byok-agent start, in the
 * foreground too, prints only the length of an unknown startup error
 * (bin/commands/start.ts formatStartErrorReason). With the service removed,
 * one in-process start of the config byok-agent start would run shows the
 * error itself, as this user rather than the service account. A diagnostic, run once; the run
 * still fails.
 */
async function captureStartError(variant, cmd) {
  await run(cmd.uninstall());
  const { openDevice } = await import('@byok-sdk/device');
  const { openKeyStore } = await import('@byok-sdk/platform');
  // byok-agent start adds its own release identity to the file's config.
  const { version } = (await import('@byok-sdk/cli/package.json', { with: { type: 'json' } })).default;
  const raw = JSON.parse(await fs.readFile(variant.config, 'utf8'));
  const rootPath = raw.storeDir;
  let device;
  try {
    device = await openDevice({
      rootPath,
      settings: { productId: raw.productId, deviceName: raw.deviceName ?? raw.productName, serverUrl: raw.serverUrl },
      runtimes: [],
      providerSecrets: openKeyStore(),
      engine: { ...raw, localAgentRelease: { version } },
    });
    await device.start();
    console.log(`--- ${variant.owner} in-process start: reached ${device.connection.lifecycle().phase}; the failure is specific to the service context`);
  } catch (error) {
    console.log(`--- ${variant.owner} in-process start error\n${error?.stack ?? error}`);
  } finally {
    await device?.close().catch(() => undefined);
  }
}

/**
 * One probe on a store past MAX_PATH: fs.mkdtemp against an exclusive
 * fs.mkdir in the same parent. The SDK creates its scratch directories with
 * mkdir because mkdtemp failed there with ENOENT (#1097); this prints both
 * outcomes so a run shows the Node behavior next to the leg it fixes.
 */
async function probeLongPathMkdtemp(storeDir) {
  const parent = path.join(storeDir, 'mkdtemp-probe');
  await fs.mkdir(parent, { recursive: true });
  const outcome = (promise) => promise.then((created) => `ok ${path.basename(created ?? '')}`, (error) => `${error.code}: ${error.message.split(',')[0]}`);
  const mkdtemp = await outcome(fs.mkdtemp(path.join(parent, 'probe-')));
  const exclusive = path.join(parent, `probe-${randomUUID()}`);
  const mkdir = await outcome(fs.mkdir(exclusive).then(() => exclusive));
  log(`probe (${parent.length + 13} chars): fs.mkdtemp -> ${mkdtemp}; fs.mkdir -> ${mkdir}`);
  await fs.rm(parent, { recursive: true, force: true });
}

async function lifecycle(variant, cmd, server, payload) {
  const { owner, storeDir } = variant;

  await ok(cmd.install(payload));
  if (isWindows && owner === 'app') {
    // A `user` scope service never reaches the SCM: ERROR_SERVICE_DOES_NOT_EXIST.
    const query = await new Promise((resolve) => execFile('sc.exe', ['query', variant.name], (error) => resolve(error?.code ?? 0)));
    assert.equal(query, 1060, `sc.exe query ${variant.name} must not find a service`);
  }
  // Pair through the service: a pair that finds no live service enrolls in this process instead.
  await livePid(variant).catch(async (error) => {
    await captureStartError(variant, cmd);
    throw error;
  });
  const { code } = await server.host.createPairingCode();
  await ok([agentCli, 'pair', code, '--server', server.url, '--config', variant.config]);
  let pid = await runningPid(variant);
  log(`${owner}: running pid=${pid}`);

  if (isWindows) {
    const killed = pid;
    const killedAt = Date.now();
    execFileSync('taskkill', ['/F', '/PID', String(killed)]);
    // Windows can hand the freed pid to the replacement, so a restart is a daemon whose uptime began after the kill.
    pid = await until(async () => {
      const { stdout } = await run([agentCli, 'status', '--config', variant.config]);
      const match = /^live: pid=(\d+) uptimeMs=(\d+) .*\brunning\b/mu.exec(stdout);
      return match !== null && Number(match[2]) < Date.now() - killedAt ? Number(match[1]) : undefined;
    }, `${owner} restart after taskkill /F`);
    log(`${owner}: taskkill /F ${killed} → ${owner === 'app' ? 'launcher' : 'SCM'} restarted pid=${pid}`);
  }

  await ok(cmd.stop());
  await untilUnreachable(variant);
  if (cmd.status !== undefined) {
    // `winsw stop` returns while the SCM still says STOP_PENDING, where a start fails; the App's lifecycle waits by itself.
    await until(async () => (/^running: no$/mu.test(await ok(cmd.status())) ? true : undefined), `${variant.name} stopped`);
  }
  log(`${owner}: stopped`);
  await ok(cmd.start());
  pid = await runningPid(variant);
  log(`${owner}: started again pid=${pid}`);

  await ok(cmd.uninstall());
  // Leave no enrollment in this user's keychain, Secret Service or Credential Manager. The app run clears it
  // with DeviceRoot.open + forget, as an App's uninstaller does. The cli run's WinSW service enrolled as
  // LocalSystem, out of this user's reach, and `byok-agent unpair` checks only a WinSW service, so the cli
  // run unpairs outside Windows only.
  if (owner === 'app' || !isWindows) {
    await untilUnreachable(variant);
    if (owner === 'app') {
      // Read back in the installer's process: koffi loaded here would lock the asset root against the final cleanup.
      const status = await ok([installer, 'clear-enrollment', '--config', variant.config, '--install-root', variant.installRoot]);
      assert.deepEqual(JSON.parse(status), { state: 'unpaired' });
      log(`${owner}: enrollment cleared`);
    } else {
      await ok([agentCli, 'unpair', '--yes', '--config', variant.config]);
    }
  }
  const left = await fs.readdir(variant.installRoot);
  assert.deepEqual(left, [], `install root after uninstall: ${left.join(', ')}`);
  await fs.access(path.join(storeDir, 'daemon.db'));
  log(`${owner}: uninstalled; the store stays`);
}

try {
  log(`platform=${process.platform} node=${process.version}`);
  const bundle = path.join(work, 'bundle', 'byok-agent.mjs');
  await build({ entryPoints: [agentCli], bundle: true, platform: 'node', format: 'esm', target: 'node24', outfile: bundle,
    logLevel: 'silent', plugins: [byokSdkPackaging({ format: 'esm' })] });
  const agent = await fs.readFile(bundle);
  // Each run is its own product: an OS credential entry is per product, and one store's enrollment is not another's.
  for (const owner of ['cli', 'app']) {
    const productId = `byok-upgrade-smoke-${process.pid}-${owner}`;
    const host = await openEmbeddedHost({ productId, path: path.join(work, `${owner}-server.sqlite`), keepMs: 604_800_000n });
    let port = null;
    const listener = await listenLoopback({ portStore: { read: async () => port, claim: async (candidate) => (port ??= candidate) },
      createHandler: () => host.fetch });
    try {
      const payload = await writePayload(owner, '1.0.0', { 'byok-agent.mjs': agent });
      await smoke(owner, { host, productId, url: listener.serverUrl }, payload);
    } finally {
      await listener.close();
      await host.close();
    }
  }
  log('passed');
} finally {
  await fs.rm(work, { recursive: true, force: true });
}
