import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (cause) {
    throw new Error(`Unable to read adapter entry metadata from ${file}`, { cause });
  }
}

const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const manifest = readJson(new URL('../package.json', import.meta.url));
if (process.argv.includes('--build-todo')) {
  const dist = path.join(packageRoot, 'dist');
  const before = new Map(readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return [file, createHash('sha256').update(readFileSync(file)).digest('hex')];
    }));
  assert.ok(before.size > 0, 'main tsup must run before the private todo build');
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync('bun', ['run', 'tsup', '--config', 'tsup.todo.config.ts'], {
    cwd: packageRoot, stdio: 'inherit',
  });
  assert.equal(result.status, 0, 'private todo build failed');
  const meta = readJson(path.join(dist, 'bin/metafile-esm.json'));
  const inputs = Object.keys(meta.inputs).map(file => path.relative(packageRoot, path.resolve(packageRoot, file)).split(path.sep).join('/'));
  assert.deepEqual(inputs.filter(file => /vendor\/(pi-tui|get-east-asian-width)\//.test(file)).sort(), [
    'vendor/pi-tui/0.85.1/components/text.js', 'vendor/pi-tui/0.85.1/utils.js',
    ...['index.js', 'lookup.js', 'lookup-data.js', 'utilities.js'].map(file => `vendor/get-east-asian-width/1.6.0/${file}`),
  ].sort());
  assert.equal(inputs.some(file => /node_modules\/(?:@earendil-works\/pi-tui|get-east-asian-width)\//.test(file)), false,
    'private UI subtree must not resolve an npm copy');
  for (const [file, digest] of before) {
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'), digest,
      `private todo build overwrote main dist: ${path.relative(dist, file)}`);
  }
  console.log(`private todo build preserved all ${before.size} main dist file digests`);
  process.exit(0);
}
const adaptersExport = manifest.exports?.['./adapters'];

assert.deepEqual(adaptersExport, {
  types: './dist/adapters/index.d.ts',
  import: './dist/adapters/index.js',
});
// The pin projection is internal to the client manifest, so it is checked
// first, before anything reads the install: drift here is refused before
// module loading and with no install present.
assert.equal(manifest.byok?.piRuntimePin, manifest.dependencies?.['@earendil-works/pi-coding-agent'],
  'client byok.piRuntimePin must exactly project dependency alias');
// Exact official semver pin. The installed manifest must be the official
// package at exactly that version; integrity and provenance are the release
// identity gate's (`scripts/release/pi-runtime-identity.mjs`), not this
// entry check's. Fail closed when the install is missing or differs.
const EXACT_SEMVER = /^\d+\.\d+\.\d+$/u;
const nativeManifest = readJson(new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url));
assert.equal(nativeManifest.name, '@earendil-works/pi-coding-agent',
  'installed @earendil-works/pi-coding-agent must be the official package, not an alias');
assert.match(manifest.dependencies?.['@earendil-works/pi-coding-agent'] ?? '', EXACT_SEMVER,
  'client @earendil-works/pi-coding-agent pin must be an exact semver');
assert.equal(manifest.dependencies?.['@earendil-works/pi-coding-agent'], nativeManifest.version);
assert.equal(manifest.optionalDependencies?.['@earendil-works/pi-coding-agent'], undefined);
assert.equal(manifest.dependencies?.['pi-web-access'], '0.47.0');
assert.equal(manifest.dependencies?.['pi-subagents'], '0.88.1');
assert.equal(manifest.devDependencies?.['pi-subagents'], undefined);
// The MCP client this package's own core is built on. `pi-mcp-adapter` is
// retired: the SDK owns its MCP connection, observation and tool projection
// (`src/mcp/`), so there is no second MCP authority in the graph to pin.
assert.equal(manifest.dependencies?.['@modelcontextprotocol/client'], '2.4.0');
// The ACP wire library behind the private `#byok-acp-runtime` entry (vendored OAR shared/acp).
assert.equal(manifest.dependencies?.['@agentclientprotocol/sdk'], '1.9.0');
assert.equal(manifest.dependencies?.['pi-mcp-adapter'], undefined);
assert.equal(manifest.dependencies?.['@juicesharp/rpiv-todo'], undefined);
// Bundled TS-only inputs for `dist/bin/pi-todo-runtime.js` stay dev-only so
// `rpiv-i18n`'s unpinned `@earendil-works/pi-tui: "*"` peer never enters a
// consumer's runtime install graph.
assert.equal(manifest.dependencies?.['@juicesharp/rpiv-i18n'], undefined);
assert.equal(manifest.dependencies?.['@juicesharp/rpiv-config'], undefined);
assert.equal(manifest.devDependencies?.['@juicesharp/rpiv-i18n'], '2.15.0');
assert.equal(manifest.devDependencies?.['@juicesharp/rpiv-config'], '2.15.0');
assert.equal(manifest.dependencies?.['@earendil-works/pi-tui'], undefined);
assert.equal(manifest.devDependencies?.['@earendil-works/pi-tui'], undefined);
// Upstream publishes its packages in lockstep, so every direct Pi dependency
// is pinned exactly at the coding-agent version and installed at that version.
// `pi-tui` ships prebuilt `.node` addons, so it cannot be a direct dependency
// (release-graph purity gate). It and the other indirect Pi packages reach an
// install through the coding agent's caret ranges; the release gate
// (`scripts/release/pi-runtime-identity.mjs`) reads their version, not gates it.
for (const name of ['@earendil-works/pi-ai', '@earendil-works/pi-agent-core', '@earendil-works/pi-durable', '@earendil-works/chord']) {
  assert.equal(manifest.dependencies?.[name], nativeManifest.version,
    `client ${name} pin must equal the exact @earendil-works/pi-coding-agent version`);
  const installed = readJson(new URL(`../node_modules/${name}/package.json`, import.meta.url));
  assert.equal(installed.name, name);
  assert.equal(installed.version, nativeManifest.version, `installed ${name} must be ${nativeManifest.version}`);
}
assert.equal(existsSync(new URL('../dist/adapters/pi/mcp-extension.js', import.meta.url)), true);

for (const relativePath of [adaptersExport.import, adaptersExport.types]) {
  assert.equal(existsSync(new URL(`..${relativePath.slice(1)}`, import.meta.url)), true, `${relativePath} is missing`);
}

const perRuntimeAdapterEntries = [
  ['./adapters/claude', './dist/adapters/claude/claude-adapter.js', './dist/adapters/claude/claude-adapter.d.ts', 'ClaudeAdapter'],
  ['./adapters/codex', './dist/adapters/codex/codex-adapter.js', './dist/adapters/codex/codex-adapter.d.ts', 'CodexAdapter'],
  ['./adapters/pi', './dist/adapters/pi/pi-adapter.js', './dist/adapters/pi/pi-adapter.d.ts', 'PiAdapter'],
  ['./adapters/agy', './dist/adapters/antigravity/agy-adapter.js', './dist/adapters/antigravity/agy-adapter.d.ts', 'AgyAdapter'],
  ['./adapters/opencode', './dist/adapters/opencode/opencode-adapter.js', './dist/adapters/opencode/opencode-adapter.d.ts', 'OpenCodeAdapter'],
  ['./adapters/dsh', './dist/adapters/dsh/dsh-adapter.js', './dist/adapters/dsh/dsh-adapter.d.ts', 'DshAdapter'],
  ['./adapters/grok', './dist/adapters/grok/grok-adapter.js', './dist/adapters/grok/grok-adapter.d.ts', 'GrokAdapter'],
  ['./adapters/cursor', './dist/adapters/cursor/cursor-adapter.js', './dist/adapters/cursor/cursor-adapter.d.ts', 'CursorAdapter'],
];

for (const [subpath, importTarget, typesTarget, className] of perRuntimeAdapterEntries) {
  assert.deepEqual(manifest.exports?.[subpath], { types: typesTarget, import: importTarget }, `${subpath} export mismatch`);
  for (const relativePath of [importTarget, typesTarget]) {
    assert.equal(existsSync(new URL(`..${relativePath.slice(1)}`, import.meta.url)), true, `${relativePath} is missing`);
  }
  const mod = await import(new URL(`..${importTarget.slice(1)}`, import.meta.url));
  assert.equal(typeof mod[className], 'function', `${subpath} must export ${className}`);
}

const bundledEntry = readFileSync(new URL('../dist/adapters/index.js', import.meta.url), 'utf8');
assert.doesNotMatch(bundledEntry, /(?:from|import\()\s*["']ws["']/);
assert.doesNotMatch(bundledEntry, /ws-transport|createDaemon/);
assert.doesNotMatch(bundledEntry, /@cursor\/sdk/);
assert.doesNotMatch(JSON.stringify(manifest), /@cursor\/sdk/);

const adapters = await import(new URL('../dist/adapters/index.js', import.meta.url));
const root = await import(new URL('../dist/index.js', import.meta.url));
assert.deepEqual(
  Object.keys(adapters).sort(),
  ['AgyAdapter', 'ClaudeAdapter', 'CodexAdapter', 'CursorAdapter', 'DshAdapter', 'GrokAdapter', 'NativeInteractionController', 'NativeInteractionError', 'OpenCodeAdapter', 'PI_PACKAGE_NAME', 'PiAdapter', 'RuntimeDisposalFailure', 'RuntimeEnvironmentUnavailableError', 'RuntimeExecutionFailure', 'RuntimeStartupDisposalFailure', 'ScratchRootPathError', 'Win32JobObjectFailure', 'assignOwnedProcessToJob', 'buildRuntimeEnvironment', 'createExecutionScratch', 'createRuntimeAdapters', 'delegateAdmissionDetection', 'isWireRuntimeId', 'observeRuntimeDetection', 'projectRuntimeObservation', 'taskRuntimeTarget', 'validateRuntimeDetectResult'],
);
assert.equal(new adapters.CursorAdapter().descriptor.id, 'cursor');
assert.equal(new root.CursorAdapter().descriptor.id, 'cursor');
// The public testing entry is transport-free too: a Host test must not load the daemon.
const bundledTesting = readFileSync(new URL('../dist/testing/index.js', import.meta.url), 'utf8');
assert.doesNotMatch(bundledTesting, /(?:from|import\()\s*["']ws["']/);
assert.doesNotMatch(bundledTesting, /ws-transport|createDaemon/);
const testing = await import(new URL('../dist/testing/index.js', import.meta.url));
assert.deepEqual(Object.keys(testing).sort(), [
  'InMemoryDeviceCredentialBackend', 'fakeRuntimeAdapter', 'setLoginShellSnapshotSource', 'setWindowsLogonRegistrySource', 'stubRuntimeDescriptor',
]);
assert.deepEqual(testing.fakeRuntimeAdapter('claude').descriptor, new adapters.ClaudeAdapter().descriptor);
const crossEntryFailure = new adapters.RuntimeExecutionFailure({
  phase: 'start',
  retry: 'retryable',
  reason: 'adapter-entry-smoke',
});
assert.equal(crossEntryFailure.retry, 'retryable');
assert.equal(root.isRuntimeExecutionFailure(crossEntryFailure), true);
const crossEntryDisposalFailure = new adapters.RuntimeDisposalFailure({
  stage: 'quiescence',
  reason: 'adapter-entry-disposal-smoke',
});
assert.equal(root.isRuntimeDisposalFailure(crossEntryDisposalFailure), true);
assert.equal(root.isRuntimeStartupDisposalFailure(new adapters.RuntimeStartupDisposalFailure(async () => {})), true);
assert.equal(new adapters.PiAdapter().descriptor.id, 'pi');
assert.equal(new adapters.ClaudeAdapter().descriptor.id, 'claude');
assert.equal(new adapters.CodexAdapter().descriptor.id, 'codex');
assert.equal(new adapters.GrokAdapter().descriptor.id, 'grok');
const resolveKey = async () => { throw new Error('entry check must not resolve credentials'); };
assert.equal(new adapters.AgyAdapter({ home: '/tmp/byok-agy-entry-check', resolveKey }).descriptor.id, 'agy');
assert.equal(new adapters.DshAdapter({ home: '/tmp/byok-dsh-entry-check', model: { provider: 'deepseek', model: 'deepseek-v4-flash' }, resolveKey }).descriptor.id, 'dsh');
// The ACP stack and its protocol SDK are a private lazy entry, never part of this one.
assert.doesNotMatch(bundledEntry, /@agentclientprotocol\/sdk/);

// Inspect the emitted graph as well as the import spelling. No client entry
// may bundle vendored native reader sources or reference the retired bridge.
const readerSource = /\/vendor\/oar\/runtimes\/[^/]+\/(?:list-models|account-usage|account-request|model-menus|auth-status)\.ts$/;
assert.equal(manifest.imports?.['#byok-oar-readers'], undefined, '#byok-oar-readers must be removed from client imports');
assert.equal(existsSync(new URL('../dist/runtime/oar-readers.js', import.meta.url)), false, 'dist/runtime/oar-readers.js must not be emitted');
assert.equal(existsSync(new URL('../dist/runtime/codex-session-runtime.js', import.meta.url)), false, 'dist/runtime/codex-session-runtime.js must not be emitted');
for (const target of ['index.js', 'adapters/index.js', 'bin/byok-agent.js', 'adapters/codex/codex-adapter.js', 'adapters/claude/claude-adapter.js', 'adapters/dsh/dsh-adapter.js']) {
  const url = new URL(`../dist/${target}`, import.meta.url);
  assert.doesNotMatch(readFileSync(url, 'utf8'), /#byok-oar-readers/, `${target} must not reference #byok-oar-readers`);
  const { sources } = readJson(`${fileURLToPath(url)}.map`);
  assert.deepEqual(sources.filter(source => readerSource.test(source.replaceAll('\\', '/'))), [], `${target} bundles native reader sources`);
}

// One runtime-detection module serves every entry (#2505). Its private
// WeakMaps carry the detections an adapter verified and the admission
// delegations a Host declared through the adapters entry to a root-entry
// daemon, so only the private entry may carry the source.
const distRoot = fileURLToPath(new URL('../dist/', import.meta.url));
// Every entry of a runtime that does not run on the fork is independent of it, including the shared process, terminal and redaction helpers.
for (const name of [
  'adapters/codex/codex-adapter', 'adapters/codex/npm-driver',
  'adapters/opencode/opencode-adapter', 'adapters/opencode/npm-driver', 'adapters/opencode/relay-entry', 'adapters/npm-reader-worker',
  'adapters/claude/claude-adapter', 'adapters/claude/npm-driver',
  'adapters/npm-acp/driver', 'adapters/npm-acp/relay-entry', 'adapters/npm-child-roles', 'adapters/grok/grok-adapter', 'adapters/antigravity/agy-adapter',
  'adapters/dsh/dsh-adapter', 'adapters/dsh/npm-driver',
  'adapters/pi/pi-adapter', 'bin/pi-runtime-host', 'runtime/acp-terminal',
]) {
  const file = path.join(distRoot, name + '.js');
  const { sources } = readJson(file + '.map');
  assert.ok(sources.length > 0);
  assert.deepEqual(sources.filter(source => source.replaceAll('\\', '/').includes('vendor/oar/')), [], file);
}
// The fork's remaining lazy ACP entry no longer carries the Grok and Antigravity runtimes.
for (const entry of ['runtime/acp-session-runtime']) {
  const { sources } = readJson(path.join(distRoot, entry + '.js.map'));
  const forbidden = /vendor\/oar\/runtimes\/(?:grok|antigravity)\//;
  assert.deepEqual(sources.filter(source => forbidden.test(source.replaceAll('\\', '/'))), [], entry);
}
const runtimeDetectionCopies = readdirSync(distRoot, { recursive: true })
  .map(file => String(file).split(path.sep).join('/'))
  .filter(file => file.endsWith('.js.map')
    && readJson(path.join(distRoot, file)).sources.some(source => source.endsWith('src/runtime-detection.ts')))
  .sort();
assert.deepEqual(runtimeDetectionCopies, ['runtime-detection.js.map'], 'runtime detection must be bundled once, into its private entry');
for (const target of ['index.js', 'adapters/index.js', 'testing/index.js', 'bin/byok-agent.js']) {
  assert.match(readFileSync(path.join(distRoot, target), 'utf8'), /from\s*["']#byok-runtime-detection["']/,
    `${target} must load the shared runtime detection`);
}

// The SDK root must not evaluate the prepared-input compile graph just because
// it was imported. The compile calls the official public entry
// `@earendil-works/pi-ai/api/openai-completions`, which statically loads the
// `openai` client; the daemon is reachable from the root entry, so a static
// edge there would make every consumer of `@byok-sdk/client` load a provider
// layer it may never prepare input with. (The pi-ai root and the coding-agent
// root load only `openai-completions.lazy.js`, never the module itself.) The
// check is a real module graph, in a child process, not a source grep.
const loadProbe = `
import { registerHooks } from 'node:module';
const loaded = [];
registerHooks({
  load(url, context, next) {
    loaded.push(url);
    return next(url, context);
  },
});
const native = () => loaded.filter((url) => url.includes('/@earendil-works/pi-ai/dist/api/openai-completions.js'));
await import(${JSON.stringify(new URL('../dist/index.js', import.meta.url).href)});
if (native().length > 0) {
  console.error('the SDK root eagerly loaded the prepared-input compile graph: ' + native().join(', '));
  process.exit(1);
}
await import(${JSON.stringify(new URL('../dist/adapters/index.js', import.meta.url).href)});
// And the lazy compile still resolves: absent-because-broken would pass the test above.
await import('@earendil-works/pi-ai/api/openai-completions');
if (native().length === 0) {
  console.error('the official compile entry did not load on demand');
  process.exit(1);
}
`;
const { spawnSync } = await import('node:child_process');
// Probe the real entry resolution in a process with no permission to spawn
// the shell or registry command, even if a bundle bypasses the test seam.
const runtimeEnvironmentProbe = `
import assert from 'node:assert/strict';
import * as root from '@byok-sdk/client';
import * as adapters from '@byok-sdk/client/adapters';
import { setLoginShellSnapshotSource, setWindowsLogonRegistrySource } from '@byok-sdk/client/testing';
let shellReads = 0;
let registryReads = 0;
setLoginShellSnapshotSource(async () => {
  shellReads += 1;
  return { status: { source: 'login-shell', shell: 'fake', durationMs: 0 }, env: { PATH: '/fixture/bin' } };
});
setWindowsLogonRegistrySource(async () => {
  registryReads += 1;
  return { source: 'registry', machine: new Map([['PATH', { expand: false, value: 'C:/fixture/bin' }]]), user: new Map() };
});
for (const [platform, expectedPath] of [['linux', '/fixture/bin'], ['win32', 'C:/fixture/bin']]) {
  Object.defineProperty(process, 'platform', { value: platform });
  const results = await Promise.all([root.buildRuntimeEnvironment({}), adapters.buildRuntimeEnvironment({})]);
  assert.deepEqual(results.map(({ env }) => env.PATH), [expectedPath, expectedPath]);
}
assert.deepEqual({
  sameErrorClass: root.RuntimeEnvironmentUnavailableError === adapters.RuntimeEnvironmentUnavailableError,
  shellReads,
  registryReads,
}, { sameErrorClass: true, shellReads: 1, registryReads: 1 });
`;
const runtimeEnvironment = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--input-type=module', '-e', runtimeEnvironmentProbe], {
  cwd: packageRoot, encoding: 'utf8',
});
assert.equal(runtimeEnvironment.status, 0, `runtime environment probe failed: ${runtimeEnvironment.stderr || runtimeEnvironment.stdout}`);

const probe = spawnSync(process.execPath, ['--input-type=module', '-e', loadProbe], {
  cwd: packageRoot,
  encoding: 'utf8',
});
assert.equal(probe.status, 0, `native lazy-load probe failed: ${probe.stderr || probe.stdout}`);

console.log(JSON.stringify({
  adapterEntryBytes: Buffer.byteLength(bundledEntry),
  packageRoot,
  status: 'passed',
}));
