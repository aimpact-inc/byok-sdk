import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { builtinModules, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

/**
 * R10: where do the bytes of `@byok-sdk/bot-collaboration/testing` come from, and what would splitting the pure conformance
 * vectors from the local Host (`openLTestHost`) buy? Closures are measured with the release checker's own walker
 * (`scripts/api-surface/entry-closure.mjs`), so every number is the number `check:api-surface` would enforce for an entry with
 * that file layout. Candidate entries are built with the package's tsup settings next to the other four entries, because
 * `splitting: true` makes the testing closure include every shared chunk.
 */

interface Closure {
  rawBytes: number;
  normalizedBytes: number;
  bareImports: string[];
  lazyImports: string[];
  thirdParty: string[];
  nodeBuiltins: { workspace: string[]; thirdParty: string[] };
  codegen: { rule: string }[];
}
interface WorkspacePackage { directory: string; manifest: Record<string, any>; workspace: true }
interface ManifestEntry { id: string; target: string; pkg: WorkspacePackage }
interface Checker {
  createWalker(root: string): (entry: { target: string; pkg: WorkspacePackage }) => Closure;
  manifestEntries(root: string): ManifestEntry[];
  publicPackages(root: string): WorkspacePackage[];
}
interface Scanner {
  scanModule(source: string, options: { sourceType: string }): { program: unknown; imports: { specifier: string; require?: boolean }[] };
  normalizedModuleBytes(source: string, program: unknown): number;
}
interface WorkerdProbe {
  /** Node builtins the workerd-condition esbuild graph imports, with the packages that import each. */
  builtins: Record<string, string[]>;
  /** Specifiers rejected under `conditions: ['workerd']` because their package exports omit `workerd`/`default`. */
  unmatchedConditions: string[];
}
interface Measurement extends Closure {
  /** Normalized bytes per workspace package; sums to `normalizedBytes`. */
  byPackage: Record<string, number>;
  workerdBuiltins: Record<string, string[]>;
  workerdConditionBoundaries: string[];
}

const root = path.resolve(import.meta.dirname, '../../../..');
const packageDirectory = path.join(root, 'packages/bot-collaboration');
const sourceDirectory = path.join(packageDirectory, 'src');
const manifest = JSON.parse(readFileSync(path.join(packageDirectory, 'package.json'), 'utf8')) as Record<string, any>;
const TESTING_ID = '@byok-sdk/bot-collaboration/testing';
const HOST_KIT_ID = '@byok-sdk/bot-collaboration/host-kit';

/** Exports that need the local Host; everything else on `./testing` is a pure vector, fixture or type. */
const HOST_EXPORTS = ['LTestHost', 'ResultStubAdapter', 'ResultStubSession', 'openLTestHost'];
/** Builtins with no workerd implementation under `nodejs_compat`: a closure that reaches one cannot load there. */
const WORKERD_BLOCKERS = ['child_process', 'readline', 'worker_threads'];
const VECTOR_SOURCES: [string, string][] = [
  ['commit-vectors.test-support', 'cardCallVectors, cardVectors, coalesceVectors, commitVectors, homeVectors, seedCollaboration, SYNC_OPTIONS, syncVectors, VECTOR_NOW'],
  ['delivery-vectors.test-support', 'deliveryVectors, FINAL_BODY, replyToken'],
  ['k4-fixtures.test-support', 'policy, template'],
  ['retention-vectors.test-support', 'RETENTION_NOW, retentionVectors'],
  ['routine-vectors.test-support', 'routineVectors'],
  ['thread-lifecycle-vectors.test-support', 'threadLifecycleVectors'],
];
const PACKAGE_ENTRIES = { index: 'index.ts', 'host-kit': 'host-kit.ts', 'personal-host': 'personal-host.ts', 'rules/index': 'rules/index.ts' };

const strip = (name: string) => name.replace(/^node:/, '');
const sortedKeys = (record: Record<string, number>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

const temporaryDirectories: string[] = [];
let checker: Checker;
let scanner: Scanner;
let walk: ReturnType<Checker['createWalker']>;
const measurements: Record<string, Measurement> = {};
let measured = false;

async function importMjs<T>(relative: string): Promise<T> {
  return await import(pathToFileURL(path.join(root, relative)).href) as T;
}

/** Same module graph as the checker, tracked per file so the bytes can be attributed to a package. */
function attribute(entryFile: string, entryPackage: WorkspacePackage): Record<string, number> {
  const workspace = new Map(checker.publicPackages(root).map(pkg => [pkg.manifest.name as string, pkg]));
  const select = (value: any): string | undefined => {
    if (typeof value === 'string') return value;
    for (const [condition, target] of Object.entries(value ?? {})) {
      if (condition === 'default' || condition === 'node' || condition === 'import') {
        const selected = select(target);
        if (selected !== undefined) return selected;
      }
    }
    return undefined;
  };
  const mapped = (map: any, key: string) => {
    if (typeof map === 'string') return key === '.' ? map : undefined;
    if (Object.keys(map).every(name => !name.startsWith('.') && !name.startsWith('#'))) return key === '.' ? select(map) : undefined;
    return Object.hasOwn(map, key) ? select(map[key]) : undefined;
  };
  const file = (base: string) => [base, `${base}.js`, `${base}.mjs`, `${base}.json`, path.join(base, 'index.js')]
    .find(candidate => existsSync(candidate) && statSync(candidate).isFile());
  const bytes: Record<string, number> = {};
  const seen = new Set<string>();
  const visit = (target: string, pkg: WorkspacePackage) => {
    if (seen.has(target)) return;
    seen.add(target);
    const source = readFileSync(target, 'utf8');
    const name = pkg.manifest.name as string;
    if (target.endsWith('.json')) { bytes[name] = (bytes[name] ?? 0) + Buffer.byteLength(source); return; }
    const { program, imports } = scanner.scanModule(source, { sourceType: 'module' });
    bytes[name] = (bytes[name] ?? 0) + scanner.normalizedModuleBytes(source, program);
    for (const { specifier } of imports) {
      if (isBuiltin(specifier) || specifier === 'cloudflare:workers') continue;
      if (specifier.startsWith('.')) { visit(file(path.resolve(path.dirname(target), specifier))!, pkg); continue; }
      const edge = specifier.startsWith('#') ? mapped(pkg.manifest.imports, specifier) : specifier;
      if (edge?.startsWith('./')) { visit(file(path.resolve(pkg.directory, edge))!, pkg); continue; }
      if (!edge) throw new Error(`${name}: unresolvable ${specifier}`);
      const dependency = edge.startsWith('@') ? edge.split('/').slice(0, 2).join('/') : edge.split('/')[0]!;
      const owner = workspace.get(dependency);
      if (!owner) continue;
      const subpath = edge === dependency ? '.' : `.${edge.slice(dependency.length)}`;
      const exported = mapped(owner.manifest.exports, subpath);
      if (!exported) throw new Error(`${name}: unexported ${edge}`);
      visit(file(path.resolve(owner.directory, exported))!, owner);
    }
  };
  visit(entryFile, entryPackage);
  return bytes;
}

/** esbuild with the `workerd` condition, as `runtimeSmokeImports` does; reports builtins and unmatched export conditions. */
async function probeWorkerd(entryFile: string): Promise<WorkerdProbe> {
  const { build } = await import('esbuild');
  const ownerOf = (input: string) => {
    const absolute = path.resolve(root, input);
    const installed = [...absolute.matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)].at(-1)?.[1];
    if (installed) return installed;
    const workspaceOwner = absolute.match(/\/packages\/([^/]+)\//)?.[1];
    return workspaceOwner ? `@byok-sdk/${workspaceOwner}` : TESTING_ID.split('/').slice(0, 2).join('/');
  };
  const externalized = new Set<string>();
  const unmatchedConditions = new Set<string>();
  for (;;) {
    try {
      const { metafile } = await build({
        absWorkingDir: root, entryPoints: [entryFile], bundle: true, write: false, outdir: '.workerd-probe', metafile: true,
        platform: 'neutral', conditions: ['workerd'], mainFields: ['module', 'main'], format: 'esm', treeShaking: false, logLevel: 'silent',
        external: [...builtinModules, 'node:*', 'cloudflare:*', ...externalized],
      });
      const found: Record<string, Set<string>> = {};
      for (const [input, record] of Object.entries(metafile.inputs)) {
        for (const edge of record.imports) {
          if (edge.external && isBuiltin(edge.path)) (found[strip(edge.path)] ??= new Set()).add(ownerOf(input));
        }
      }
      return {
        builtins: Object.fromEntries(Object.entries(found).sort(([a], [b]) => a.localeCompare(b)).map(([name, owners]) => [name, [...owners].sort()])),
        unmatchedConditions: [...unmatchedConditions].sort(),
      };
    } catch (error) {
      const diagnostics = (error as { errors?: { text: string; notes?: { text: string }[] }[] }).errors ?? [];
      const unresolved = diagnostics.map(item => {
        const name = item.text.match(/^Could not resolve "(.*)"$/)?.[1];
        if (name && item.notes?.some(note => note.text.startsWith('None of the conditions in the package definition'))) {
          unmatchedConditions.add(name);
        }
        return name;
      });
      if (!unresolved.length || unresolved.some(name => !name || externalized.has(name))) throw error;
      for (const name of unresolved) externalized.add(name!);
    }
  }
}

/** Builds the package's entries (plus `extra`) into a temporary package directory laid out like a workspace package. */
async function buildLayout(name: string, extra: Record<string, string>, entryDirectory: string): Promise<string> {
  const { build } = await import('tsup');
  const directory = path.join(entryDirectory, name);
  await mkdir(path.join(directory, 'dist'), { recursive: true });
  await writeFile(path.join(directory, 'package.json'), JSON.stringify(manifest));
  await symlink(path.join(packageDirectory, 'node_modules'), path.join(directory, 'node_modules'));
  const external = [...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)]
    .map(dependency => new RegExp(`^${dependency.replaceAll('/', '\\/')}(\\/|$)`));
  await build({
    config: false, silent: true, tsconfig: path.join(packageDirectory, 'tsconfig.json'),
    entry: { ...Object.fromEntries(Object.entries(PACKAGE_ENTRIES).map(([key, file]) => [key, path.join(sourceDirectory, file)])), ...extra },
    outDir: path.join(directory, 'dist'), external,
    format: ['esm'], target: 'es2022', platform: 'node', dts: false, sourcemap: true, clean: false, splitting: true,
    treeshake: { moduleSideEffects: id => !/^\.\/chunk-[^/]+\.js$/.test(id) }, minifyWhitespace: true,
    esbuildOptions(options) { options.legalComments = 'inline'; },
  });
  return directory;
}

async function measure(label: string, entryFile: string, pkg: WorkspacePackage, entry: { target: string; pkg: WorkspacePackage }) {
  const closure = walk(entry);
  const byPackage = attribute(entryFile, pkg);
  const workerd = await probeWorkerd(entryFile);
  measurements[label] = {
    ...closure,
    codegen: [...new Set(closure.codegen.map(hit => hit.rule))].sort().map(rule => ({ rule })),
    byPackage: sortedKeys(byPackage),
    workerdBuiltins: workerd.builtins,
    workerdConditionBoundaries: workerd.unmatchedConditions,
  };
}

async function ensureMeasured() {
  if (measured) return;
  checker = await importMjs<Checker>('scripts/api-surface/entry-closure.mjs');
  scanner = await importMjs<Scanner>('scripts/api-surface/module-scan.mjs');
  walk = checker.createWalker(root);
  const currentDist = path.join(packageDirectory, 'dist/testing.js');
  expect(existsSync(currentDist), 'build the package first: bun run --filter @byok-sdk/bot-collaboration build').toBe(true);

  const entry = checker.manifestEntries(root).find(candidate => candidate.id === TESTING_ID)!;
  await measure('current', entry.target, entry.pkg, entry);

  const scratch = await mkdtemp(path.join(tmpdir(), 'r10-testing-closure-'));
  temporaryDirectories.push(scratch);
  await mkdir(path.join(scratch, 'entries'));
  const exportFrom = (module: string, names: string) => `export { ${names} } from ${JSON.stringify(path.join(sourceDirectory, `${module}.ts`))};\n`;
  const entries = {
    testing: path.join(sourceDirectory, 'testing.ts'),
    vectors: path.join(scratch, 'entries/vectors.ts'),
    host: path.join(scratch, 'entries/host.ts'),
    fixtures: path.join(scratch, 'entries/fixtures.ts'),
  };
  await writeFile(entries.vectors, VECTOR_SOURCES.map(([module, names]) => exportFrom(module, names)).join(''));
  await writeFile(entries.fixtures, exportFrom('k4-fixtures.test-support', 'policy, template'));
  await writeFile(entries.host, exportFrom('l-test-host.test-support', 'openLTestHost, ResultStubAdapter, ResultStubSession'));

  // Control: today's five entries rebuilt here must reproduce the shipped dist closure, or the split layout below proves nothing.
  const control = await buildLayout('control', { testing: entries.testing }, scratch);
  const split = await buildLayout('split', { vectors: entries.vectors, host: entries.host, fixtures: entries.fixtures }, scratch);
  for (const [label, directory, file] of [
    ['control', control, path.join(control, 'dist/testing.js')],
    ['vectors', split, path.join(split, 'dist/vectors.js')],
    ['host', split, path.join(split, 'dist/host.js')],
    ['fixtures', split, path.join(split, 'dist/fixtures.js')],
  ] as const) {
    const pkg: WorkspacePackage = { directory, manifest, workspace: true };
    await measure(label, file, pkg, { target: file, pkg });
  }
  if (process.env.R10_MEASUREMENTS) await writeFile(process.env.R10_MEASUREMENTS, JSON.stringify(measurements, null, 1));
  measured = true;
}

async function cleanupTemporaryDirectories() {
  for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
}

afterEach(cleanupTemporaryDirectories);
afterAll(cleanupTemporaryDirectories);

describe('@byok-sdk/bot-collaboration/testing entry closure', () => {
  it('measures the shipped entry exactly as the checker records it', async () => {
    await ensureMeasured();
    const current = measurements.current!;
    const contract = JSON.parse(readFileSync(path.join(root, 'api-surface/entries.json'), 'utf8'))[TESTING_ID];
    expect(current.bareImports).toEqual(contract.facts.bareImports);
    expect(current.lazyImports).toEqual(contract.facts.lazyImports);
    expect(current.thirdParty).toEqual(contract.facts.thirdParty);
    expect(current.nodeBuiltins).toEqual(contract.facts.nodeBuiltins);
    expect(current.normalizedBytes).toBeLessThanOrEqual(contract.policy.budgetBytes);
    expect(Object.values(current.byPackage).reduce((sum, bytes) => sum + bytes, 0)).toBe(current.normalizedBytes);
  });

  it('reproduces the shipped closure when the five entries are rebuilt, so the split layout is comparable', async () => {
    await ensureMeasured();
    const { '@byok-sdk/bot-collaboration': rebuilt, ...rebuiltDependencies } = measurements.control!.byPackage;
    const { '@byok-sdk/bot-collaboration': shipped, ...shippedDependencies } = measurements.current!.byPackage;
    expect(rebuiltDependencies).toEqual(shippedDependencies);
    expect(Math.abs(rebuilt! - shipped!)).toBeLessThanOrEqual(8);
    expect(measurements.control!.bareImports).toEqual(measurements.current!.bareImports);
  });

  it('keeps the vectors inside the host-kit Worker envelope: no HTTP server, child process, client closure or Node-only condition', async () => {
    await ensureMeasured();
    const vectors = measurements.vectors!, host = measurements.host!;
    const hostKit = JSON.parse(readFileSync(path.join(root, 'api-surface/entries.json'), 'utf8'))[HOST_KIT_ID];
    expect(vectors.normalizedBytes).toBeLessThan(measurements.current!.normalizedBytes);
    expect(vectors.bareImports).toEqual(hostKit.facts.bareImports);
    expect(vectors.thirdParty).toEqual(hostKit.facts.thirdParty);
    expect(vectors.nodeBuiltins).toEqual(hostKit.facts.nodeBuiltins);
    expect(vectors.lazyImports).toEqual([]);
    expect(vectors.workerdConditionBoundaries).toEqual([]);
    expect(Object.keys(vectors.workerdBuiltins).filter(name => WORKERD_BLOCKERS.includes(name))).toEqual([]);
    expect(host.thirdParty).toContain('@hono/node-server');
    expect(host.nodeBuiltins.workspace.map(strip)).toContain('child_process');
    expect(host.workerdConditionBoundaries).toEqual(['@byok-sdk/core/system-tool', 'pkce-challenge']);
    expect(Object.keys(host.workerdBuiltins)).toContain('child_process');
  });

  it('attributes the closure to the packages the split would move', async () => {
    await ensureMeasured();
    const vectors = measurements.vectors!, host = measurements.host!, current = measurements.current!;
    expect(Object.keys(vectors.byPackage)).toEqual(['@byok-sdk/bot-collaboration', '@byok-sdk/core', '@byok-sdk/protocol', '@byok-sdk/server']);
    expect(Object.keys(host.byPackage)).toEqual(['@byok-sdk/bot-collaboration', '@byok-sdk/client', '@byok-sdk/cloud', '@byok-sdk/core', '@byok-sdk/protocol', '@byok-sdk/server']);
    expect(Object.keys(current.byPackage)).toEqual(expect.arrayContaining(Object.keys(vectors.byPackage)));
    expect(host.normalizedBytes).toBeGreaterThan(vectors.normalizedBytes);
  });

  it('shows that isolating the K4 fixtures does not change the vectors closure', async () => {
    await ensureMeasured();
    const fixtures = measurements.fixtures!;
    expect(fixtures.normalizedBytes).toBeLessThan(2048);
    expect(fixtures.bareImports).toEqual([]);
    expect(fixtures.thirdParty).toEqual([]);
  });
});

describe('repository consumers of @byok-sdk/bot-collaboration/testing', () => {
  const generated = /^(CHANGELOG\.md|api-surface\/|docs\/api-surface\.md|docs\/researches\/|packages\/client\/upgrade-history\/|scripts\/release\/upgrade-manifest\/)/;
  const importPattern = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]@byok-sdk\/bot-collaboration\/testing['"]/g;

  function consumers() {
    const listed = execFileSync('git', ['grep', '-l', `${TESTING_ID}`], { cwd: root, encoding: 'utf8' }).trim().split('\n');
    return listed.filter(file => !generated.test(file)).sort().map(file => {
      const names = [...readFileSync(path.join(root, file), 'utf8').matchAll(importPattern)]
        .flatMap(match => match[1]!.split(',').map(item => item.trim().replace(/^type\s+/, '')).filter(Boolean));
      return { file, names, host: names.some(name => HOST_EXPORTS.includes(name)), pure: names.some(name => !HOST_EXPORTS.includes(name)) };
    });
  }

  it('imports only names the entry exports, and only desktop-bot-app tests need the local Host', () => {
    const declared = readFileSync(path.join(packageDirectory, 'dist/testing.d.ts'), 'utf8');
    const exported = new Set([...declared.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)]
      .flatMap(match => match[1]!.split(',').map(item => item.trim().replace(/^type\s+/, '').split(/\s+as\s+/).at(-1)!).filter(Boolean)));
    const found = consumers().filter(consumer => consumer.names.length);
    expect(found.length).toBe(35);
    for (const consumer of found) for (const name of consumer.names) expect(exported, `${consumer.file}: ${name}`).toContain(name);
    expect(found.filter(consumer => consumer.host).map(consumer => consumer.file)).toEqual([
      'examples/desktop-bot-app/src/host/host.test.ts',
      'examples/desktop-bot-app/src/host/im-adapter/channel-contract.test.ts',
      'examples/desktop-bot-app/src/test/result-runtime.test-support.ts',
    ]);
  });
});
