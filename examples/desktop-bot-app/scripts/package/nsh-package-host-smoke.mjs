// The packaged Host's own checks, after nsh.mjs package: the packaged SEA Host answers the bridge
// (host-smoke.mjs) and passes the widget check (widget-check.mjs), ignores NODE_OPTIONS (including
// --inspect) and --node-options, and a smoke Host SEA (smoke-host.ts) run from inside resources/host/
// completes a Pi dispatch with memory_recall and gets pi_background_unavailable for a background
// subagent (#1499 R2).
//
// The packaged Host must also answer as the relay that OAR starts for a Grok or Antigravity session.
//
// The first two keep a device credential in the OS credential store, so this runs as its own CI step only
// (CI=true); on Linux it needs the D0 Secret Service session. nsh-package-smoke.mjs checks the
// deliverables without a credential and also serves a physical baseline.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildHostExecutable, hostFile } from './bundle-host.mjs';
import { hostEnvironment } from './host-env.mjs';
import { packageLayout } from './nsh-package.mjs';

export const INSPECTOR_STDERR_PATTERN = /debugger listening on|starting inspector on|nodejs\.org\/.*(?:inspector|debugging)/i;

/** Starts the Host executable in its `acp-relay` role, exchanges one ping/pong, and returns captured stderr. */
export async function runHostRelay({
  executable,
  prefixArgs = [],
  args = ['agent', 'stdio'],
  cwd,
  env = {},
  platform = process.platform,
  timeout = 60_000,
  forwardStderr = false,
  spawnProcess = spawn,
}) {
  const pipe = platform === 'win32'
    ? `\\\\.\\pipe\\byok-relay-${randomUUID()}`
    : path.join(tmpdir(), `byok-relay-${randomUUID().slice(0, 8)}.sock`);
  const sdk = createServer();
  await new Promise((resolve, reject) => {
    sdk.once('error', reject);
    sdk.listen(pipe, () => {
      sdk.off('error', reject);
      resolve();
    });
  });
  let child;
  let socket;
  try {
    child = spawnProcess(executable, [...prefixArgs, ...args], {
      cwd,
      timeout,
      windowsHide: true,
      env: { ...env, BYOK_SDK_NPM_CHILD: 'acp-relay', BYOK_ACP_PIPE: pipe, BYOK_ACP_NONCE: 'smoke' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve([code, signal]));
    });
    let answer = '';
    let stderr = '';
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { answer += chunk; });
    child.stderr.on('data', chunk => {
      stderr += chunk;
      if (forwardStderr) process.stderr.write(chunk);
    });
    socket = await new Promise((resolve, reject) => {
      const onConnection = connection => resolve(connection);
      sdk.once('connection', onConnection);
      exited.then(
        ([code, signal]) => {
          sdk.off('connection', onConnection);
          reject(new Error(`the packaged Host did not run as the relay (exit ${code ?? signal})${stderr ? `:\n${stderr}` : ''}`));
        },
        error => {
          sdk.off('connection', onConnection);
          reject(error);
        },
      );
    });
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let request = '';
    socket.on('data', chunk => {
      request += chunk;
      if (request.endsWith('ping\n')) socket.end('pong\n');
    });
    child.stdin.write('ping\n');
    const [code, signal] = await exited;
    assert.deepEqual([code, signal], [0, null], `unexpected relay exit (${code ?? signal})${stderr ? `:\n${stderr}` : ''}`);
    assert.equal(request, `${JSON.stringify({ nonce: 'smoke', args })}\nping\n`);
    assert.equal(answer, 'pong\n');
    return { stderr };
  } finally {
    socket?.destroy();
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    await new Promise(resolve => sdk.close(() => resolve()));
    if (platform !== 'win32') rmSync(pipe, { force: true });
  }
}

/**
 * Verifies the packaged SEA Host ignores NODE_OPTIONS (opens no inspector under --inspect and does not
 * parse invalid flags) and leaves --node-options untouched as a script argument (execArgvExtension: "none").
 */
export async function verifyHostIgnoresNodeOptions({
  executable,
  prefixArgs = [],
  cwd,
  baseEnv = hostEnvironment(),
  platform = process.platform,
  spawnProcess = spawn,
}) {
  const env = Object.fromEntries(Object.entries(baseEnv).filter(([name]) => name.toUpperCase() !== 'BYOK_AGY_READS'));
  const inspect = await runHostRelay({
    executable,
    prefixArgs,
    args: ['agent', 'stdio'],
    cwd,
    env: { ...env, NODE_OPTIONS: '--inspect' },
    platform,
    spawnProcess,
  });
  assert.doesNotMatch(inspect.stderr, INSPECTOR_STDERR_PATTERN, `packaged Host honoured NODE_OPTIONS=--inspect:\n${inspect.stderr}`);

  const invalid = await runHostRelay({
    executable,
    prefixArgs,
    args: ['--node-options=--inspect', 'agent', 'stdio'],
    cwd,
    env: { ...env, NODE_OPTIONS: '--byok-invalid-node-option' },
    platform,
    spawnProcess,
  });
  assert.doesNotMatch(invalid.stderr, INSPECTOR_STDERR_PATTERN, `packaged Host honoured --node-options=--inspect:\n${invalid.stderr}`);
}

if (import.meta.main) {
  const [output] = process.argv.slice(2);
  assert.ok(output, 'Usage: node nsh-package-host-smoke.mjs <package output>');
  if (process.env.CI !== 'true') {
    throw new Error('nsh-package-host-smoke.mjs writes a device credential into the OS credential store: run it on CI only (CI=true)');
  }
  const platform = process.platform;
  const config = JSON.parse(readFileSync(new URL('../../nsh-app/nsh.json', import.meta.url), 'utf8'));
  const host = path.join(packageLayout(platform, config, path.resolve(output)).resources, 'host');
  const hostExecutable = path.join(host, hostFile('sea'));
  const run = (tool, args, options) => execFileSync(tool, args, { stdio: 'inherit', ...options });
  const MARKER = 'BYOK_DESKTOP_SMOKE ';

  // The packaged SEA Host through the bridge, with the widget check.
  run(process.execPath, [fileURLToPath(new URL('./host-smoke.mjs', import.meta.url)), '--widget-check', hostExecutable]);

  // The relay role: the Host re-enters itself with only these variables and connects OAR's stdio to the SDK's pipe.
  await runHostRelay({ executable: hostExecutable, cwd: host, platform, forwardStderr: true });

  // The packaged Host SEA must ignore NODE_OPTIONS (including --inspect) and --node-options.
  await verifyHostIgnoresNodeOptions({ executable: hostExecutable, cwd: host, platform });
  console.log('[nsh-package-host-smoke] packaged Host ignored NODE_OPTIONS (--inspect and invalid flag)');

  // Pi, memory and R2 from inside resources/host/.
  const smoke = path.join(host, platform === 'win32' ? 'smoke-host.exe' : 'smoke-host');
  try {
    await buildHostExecutable({ entry: fileURLToPath(new URL('./smoke-host.ts', import.meta.url)), format: 'sea', executable: smoke });
    const smokeRun = spawnSync(smoke, [], { cwd: host, env: hostEnvironment(), encoding: 'utf8', timeout: 300_000, windowsHide: true });
    process.stderr.write(smokeRun.stderr ?? '');
    if (smokeRun.error) {
      process.stdout.write(smokeRun.stdout ?? '');
      const what = smokeRun.error.code === 'ETIMEDOUT' ? 'did not finish within 300 s' : `could not be run (${smokeRun.error.message})`;
      throw new Error(`the smoke Host ${smoke} ${what}`, { cause: smokeRun.error });
    }
    const line = smokeRun.stdout.split('\n').find(row => row.startsWith(MARKER));
    assert.ok(line, `no ${MARKER.trim()} report (exit ${smokeRun.status ?? smokeRun.signal}):\n${smokeRun.stdout}`);
    const report = JSON.parse(line.slice(MARKER.length));
    console.log(`[nsh-package-host-smoke] smoke Host ${JSON.stringify({ ok: report.ok, keys: report.keys, piAuth: report.piAuth, memory: report.memory,
      refused: report.refused, agentMemoryMcp: report.agentMemoryMcp, helperHost: report.helperHost, execPath: report.execPath })}`);
    assert.equal(report.ok, true, line);
    assert.equal(smokeRun.status, 0, line);
    assert.equal(report.helperHost, 'executable');
    assert.equal(report.agentMemoryMcp, 'admitted');
  } finally {
    rmSync(smoke, { force: true });
  }

  console.log(`NSH Mixed packaged Host smoke passed on ${platform}-${process.arch}`);
}
