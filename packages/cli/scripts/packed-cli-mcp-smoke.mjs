import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createTestKeychain } from '../../../scripts/testing/macos-keychain.mjs';
const installRoot = path.resolve(process.argv[process.argv.indexOf('--install-root') + 1]);
const load = (pkg, entry = 'index.js') => import(pathToFileURL(path.join(installRoot, 'node_modules', '@byok-sdk', pkg, 'dist', entry)).href);
const { openEmbeddedHost } = await load('host', 'node.js');
const { openDevice } = await load('device');
const { clearDeviceEnrollment } = await load('device', 'internal.js');
const { InMemoryKeyStore } = await load('platform');
const { buildRuntimes, resolvePiByokLauncher } = await load('worker', 'internal.js');
const codexAdapter = await load('worker', 'adapters/codex/codex-adapter.js');
const root = realpathSync(mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-pm-')));
const fakeCodex = path.join(root, process.platform === 'win32' ? 'codex-probe.exe' : 'codex-probe');
const fixture = fileURLToPath(new URL('./fixtures/packed-cli-mcp-codex.mjs', import.meta.url));
const built = spawnSync('bun', ['build', '--compile', fixture, '--outfile', fakeCodex], { encoding: 'utf8' });
assert.equal(built.status, 0, built.stderr);
// Each entry is its own product, so each has a Host of its own behind the one address.
let host;
const server = createServer(async (req, res) => {
  try {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const response = await host.fetch(new Request(`http://127.0.0.1${req.url}`, { method: req.method,
      headers: req.headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const serverUrl = `http://127.0.0.1:${server.address().port}`;
const cli = path.join(installRoot, 'node_modules', '@byok-sdk', 'cli', 'dist', 'bin', 'byok-agent.js');
const wait = async (predicate, label) => {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) { const value = await predicate(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 25)); }
  throw new Error(`timed out: ${label}`);
};
const runCli = (args, env) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  child.once('error', reject); child.once('close', code => code === 0 ? resolve(output) : reject(new Error(output)));
});
const resultSelection = { mode: 'result-document', contract: 'packed.cli-result.v1', schema: {
  type: 'object', additionalProperties: false, required: ['verdict', 'source'],
  properties: { verdict: { const: 'pass' }, source: { const: 'packed-cli' } },
} };
const policy = { policyRevision: 'packed-result-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 16, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 16384 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' } };
const previous = { bin: process.env.BYOK_CODEX_BIN };
process.env.BYOK_CODEX_BIN = fakeCodex;
try {
  for (const entry of ['root', 'adapters', 'cli']) {
    const keychain = process.platform === 'darwin' ? await createTestKeychain() : undefined;
    const storeDir = path.join(root, entry);
    const audit = path.join(root, `${entry}-mcp.jsonl`);
    const config = { productId: `packed-${entry}-${randomUUID()}`, productName: 'Packed MCP', deviceName: 'ci-smoke', serverUrl, storeDir,
      ...(keychain === undefined ? {} : { deviceCredentials: { macosKeychainPath: keychain.path } }),
      agentHome: { hostStorageRoot: path.join(storeDir, 'homes') }, agentEgress: { policy },
      runtimeAllowlist: ['codex'], serviceEnrollment: { enabled: true },
      mcpToolsets: { probe: { mcpServers: { echo: { command: process.execPath,
        args: [fileURLToPath(new URL('../../device/src/__tests__/fixtures/toolset-echo-mcp.mjs', import.meta.url)), audit], approveTools: ['echo'] } } } } };
    host = await openEmbeddedHost({ productId: config.productId, path: path.join(root, `${entry}-host.sqlite`), keepMs: 7n * 86_400_000n });
    const pairing = await host.createPairingCode();
    let daemon, processChild, output = '';
    const env = { ...process.env };
    try {
      if (entry === 'cli') {
        const configFile = path.join(root, 'cli.json'); writeFileSync(configFile, JSON.stringify(config));
        processChild = spawn(process.execPath, [cli, 'start', '--config', configFile], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        processChild.stdout.on('data', chunk => { output += chunk; }); processChild.stderr.on('data', chunk => { output += chunk; });
        await wait(() => { if (processChild.exitCode !== null) throw new Error(output); return output.includes('"kind":"daemon-started"'); }, 'packed CLI start');
        await runCli(['pair', pairing.code, '--server', serverUrl, '--config', configFile], env);
      } else {
        const runtimeConfig = { ...config, localAgentRelease: { version: '0.0.0-test' } };
        const runtimes = entry === 'root'
          ? buildRuntimes(runtimeConfig, resolvePiByokLauncher(runtimeConfig))
          : [new codexAdapter.CodexAdapter()];
        daemon = await openDevice({
          rootPath: storeDir,
          settings: { serverUrl: config.serverUrl, productId: config.productId, deviceName: config.deviceName },
          runtimes: runtimes.map((runtime) => ({ runtime })),
          providerSecrets: new InMemoryKeyStore(),
          engine: runtimeConfig,
        });
        await daemon.pair(pairing.code); await daemon.start();
      }
      const device = await wait(async () => (await host.app.listDevices(host.tenant)).find(device => device.capabilities?.includes('toolset-selection')), `${entry} discovery`);
      const run = `packed-${entry}-result`;
      await host.runs.submit(host.tenant, { run, installation: device.deviceId, offer: {
        instruction: 'call echo', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, session: { mode: 'fresh' }, requiredToolsets: ['probe'],
        agentRef: { agentId: `packed-${entry}-agent`, profileRevision: '1' }, egressPolicy: policy,
        terminalProjection: entry === 'cli' ? resultSelection : { mode: 'none' },
      }, home: { access: 'writer' }, wait: 86_400_000n, retry: { delays: [], failures: false } }, BigInt(Date.now()));
      const terminal = await wait(() => host.runs.terminal(host.tenant, `${run}.1`), `${entry} actual MCP completion`);
      assert.equal(terminal.envelope.type, 'task.complete', `${entry}: ${JSON.stringify(terminal)}\n${output}`);
      const calls = readFileSync(audit, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'tools/call');
      assert.equal(calls.length, 1, `${entry}: expected exactly one real tools/call`);
      assert.equal(calls[0].name, 'echo');
      assert.deepEqual(calls[0].arguments, { text: 'CLI_MCP_OK' });
      if (entry === 'cli') assert.deepEqual(terminal.envelope.payload.document, { verdict: 'pass', source: 'packed-cli' });
      console.log(`[packed-cli-mcp] ${entry}: actual MCP tools/call passed${entry === 'cli' ? ' with submit_result document' : ''}`);
    } finally {
      try {
        if (daemon) {
          await daemon.unpair();
          await daemon.close();
        }
        if (processChild && processChild.exitCode === null) {
          const exited = new Promise(resolve => processChild.once('close', resolve));
          processChild.kill(); await exited;
        }
        if (!daemon) {
          await clearDeviceEnrollment({
            productId: config.productId,
            storeDir,
            ...(config.deviceCredentials === undefined ? {} : { deviceCredentials: config.deviceCredentials }),
          });
        }
      } finally {
        await keychain?.dispose();
        await host.close();
      }
    }
  }
} finally {
  if (previous.bin === undefined) delete process.env.BYOK_CODEX_BIN; else process.env.BYOK_CODEX_BIN = previous.bin;
  await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  rmSync(root, { recursive: true, force: true });
}
