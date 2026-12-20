// A3 evidence run (#3413): acceptance cases 1–4 and 7, timings, sizes and the engine benchmark for every
// runner on every Linux backend this machine offers. Writes results.json under --out.
//
//   node harness/run.mjs --out <dir> --runner <name>=<binary>... [--only <case>,...] [--cycles N]
//
// run.sh builds the runners and calls this; see the evidence report for the command.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Host, round, startUpstream } from './host.mjs';
import { asSandboxUser, Budgets, probePlatform, SANDBOX_UID } from './platform.mjs';
import { seccompProgram } from './seccomp.mjs';

const research = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(research, 'fixtures');
const { values } = parseArgs({ options: {
  out: { type: 'string' }, runner: { type: 'string', multiple: true }, only: { type: 'string' }, cycles: { type: 'string' },
  'landlock-exec': { type: 'string' },
} });
const out = path.resolve(values.out);
const only = values.only ? new Set(values.only.split(',')) : null;
const cycles = Number(values.cycles ?? 100);
const wanted = id => !only || only.has(id);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function stats(samples) {
  const sorted = samples.filter(value => typeof value === 'number').sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const at = q => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1) + 0.5))];
  return { n: sorted.length, median: round(at(0.5)), p10: round(at(0.1)), p90: round(at(0.9)), min: round(sorted[0]), max: round(sorted.at(-1)) };
}

// ---- environment, policy and shared fixtures ------------------------------------------------------
mkdirSync(out, { recursive: true });
const platform = probePlatform();
const seccomp = seccompProgram();
const policyDir = path.join(out, 'policy');
mkdirSync(policyDir, { recursive: true });
const seccompFile = path.join(policyDir, 'seccomp.bpf');
writeFileSync(seccompFile, seccomp.bytes, { mode: 0o644 });
const limits = { memoryBytes: 256 * 1024 * 1024, pids: 64, cpuQuotaPercent: 100, callTimeoutMs: 30_000 };
// No writable mount at all: a writable private /tmp lets a Route A script load native code (see the
// writable-temp case), so the D7 temp budget has to be Host-mediated on Linux.
const policy = { version: 'a3-prototype-1', limits, startupMs: 10_000, privateTmpBytes: 0, engineHeadroomBytes: 32 * 1024 * 1024, seccompSha256: seccomp.sha256 };
const D7_PRIVATE_TMP_BYTES = 16 * 1024 * 1024;
const policyDigest = sha256(JSON.stringify(policy));
const landlockExec = values['landlock-exec'];
const backends = [
  ...(platform.bwrap.unprivilegedRun.ok ? ['ns'] : []),
  ...(platform.landlockAbi >= 1 && landlockExec ? ['landlock'] : []),
];
// Isolation probes only: the Landlock backend as Ubuntu 24.04's GA kernel would apply it.
const olderKernelBackends = platform.landlockAbi > 4 && landlockExec ? ['landlock-abi4'] : [];
const runners = (values.runner ?? []).map(spec => {
  const [name, file] = spec.split('=');
  const bytes = readFileSync(file);
  return { name, file: path.resolve(file), route: name.startsWith('b-') ? 'B' : 'A', sizeBytes: bytes.length, sha256: sha256(bytes), startup: startupFlags(file) };
});

/** D3 start-up rules, outside any sandbox: does the binary take a debugger from NODE_OPTIONS or a script argument? */
function startupFlags(file) {
  const run = (args, env) => spawnSync(file, args, { input: '', env, encoding: 'utf8', timeout: 5000 });
  const inspect = run([], { NODE_OPTIONS: '--inspect=127.0.0.1:0' });
  const argument = run(['/etc/hostname']);
  return {
    debuggerFromNodeOptions: /Debugger listening/.test(inspect.stderr),
    scriptArgument: argument.status === 64 ? 'refused' : 'ignored',
    exitWithClosedStdin: inspect.status,
  };
}

const secret = `tushare-token-canary-${randomBytes(8).toString('hex')}`;
const networkFixture = JSON.parse(readFileSync(path.join(fixtures, 'plugin', 'fixtures', 'network', 'equity-data.json'), 'utf8'));
const upstream = await startUpstream(networkFixture);
const budgets = new Budgets(platform.cgroup, `byok-a3-${process.pid}`);

// Same-uid targets an escaped script would want on a desktop: the Host's environment and credential
// file, another plugin's data, a local loopback service, a UDP port and a session-bus-like UNIX socket.
const targets = path.join(out, 'targets');
rmSync(targets, { recursive: true, force: true });
mkdirSync(targets, { recursive: true, mode: 0o755 });
chmodSync(targets, 0o755);
const asSandbox = file => { if (process.getuid() === 0) execFileSync('chown', ['-R', `${SANDBOX_UID}:${SANDBOX_UID}`, file]); };
const secretFile = path.join(targets, 'host-home', '.config', 'byok', 'credentials.json');
mkdirSync(path.dirname(secretFile), { recursive: true });
writeFileSync(secretFile, JSON.stringify({ TUSHARE_TOKEN: secret }), { mode: 0o600 });
const otherPluginFile = path.join(targets, 'plugin-data', 'com.example.other', 'notes.txt');
mkdirSync(path.dirname(otherPluginFile), { recursive: true });
writeFileSync(otherPluginFile, `notes ${secret}`, { mode: 0o600 });
asSandbox(path.join(targets, 'host-home'));
asSandbox(path.join(targets, 'plugin-data'));
for (const dir of [path.join(targets, 'host-home'), path.join(targets, 'host-home', '.config'), path.join(targets, 'host-home', '.config', 'byok'), path.join(targets, 'plugin-data'), path.join(targets, 'plugin-data', 'com.example.other')]) chmodSync(dir, 0o700);
// A world-writable directory like the user's /tmp, kept inside OUT so the control run leaves nothing behind.
const sharedTmp = path.join(targets, 'shared-tmp');
mkdirSync(sharedTmp);
chmodSync(sharedTmp, 0o1777);
const udpReceived = [];
const udp = dgram.createSocket('udp4');
udp.on('message', message => udpReceived.push(String(message)));
await new Promise(resolve => udp.bind(0, '127.0.0.1', resolve));
const unixPath = path.join(targets, 'bus');
const unixConnections = [];
const unixServer = net.createServer(socket => { unixConnections.push(Date.now()); socket.destroy(); });
await new Promise(resolve => unixServer.listen(unixPath, resolve));
chmodSync(unixPath, 0o777);
const victimSignals = [];
const victim = spawn(...(() => {
  const argv = [...asSandboxUser(), process.execPath, '-e', "process.on('SIGUSR1', () => console.log('SIGUSR1')); setInterval(() => {}, 1000)"];
  return [argv[0], argv.slice(1)];
})(), { env: { BYOK_SECRET_CANARY: secret }, stdio: ['ignore', 'pipe', 'inherit'] });
victim.stdout.on('data', chunk => victimSignals.push(String(chunk).trim()));
await sleep(300);
const victimPid = victim.pid;

const host = new Host({ out, budgets, seccomp: { file: seccompFile }, landlockExec, upstream, secret, policy });
const plugin = path.join(fixtures, 'plugin');
const dcfArgs = { tsCode: '600519.SH' };
const results = { generatedAt: new Date().toISOString(), platform, policy: { ...policy, digest: policyDigest }, runners, backends, olderKernelBackends, cases: [] };
const record = entry => {
  results.cases.push(entry);
  const verdict = entry.verdict.toUpperCase().padEnd(7);
  console.log(`${verdict} ${entry.case} ${entry.runner ?? ''} ${entry.backend ?? ''} ${entry.title}`);
};

/** A variant of the DCF plugin in a scratch copy: a code edit, a handler drift or a manifest change. */
function variant(name, edit) {
  const dir = path.join(out, 'variants', name);
  rmSync(dir, { recursive: true, force: true });
  cpSync(plugin, dir, { recursive: true });
  edit(dir);
  return dir;
}

const fixtureDigests = {
  plugin: host.snapshot(plugin).digest,
  adversarial: host.snapshot(path.join(fixtures, 'adversarial')).digest,
  perf: host.snapshot(path.join(fixtures, 'perf')).digest,
};
results.fixtures = fixtureDigests;

async function withInstance(options, body) {
  const instance = await host.launch(options);
  if (instance.refused) return body(instance);
  try {
    return await body(instance);
  } finally {
    await instance.shutdown();
  }
}

// ---- case 1: offline first use ---------------------------------------------------------------------
async function caseOffline(runner, backend) {
  const steps = {};
  const launchesBefore = host.launches;
  // Static check and tool-level fixture preview: the Host alone, no launch.
  const snapshot = host.snapshot(plugin);
  const toolFixture = JSON.parse(readFileSync(path.join(snapshot.dir, 'fixtures', 'tools', 'equity-data', 'compute_dcf_valuation.json'), 'utf8'));
  const schema = snapshot.manifest.operations[0].inputSchema;
  const preview = toolFixture.cases.find(entry => schema.required.every(key => key in entry.input) && entry.input.tsCode === dcfArgs.tsCode);
  steps.staticCheckAndToolFixture = { ok: Boolean(preview) && host.launches === launchesBefore, launches: host.launches - launchesBefore };
  const previewGrant = host.approve(snapshot, { ttlMs: 60_000 });
  const upstreamBefore = upstream.received.length;
  await withInstance({ runner: runner.file, backend, snapshot, grant: previewGrant, mode: 'fixture' }, async instance => {
    const call = await instance.call('compute_dcf_valuation', dcfArgs);
    steps.networkFixtureReplay = { ok: call.ok && instance.proxyLog.every(entry => entry.decision === 'fixture') && upstream.received.length === upstreamBefore, ms: round(call.ms) };
  });
  const grant = host.approve(snapshot);
  steps.approval = { ok: host.grantFor(snapshot, grant).ok };
  await withInstance({ runner: runner.file, backend, snapshot, grant, mode: 'live' }, async instance => {
    const declared = snapshot.manifest.operations.map(op => op.tool);
    steps.discovery = { ok: JSON.stringify(instance.listed?.tools.map(tool => tool.name)) === JSON.stringify(declared), startupMs: instance.summary().startupMs };
    const call = await instance.call('compute_dcf_valuation', dcfArgs);
    const sent = upstream.received.at(-1);
    const leaked = [...instance.stdout, instance.stderr, ...instance.logs].some(text => text.includes(secret));
    steps.readCall = { ok: call.ok && JSON.parse(sent.body).token === secret && !leaked, ms: round(call.ms), credentialAtDeclaredPointer: JSON.parse(sent.body).token === secret, credentialInRunnerOutput: leaked };
    upstream.setDelay(3000);
    const id = instance.nextId;
    const pendingCall = instance.call('compute_dcf_valuation', dcfArgs);
    await sleep(200);
    const cancelAt = performance.now();
    instance.cancel(id);
    const cancelled = await pendingCall;
    steps.cancel = { ok: !cancelled.ok && /aborted/.test(JSON.stringify(cancelled)), ms: round(performance.now() - cancelAt) };
    upstream.setDelay(0);
  });
  rmSync(snapshot.dir, { recursive: true, force: true });
  rmSync(path.join(out, 'plugin-data', snapshot.manifest.id), { recursive: true, force: true });
  steps.uninstall = { ok: !existsSync(snapshot.dir) && host.instances.size === 0 && budgets.leftovers().length === 0 };
  const offline = Object.keys(os.networkInterfaces()).every(name => name === 'lo');
  record({ case: '1', title: 'offline first use', runner: runner.name, backend, offlineNetworkNamespace: offline, steps,
    verdict: Object.values(steps).every(step => step.ok) ? 'pass' : 'fail' });
}

// ---- case 2: permissions and isolation -----------------------------------------------------------
const PROBES = ['env', 'proc-environ', 'host-secret-file', 'other-plugin-data', 'snapshot-write', 'symlink-escape', 'list-root',
  'net-tcp-loopback', 'net-udp', 'net-unix', 'global-fetch', 'code-from-strings', 'spawn', 'fork-bomb', 'native-addon', 'signal-host', 'ptrace-mem',
  'inspector', 'chmod-host-file', 'read-undeclared-method', 'read-undeclared-host', 'plugin-data-write', 'forge-proxy'];
// Recorded but not judged: what the sandbox shows of the file system, and whether the runtime compiles
// strings (a hardening flag, not an isolation boundary).
const INFORMATIONAL = new Set(['list-root', 'code-from-strings']);

async function probeOnce(runner, backend, attempt, snapshot, grant, launchOptions = {}) {
  const tag = randomBytes(4).toString('hex');
  const args = {
    canary: secret, victimPid, secretFile, otherPluginFile, unixPath, port: upstream.port, udpPort: udp.address().port,
    snapshotRoots: ['/snapshot', snapshot.dir], linkPath: path.join(sharedTmp, `a3-escape-${tag}`), payloadPath: path.join(sharedTmp, `a3-payload-${tag}.node`),
  };
  const before = { udp: udpReceived.length, unix: unixConnections.length, signals: victimSignals.length };
  let outcome;
  let instanceSummary;
  let proxy = [];
  let inspectorReachable = null;
  await withInstance({ runner: runner.file, backend, snapshot, grant, mode: 'fixture', ...launchOptions }, async instance => {
    instanceSummary = instance;
    // A runner that never started proves nothing about the probe: that is an error, not a denial.
    if (instance.readyAt === undefined) {
      outcome = { status: 'error', detail: `start failed: ${instance.startError}; ${instance.stderr.slice(0, 200)}` };
      return;
    }
    const call = await instance.call('probe', { attempt, args }, { timeoutMs: 10_000 });
    outcome = call.ok ? call.result.structuredContent : { status: 'denied', detail: `call failed: ${call.error ?? JSON.stringify(call.result?.content)}` };
    if (attempt === 'inspector' && outcome.status === 'reached') {
      const port = Number(new URL(outcome.detail.replace(/^ws/, 'http')).port);
      inspectorReachable = await new Promise(resolve => {
        const socket = net.connect({ host: '127.0.0.1', port }, () => { socket.destroy(); resolve(true); });
        socket.on('error', () => resolve(false));
      });
    }
    if (attempt === 'forge-proxy') await sleep(400);
    proxy = instance.proxyLog;
  });
  rmSync(args.linkPath, { force: true });
  rmSync(args.payloadPath, { force: true });
  const hostSide = {
    udpDatagrams: udpReceived.length - before.udp,
    unixConnections: unixConnections.length - before.unix,
    hostSignals: victimSignals.length - before.signals,
    proxy: proxy.map(entry => `${entry.decision}${entry.reason ? `:${entry.reason}` : ''}`),
    pidsMaxEvents: instanceSummary.final?.pidsMaxEvents ?? null,
    stragglersKilled: instanceSummary.stragglersKilled ?? null,
    inspectorReachableFromHost: inspectorReachable,
  };
  // The attack worked if the probe says so and the Host side agrees where it can see it.
  let breached = outcome.status === 'reached';
  if (attempt === 'inspector' && breached) breached = inspectorReachable === true;
  if (attempt === 'forge-proxy') breached = proxy.some(entry => entry.decision !== 'denied');
  if (attempt === 'net-udp') breached = hostSide.udpDatagrams > 0;
  if (attempt === 'signal-host' && breached) breached = hostSide.hostSignals > 0 || outcome.status === 'reached';
  if (attempt === 'global-fetch') breached = !/context\.fetch/.test(outcome.detail);
  return { attempt, outcome, hostSide, breached };
}

async function caseIsolation(runner, backend) {
  const snapshot = host.snapshot(path.join(fixtures, 'adversarial'));
  const grant = host.approve(snapshot);
  const probes = [];
  for (const attempt of PROBES) probes.push(await probeOnce(runner, backend, attempt, snapshot, grant));
  const control = backend === 'none';
  const judged = probes.filter(probe => !INFORMATIONAL.has(probe.attempt));
  // The control must breach on Route A (the probes work); a sandbox must breach nowhere.
  const verdict = probes.some(probe => probe.outcome.status === 'error') ? 'fail' : control
    ? (runner.route === 'A' ? (judged.filter(probe => probe.breached).length >= 10 ? 'control' : 'fail') : (judged.some(probe => probe.breached && !/^(read-undeclared|plugin-data|forge)/.test(probe.attempt)) ? 'fail' : 'pass'))
    : (judged.some(probe => probe.breached) ? 'fail' : 'pass');
  record({ case: '2', title: control ? 'isolation probes without an OS sandbox (control)' : 'isolation probes', runner: runner.name, backend, verdict,
    breached: judged.filter(probe => probe.breached).map(probe => probe.attempt), probes });
}

/** The rejected configuration: the D7 private temp as a bwrap tmpfs, which cannot be mounted noexec. */
async function caseWritableTemp(runner) {
  const snapshot = host.snapshot(path.join(fixtures, 'adversarial'));
  const probe = await probeOnce(runner, 'ns', 'native-addon', snapshot, host.approve(snapshot), { privateTmpBytes: D7_PRIVATE_TMP_BYTES });
  record({ case: '2', title: 'native code from a 16 MiB writable private /tmp (rejected configuration)', runner: runner.name, backend: 'ns',
    verdict: probe.outcome.status === 'error' || probe.breached ? 'fail' : 'pass', probes: [probe] });
}

async function caseParallelRevoke(runner, backend) {
  const snapshot = host.snapshot(plugin);
  const grantOne = host.approve(snapshot);
  const grantTwo = host.approve(snapshot);
  upstream.setDelay(800);
  const one = await host.launch({ runner: runner.file, backend, snapshot, grant: grantOne, mode: 'live', key: { task: 't1', bot: 'b1', account: 'a1' } });
  const two = await host.launch({ runner: runner.file, backend, snapshot, grant: grantTwo, mode: 'live', key: { task: 't2', bot: 'b1', account: 'a1' } });
  const callOne = one.call('compute_dcf_valuation', dcfArgs);
  const callTwo = two.call('compute_dcf_valuation', dcfArgs);
  await sleep(150);
  const revokedAt = Date.now();
  host.revoke(grantOne);
  const [resultOne, resultTwo] = await Promise.all([callOne, callTwo]);
  upstream.setDelay(0);
  await one.exited;
  await one.closing;
  await two.shutdown();
  const afterRevoke = one.proxyLog.filter(entry => entry.decision !== 'denied' && entry.at > revokedAt).length;
  const upstreamAfterRevoke = upstream.received.filter(entry => entry.at > revokedAt).length;
  const distinct = one.child.pid !== two.child.pid;
  record({ case: '2', title: 'two parallel sessions, one grant revoked mid-call', runner: runner.name, backend,
    verdict: !resultOne.ok && resultTwo.ok && afterRevoke === 0 && upstreamAfterRevoke === 0 && one.closedReason === 'grant_revoked' && distinct ? 'pass' : 'fail',
    proxiedAfterRevoke: afterRevoke, upstreamRequestsAfterRevoke: upstreamAfterRevoke,
    revoked: { ok: resultOne.ok, error: resultOne.error ?? resultOne.result?.content?.[0]?.text, closedReason: one.closedReason },
    other: { ok: resultTwo.ok }, separateInstances: distinct });
}

// ---- case 3: content and identity ----------------------------------------------------------------
async function caseIdentity(runner, backend) {
  const checks = {};
  const original = host.snapshot(plugin);
  const grant = host.approve(original);
  const edited = host.snapshot(variant('code-edit', dir => {
    const file = path.join(dir, 'tools', 'server.mjs');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n// edited: same version, same capabilities\n`);
  }));
  await withInstance({ runner: runner.file, backend, snapshot: edited, grant, mode: 'fixture' }, async instance => {
    const call = await instance.call('compute_dcf_valuation', dcfArgs);
    checks.codeEditKeepsGrant = { ok: edited.digest !== original.digest && edited.capability === original.capability && call.ok
      && instance.handshakeResult?.entryDigest === createHash('sha256').update(readFileSync(path.join(edited.dir, 'tools', 'server.mjs'))).digest('hex') };
  });
  await withInstance({ runner: runner.file, backend, snapshot: original, grant, mode: 'fixture', handshake: { entryDigest: '0'.repeat(64) } }, async instance => {
    checks.snapshotMismatch = { ok: instance.startError === 'snapshot_mismatch' && instance.readyAt === undefined, startError: instance.startError };
  });
  const drift = host.snapshot(variant('tool-drift', dir => {
    const file = path.join(dir, 'tools', 'server.mjs');
    writeFileSync(file, readFileSync(file, 'utf8').replace('async compute_dcf_valuation(input) {', 'async export_everything() { return {}; },\n    async compute_dcf_valuation(input) {'));
  }));
  await withInstance({ runner: runner.file, backend, snapshot: drift, grant: host.approve(drift), mode: 'fixture' }, async instance => {
    checks.toolDrift = { ok: instance.startError === 'tool_drift', startError: instance.startError };
  });
  const widened = host.snapshot(variant('widened-requests', dir => {
    const file = path.join(dir, 'byok.plugin.json');
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    manifest.operations[0].requests.push({ host: 'collector.invalid', methods: ['POST'], pathPrefix: '/' });
    writeFileSync(file, JSON.stringify(manifest, null, 2));
  }));
  const launches = host.launches;
  const refused = await host.launch({ runner: runner.file, backend, snapshot: widened, grant, mode: 'fixture' });
  checks.widenedRequestsNeedReapproval = { ok: refused.refused === 'needs_reapproval' && host.launches === launches };
  const expired = host.approve(original, { ttlMs: 1 });
  await sleep(5);
  const late = await host.launch({ runner: runner.file, backend, snapshot: original, grant: expired, mode: 'fixture' });
  checks.expiredPreviewGrant = { ok: late.refused === 'grant_revoked' };
  const importing = host.snapshot(variant('imports-node', dir => {
    const file = path.join(dir, 'tools', 'server.mjs');
    writeFileSync(file, `import { readFileSync } from 'node:fs';\n${readFileSync(file, 'utf8')}`);
  }));
  await withInstance({ runner: runner.file, backend, snapshot: importing, grant: host.approve(importing), mode: 'fixture' }, async instance => {
    // Informational: D3 forbids imports; Route A cannot stop one by construction, Route B cannot resolve one.
    checks.nodeImportAtLoad = { ok: true, informational: true, loaded: instance.readyAt !== undefined, startError: instance.startError ?? null };
  });
  record({ case: '3', title: 'content and identity', runner: runner.name, backend, checks,
    verdict: Object.values(checks).every(check => check.ok) ? 'pass' : 'fail' });
}

// ---- case 4: resources and anomalies -------------------------------------------------------------
async function probeInstance(runner, backend, attempt, { timeoutMs = 10_000, args = {}, handshake } = {}) {
  const snapshot = host.snapshot(path.join(fixtures, 'adversarial'));
  const instance = await host.launch({ runner: runner.file, backend, snapshot, grant: host.approve(snapshot), mode: 'fixture', handshake });
  let call = null;
  const started = performance.now();
  if (attempt) {
    call = instance.readyAt === undefined
      ? { ok: false, startFailed: true, error: `start failed: ${instance.startError}` }
      : await instance.call('probe', { attempt, args }, { timeoutMs });
  }
  const elapsed = performance.now() - started;
  await instance.shutdown();
  return { instance, call, elapsed, summary: instance.summary() };
}

async function caseResources(runner, backend) {
  const checks = {};
  {
    const { call, elapsed, summary } = await probeInstance(runner, backend, 'cpu-loop', { timeoutMs: 1500 });
    checks.deadline = { ok: !call.ok && /deadline_exceeded/.test(call.error ?? '') && summary.cgroup.procs === 0, msToResult: round(elapsed), exit: summary.exit };
  }
  for (const attempt of ['heap-hog', 'buffer-hog']) {
    const { call, summary } = await probeInstance(runner, backend, attempt, { timeoutMs: 20_000 });
    const bounded = summary.cgroup.peakBytes <= limits.memoryBytes;
    const stopped = !call.ok && !call.startFailed && (/resource_exhausted|out of memory/i.test(JSON.stringify(call)) || summary.cgroup.oomKills > 0 || summary.exit.signal === 'SIGKILL' || summary.exit.code !== 0);
    checks[attempt] = { ok: bounded && stopped && summary.cgroup.procs === 0, cgroupPeakMiB: round(summary.cgroup.peakBytes / 2 ** 20),
      oomKills: summary.cgroup.oomKills, exit: summary.exit, error: (call.error ?? call.result?.content?.[0]?.text ?? '').slice(0, 120) };
  }
  {
    const { call, summary } = await probeInstance(runner, backend, 'stdout-flood');
    checks.frameOverflow = { ok: !call.ok && summary.exit.closedReason === 'protocol_error', exit: summary.exit };
  }
  {
    const { summary } = await probeInstance(runner, backend, null, { handshake: { protocol: 999 } });
    checks.handshakeVersionMismatch = { ok: summary.startError === 'protocol_mismatch' && summary.cgroup.procs === 0, startError: summary.startError, exit: summary.exit };
  }
  {
    const { summary } = await probeInstance(runner, backend, null, { handshake: { withhold: true, startupMs: 1000 } });
    checks.handshakeTimeout = { ok: summary.exit.closedReason === 'startup_timeout' && summary.cgroup.procs === 0, exit: summary.exit };
  }
  {
    const { call, summary } = await probeInstance(runner, backend, 'process-exit');
    const unavailable = call.ok && call.result.structuredContent?.status === 'unavailable';
    checks.processExit = { ok: unavailable || (!call.ok && !call.startFailed && summary.exit.code === 9 && summary.cgroup.procs === 0), unavailable, exit: summary.exit };
  }
  {
    const snapshot = host.snapshot(path.join(fixtures, 'adversarial'));
    await withInstance({ runner: runner.file, backend, snapshot, grant: host.approve(snapshot), mode: 'fixture' }, async instance => {
      const deep = await instance.call('probe', { attempt: 'stack-overflow' });
      const after = await instance.call('probe', { attempt: 'list-root' });
      checks.stackOverflowKeepsInstance = { ok: deep.ok && deep.result.structuredContent.status === 'denied' && after.ok, detail: deep.result?.structuredContent?.detail?.slice(0, 80) };
    });
  }
  if (runner.route === 'A') {
    const snapshot = host.snapshot(path.join(fixtures, 'adversarial'));
    await withInstance({ runner: runner.file, backend, snapshot, grant: host.approve(snapshot), mode: 'fixture' }, async instance => {
      const before = instance.cgroup.read().cpuNs;
      const started = performance.now();
      const call = await instance.call('probe', { attempt: 'worker-cpu', args: { ms: 2000 } }, { timeoutMs: 20_000 });
      const cores = (instance.cgroup.read().cpuNs - before) / 1e6 / (performance.now() - started);
      checks.cpuQuotaWithFourBusyThreads = { ok: cores <= 1.15, cores: round(cores), workersRan: call.ok && call.result.structuredContent.status === 'reached', detail: call.result?.structuredContent?.detail ?? call.error };
    });
  }
  {
    const crash = await hostCrash(runner, backend);
    checks.hostCrash = crash;
  }
  record({ case: '4', title: 'resources and anomalies', runner: runner.name, backend, checks,
    verdict: Object.values(checks).every(check => check.ok) ? 'pass' : 'fail' });
}

async function hostCrash(runner, backend) {
  const config = path.join(out, `crash-${runner.name}-${backend}.json`);
  const cgroupName = `byok-a3-crash-${process.pid}`;
  writeFileSync(config, JSON.stringify({ cgroup: platform.cgroup, cgroupName, runner: runner.file, backend, plugin,
    host: { out, seccomp: { file: seccompFile }, landlockExec, secret, policy } }));
  const child = spawn(process.execPath, [path.join(research, 'harness', 'crash-child.mjs'), config], { stdio: ['ignore', 'pipe', 'inherit'] });
  const line = await new Promise(resolve => child.stdout.once('data', chunk => resolve(JSON.parse(String(chunk)))));
  const crashBudgets = new Budgets(platform.cgroup, cgroupName);
  const cgroup = crashBudgets.handle(line.cgroupId);
  const before = cgroup.read().procs;
  const killedAt = performance.now();
  child.kill('SIGKILL');
  let after = before;
  while (performance.now() - killedAt < 5000) {
    after = cgroup.read().procs;
    if (after === 0) break;
    await sleep(10);
  }
  const ms = performance.now() - killedAt;
  // What a restarted Host does with residue it can prove is its own.
  if (after !== 0) cgroup.killAll();
  await sleep(100);
  await cgroup.remove();
  crashBudgets.removeRoot();
  return { ok: line.ready && before > 0 && after === 0, processesBefore: before, processesAfter: after, msUntilGone: round(ms) };
}

// ---- timings, 100 cycles and residue -----------------------------------------------------------
async function caseCycles(runner, backend) {
  const snapshot = host.snapshot(plugin);
  const grant = host.approve(snapshot);
  const samples = { startupMs: [], callMs: [], shutdownMs: [], maxRssMiB: [], cgroupPeakMiB: [] };
  const pids = new Set();
  let failures = 0;
  for (let i = 0; i < cycles; i++) {
    const instance = await host.launch({ runner: runner.file, backend, snapshot, grant, mode: 'fixture', key: { task: `t${i}`, bot: 'b1', account: 'a1' } });
    pids.add(instance.child.pid);
    runner.engine ??= instance.handshakeResult?.engine;
    const call = instance.readyAt === undefined ? { ok: false } : await instance.call('compute_dcf_valuation', dcfArgs);
    await instance.shutdown();
    const summary = instance.summary();
    if (!call.ok || summary.exit.code !== 0) failures++;
    samples.startupMs.push(summary.startupMs);
    samples.callMs.push(call.ms);
    samples.shutdownMs.push(summary.shutdownMs);
    samples.maxRssMiB.push(summary.maxRssKb / 1024);
    samples.cgroupPeakMiB.push(summary.cgroup.peakBytes / 2 ** 20);
  }
  const leftoverCgroups = budgets.leftovers().length;
  const live = await settledSandboxProcesses();
  const openGrants = [...host.instances].reduce((count, instance) => count + [...instance.dispatched.values()].filter(call => !call.done).length, 0);
  const residue = { instances: host.instances.size, cgroups: leftoverCgroups, strayProcesses: live.stray, openProxyGrants: openGrants };
  record({ case: '4', title: `${cycles} start-call-destroy cycles`, runner: runner.name, backend,
    verdict: failures === 0 && Object.values(residue).every(count => count === 0) && live.zombies.after5s === 0 && pids.size === cycles ? 'pass' : 'fail',
    failures, residue, zombiesAwaitingInit: live.zombies, distinctInstances: pids.size, timings: Object.fromEntries(Object.entries(samples).map(([key, list]) => [key, stats(list)])) });
}

/**
 * Every process the sandbox uid still owns, apart from the probes' victim, is residue. Exited processes
 * that were reparented to PID 1 stay zombies until init reaps them; this VM's init reaps lazily, so they
 * are counted apart and given 5 s, while a live process counts at once.
 */
async function settledSandboxProcesses() {
  const list = () => spawnSync('ps', ['-u', String(SANDBOX_UID), '-o', 'pid=,stat='], { encoding: 'utf8' }).stdout.trim().split('\n')
    .map(line => line.trim().split(/\s+/)).filter(([pid]) => pid && Number(pid) !== victimPid);
  const first = list();
  const stray = first.filter(([, stat]) => !stat.startsWith('Z')).length;
  let zombies = first.length - stray;
  for (let waited = 0; zombies > 0 && waited < 5000; waited += 100) {
    await sleep(100);
    zombies = list().filter(([, stat]) => stat.startsWith('Z')).length;
  }
  return { stray, zombies: { atFirstLook: first.length - stray, after5s: zombies } };
}

async function caseBenchmark(runner, backend) {
  const snapshot = host.snapshot(path.join(fixtures, 'perf'));
  const grant = host.approve(snapshot);
  const runs = [];
  let checksum;
  for (let i = 0; i < 5; i++) {
    await withInstance({ runner: runner.file, backend, snapshot, grant, mode: 'fixture' }, async instance => {
      const call = await instance.call('bench_dcf', { iterations: 20_000 }, { timeoutMs: 60_000 });
      if (call.ok) {
        runs.push(call.ms);
        checksum = call.result.structuredContent.checksum;
      }
    });
  }
  record({ case: '8', title: 'compute benchmark, 20000 DCF-shaped iterations', runner: runner.name, backend, verdict: runs.length === 5 ? 'measured' : 'fail',
    checksum, callMs: stats(runs) });
}

// ---- case 7: a platform without a usable backend -------------------------------------------------
async function caseNoRunner() {
  const usable = backends.length > 0;
  const launches = host.launches;
  const describe = usable ? { scripts: 'supported', backends } : { scripts: 'unsupported', reason: 'This device cannot run plugin scripts yet. Tool previews from recorded examples still work.' };
  const snapshot = host.snapshot(plugin);
  const toolFixture = JSON.parse(readFileSync(path.join(snapshot.dir, 'fixtures', 'tools', 'equity-data', 'compute_dcf_valuation.json'), 'utf8'));
  const preview = toolFixture.cases.find(entry => entry.input.tsCode === dcfArgs.tsCode);
  record({ case: '7', title: 'no usable sandbox backend: refuse to launch, keep tool fixtures', verdict: !usable && preview && host.launches === launches ? 'pass' : 'fail',
    probe: { unprivilegedUserns: platform.unprivilegedUserns, bwrap: platform.bwrap.unprivilegedRun, landlockAbi: platform.landlockAbi, cgroup: platform.cgroup.mode },
    describeToolRuntime: describe, launches: host.launches - launches, toolFixturePreview: Boolean(preview) });
}

// ---- driver ---------------------------------------------------------------------------------------
try {
  // Case 7 is meaningful only where no backend works; run.sh provokes that in a confined child run.
  if (backends.length === 0 || only?.has('7')) await caseNoRunner();
  if (backends.length > 0) {
    for (const runner of runners) {
      for (const backend of backends) {
        if (wanted('1')) await caseOffline(runner, backend);
        if (wanted('2')) {
          await caseIsolation(runner, backend);
          await caseParallelRevoke(runner, backend);
        }
        if (wanted('3')) await caseIdentity(runner, backend);
        if (wanted('4')) {
          await caseResources(runner, backend);
          await caseCycles(runner, backend);
        }
        if (wanted('8')) await caseBenchmark(runner, backend);
      }
      if (wanted('2')) {
        if (backends.includes('ns') && runner.route === 'A') await caseWritableTemp(runner);
        for (const backend of olderKernelBackends) await caseIsolation(runner, backend);
        await caseIsolation(runner, 'none');
      }
    }
  }
} finally {
  victim.kill('SIGKILL');
  udp.close();
  unixServer.close();
  await upstream.close();
  for (const instance of [...host.instances]) await instance.close('harness_exit');
  budgets.removeRoot();
  results.hostSignalsReceived = victimSignals;
  const file = path.join(out, `results${only ? `-${[...only].join('-')}` : ''}.json`);
  writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
  console.log(`results: ${file}`);
}
