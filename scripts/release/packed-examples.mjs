/**
 * Runs two examples as products that installed the packages from npm.
 *
 *   node scripts/release/packed-examples.mjs install --root <empty directory outside the repository>
 *   node scripts/release/packed-examples.mjs run --root <the same directory>
 *
 * `install` packs the public packages and installs each example in its own clean directory. It starts no Host.
 * `run` starts the Hosts and the devices there. The Worker example needs the services of docker-compose.test.yml.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { assertSingleVersionSet } from './install-graph.mjs';

const repoRoot = realpathSync(fileURLToPath(new URL('../..', import.meta.url)));
const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const readJson = file => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

/** Every example runs each of these. A case that is missing or skipped fails the run. */
export const requiredCases = Object.freeze(['submit', 'retry', 'cancel', 'lost connection', 'kill and restart']);

/** `files` are the test helpers that the example imports from another example by a relative path. */
export const packedExamples = Object.freeze([
  { directory: 'examples/basic', cases: 'packed-cases.ts',
    files: ['examples/hosted-bot-collaboration-worker/src/worker.test-endpoint.ts'] },
  { directory: 'examples/hosted-bot-collaboration-worker', cases: 'src/packed-cases.ts',
    files: ['examples/basic/goal-btw.test-support.ts'],
    // The gate of worker.test-support.ts: a missing Postgres or S3 endpoint is an error, not a skip.
    env: { BYOK_TEST_WORKER_DATAPLANE: '1', BYOK_REQUIRE_WORKER_DATAPLANE: '1' } },
]);

/**
 * The manifests of the clean directory. The private examples are not on npm, so they stay what they are, example code:
 * npm workspaces that are copied next to the example. A published package comes only from its tarball.
 */
export function cleanInstallPlan(directory, privateManifests, packed) {
  const workspaces = {}, tarballs = {};
  const visitPublic = name => {
    if (tarballs[name] !== undefined) return;
    const entry = packed.packages.find(candidate => candidate.package === name);
    if (!entry) throw new Error(`${name} is neither a packed package nor a private example`);
    tarballs[name] = entry;
    for (const dependencies of Object.values(entry.runtimeDependencies)) {
      for (const dependency of Object.keys(dependencies)) if (dependency.startsWith('@byok-sdk/')) visitPublic(dependency);
    }
  };
  const visitPrivate = workspace => {
    if (workspaces[workspace] !== undefined) return;
    const manifest = structuredClone(privateManifests[workspace]);
    workspaces[workspace] = manifest;
    for (const field of dependencyFields) {
      for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
        if (!spec.startsWith('workspace:')) continue;
        const example = Object.keys(privateManifests).find(candidate => privateManifests[candidate].name === name);
        if (example !== undefined) visitPrivate(example);
        else visitPublic(name);
        manifest[field][name] = example === undefined ? packed.releaseVersion : privateManifests[example].version;
      }
    }
  };
  visitPrivate(directory);
  return { workspaces, tarballs };
}

/** The version can already be on npm, so a tarball that npm did not use would be replaced by the published one without an error. */
export function assertInstalledFromTarballs(lock, tarballs) {
  const missing = new Set(Object.keys(tarballs));
  for (const [location, entry] of Object.entries(lock.packages)) {
    const name = /(?:^|\/)node_modules\/(@byok-sdk\/[^/]+)$/.exec(location)?.[1];
    if (name === undefined || (entry.link === true && entry.resolved.startsWith('examples/'))) continue;
    const tarball = tarballs[name];
    if (entry.resolved !== `file:artifacts/${tarball?.file}` || entry.integrity !== tarball.sha512Integrity) {
      throw new Error(`${location} was installed from ${entry.resolved}, not from the packed tarball`);
    }
    missing.delete(name);
  }
  if (missing.size > 0) throw new Error(`packed packages were not installed: ${[...missing].join(', ')}`);
}

/** `report` is the JSON report of vitest. */
export function assertEveryCasePassed(report, example) {
  const results = report.testResults.flatMap(file => file.assertionResults);
  const passed = results.filter(result => result.status === 'passed').map(result => result.title);
  if (results.length !== requiredCases.length || requiredCases.some(name => !passed.includes(name))) {
    const seen = results.map(result => `${result.title}=${result.status}`).join(', ') || '(none)';
    throw new Error(`${example}: every case must run and pass: ${requiredCases.join(', ')}; the run reported ${seen}`);
  }
}

function run(command, args, options) {
  console.log(`[packed-examples] ${options.cwd}: ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (${result.status ?? result.signal})`);
}

function copyTracked(paths, target) {
  const listed = spawnSync('git', ['ls-files', '-z', '--', ...paths], { cwd: repoRoot, encoding: 'utf8' });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  for (const file of listed.stdout.split('\0').filter(Boolean)) {
    mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    copyFileSync(path.join(repoRoot, file), path.join(target, file));
  }
}

const cleanDirectory = (root, example) => path.join(root, path.basename(example.directory));

function install(root) {
  mkdirSync(root, { recursive: true });
  if (readdirSync(root).length > 0) throw new Error(`the clean directory must be empty: ${root}`);
  const inside = path.relative(repoRoot, realpathSync(root));
  if (!inside.startsWith('..') && !path.isAbsolute(inside)) throw new Error(`the clean directory must be outside the repository: ${root}`);
  const artifacts = path.join(root, 'artifacts');
  run(process.execPath, ['scripts/release/pack-and-smoke.mjs', '--pack-only', '--out-dir', artifacts], { cwd: repoRoot });
  const packed = readJson(path.join(artifacts, 'pack-manifest.json'));
  const privateManifests = Object.fromEntries(readdirSync(path.join(repoRoot, 'examples'))
    .map(name => `examples/${name}`)
    .filter(directory => existsSync(path.join(repoRoot, directory, 'package.json')))
    .map(directory => [directory, readJson(path.join(repoRoot, directory, 'package.json'))]));
  for (const example of packedExamples) {
    const { workspaces, tarballs } = cleanInstallPlan(example.directory, privateManifests, packed);
    const target = cleanDirectory(root, example);
    copyTracked([...Object.keys(workspaces), ...example.files, 'tsconfig.json'], target);
    for (const [workspace, manifest] of Object.entries(workspaces)) writeJson(path.join(target, workspace, 'package.json'), manifest);
    mkdirSync(path.join(target, 'artifacts'));
    for (const { file } of Object.values(tarballs)) copyFileSync(path.join(artifacts, file), path.join(target, 'artifacts', file));
    writeJson(path.join(target, 'package.json'), { name: 'packed-example', private: true, type: 'module', workspaces: Object.keys(workspaces),
      dependencies: Object.fromEntries(Object.entries(tarballs).map(([name, { file }]) => [name, `file:./artifacts/${file}`])) });
    run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: target });
    assertInstalledFromTarballs(readJson(path.join(target, 'package-lock.json')), tarballs);
    assertSingleVersionSet(target, Object.fromEntries([
      ...Object.values(tarballs).map(entry => [entry.package, entry.version]),
      ...Object.values(workspaces).map(manifest => [manifest.name, manifest.version]),
    ]), example.directory);
  }
}

function runExample(root, example) {
  const cwd = path.join(cleanDirectory(root, example), example.directory);
  const config = path.join(cwd, 'packed.vitest.config.mjs'), outputFile = path.join(root, `${path.basename(cwd)}-report.json`);
  writeFileSync(config, `export default ${JSON.stringify({ test: { include: [example.cases], fileParallelism: false,
    testTimeout: 240_000, hookTimeout: 240_000, reporters: ['default', 'json'], outputFile: { json: outputFile } } })};\n`);
  run(process.execPath, [path.join(cleanDirectory(root, example), 'node_modules/vitest/vitest.mjs'), 'run', '--config', config],
    { cwd, env: { ...process.env, ...example.env } });
  assertEveryCasePassed(readJson(outputFile), example.directory);
  console.log(`[packed-examples] ${example.directory}: ${requiredCases.length} cases passed on the packed packages`);
}

if (import.meta.main) {
  const { values, positionals: [phase, ...rest] } = parseArgs({ allowPositionals: true, options: { root: { type: 'string' } } });
  if (!['install', 'run'].includes(phase) || rest.length > 0 || !values.root) {
    throw new Error('usage: packed-examples.mjs install|run --root <directory outside the repository>');
  }
  const root = path.resolve(values.root);
  if (phase === 'install') install(root);
  else {
    // One failed example does not hide the result of the other one.
    const failures = [];
    for (const example of packedExamples) {
      try { runExample(root, example); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
  }
}
