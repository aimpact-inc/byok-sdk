import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { builtinModules, isBuiltin } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tokenizer } from 'acorn';
import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';

/**
 * R10 (#3371 / #3381): enforces the split between pure conformance vectors (`@byok-sdk/bot-collaboration/testing`) and
 * the local L test Host (`@byok-sdk/bot-collaboration/testing/host`). Closures are measured with the release checker's
 * own walker (`scripts/api-surface/entry-closure.mjs`) directly against the built package entries.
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
interface ProgramStatement {
  type: string;
  source?: { value?: unknown } | null;
  specifiers?: {
    type: string;
    imported?: { name?: string; value?: string };
    local?: { name?: string; value?: string };
  }[];
}
interface Scanner {
  scanModule(source: string, options?: { declaration?: boolean; sourceType?: string }): {
    program: { body: ProgramStatement[] };
    imports: { specifier: string; require?: boolean }[];
    lazyImports: { specifier: string; require?: boolean }[];
  };
  normalizedModuleBytes(source: string, program: unknown): number;
}
interface WorkerdProbe {
  builtins: Record<string, string[]>;
  unmatchedConditions: string[];
}
interface Measurement extends Closure {
  byPackage: Record<string, number>;
  workerdBuiltins: Record<string, string[]>;
  workerdConditionBoundaries: string[];
}
interface ConsumerRecord {
  file: string;
  specifier: string;
  names: string[];
  wholeSurface: string[];
}

const root = path.resolve(import.meta.dirname, '../../../..');
const packageDirectory = path.join(root, 'packages/bot-collaboration');
const TESTING_ID = '@byok-sdk/bot-collaboration/testing';
const TESTING_HOST_ID = '@byok-sdk/bot-collaboration/testing/host';
const HOST_KIT_ID = '@byok-sdk/bot-collaboration/host-kit';
const DESKTOP_CONSUMER_PREFIX = 'examples/desktop-bot-app/';

const HOST_EXPORTS = ['LTestHost', 'ResultStubAdapter', 'ResultStubSession', 'openLTestHost'];
const WORKERD_BLOCKERS = ['child_process', 'readline', 'worker_threads'];

const strip = (name: string) => name.replace(/^node:/, '');
const sortedKeys = (record: Record<string, number>) => Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

let checker: Checker;
let scanner: Scanner;
let walk: ReturnType<Checker['createWalker']>;
const measurements: Record<string, Measurement> = {};
let measured = false;

async function importMjs<T>(relative: string): Promise<T> {
  return await import(pathToFileURL(path.join(root, relative)).href) as T;
}

async function ensureScanner(): Promise<Scanner> {
  scanner ??= await importMjs<Scanner>('scripts/api-surface/module-scan.mjs');
  return scanner;
}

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

async function measure(label: string, entry: ManifestEntry) {
  expect(existsSync(entry.target), `build the package first: ${entry.target}`).toBe(true);
  const closure = walk(entry);
  const byPackage = attribute(entry.target, entry.pkg);
  const workerd = await probeWorkerd(entry.target);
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
  await ensureScanner();
  walk = checker.createWalker(root);
  const all = checker.manifestEntries(root);
  const vectors = all.find(candidate => candidate.id === TESTING_ID);
  const host = all.find(candidate => candidate.id === TESTING_HOST_ID);
  expect(vectors, `${TESTING_ID} missing from manifestEntries`).toBeDefined();
  expect(host, `${TESTING_HOST_ID} missing from manifestEntries`).toBeDefined();
  await measure('vectors', vectors!);
  await measure('host', host!);
  measured = true;
}

describe('@byok-sdk/bot-collaboration/testing and ./testing/host entry closures', () => {
  it('matches api-surface/entries.json facts and budgets for both shipped entries', async () => {
    await ensureMeasured();
    const entries = JSON.parse(readFileSync(path.join(root, 'api-surface/entries.json'), 'utf8'));
    for (const [label, id] of [['vectors', TESTING_ID], ['host', TESTING_HOST_ID]] as const) {
      const measuredEntry = measurements[label]!;
      const contract = entries[id];
      expect(measuredEntry.bareImports).toEqual(contract.facts.bareImports);
      expect(measuredEntry.lazyImports).toEqual(contract.facts.lazyImports);
      expect(measuredEntry.thirdParty).toEqual(contract.facts.thirdParty);
      expect(measuredEntry.nodeBuiltins).toEqual(contract.facts.nodeBuiltins);
      expect(measuredEntry.normalizedBytes).toBeLessThanOrEqual(contract.policy.budgetBytes);
      expect(Object.values(measuredEntry.byPackage).reduce((sum, bytes) => sum + bytes, 0)).toBe(measuredEntry.normalizedBytes);
    }
  });

  it('keeps ./testing inside the host-kit Worker envelope and isolates local Host deps on ./testing/host', async () => {
    await ensureMeasured();
    const vectors = measurements.vectors!, host = measurements.host!;
    const hostKit = JSON.parse(readFileSync(path.join(root, 'api-surface/entries.json'), 'utf8'))[HOST_KIT_ID];
    expect(vectors.normalizedBytes).toBeLessThan(host.normalizedBytes);
    expect(vectors.bareImports).toEqual(hostKit.facts.bareImports);
    expect(vectors.thirdParty).toEqual(hostKit.facts.thirdParty);
    expect(vectors.nodeBuiltins).toEqual(hostKit.facts.nodeBuiltins);
    expect(vectors.lazyImports).toEqual([]);
    expect(vectors.workerdConditionBoundaries).toEqual([]);
    expect(Object.keys(vectors.workerdBuiltins).filter(name => WORKERD_BLOCKERS.includes(name))).toEqual([]);
    expect(Object.keys(vectors.byPackage)).toEqual(['@byok-sdk/bot-collaboration', '@byok-sdk/host', '@byok-sdk/kernel', '@byok-sdk/store', '@byok-sdk/wire']);
    expect(Object.keys(host.byPackage)).toEqual([
      '@byok-sdk/bot-collaboration',
      '@byok-sdk/device',
      '@byok-sdk/host',
      '@byok-sdk/kernel',
      '@byok-sdk/platform',
      '@byok-sdk/runtime',
      '@byok-sdk/store',
      '@byok-sdk/wire',
      '@byok-sdk/worker',
    ]);
    expect(host.thirdParty).toContain('@hono/node-server');
    expect(host.nodeBuiltins.workspace.map(strip)).toContain('child_process');
    expect(host.workerdConditionBoundaries).toEqual(['pkce-challenge']);
    expect(Object.keys(host.workerdBuiltins)).toContain('child_process');
  });
});

describe('repository consumers of @byok-sdk/bot-collaboration/testing and ./testing/host', () => {
  const generated = /^(CHANGELOG\.md|api-surface\/|docs\/api-surface\.md|docs\/changelog\.d\/|docs\/releases\/|docs\/researches\/|packages\/cli\/upgrade-history\/|packages\/cli\/upgrade-manifest\.json$|scripts\/api-surface\/public-name-map\.tsv$|scripts\/release\/upgrade-manifest\/)/;
  const codeExtension = /\.(?:[cm]?[jt]s|[jt]sx)$/;

  interface AcornToken {
    type: { label: string };
    value?: unknown;
  }
  const tokensOf = (source: string): AcornToken[] =>
    [...tokenizer(source, { ecmaVersion: 'latest', sourceType: 'module' })] as unknown as AcornToken[];

  function exportedSymbols(declarationSource: string): Set<string> {
    const exported = new Set<string>();
    const tokens = tokensOf(declarationSource);
    for (let index = 0; index < tokens.length; index++) {
      if (tokens[index]!.type.label !== 'export') continue;
      let cursor = index + 1;
      if (tokens[cursor]?.value === 'type' && tokens[cursor + 1]?.type.label === '{') cursor++;
      if (tokens[cursor]?.type.label !== '{') continue;
      let item: typeof tokens = [];
      for (cursor++; cursor < tokens.length; cursor++) {
        const token = tokens[cursor]!;
        if (token.type.label === ',' || token.type.label === '}') {
          if (item.length) {
            const cleaned = item[0]!.value === 'type' && item.length > 1 && item[1]!.value !== 'as' ? item.slice(1) : item;
            exported.add(String(cleaned.at(-1)!.value));
            item = [];
          }
          if (token.type.label === '}') break;
        } else item.push(token);
      }
      index = cursor;
    }
    return exported;
  }

  function scanCodeConsumer(code: string, specifier: string, moduleScanner: Scanner, loader: 'ts' | 'tsx' = 'ts') {
    const lastMention = code.lastIndexOf(specifier);
    if (lastMention < 0) return { names: [] as string[], wholeSurface: [] as string[] };

    const names = new Set<string>();
    const wholeSurface = new Set<string>();
    const { code: compiled } = transformSync(code, {
      loader, jsx: 'transform', format: 'esm',
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    });
    const scan = moduleScanner.scanModule(compiled, { sourceType: 'module' });
    for (const statement of scan.program.body) {
      if (statement.source?.value !== specifier) continue;
      if (statement.type === 'ImportDeclaration') {
        for (const item of statement.specifiers ?? []) {
          if (item.type === 'ImportSpecifier') names.add(String(item.imported?.name ?? item.imported?.value));
          else if (item.type === 'ImportNamespaceSpecifier') wholeSurface.add('namespace import');
          else if (item.type === 'ImportDefaultSpecifier') names.add('default');
        }
      } else if (statement.type === 'ExportNamedDeclaration') {
        const items = statement.specifiers ?? [];
        if (!items.length) wholeSurface.add('empty re-export');
        for (const item of items) {
          if (item.type === 'ExportSpecifier') names.add(String(item.local?.name ?? item.local?.value));
          else wholeSurface.add('namespace re-export');
        }
      } else if (statement.type === 'ExportAllDeclaration') {
        wholeSurface.add('export-all');
      }
    }
    for (const edge of scan.lazyImports) {
      if (edge.specifier === specifier) wholeSurface.add(edge.require ? 'require()' : 'dynamic import()');
    }
    for (const edge of scan.imports) {
      if (edge.require && edge.specifier === specifier) wholeSurface.add('require()');
    }

    const lineEnd = code.indexOf('\n', lastMention + specifier.length);
    const prefix = lineEnd < 0 ? code : code.slice(0, lineEnd);
    const tokens = tokensOf(prefix);
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]!;
      const bare = tokens[index - 1]?.type.label !== '.' && tokens[index - 1]?.type.label !== '?.';
      if (token.type.label === 'import' && bare && tokens[index + 1]?.type.label === 'string' && tokens[index + 1]?.value === specifier) {
        wholeSurface.add('side-effect import');
      }
      if (token.type.label === 'import' && bare && tokens[index + 1]?.type.label === '('
        && tokens[index + 2]?.type.label === 'string' && tokens[index + 2]?.value === specifier && tokens[index + 3]?.type.label === ')') {
        if (tokens[index + 4]?.type.label === '.' && tokens[index + 5]?.value) names.add(String(tokens[index + 5]!.value));
        else wholeSurface.add('dynamic import()');
      }
      if (token.value === 'from' && tokens[index + 1]?.type.label === 'string' && tokens[index + 1]?.value === specifier) {
        let start = index - 1;
        while (start >= 0 && tokens[start]!.type.label !== 'import' && tokens[start]!.type.label !== 'export') start--;
        if (start < 0) continue;
        let clause = tokens.slice(start + 1, index);
        if (clause[0]?.value === 'type' && ['*', '{', 'name'].includes(clause[1]?.type.label ?? '')) clause = clause.slice(1);
        if (clause.some(item => item.type.label === '*')) wholeSurface.add('namespace/export-all');
        const open = clause.findIndex(item => item.type.label === '{');
        const close = clause.findIndex(item => item.type.label === '}');
        if ((open > 0 || open < 0) && clause[0]?.type.label === 'name') names.add('default');
        if (open >= 0 && close === open + 1) wholeSurface.add('side-effect import');
        if (open >= 0 && close > open + 1) {
          let item: typeof tokens = [];
          for (const part of [...clause.slice(open + 1, close), { type: { label: ',' }, value: ',' } satisfies AcornToken]) {
            if (part.type.label === ',') {
              if (item.length) {
                const head = item[0]!.value === 'type' && item.length > 1 && item[1]!.value !== 'as' ? item[1]! : item[0]!;
                names.add(String(head.value));
                item = [];
              }
            } else item.push(part);
          }
        }
      }
    }
    return { names: [...names].sort(), wholeSurface: [...wholeSurface].sort() };
  }

  function scanConsumerFile(file: string, source: string, specifier: string, moduleScanner: Scanner): ConsumerRecord {
    const names = new Set<string>();
    const wholeSurface = new Set<string>();
    if (file.endsWith('.md')) {
      for (const [, language = '', body = ''] of source.matchAll(/```([^\n]*)\n([\s\S]*?)```/g)) {
        if (!body.includes(specifier)) continue;
        if (/^(?:ts|tsx|js|mjs|cjs|typescript|javascript)\b/i.test(language.trim())) {
          const scanned = scanCodeConsumer(body, specifier, moduleScanner, language.trim().startsWith('tsx') ? 'tsx' : 'ts');
          for (const name of scanned.names) names.add(name);
          for (const kind of scanned.wholeSurface) wholeSurface.add(kind);
        } else {
          let matched = false;
          for (const [, , heredoc = ''] of body.matchAll(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[^\n]*\n([\s\S]*?)\n\1\b/g)) {
            if (!heredoc.includes(specifier)) continue;
            matched = true;
            const scanned = scanCodeConsumer(heredoc, specifier, moduleScanner);
            for (const name of scanned.names) names.add(name);
            for (const kind of scanned.wholeSurface) wholeSurface.add(kind);
          }
          if (!matched) throw new Error(`${file}: fenced block references ${specifier} without a parseable JS/TS snippet`);
        }
      }
    } else if (codeExtension.test(file)) {
      const scanned = scanCodeConsumer(source, specifier, moduleScanner, file.endsWith('x') ? 'tsx' : 'ts');
      for (const name of scanned.names) names.add(name);
      for (const kind of scanned.wholeSurface) wholeSurface.add(kind);
    } else {
      throw new Error(`${file}: unsupported consumer file kind referencing ${specifier}`);
    }
    return {
      file,
      specifier,
      names: [...names].sort(),
      wholeSurface: [...wholeSurface].sort(),
    };
  }

  function validateConsumers(
    records: ConsumerRecord[],
    exportedByEntry: Readonly<Record<string, ReadonlySet<string>>>,
  ) {
    for (const record of records) {
      const exported = exportedByEntry[record.specifier]!;
      for (const name of record.names) {
        if (!exported.has(name)) throw new Error(`${record.file}: unexported symbol ${name} from ${record.specifier}`);
      }
      if (record.specifier === TESTING_HOST_ID && !record.file.startsWith(DESKTOP_CONSUMER_PREFIX)) {
        throw new Error(`${record.file}: ${TESTING_HOST_ID} imported outside ${DESKTOP_CONSUMER_PREFIX}`);
      }
    }
  }

  function repositoryConsumers(specifier: string, moduleScanner: Scanner): ConsumerRecord[] {
    const listed = execFileSync('git', ['grep', '-l', specifier], { cwd: root, encoding: 'utf8' }).trim().split('\n');
    return listed
      .filter(file => Boolean(file) && !generated.test(file))
      .sort()
      .map(file => scanConsumerFile(file, readFileSync(path.join(root, file), 'utf8'), specifier, moduleScanner))
      .filter(record => record.names.length > 0 || record.wholeSurface.length > 0);
  }

  it('removes local Host exports from ./testing, exposes them on ./testing/host, and confines ./testing/host consumers to desktop-bot-app', async () => {
    const moduleScanner = await ensureScanner();
    const testingExports = exportedSymbols(readFileSync(path.join(packageDirectory, 'dist/testing.d.ts'), 'utf8'));
    const hostExports = exportedSymbols(readFileSync(path.join(packageDirectory, 'dist/testing-host.d.ts'), 'utf8'));
    for (const name of HOST_EXPORTS) {
      expect(testingExports.has(name), `${name} must not remain on ${TESTING_ID}`).toBe(false);
      expect(hostExports.has(name), `${name} must be exported on ${TESTING_HOST_ID}`).toBe(true);
    }

    const activeVectors = repositoryConsumers(TESTING_ID, moduleScanner);
    const activeHost = repositoryConsumers(TESTING_HOST_ID, moduleScanner);
    validateConsumers([...activeVectors, ...activeHost], { [TESTING_ID]: testingExports, [TESTING_HOST_ID]: hostExports });

    expect(activeVectors.some(record => record.file.startsWith('examples/hosted-bot-collaboration/'))).toBe(true);
    expect(activeVectors.some(record => record.file.startsWith('examples/hosted-bot-collaboration-worker/'))).toBe(true);
    expect(activeHost.length).toBeGreaterThan(0);
    expect(activeHost.every(record => record.file.startsWith(DESKTOP_CONSUMER_PREFIX))).toBe(true);
  });

  it('accepts added pure-vector consumers and rejects removed Host symbols on ./testing or non-Desktop ./testing/host imports', async () => {
    const moduleScanner = await ensureScanner();
    const exportedByEntry = {
      [TESTING_ID]: exportedSymbols(readFileSync(path.join(packageDirectory, 'dist/testing.d.ts'), 'utf8')),
      [TESTING_HOST_ID]: exportedSymbols(readFileSync(path.join(packageDirectory, 'dist/testing-host.d.ts'), 'utf8')),
    };

    const addedPure = scanConsumerFile(
      'examples/hosted-bot-collaboration/src/added-pure-vector.test.ts',
      `import { commitVectors as cv, seedCollaboration } from '${TESTING_ID}';\nimport { type CommitSubject as Subject } from '${TESTING_ID}';\nexport const check = [cv, seedCollaboration];\nexport type Checked = Subject;\n`,
      TESTING_ID,
      moduleScanner,
    );
    expect(addedPure.names).toEqual(['CommitSubject', 'commitVectors', 'seedCollaboration']);
    expect(() => validateConsumers([addedPure], exportedByEntry)).not.toThrow();

    const invalidCases: [string, string, string, RegExp][] = [
      ['examples/hosted-bot-collaboration/src/host-leak.test.ts', TESTING_ID, `import { openLTestHost } from '${TESTING_ID}';\n`, /unexported symbol openLTestHost/],
      ['examples/hosted-bot-collaboration-worker/src/type-leak.test.ts', TESTING_ID, `import { type LTestHost as Host } from '${TESTING_ID}';\nexport type T = Host;\n`, /unexported symbol LTestHost/],
      ['examples/hosted-bot-collaboration/src/reexport-leak.ts', TESTING_HOST_ID, `export { ResultStubAdapter } from '${TESTING_HOST_ID}';\n`, /outside examples\/desktop-bot-app\//],
      ['examples/hosted-bot-collaboration/src/dynamic-leak.test.ts', TESTING_HOST_ID, `export const load = () => import('${TESTING_HOST_ID}');\n`, /outside examples\/desktop-bot-app\//],
      ['examples/desktop-bot-app/src/host/missing-symbol.test.ts', TESTING_HOST_ID, `import { doesNotExist } from '${TESTING_HOST_ID}';\n`, /unexported symbol doesNotExist/],
    ];
    for (const [file, specifier, source, expectedError] of invalidCases) {
      const scanned = scanConsumerFile(file, source, specifier, moduleScanner);
      expect(() => validateConsumers([scanned], exportedByEntry), file).toThrow(expectedError);
    }
  });
});
