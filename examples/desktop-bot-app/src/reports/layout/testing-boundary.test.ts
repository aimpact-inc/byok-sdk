import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// `examples/desktop-bot-app/src/reports/layout/testing.ts` is test-only (docs/spec.md, ADR-056 D2): no runtime source in any
// workspace may import it, so it never reaches a runtime bundle. Every workspace root (`packages/*`, `examples/*`)
// is scanned in full, which covers the desktop Host (`examples/desktop-bot-app/src`) and the NSH renderer
// (`examples/desktop-bot-app/nsh-app`). Test files (`*.test.*`, `*.spec.*`, `__tests__/`) may import it; so may the
// entry itself.
const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
const TESTING_ENTRY = join('examples', 'desktop-bot-app', 'src', 'reports', 'layout', 'testing.ts');
const DESKTOP_RUNTIME_ROOTS = [join('examples', 'desktop-bot-app', 'src'), join('examples', 'desktop-bot-app', 'nsh-app', 'src')];

/** An import, re-export, dynamic import or require of the testing entry, by relative path. */
const TESTING_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"][^'"]*(?:reports\/layout\/testing|report-layout(?:-testing|\/testing))(?:\.[cm]?[jt]sx?)?['"]/;
const SKIP_DIRS = new Set(['node_modules', 'dist', 'target', 'out', 'build', 'coverage', '__tests__']);
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

interface Scan {
  /** Directories walked, relative to `root`. */
  dirs: Set<string>;
  /** Runtime files that import the testing entry, relative to `root`. */
  offenders: string[];
}

function scan(root: string, workspaceDirs: readonly string[], exempt: readonly string[] = []): Scan {
  const result: Scan = { dirs: new Set(), offenders: [] };
  const walk = (dir: string): void => {
    result.dirs.add(relative(root, dir));
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (!SKIP_DIRS.has(name) && !name.startsWith('.')) walk(path);
        continue;
      }
      const rel = relative(root, path);
      if (!SOURCE.test(name) || TEST_FILE.test(name) || exempt.includes(rel)) continue;
      if (TESTING_IMPORT.test(readFileSync(path, 'utf8'))) result.offenders.push(rel);
    }
  };
  for (const dir of workspaceDirs) walk(join(root, dir));
  return result;
}

/** Workspace package directories from the root manifest's `workspaces` globs (`<dir>/*` only, as the repo uses). */
function workspaceDirs(root: string): string[] {
  const { workspaces } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { workspaces: string[] };
  return workspaces.flatMap((pattern) => {
    if (!pattern.endsWith('/*')) throw new Error(`unsupported workspace pattern ${pattern}`);
    const parent = pattern.slice(0, -2);
    return readdirSync(join(root, parent))
      .map((name) => join(parent, name))
      .filter((dir) => statSync(join(root, dir)).isDirectory());
  });
}

describe('report-layout testing entry boundary', () => {
  it('no runtime source in any workspace imports the testing entry', () => {
    const dirs = workspaceDirs(repoRoot);
    const result = scan(repoRoot, dirs, [TESTING_ENTRY]);
    // The two desktop runtimes are the main consumers; fail loudly if a layout change stops them being scanned.
    for (const runtimeRoot of DESKTOP_RUNTIME_ROOTS) expect(result.dirs.has(runtimeRoot)).toBe(true);
    expect(result.offenders).toEqual([]);
  });

  it('rejects a runtime import and allows the same import from a test, at the same path', () => {
    const root = mkdtempSync(join(tmpdir(), 'report-layout-boundary-'));
    try {
      const src = join(root, 'examples', 'app', 'src');
      mkdirSync(join(src, '__tests__'), { recursive: true });
      const forms = [
        `import { VALID_SPEC } from './reports/layout/testing.ts';`,
        `export { VALID_SPEC } from "./reports/layout/testing.ts";`,
        `const fixtures = await import('../reports/layout/testing.ts');`,
        `import '../../../examples/desktop-bot-app/src/reports/layout/testing.js';`,
      ];
      forms.forEach((line, i) => writeFileSync(join(src, `runtime${i}.ts`), `${line}\n`));
      writeFileSync(join(src, 'view.test.tsx'), `${forms[0]}\n`);
      writeFileSync(join(src, '__tests__', 'helper.ts'), `${forms[0]}\n`);
      // Mentions that are not imports stay legal (a build entry list, prose).
      writeFileSync(join(src, 'build.config.ts'), `export const entry = ['src/reports/layout/testing.ts'];\n`);
      writeFileSync(join(src, 'clean.ts'), `import { REPORT_LIMITS } from './reports/layout/report-layout.ts';\n`);

      const result = scan(root, [join('examples', 'app')]);
      expect(result.offenders.map((path) => path.split(sep).join('/')).sort()).toEqual([
        'examples/app/src/runtime0.ts',
        'examples/app/src/runtime1.ts',
        'examples/app/src/runtime2.ts',
        'examples/app/src/runtime3.ts',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
