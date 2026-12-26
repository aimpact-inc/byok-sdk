#!/usr/bin/env node
// packages/client/scripts/control-socket-check.mjs
//
// M4 Phase 2 addendum to the launchd/WinSW service-lifecycle smoke tests
// (templates/service/{launchd,winsw}/smoke-test.*): proves the daemon's
// control socket (packages/client/src/daemon/control-server.ts) also works
// when `byok-agent start` is launched BY the OS service manager, not just
// as a bare foreground process -- that end-to-end proof for a foreground
// process already lives in packages/client/scripts/ipc-smoke.mjs (run by
// its own dedicated `ipc-smoke` CI job on all three OSes); this closes the
// narrower remaining gap of "does it also work under a service's own
// environment/cwd".
//
// Lives alongside ipc-smoke.mjs (not under templates/service/) specifically
// so `@hono/node-server`/`@byok-sdk/server` -- both @byok-sdk/client devDependencies
// -- resolve normally via Node's ordinary node_modules walk; a script
// physically under templates/ has no such node_modules chain leading to
// them (confirmed empirically while writing this).
//
// Installs ONE MORE scratch, throwaway service instance (a distinct name
// from whatever lifecycle-mechanics service the caller is already running)
// whose program is the REAL `byok-agent start`, paired against a real,
// ephemeral @byok-sdk/server instance this script also boots -- same
// real-server approach as ipc-smoke.mjs, for the same reason (no
// hand-rolled protocol stub to keep in sync). Waits for the service to
// report running, runs `byok-agent status --config <path>` and asserts a
// live `live: pid=...` line, then uninstalls -- cleaning up unconditionally
// even on failure, same spirit as the lifecycle smoke tests this runs
// alongside.
//
// Usage: node packages/client/scripts/control-socket-check.mjs <name> [--winsw-bin <path>]
//   <name>        unique scratch service name/id (the caller's own
//                 lifecycle-mechanics service already uses a different
//                 PID/label-scoped name -- pass a distinct one here).
//   --winsw-bin   required on win32 only (see lifecycle/winsw.ts).

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const clientDir = path.resolve(scriptDir, '..');
const clientDistIndex = path.join(clientDir, 'dist', 'index.js');
const byokAgentBin = path.join(clientDir, 'dist', 'bin', 'byok-agent.js');
const serverDistIndex = path.join(clientDir, '..', 'server', 'dist', 'index.js');

const [, , name, ...rest] = process.argv;
if (!name) {
  console.error('usage: control-socket-check.mjs <name> [--winsw-bin <path>]');
  process.exit(1);
}
const winswBinFlagIndex = rest.indexOf('--winsw-bin');
const winswBin = winswBinFlagIndex >= 0 ? rest[winswBinFlagIndex + 1] : undefined;

for (const [label, file] of [
  ['@byok-sdk/client', clientDistIndex],
  ['@byok-sdk/client (bin)', byokAgentBin],
  ['@byok-sdk/server', serverDistIndex],
]) {
  try {
    await fs.stat(file);
  } catch {
    console.error(`FAIL: ${file} not found -- run "bun run build" first (needed: ${label})`);
    process.exit(1);
  }
}

const { createServiceLifecycle, nodeAgentProgram } = await import(pathToFileURL(clientDistIndex).href);
const { createByokServer } = await import(pathToFileURL(serverDistIndex).href);
const { serve } = await import('@hono/node-server');

const workDir = await fs.realpath(await fs.mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-ctlsocket-check-')));
const storeDir = path.join(workDir, 'store');
const logDir = path.join(workDir, 'logs');
const configPath = path.join(workDir, 'config.json');
// The OS credential provider is intentionally outside `workDir`. Give every
// smoke run its own product authority so a prior interrupted run cannot make
// this nominally-unpaired service start from a retained credential.
// A fixed short prefix: the service name plus a UUID can exceed the 64-character
// productId bound that createPairingCode enforces.
const productId = `ctlsocket-check-${randomUUID()}`;
// Default long-poll hold: this façade serves the wire over HTTP only (WP3B
// Step 2 removed the WS attachment), so the service-launched daemon runs the
// protocol §8 long-poll transport. Stopping the daemon aborts its in-flight
// `GET /byok/events`, so teardown does not wait for the ~50s hold.
const byok = createByokServer({ storage: { kind: 'sqlite', path: ':memory:' }, productId });
let httpServer;
let lifecycle;
let failed = false;

async function runCli(args, timeoutMs = 15000) {
  return execFileAsync(process.execPath, [byokAgentBin, ...args], { timeout: timeoutMs });
}

// The service manager's stdout/stderr redirect and wrapper logs (WinSW
// `<id>.out.log`/`<id>.err.log`/`<id>.wrapper.log`) hold the daemon's own
// error output; `workDir` is removed below, so a failed run prints them first.
async function printServiceLogs() {
  let names;
  try {
    names = (await fs.readdir(logDir)).filter((entry) => entry.endsWith('.log')).sort();
  } catch (err) {
    console.error(`(no service logs: ${err instanceof Error ? err.message : err})`);
    return;
  }
  for (const entry of names) {
    console.error(`----- ${path.join(logDir, entry)} -----`);
    console.error((await fs.readFile(path.join(logDir, entry), 'utf8')).trimEnd());
  }
}

try {
  const port = await new Promise((resolve) => {
    httpServer = serve({ fetch: byok.hono.fetch, port: 0 }, (info) => resolve(info.port));
  });
  const serverUrl = `http://127.0.0.1:${port}`;
  console.log(`==> real @byok-sdk/server reference implementation listening at ${serverUrl}`);

  const { code: pairingCode } = await byok.pairing.createPairingCode({ productId });
  await fs.writeFile(
    configPath,
    JSON.stringify({
      productName: 'Control Socket Check',
      deviceName: 'ci-smoke',
      productId,
      serverUrl,
      storeDir,
      serviceEnrollment: { enabled: true },
    }, null, 2),
    'utf8',
  );

  console.log(`==> installing unpaired scratch service (name=${name}) running the REAL byok-agent start`);
  lifecycle = createServiceLifecycle({
    name,
    displayName: 'BYOK control socket check',
    program: nodeAgentProgram({ agentBin: byokAgentBin, configPath, nodeBin: process.execPath }),
    storeDir,
    logDir,
    owner: 'smoke',
    ...(winswBin ? { windows: { winswBin } } : {}),
  });
  await lifecycle.install();

  console.log('==> waiting for the service to report running');
  let running = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    const status = await lifecycle.status();
    if (status.running) {
      running = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!running) throw new Error('service never reported running -- see logDir for the daemon\'s own stdout/stderr');
  console.log('PASS: service is running');

  // Credential Manager selects the credential set associated with the
  // current process token. On Windows, WinSW defaults to LocalSystem, so an
  // interactive pre-service pair would write the wrong authority. Wait for
  // the opt-in enrollment-only control endpoint, then send the opaque code
  // over that existing HMAC-authenticated IPC channel. The service process
  // itself performs the only credential write.
  console.log('==> waiting for the service enrollment control endpoint');
  let enrollmentReady = false;
  for (let attempt = 0; attempt < 15; attempt++) {
    const { stdout } = await runCli(['status', '--config', configPath]);
    if (/^live: pid=\d+/m.test(stdout)) {
      enrollmentReady = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!enrollmentReady) throw new Error('service never exposed its authenticated enrollment control endpoint');
  console.log('PASS: service enrollment control endpoint is ready');

  console.log('==> byok-agent pair through the service control endpoint');
  await runCli(['pair', pairingCode, '--server', serverUrl, '--config', configPath]);
  console.log('PASS: service-identity pair succeeded');

  console.log('==> byok-agent status --config <path> (a SEPARATE, short-lived invocation reaching the service-launched daemon)');
  let live = false;
  let statusStdout = '';
  for (let attempt = 0; attempt < 15; attempt++) {
    ({ stdout: statusStdout } = await runCli(['status', '--config', configPath]));
    if (/^live: pid=\d+/m.test(statusStdout)) {
      live = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  console.log(statusStdout.trim());
  if (!live) {
    throw new Error('expected a live "live: pid=..." control-socket status line from the service-launched daemon');
  }
  console.log('PASS: control socket answered a live status request from a SERVICE-launched daemon');

  // `enrollment.pair` starts normal daemon startup after it answers. Unpair
  // only once that startup has settled: a startup failure tears the control
  // endpoint down, and it must fail here with its own status and logs rather
  // than surface later as an unpair refusal.
  console.log('==> waiting for the daemon to leave awaiting-enrollment');
  let phase = 'awaiting-enrollment';
  for (let attempt = 0; attempt < 15 && phase === 'awaiting-enrollment'; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 1000));
    ({ stdout: statusStdout } = await runCli(['status', '--config', configPath]));
    phase = /^live: pid=\d+.* phase=(\S+)/m.exec(statusStdout)?.[1] ?? 'no live control endpoint';
  }
  if (phase !== 'running') {
    throw new Error(`expected the service daemon to reach phase=running after enrollment, got ${phase}:\n${statusStdout.trim()}`);
  }
  console.log(statusStdout.trim());
  console.log('PASS: service daemon reached phase=running after enrollment');

  console.log('==> byok-agent unpair --yes (clears the per-run OS credential authority)');
  await runCli(['unpair', '--yes', '--config', configPath]);
  console.log('PASS: service stopped and per-run device credential cleared');
} catch (err) {
  failed = true;
  console.error('FAIL:', err instanceof Error ? err.stack : err);
} finally {
  if (lifecycle) {
    await lifecycle.stop().catch(() => {});
    if (failed) await printServiceLogs();
    await lifecycle.uninstall().catch(() => {});
  }
  if (httpServer) {
    await new Promise((resolve) => {
      httpServer.close(() => resolve(undefined));
      httpServer.closeAllConnections?.();
    });
  }
  await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
}

process.exit(failed ? 1 : 0);
