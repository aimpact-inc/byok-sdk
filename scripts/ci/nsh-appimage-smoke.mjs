import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const usage = 'Usage: node scripts/ci/nsh-appimage-smoke.mjs <package-output>';
const args = process.argv.slice(2);
const inSession = args[0] === '--in-session';

if (args.length === 1 && args[0] === '--help') {
  console.log(usage);
} else {
  const input = inSession ? args[1] : args[0];
  assert.ok(input && !input.startsWith('-') && args.length === (inSession ? 2 : 1), usage);
  assert.ok(process.platform === 'linux' && process.arch === 'x64', 'AppImage launch smoke requires x86_64 Linux');
  if (inSession) await smoke(input);
  else runInSession(input);
}

function runInSession(output) {
  const images = readdirSync(output).filter(name => name.endsWith('.AppImage'));
  assert.equal(images.length, 1, 'Expected exactly one AppImage in the package output');
  const image = realpathSync(path.join(output, images[0]));
  accessSync(image, constants.X_OK);
  assert.ok(!existsSync(`${image}.home`) && !existsSync(`${image}.config`), 'AppImage portable directories would override the isolated profile');

  const work = mkdtempSync(path.join(realpathSync(tmpdir()), 'byok-appimage-smoke-'));
  try {
    const env = { PATH: process.env.PATH, LC_ALL: 'C.UTF-8', GDK_BACKEND: 'x11', NO_AT_BRIDGE: '1' };
    for (const key of ['HOME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR']) {
      env[key] = path.join(work, key);
      mkdirSync(env[key], { mode: 0o700 });
    }
    const result = spawnSync('xvfb-run', ['-a', '-s', '-screen 0 1440x900x24', 'dbus-run-session', '--',
      process.execPath, process.argv[1], '--in-session', image], { cwd: work, env, stdio: 'inherit' });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `AppImage Xvfb session failed (${result.signal ?? `exit ${result.status}`})`);
  } finally {
    // Daemons that the D-Bus session started can still write here for a moment after the session exits.
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

// The Type 2 runtime forks once, then AppRun execs the desktop binary in place.
// Only signal that child: the runtime waits for it, cleans up, and propagates its exit status.
function desktopPid(runtimePid) {
  try {
    const pid = Number(readFileSync(`/proc/${runtimePid}/task/${runtimePid}/children`, 'utf8').trim());
    if (pid > 0 && readlinkSync(`/proc/${pid}/exe`).startsWith(`${process.env.TMPDIR}/appimage_extracted_`)) return pid;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function smoke(image) {
  const runtime = spawn(image, ['--appimage-extract-and-run'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
  await once(runtime, 'spawn');
  const exited = once(runtime, 'exit');
  let cleanExit = false;
  try {
    const deadline = performance.now() + 30_000;
    let pid;
    while (!(pid = desktopPid(runtime.pid)) && runtime.exitCode === null && runtime.signalCode === null && performance.now() < deadline) {
      await delay(100);
    }
    assert.ok(pid, `AppImage desktop process did not start (${runtime.signalCode ?? runtime.exitCode ?? '30s timeout'})`);

    await delay(5_000);
    assert.ok(desktopPid(runtime.pid) === pid, 'AppImage desktop process exited during startup');
    process.kill(pid, 'SIGTERM');

    const result = await Promise.race([exited, delay(15_000, null, { ref: false })]);
    assert.ok(result, 'AppImage did not exit within 15s of SIGTERM');
    const [code, signal] = result;
    assert.equal(code, 0, `AppImage did not exit cleanly (${signal ?? `exit ${code}`})`);
    cleanExit = true;
    console.log('AppImage desktop process survived startup and exited cleanly');
  } finally {
    if (!cleanExit) {
      try {
        process.kill(-runtime.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
      await exited;
    }
  }
}
