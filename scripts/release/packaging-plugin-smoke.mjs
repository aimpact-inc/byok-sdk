// #1104: the SDK packaging plugin from the installed tarballs. pack-and-smoke.mjs
// copies this file into its clean npm install and runs it there, with the
// repository's esbuild (esbuild is not an SDK dependency). A single-file ESM and
// CJS bundle of a daemon-composing entry build with only the reviewed import.meta
// exemptions, at npm's hoisted paths, and run from an empty directory. Every bin
// of every installed SDK package has a role in the installed distribution manifest.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { resolveSdkReservedHelperBin } from '@byok-sdk/platform';
import { sdkDistributionManifest } from '@byok-sdk/worker';
import { byokSdkPackaging, sdkBundleImportMetaExemptions } from '@byok-sdk/cli/packaging';

// A package manifest change runs this smoke, so a new bin in any package fails here until it has a role.
const installedBins = {};
for (const dir of readdirSync(path.resolve('node_modules/@byok-sdk'))) {
  const manifest = JSON.parse(readFileSync(path.resolve('node_modules/@byok-sdk', dir, 'package.json'), 'utf8'));
  for (const name of Object.keys(manifest.bin ?? {})) installedBins[name] = manifest.name;
}
assert.deepEqual(Object.fromEntries(Object.entries(sdkDistributionManifest.bins).map(([name, bin]) => [name, bin.package]).sort()),
  Object.fromEntries(Object.entries(installedBins).sort()), 'every published bin has a role in sdkDistributionManifest.bins');
console.log(`[release-pack] all ${Object.keys(installedBins).length} installed SDK bins are classified`);

async function smokeMemoryMcp(command, args, context) {
  const child = spawn(command, [...args, context], { stdio: ['pipe', 'pipe', 'inherit'], timeout: 10_000 });
  const closed = once(child, 'close');
  // Observe a spawn failure even if stdout ends before the first request returns.
  void closed.catch(() => {});
  const reader = createInterface({ input: child.stdout });
  const lines = reader[Symbol.asyncIterator]();
  async function request(id, method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const reply = await lines.next();
    assert.equal(reply.done, false, method);
    assert.ok(!reply.value.includes(context) && !reply.value.includes('synthetic-token'), method);
    let frame;
    try {
      frame = JSON.parse(reply.value);
    } catch (cause) {
      throw new Error(`byok-agent-memory-mcp returned an invalid JSON-RPC frame for ${method}`, { cause });
    }
    assert.equal(frame.id, id);
    return frame;
  }
  try {
    const { result: initialized } = await request(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'packaging-smoke', version: '1' } });
    assert.equal(initialized.serverInfo.name, 'byok-agent-memory-mcp');
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    assert.deepEqual((await request(2, 'tools/list')).result.tools.map(tool => tool.name), ['memory_recall']);
    const recall = await request(3, 'tools/call', { name: 'memory_recall', arguments: { path: 'notes.md' } });
    assert.match(recall.error.message, /daemon is not running/);
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.equal((await lines.next()).done, true, 'EOF must end protocol output');
  } finally {
    reader.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

const esbuildArg = process.argv.indexOf('--esbuild');
if (esbuildArg < 0) throw new Error('usage: packaging-plugin-smoke.mjs --esbuild <esbuild main>');
const { build } = await import(pathToFileURL(process.argv[esbuildArg + 1]).href);
const MARKER = 'BYOK_PACKAGING_PLUGIN ';
const entry = path.resolve('packaging-plugin-entry.mjs');
writeFileSync(entry, [
  "import { runSdkReservedHelperCommand } from '@byok-sdk/cli';",
  "import { openDevice } from '@byok-sdk/device';",
  "import { bundledSdkHelperHost, InMemoryKeyStore } from '@byok-sdk/platform';",
  "import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';",
  "import { openEmbeddedHost } from '@byok-sdk/host/node';",
  '// No top-level await: the CommonJS bundle rejects it.',
  'void runSdkReservedHelperCommand().then(async handled => {',
  '  if (handled) return;',
  "  const root = process.argv[2];",
  "  const storeDir = root + '/store';",
  "  const device = await openDevice({",
  "    rootPath: storeDir,",
  "    settings: { productId: 'packaging-plugin', deviceName: 'Packaging', serverUrl: 'http://127.0.0.1:0' },",
  "    runtimes: [],",
  "    providerSecrets: new InMemoryKeyStore(),",
  "    credentials: new InMemoryDeviceCredentialBackend(),",
  "    engine: { localAgentRelease: { version: '0.0.0-packaging' }, productName: 'Packaging', productId: 'packaging-plugin',",
  "      serverUrl: 'http://127.0.0.1:0', storeDir, storage: { scratchRoot: root }, sdkHelperHost: bundledSdkHelperHost() },",
  "  });",
  "  const paired = device.status().paired;",
  "  await device.close();",
  `  console.log(${JSON.stringify(MARKER)} + JSON.stringify({ server: typeof openEmbeddedHost, paired, helperHost: bundledSdkHelperHost().entry !== undefined }));`,
  '});',
].join('\n'));
const work = realpathSync(mkdtempSync(path.join(tmpdir(), 'byok-packed-plugin-')));
try {
  const context = path.join(work, 'private helper context.json');
  writeFileSync(context, JSON.stringify({ storeDir: work, productId: 'packaging-smoke', contextToken: 'synthetic-token',
    mode: 'read', toolList: 'granted' }), { mode: 0o600 });
  const installed = resolveSdkReservedHelperBin('agent-memory-mcp');
  await smokeMemoryMcp(installed.command, installed.args, context);
  if (process.platform !== 'win32') await smokeMemoryMcp(path.resolve('node_modules/.bin/byok-agent-memory-mcp'), [], context);
  console.log('[release-pack] installed byok-agent-memory-mcp handshakes, rejects calls without a daemon, and exits at EOF');
  for (const format of ['esm', 'cjs']) {
    const outfile = path.join(work, format === 'esm' ? 'host.mjs' : 'host.cjs');
    const result = await build({ entryPoints: [entry], bundle: true, platform: 'node', format, target: 'node24', outfile,
      logLevel: 'silent', plugins: [byokSdkPackaging({ format })] });
    const sites = new Set(result.warnings.map(warning => {
      const file = warning.location?.file.replaceAll('\\', '/') ?? '';
      const site = sdkBundleImportMetaExemptions.find(entry => file.endsWith(`node_modules/${entry.package}/${entry.file}`));
      assert.ok(warning.id === 'empty-import-meta' && site, `${format}: unexpected warning ${warning.id} ${file}`);
      return `${site.package}/${site.file}`;
    }));
    if (format === 'esm') assert.deepEqual([...sites], []);
    // Runtime Unix sockets live under the scratch root, so it stays short.
    const scratch = realpathSync(mkdtempSync(path.join(process.platform === 'win32' ? tmpdir() : '/tmp', 'byok-pp-')));
    const run = spawnSync(process.execPath, [outfile, scratch], { cwd: work, encoding: 'utf8', env: { ...process.env, NODE_PATH: '' } });
    assert.equal(run.status, 0, `${format}: ${run.stdout}${run.stderr}`);
    const line = run.stdout.split('\n').find(row => row.startsWith(MARKER));
    assert.deepEqual(JSON.parse(line.slice(MARKER.length)), { server: 'function', paired: false, helperHost: true }, format);
    rmSync(scratch, { recursive: true, force: true });
    const hosted = resolveSdkReservedHelperBin('agent-memory-mcp', { mode: 'self-executable', executable: process.execPath, entry: outfile });
    await smokeMemoryMcp(hosted.command, hosted.args, context);
    console.log(`[release-pack] installed byokSdkPackaging ${format} bundle builds and runs (${sites.size} reviewed import.meta exemptions)`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
