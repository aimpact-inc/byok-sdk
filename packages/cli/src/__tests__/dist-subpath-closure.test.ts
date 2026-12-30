/** Client-owned lazy boundaries. Dependency policies live in entries.json. */
import { parse, type Node } from 'acorn';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGE_ROOT = fileURLToPath(new URL('../../../worker/', import.meta.url));
const DIST = path.join(PACKAGE_ROOT, 'dist');

function staticImports(source: string): string[] {
  return parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body.flatMap(statement => {
    const node = statement as Node & { source?: { value?: unknown } };
    return node.source && typeof node.source.value === 'string' ? [node.source.value] : [];
  });
}

function closureSources(entryPath: string): { readonly file: string; readonly source: string }[] {
  const seen = new Set<string>();
  const out: { readonly file: string; readonly source: string }[] = [];
  const visit = (file: string): void => {
    const resolved = path.resolve(file);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    const source = readFileSync(resolved, 'utf8');
    out.push({ file: resolved, source });
    for (const spec of staticImports(source)) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        visit(path.resolve(path.dirname(resolved), spec));
      }
    }
  };
  visit(entryPath);
  return out;
}

describe('client build and private lazy entry boundaries', () => {
  it('keeps splitting false for standalone entries and requires the built dist', () => {
    const config = readFileSync(path.join(PACKAGE_ROOT, 'tsup.config.ts'), 'utf8');
    // Only the [src/index.ts, src/internal.ts] pair may split a shared chunk; standalone
    // adapter/host/relay/subagent entries must keep splitting: false.
    expect(config.match(/\bsplitting\s*:\s*true\b/g)).toHaveLength(1);
    expect(config).toMatch(/entry:\s*\["src\/index\.ts","src\/internal\.ts"\][\s\S]*?\bsplitting\s*:\s*true\b/);
    expect(config.match(/\bsplitting\s*:\s*false\b/g)).toHaveLength(2);
    expect(existsSync(path.join(DIST, 'index.js'))).toBe(true);
  });

  it('resolves the private Pi host to shipped dist and retains lazy loading', () => {
    const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    expect(manifest.imports['#byok-pi-runtime-host']).toEqual({
      types: './dist/bin/pi-runtime-host.d.ts', default: './dist/bin/pi-runtime-host.js',
    });
    expect(manifest.files).toContain('dist');
    for (const target of Object.values(manifest.imports['#byok-pi-runtime-host']) as string[]) {
      const resolved = path.resolve(PACKAGE_ROOT, target);
      expect(resolved.startsWith(DIST + path.sep)).toBe(true);
      expect(existsSync(resolved)).toBe(true);
    }
    const rootClosure = closureSources(path.join(DIST, 'index.js'));
    const internalClosure = closureSources(path.join(DIST, 'internal.js'));
    for (const { source } of [...rootClosure, ...internalClosure]) {
      expect(staticImports(source).filter(name => name.includes('@earendil-works/'))).toEqual([]);
    }
    // `runBundledSubagentCommand` moved to `@byok-sdk/worker/internal` in #3610 PR 1, so the
    // lazy `#byok-pi-runtime-host` import lives in the `internal.js` closure (not `index.js`).
    const internalCombined = internalClosure.map(({ source }) => source).join('\n');
    expect(internalCombined).toMatch(/import\(["']#byok-pi-runtime-host["']\)/);
  });

  it('loads pi-subagents and TypeBox from installed packages, ships the child gate entry, and leaves no build metadata in dist', () => {
    const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    const host = readFileSync(path.join(DIST, 'bin/pi-runtime-host.js'), 'utf8');
    // Opaque specifiers: a product bundler cannot inline the package.
    expect(host).not.toMatch(/(?:from|import\()\s*['"]pi-subagents/u);
    expect(host).toMatch(/=\s*["']pi-subagents["']/u);
    expect(host).toMatch(/=\s*["']pi-subagents\/required-child-extensions["']/u);
    expect(manifest.dependencies['pi-subagents']).toBe('0.88.1');
    expect(manifest.devDependencies?.['pi-subagents']).toBeUndefined();
    const installedVersion = (name: string) => {
      let dir = path.dirname(createRequire(path.join(DIST, 'bin/pi-runtime-host.js')).resolve(name));
      while (!existsSync(path.join(dir, 'package.json'))) dir = path.dirname(dir);
      return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name: string; version: string };
    };
    expect(installedVersion('pi-subagents')).toMatchObject({ name: 'pi-subagents', version: '0.88.1' });
    const gate = readFileSync(path.join(DIST, 'bin/pi-subagent-gate.js'), 'utf8');
    expect(gate).toContain('tool_authorization_unavailable');
    expect(gate).not.toMatch(/(?:from|import\()\s*['"]@earendil-works\//u);
    expect(manifest.dependencies.typebox).toBe('1.3.27');
    expect(installedVersion('typebox').version).toBe('1.3.27');
    expect(host).not.toMatch(/["']typebox\/compile["']/u);
    expect(existsSync(path.join(DIST, 'bin/metafile-esm.json'))).toBe(false);
    expect(existsSync(path.join(DIST, 'assets/provenance/pi-subagents'))).toBe(false);
  });

  it('keeps todo initialization behind its sole private literal lazy entry', () => {
    const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8'));
    expect(manifest.imports['#byok-pi-todo-runtime']).toEqual({
      types: './dist/bin/pi-todo-runtime.d.ts', default: './dist/bin/pi-todo-runtime.js',
    });
    expect(manifest.files).toContain('dist');
    expect(existsSync(path.join(DIST, 'bin/pi-todo-runtime.d.ts'))).toBe(true);
    const host = readFileSync(path.join(DIST, 'bin/pi-runtime-host.js'), 'utf8');
    const rootClosure = closureSources(path.join(DIST, 'index.js'));
    const internalClosure = closureSources(path.join(DIST, 'internal.js'));
    for (const source of [host, ...rootClosure.map(entry => entry.source), ...internalClosure.map(entry => entry.source)]) {
      expect(staticImports(source).filter(name => /pi-todo-runtime|rpiv-todo|rpiv-i18n/.test(name))).toEqual([]);
      expect(source).not.toContain('rpiv-i18n.runtime');
    }
    expect(host.match(/import\(["']#byok-pi-todo-runtime["']\)/g)).toHaveLength(1);
    const todo = readFileSync(path.join(DIST, 'bin/pi-todo-runtime.js'), 'utf8');
    expect(todo).toContain('rpiv-i18n.runtime');
    expect(todo).not.toMatch(/native-modifiers|createRequire|\.node|TypeCompiler|codegen/);
    expect(manifest.dependencies['@juicesharp/rpiv-todo']).toBeUndefined();
  });
});
