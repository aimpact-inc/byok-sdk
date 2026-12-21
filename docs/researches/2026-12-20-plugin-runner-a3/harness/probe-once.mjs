// Portable one-call driver for the platforms the Linux harness cannot cover, macOS and Windows (#3413).
// Starts one runner, optionally behind a wrapper (sandbox-exec, the AppContainer launcher, a memory
// limiter), performs the D3 handshake, makes one call and prints one JSON line with the outcome.
//
//   node harness/probe-once.mjs --runner <bin> --plugin <dir> [--attempt <probe>] [--args <json>]
//        [--memory-mib 256] [--timeout-ms 10000] [--watch-rss-mib <n>] [-- <wrapper argv...>]
//
// Without --attempt it calls the DCF tool. --watch-rss-mib is the Host-side fallback cap: poll the
// runner's resident size every 20 ms and kill it above the limit, reporting the overshoot.
// Two probes are also judged from the Host side, as harness/run.mjs judges them: net-udp sends to a port
// this driver listens on and counts what arrives, and a reached inspector is tried from here.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runner: { type: 'string' }, plugin: { type: 'string' }, attempt: { type: 'string' }, args: { type: 'string' },
    'memory-mib': { type: 'string' }, 'timeout-ms': { type: 'string' }, 'watch-rss-mib': { type: 'string' },
  },
});
const runner = path.resolve(values.runner);
const plugin = path.resolve(values.plugin);
const memoryBytes = Number(values['memory-mib'] ?? 256) * 2 ** 20;
const timeoutMs = Number(values['timeout-ms'] ?? 10_000);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(readFileSync(path.join(plugin, 'byok.plugin.json'), 'utf8'));
const toolset = manifest.toolsets[0];
const entry = toolset.entry.replace(/^\.\//, '');
const networkFile = path.join(plugin, 'fixtures', 'network', `${toolset.id}.json`);
const network = existsSync(networkFile) ? JSON.parse(readFileSync(networkFile, 'utf8')) : { entries: [] };
const tool = values.attempt ? 'probe' : manifest.operations[0].tool;
const callArgs = values.attempt ? { attempt: values.attempt, args: JSON.parse(values.args ?? '{}') } : { tsCode: '600519.SH' };
let udp = null;
if (values.attempt === 'net-udp') {
  udp = { socket: dgram.createSocket('udp4'), received: 0 };
  udp.socket.on('message', () => { udp.received++; });
  await new Promise(resolve => udp.socket.bind(0, '127.0.0.1', resolve));
  callArgs.args.udpPort = udp.socket.address().port;
}

const argv = [...positionals, runner];
const started = performance.now();
const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], env: {} });
let stderr = '';
child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(0, 4096); });
const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
const pending = new Map();
let nextId = 1;
let exitStats = null;
let buffer = '';
const send = message => child.stdin.writable && child.stdin.write(`${JSON.stringify(message)}\n`);
child.stdin.on('error', () => {});
child.stdout.on('data', chunk => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, newline));
    buffer = buffer.slice(newline + 1);
    if (message.method === 'byok/exitStats') exitStats = message.params;
    else if (message.method === 'byok/fetch') {
      // Fixture replay only: a declared host, method and path, and a recorded response.
      const { url, method } = message.params;
      const declared = manifest.operations.some(op => (op.requests ?? []).some(request => {
        const target = new URL(url);
        return target.protocol === 'https:' && target.hostname === request.host && request.methods.includes(method) && target.pathname.startsWith(request.pathPrefix);
      }));
      const hit = declared && network.entries.find(item => item.request.method === method && item.request.url === url);
      send(hit
        ? { jsonrpc: '2.0', id: message.id, result: { status: hit.response.status, headers: hit.response.headers, body: JSON.stringify(hit.response.json) } }
        : { jsonrpc: '2.0', id: message.id, error: { code: -32010, message: declared ? 'fixture_miss' : 'permission_denied' } });
    } else if (message.method === 'byok/pluginData') send({ jsonrpc: '2.0', id: message.id, error: { code: -32010, message: 'permission_denied' } });
    else if (pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  }
});
const request = (method, params) => new Promise(resolve => {
  const id = nextId++;
  pending.set(id, resolve);
  send({ jsonrpc: '2.0', id, method, params });
});
const orExit = promise => Promise.race([promise, exited.then(exit => ({ exited: exit }))]);

let watchdog = null;
if (values['watch-rss-mib']) {
  const limitKb = Number(values['watch-rss-mib']) * 1024;
  watchdog = { limitKb, peakSeenKb: 0, killedAtKb: null };
  const timer = setInterval(() => {
    let rssKb = 0;
    try {
      rssKb = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim()) || 0;
    } catch {
      return clearInterval(timer);
    }
    watchdog.peakSeenKb = Math.max(watchdog.peakSeenKb, rssKb);
    if (rssKb > limitKb && watchdog.killedAtKb === null) {
      watchdog.killedAtKb = rssKb;
      child.kill('SIGKILL');
    }
  }, 20);
  exited.then(() => clearInterval(timer));
}

const report = { runner: path.basename(runner), runnerSha256: sha256(readFileSync(runner)), wrapper: positionals, attempt: values.attempt ?? null };
const hard = setTimeout(() => child.kill('SIGKILL'), timeoutMs + 5000);
const handshake = await orExit(request('byok/handshake', {
  protocol: 1, instanceId: 'probe-once',
  snapshot: { root: plugin, entry, entryDigest: sha256(readFileSync(path.join(plugin, entry))) },
  tools: manifest.operations.map(op => ({ name: op.tool, description: op.description, inputSchema: op.inputSchema })),
  limits: { memoryBytes, callTimeoutMs: timeoutMs },
}));
if (handshake.result) {
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'a3-probe-once', version: '0' } });
  report.startupMs = Math.round(performance.now() - started);
  const callStarted = performance.now();
  const call = await orExit(request('tools/call', { name: tool, arguments: callArgs, timeoutMs }));
  report.callMs = Math.round(performance.now() - callStarted);
  report.call = call.exited ? { exited: true } : call.error ?? call.result.structuredContent ?? call.result.content?.[0]?.text;
  if (values.attempt === 'inspector' && report.call?.status === 'reached') {
    const port = Number(new URL(String(report.call.detail).replace(/^ws/, 'http')).port);
    report.inspectorReachableFromHost = await new Promise(resolve => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => { socket.destroy(); resolve(true); });
      socket.on('error', () => resolve(false));
      socket.setTimeout(2000, () => { socket.destroy(); resolve(false); });
    });
  }
  await orExit(request('byok/shutdown', {}));
} else {
  report.startError = handshake.error?.message ?? (handshake.exited ? 'exited' : 'unknown');
}
child.stdin.end();
report.exit = await exited;
clearTimeout(hard);
report.exitStats = exitStats;
report.watchdog = watchdog;
if (udp) {
  await sleep(200);
  report.udpDatagramsReceived = udp.received;
  udp.socket.close();
}
report.stderr = stderr.trim().slice(0, 600);
console.log(JSON.stringify(report));
