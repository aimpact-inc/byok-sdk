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
const rootExport = manifest.exports?.['.'];

assert.deepEqual(rootExport, {
  types: './dist/index.d.ts',
  import: './dist/index.js',
});
// The pin projection is internal to the worker manifest, so it is checked
// first, before anything reads the install: drift here is refused before
// module loading and with no install present.
assert.equal(manifest.byok?.piRuntimePin, manifest.dependencies?.['@earendil-works/pi-coding-agent'],
  'worker byok.piRuntimePin must exactly project dependency alias');
// Exact official semver pin. The installed manifest must be the official
// package at exactly that version; integrity and provenance are the release
// identity gate's (`scripts/release/pi-runtime-identity.mjs`), not this
// entry check's. Fail closed when the install is missing or differs.
const EXACT_SEMVER = /^\d+\.\d+\.\d+$/u;
const nativeManifest = readJson(new URL('../node_modules/@earendil-works/pi-coding-agent/package.json', import.meta.url));
assert.equal(nativeManifest.name, '@earendil-works/pi-coding-agent',
  'installed @earendil-works/pi-coding-agent must be the official package, not an alias');
assert.match(manifest.dependencies?.['@earendil-works/pi-coding-agent'] ?? '', EXACT_SEMVER,
  'worker @earendil-works/pi-coding-agent pin must be an exact semver');
assert.equal(manifest.dependencies?.['@earendil-works/pi-coding-agent'], nativeManifest.version);
assert.equal(manifest.optionalDependencies?.['@earendil-works/pi-coding-agent'], undefined);
assert.equal(manifest.dependencies?.['pi-web-access'], '0.47.0');
assert.equal(manifest.dependencies?.['pi-subagents'], '0.88.1');
assert.equal(manifest.devDependencies?.['pi-subagents'], undefined);
// The ACP wire library behind worker-hosted ACP terminals (`runtime/acp-terminal.ts`) and OpenCode relay.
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
    `worker ${name} pin must equal the exact @earendil-works/pi-coding-agent version`);
  const installed = readJson(new URL(`../node_modules/${name}/package.json`, import.meta.url));
  assert.equal(installed.name, name);
  assert.equal(installed.version, nativeManifest.version, `installed ${name} must be ${nativeManifest.version}`);
}
assert.equal(existsSync(new URL('../dist/adapters/pi/mcp-extension.js', import.meta.url)), true);

for (const relativePath of [rootExport.import, rootExport.types]) {
  assert.equal(existsSync(new URL(`..${relativePath.slice(1)}`, import.meta.url)), true, `${relativePath} is missing`);
}

const perRuntimeAdapterEntries = [
  ['./claude', './dist/adapters/claude/claude-adapter.js', './dist/adapters/claude/claude-adapter.d.ts', 'ClaudeAdapter'],
  ['./codex', './dist/adapters/codex/codex-adapter.js', './dist/adapters/codex/codex-adapter.d.ts', 'CodexAdapter'],
  ['./pi', './dist/adapters/pi/pi-adapter.js', './dist/adapters/pi/pi-adapter.d.ts', 'PiAdapter'],
  ['./agy', './dist/adapters/antigravity/agy-adapter.js', './dist/adapters/antigravity/agy-adapter.d.ts', 'AgyAdapter'],
  ['./opencode', './dist/adapters/opencode/opencode-adapter.js', './dist/adapters/opencode/opencode-adapter.d.ts', 'OpenCodeAdapter'],
  ['./dsh', './dist/adapters/dsh/dsh-adapter.js', './dist/adapters/dsh/dsh-adapter.d.ts', 'DshAdapter'],
  ['./grok', './dist/adapters/grok/grok-adapter.js', './dist/adapters/grok/grok-adapter.d.ts', 'GrokAdapter'],
];

const driverModules = new Map();
for (const [subpath, importTarget, typesTarget, className] of perRuntimeAdapterEntries) {
  assert.deepEqual(manifest.exports?.[subpath], { types: typesTarget, import: importTarget }, `${subpath} export mismatch`);
  for (const relativePath of [importTarget, typesTarget]) {
    assert.equal(existsSync(new URL(`..${relativePath.slice(1)}`, import.meta.url)), true, `${relativePath} is missing`);
  }
  const mod = await import(new URL(`..${importTarget.slice(1)}`, import.meta.url));
  assert.equal(typeof mod[className], 'function', `${subpath} must export ${className}`);
  driverModules.set(subpath, mod);
}

const bundledEntry = readFileSync(new URL('../dist/index.js', import.meta.url), 'utf8');
assert.doesNotMatch(bundledEntry, /(?:from|import\()\s*["']ws["']/);
assert.doesNotMatch(bundledEntry, /ws-transport|createDaemon/);

await import(new URL('../dist/index.js', import.meta.url));
// The public testing entry is transport-free too: a Host test must not load the daemon.
const bundledTesting = readFileSync(new URL('../dist/testing/index.js', import.meta.url), 'utf8');
assert.doesNotMatch(bundledTesting, /(?:from|import\()\s*["']ws["']/);
assert.doesNotMatch(bundledTesting, /ws-transport|createDaemon/);
const testing = await import(new URL('../dist/testing/index.js', import.meta.url));
assert.equal(typeof testing.fakeRuntime, 'function');
const { ClaudeAdapter } = driverModules.get('./claude');
const { CodexAdapter } = driverModules.get('./codex');
const { PiAdapter } = driverModules.get('./pi');
const { AgyAdapter } = driverModules.get('./agy');
const { DshAdapter } = driverModules.get('./dsh');
const { GrokAdapter } = driverModules.get('./grok');
assert.deepEqual(testing.fakeRuntime('claude').descriptor(), new ClaudeAdapter().descriptor());
assert.equal(new PiAdapter().descriptor().id, 'pi');
assert.equal(new ClaudeAdapter().descriptor().id, 'claude');
assert.equal(new CodexAdapter().descriptor().id, 'codex');
assert.equal(new GrokAdapter().descriptor().id, 'grok');
const resolveKey = async () => { throw new Error('entry check must not resolve credentials'); };
assert.equal(new AgyAdapter({ home: '/tmp/byok-agy-entry-check', resolveKey }).descriptor().id, 'agy');
assert.equal(new DshAdapter({ home: '/tmp/byok-dsh-entry-check', model: { provider: 'deepseek', model: 'deepseek-v4-flash' }, resolveKey }).descriptor().id, 'dsh');
// The ACP stack and its protocol SDK are a private lazy entry, never part of this one.
assert.doesNotMatch(bundledEntry, /@agentclientprotocol\/sdk/);

// No worker entry may reference the retired reader bridge.
assert.equal(manifest.imports?.['#byok-oar-readers'], undefined, '#byok-oar-readers must be removed from worker imports');
assert.equal(existsSync(new URL('../dist/runtime/oar-readers.js', import.meta.url)), false, 'dist/runtime/oar-readers.js must not be emitted');
assert.equal(existsSync(new URL('../dist/runtime/codex-session-runtime.js', import.meta.url)), false, 'dist/runtime/codex-session-runtime.js must not be emitted');
for (const target of ['index.js', 'adapters/codex/codex-adapter.js', 'adapters/claude/claude-adapter.js', 'adapters/dsh/dsh-adapter.js']) {
  const url = new URL(`../dist/${target}`, import.meta.url);
  assert.doesNotMatch(readFileSync(url, 'utf8'), /#byok-oar-readers/, `${target} must not reference #byok-oar-readers`);
}

// The worker root must not evaluate the prepared-input compile graph just because
// it was imported. The compile calls the official public entry
// `@earendil-works/pi-ai/api/openai-completions`, which statically loads the
// `openai` client. (The pi-ai root and the coding-agent root load only
// `openai-completions.lazy.js`, never the module itself.)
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
  console.error('the worker root eagerly loaded the prepared-input compile graph: ' + native().join(', '));
  process.exit(1);
}
// And the lazy compile still resolves: absent-because-broken would pass the test above.
await import('@earendil-works/pi-ai/api/openai-completions');
if (native().length === 0) {
  console.error('the official compile entry did not load on demand');
  process.exit(1);
}
`;
const { spawnSync } = await import('node:child_process');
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
