#!/usr/bin/env node
/**
 * Idempotent Stage E (#3526) package migration engine.
 *
 * Implements the 5-phase state-convergent pipeline:
 *   Phase 0: Pre-flight plan resolution & fail-closed unmapped-file / collision detection.
 *   Phase 1: State-convergent `git mv` (no-op if already moved; fail closed if both exist).
 *   Phase 2: TypeScript AST exact-offset specifier rewrites, lexical-scope-aware renames,
 *            duplicate-constant collapses, and `remove` deletions.
 *   Phase 3: Deterministic `package.json` (AST-derived internal deps intersected with
 *            `byok-rust-architecture.toml` + `typescriptDirections`, fail closed on
 *            forbidden edges), `tsconfig*.json`, `tsup.config.ts`, `vitest.config.ts`,
 *            `LICENSE`, allowlist public barrels, and empty dissolved package pruning.
 *   Phase 4: CLI gates (`--dry-run`, `--check`, `--report-unused`, `--root <dir>`).
 *
 * Zero new dependencies: Node built-ins + workspace-installed `typescript/unstable/sync`.
 */

import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { API } from 'typescript/unstable/sync';
import { SyntaxKind as K } from 'typescript/unstable/ast';
import { readArchitecture } from '../architecture/package-directions.mjs';
import { parsePublicNameMap } from '../api-surface/public-name-map.mjs';
import {
  defaultPlan,
  HAND_PORTED_PRAGMA,
  MANUAL_BARREL_PRAGMA,
} from './migration-plan.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, '..', '..');

const CODE_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST_FILE_RE = /\.(?:test|spec|test-support)\.[^.]+$/;
const SKIP_SCAN_DIRS = new Set(['node_modules', 'dist', '.git', '.wrangler', 'target', '.nsh']);
const SKIP_AST_DIR_SEGMENTS = new Set(['node_modules', 'dist', 'vendor', '.git', '.wrangler', 'target', '.nsh', 'upgrade-history']);
const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const toPosix = (p) => p.split(path.sep).join('/');

function normalizeLf(text) {
  return text.replaceAll('\r\n', '\n');
}

function isCodeFile(relPath) {
  return CODE_EXT_RE.test(relPath);
}

function isDeclarationFile(relPath) {
  return /\.d\.[cm]?ts$/.test(relPath);
}

function isTestOrFixtureFile(relPath) {
  return TEST_FILE_RE.test(relPath) || relPath.includes('/__tests__/') || relPath.includes('/fixtures/');
}

function isProdSourceFile(relPath) {
  return isCodeFile(relPath) && !isTestOrFixtureFile(relPath);
}

function packageOfPath(relPath) {
  const m = /^packages\/([^/]+)\//.exec(relPath);
  return m ? m[1] : undefined;
}

function packageNameFromSpecifier(specifier) {
  return specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
}

function hasPragma(content, pragma) {
  if (typeof content !== 'string') return false;
  return content.slice(0, 1024).includes(pragma);
}

function isHandPorted(relPath, content, plan) {
  const set = plan.handPortedModules instanceof Set ? plan.handPortedModules : new Set(plan.handPortedModules ?? []);
  return set.has(relPath) || hasPragma(content, HAND_PORTED_PRAGMA);
}

function isManualBarrel(relPath, content, plan) {
  const set = plan.manualBarrels instanceof Set ? plan.manualBarrels : new Set(plan.manualBarrels ?? []);
  return set.has(relPath) || hasPragma(content, MANUAL_BARREL_PRAGMA);
}

function walkRepoFiles(root, subdirs = ['packages', 'examples', 'scripts']) {
  const files = [];
  const visit = (absDir, relPrefix) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (SKIP_SCAN_DIRS.has(entry.name)) continue;
      const abs = path.join(absDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(abs, rel);
      else if (entry.isFile()) files.push(rel);
    }
  };
  for (const dir of subdirs) visit(path.join(root, dir), dir);
  return files.sort(compareStrings);
}

function gitTrackedFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' });
    return new Set(out.split('\n').filter(Boolean));
  } catch {
    return new Set();
  }
}

/**
 * Parses repository-relative files using TypeScript's native AST API.
 * Only passes in-memory overrides for files that differ from disk (`overrideContents`);
 * returning `undefined` for unmodified disk files lets tsgo read directly in native Go.
 */
function parseVirtualSources(root, relFiles, overrideContents = new Map()) {
  if (relFiles.length === 0) return new Map();
  const rootPosix = toPosix(path.resolve(root));
  const absByRel = new Map();
  const overridesByAbs = new Map();
  const absFiles = [];
  for (const rel of relFiles) {
    const abs = `${rootPosix}/${rel}`;
    if (overrideContents.has(rel)) {
      overridesByAbs.set(abs, overrideContents.get(rel));
    } else if (!existsSync(path.join(root, rel))) {
      continue;
    }
    absByRel.set(rel, abs);
    absFiles.push(abs);
  }
  if (absFiles.length === 0) return new Map();

  const config = `${rootPosix}/.stage-e-migrate.tsconfig.json`;
  const configText = JSON.stringify({
    compilerOptions: { noResolve: true, noLib: true, allowJs: true, jsx: 'preserve' },
    files: absFiles,
  });
  const api = new API({
    cwd: root,
    fs: {
      readFile: (file) => {
        const key = toPosix(file);
        if (key === config) return configText;
        return overridesByAbs.has(key) ? overridesByAbs.get(key) : undefined;
      },
      fileExists: (file) => {
        const key = toPosix(file);
        if (key === config) return true;
        return overridesByAbs.has(key) ? true : undefined;
      },
    },
  });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    const program = snapshot.getProject(config)?.program;
    if (!program) throw new Error('TypeScript did not open the Stage E migration AST project');
    const result = new Map();
    for (const [rel, abs] of absByRel) {
      const sf = program.getSourceFile(abs);
      if (sf) result.set(rel, sf);
    }
    return result;
  } finally {
    api.close();
  }
}

function bindingNames(name) {
  if (!name) return [];
  if (name.kind === K.Identifier) return [name.text];
  if (name.elements) {
    return name.elements.flatMap((el) => (el.name ? bindingNames(el.name) : []));
  }
  return [];
}

function hasModifier(node, kind) {
  return Boolean(node.modifiers?.some((m) => m.kind === kind));
}

function isTypeOnlyDeclaration(node) {
  return node.kind === K.InterfaceDeclaration || node.kind === K.TypeAliasDeclaration;
}

function extractDynamicSymbols(sf, callNode) {
  const syms = new Set();
  const addFromBinding = (nameNode) => {
    if (!nameNode) return;
    if (nameNode.kind === K.ObjectBindingPattern) {
      for (const el of nameNode.elements ?? []) {
        const prop = el.propertyName?.text ?? (el.name?.kind === K.Identifier ? el.name.text : undefined);
        if (prop) syms.add(prop);
      }
    } else if (nameNode.kind === K.Identifier) {
      const walk = (n) => {
        if (!n) return;
        if (
          n.kind === K.PropertyAccessExpression &&
          n.expression?.kind === K.Identifier &&
          n.expression.text === nameNode.text &&
          n.name?.text
        ) {
          syms.add(n.name.text);
        }
        n.forEachChild(walk);
      };
      walk(sf);
    }
  };

  // Pattern: `import('...').then(({ a }) => ...)`
  if (
    callNode.parent?.kind === K.PropertyAccessExpression &&
    callNode.parent.name?.text === 'then' &&
    callNode.parent.parent?.kind === K.CallExpression
  ) {
    const cb = callNode.parent.parent.arguments?.[0];
    if (cb && (cb.kind === K.ArrowFunction || cb.kind === K.FunctionExpression) && cb.parameters?.[0]) {
      addFromBinding(cb.parameters[0].name);
    }
    return syms;
  }

  // Pattern: `const { a } = await import('...')`, `const ns = await import('...')`, `(await import('...')).a`
  let cur = callNode.parent;
  while (cur?.kind === K.AwaitExpression || cur?.kind === K.ParenthesizedExpression) cur = cur.parent;
  if (cur?.kind === K.VariableDeclaration) {
    addFromBinding(cur.name);
  } else if (
    cur?.kind === K.PropertyAccessExpression &&
    cur.name?.text &&
    !['then', 'catch', 'finally'].includes(cur.name.text)
  ) {
    syms.add(cur.name.text);
  } else if (
    cur?.kind === K.ArrayLiteralExpression &&
    cur.parent?.kind === K.CallExpression &&
    cur.parent.expression?.kind === K.PropertyAccessExpression &&
    cur.parent.expression.name?.text === 'all'
  ) {
    // Pattern: `const [..., sdk] = await Promise.all([..., import('...')])`
    const idx = cur.elements.indexOf(callNode);
    let p = cur.parent.parent;
    while (p?.kind === K.AwaitExpression || p?.kind === K.ParenthesizedExpression) p = p.parent;
    if (idx >= 0 && p?.kind === K.VariableDeclaration && p.name?.kind === K.ArrayBindingPattern) {
      const el = p.name.elements[idx];
      if (el?.name) addFromBinding(el.name);
    }
  }
  return syms;
}

/** Extracts top-level exported declarations, forwards, star exports, and module imports from an AST. */
function inspectSourceFile(sf) {
  const declared = new Map(); // name -> { kind: 'value' | 'type', node }
  const forwards = new Map(); // exportedName -> { specifier, name, isTypeOnly }
  const stars = []; // { specifier, isTypeOnly }
  const imports = []; // { specifier, symbols: [{ imported, local, isTypeOnly }], form, node }
  let hasNonExportStmt = false;

  for (const stmt of sf.statements) {
    if (stmt.kind === K.ExportDeclaration) {
      const spec = stmt.moduleSpecifier?.text;
      const clause = stmt.exportClause;
      if (!clause && spec) {
        stars.push({ specifier: spec, isTypeOnly: Boolean(stmt.isTypeOnly) });
        imports.push({
          specifier: spec,
          symbols: [{ imported: '*', local: '*', isTypeOnly: Boolean(stmt.isTypeOnly) }],
          form: 'export',
          node: stmt,
        });
      } else if (clause?.kind === K.NamespaceExport && spec) {
        forwards.set(clause.name.text, { specifier: spec, name: '*', isTypeOnly: Boolean(stmt.isTypeOnly) });
        imports.push({
          specifier: spec,
          symbols: [{ imported: '*', local: clause.name.text, isTypeOnly: Boolean(stmt.isTypeOnly) }],
          form: 'export',
          node: stmt,
        });
      } else if (clause?.kind === K.NamedExports) {
        const syms = [];
        for (const el of clause.elements) {
          const orig = el.propertyName?.text ?? el.name.text;
          const exported = el.name.text;
          const isType = Boolean(stmt.isTypeOnly || el.isTypeOnly);
          if (spec) {
            forwards.set(exported, { specifier: spec, name: orig, isTypeOnly: isType });
            syms.push({ imported: orig, local: exported, isTypeOnly: isType });
          } else {
            declared.set(exported, { kind: isType ? 'type' : 'value', node: stmt, localName: orig });
          }
        }
        if (spec) imports.push({ specifier: spec, symbols: syms, form: 'export', node: stmt });
      }
      continue;
    }

    hasNonExportStmt = true;

    if (stmt.kind === K.ImportDeclaration) {
      const spec = stmt.moduleSpecifier?.text;
      if (spec) {
        const syms = [];
        const clause = stmt.importClause;
        if (!clause) {
          syms.push({ imported: '(side effect)', local: '', isTypeOnly: false });
        } else {
          if (clause.name) {
            syms.push({ imported: 'default', local: clause.name.text, isTypeOnly: Boolean(clause.isTypeOnly) });
          }
          if (clause.namedBindings?.kind === K.NamespaceImport) {
            syms.push({ imported: '*', local: clause.namedBindings.name.text, isTypeOnly: Boolean(clause.isTypeOnly) });
          } else if (clause.namedBindings?.kind === K.NamedImports) {
            for (const el of clause.namedBindings.elements) {
              syms.push({
                imported: el.propertyName?.text ?? el.name.text,
                local: el.name.text,
                isTypeOnly: Boolean(clause.isTypeOnly || el.isTypeOnly),
              });
            }
          }
        }
        imports.push({ specifier: spec, symbols: syms, form: 'import', node: stmt });
      }
    } else if (stmt.kind === K.ExportAssignment) {
      declared.set('default', { kind: 'value', node: stmt });
    } else if (hasModifier(stmt, K.ExportKeyword)) {
      if (hasModifier(stmt, K.DefaultKeyword)) {
        declared.set('default', { kind: isTypeOnlyDeclaration(stmt) ? 'type' : 'value', node: stmt });
      } else if (stmt.kind === K.VariableStatement) {
        for (const decl of stmt.declarationList.declarations) {
          for (const name of bindingNames(decl.name)) {
            declared.set(name, { kind: 'value', node: stmt });
          }
        }
      } else if (stmt.name?.text) {
        declared.set(stmt.name.text, { kind: isTypeOnlyDeclaration(stmt) ? 'type' : 'value', node: stmt });
      }
    }
  }

  // Also walk for dynamic imports, require(), and import('...') type nodes.
  const visitNested = (node) => {
    if (node.kind === K.ImportType && node.argument?.literal?.kind === K.StringLiteral) {
      let qual = node.qualifier;
      while (qual?.left) qual = qual.left;
      imports.push({
        specifier: node.argument.literal.text,
        symbols: [{ imported: qual?.text ?? '*', local: qual?.text ?? '*', isTypeOnly: true }],
        form: 'import-type',
        node,
      });
    } else if (
      node.kind === K.CallExpression &&
      node.expression.kind === K.ImportKeyword &&
      (node.arguments[0]?.kind === K.StringLiteral || node.arguments[0]?.kind === K.NoSubstitutionTemplateLiteral)
    ) {
      imports.push({
        specifier: node.arguments[0].text,
        symbols: [{ imported: '*', local: '*', isTypeOnly: false }],
        form: 'dynamic-import',
        node,
      });
    } else if (
      node.kind === K.CallExpression &&
      node.expression.kind === K.Identifier &&
      node.expression.text === 'require' &&
      node.arguments[0]?.kind === K.StringLiteral
    ) {
      imports.push({
        specifier: node.arguments[0].text,
        symbols: [{ imported: '*', local: '*', isTypeOnly: false }],
        form: 'require',
        node,
      });
    }
    node.forEachChild(visitNested);
  };
  visitNested(sf);

  const barrel = sf.statements.length > 0 && !hasNonExportStmt;
  return { declared, forwards, stars, imports, barrel };
}

function buildHomeResolver(homes) {
  const entries = new Map();
  for (const [pkg, groups] of Object.entries(homes)) {
    for (const [home, patterns] of Object.entries(groups)) {
      for (const pattern of patterns) {
        entries.set(`packages/${pkg}/src/${pattern}`, home);
      }
    }
  }
  return {
    entries,
    homeOf(relPath) {
      if (entries.has(relPath)) return entries.get(relPath);
      for (let end = relPath.lastIndexOf('/'); end > 0; end = relPath.lastIndexOf('/', end - 1)) {
        const hit = entries.get(relPath.slice(0, end + 1));
        if (hit !== undefined) return hit;
      }
      return undefined;
    },
  };
}

function matchPrefixMap(mapObj, relPath) {
  if (!mapObj) return undefined;
  if (Object.hasOwn(mapObj, relPath)) return { key: relPath, value: mapObj[relPath], isDir: false };
  let bestKey = null;
  for (const key of Object.keys(mapObj)) {
    if (!key.endsWith('/')) continue;
    if (relPath.startsWith(key) && (bestKey === null || key.length > bestKey.length)) {
      bestKey = key;
    }
  }
  if (bestKey !== null) return { key: bestKey, value: mapObj[bestKey], isDir: true };
  return undefined;
}

function resolveRelativeCandidate(fromRel, specifier, existsFn) {
  if (!specifier.startsWith('.')) return undefined;
  const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  const stem = joined.replace(/\.(?:d\.[cm]?ts|[cm]?js)$/, '');
  const candidates = [
    joined,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    `${stem}.cts`,
    `${stem}.d.ts`,
    `${stem}.mjs`,
    `${stem}.js`,
    `${joined}/index.ts`,
    `${joined}/index.tsx`,
    `${joined}/index.js`,
    `${joined}/index.mjs`,
  ];
  for (const candidate of candidates) {
    if (existsFn(candidate)) return candidate;
  }
  return undefined;
}

function buildDirectionGraph(archDirections, extraDirections) {
  const deps = new Map();
  for (const [pkg, internal] of archDirections) {
    deps.set(pkg, new Set(internal));
  }
  for (const rule of extraDirections ?? []) {
    if (!deps.has(rule.from)) deps.set(rule.from, new Set());
    deps.get(rule.from).add(rule.to);
  }
  const canReach = (from, to, seen = new Set()) => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const next of deps.get(from) ?? []) {
      if (canReach(next, to, seen)) return true;
    }
    return false;
  };
  const isAllowed = (from, to, symbol) => {
    if (from === to) return true;
    if (archDirections.get(from)?.includes(to)) return true;
    return (extraDirections ?? []).some(
      (rule) => rule.from === from && rule.to === to && (rule.symbols ? rule.symbols.includes(symbol) : true),
    );
  };
  return { deps, canReach, isAllowed };
}

/** Computes a POSIX relative import path preserving the style (`.js`, `.mjs`, `.json`, `.ts`, or extensionless). */
function formatRelativeSpecifier(fromFile, toFile, originalSpecifier) {
  let rel = path.posix.relative(path.posix.dirname(fromFile), toFile);
  if (!rel.startsWith('.')) rel = `./${rel}`;
  const keepExactExt = /\.(?:json|sql|md|txt|jsonl|ndjson|mjs|cjs)$/.test(toFile);
  if (keepExactExt) return rel;
  // `examples/desktop-bot-app` and `nsh-app` use `moduleResolution: "Bundler"` +
  // `rewriteRelativeImportExtensions` and NSH/QuickJS exact `.ts`/`.tsx` paths.
  if (fromFile.startsWith('examples/desktop-bot-app/') && /\.(?:[cm]?ts|tsx)$/.test(toFile)) {
    return rel;
  }

  const hadJsExt = /\.(?:[cm]?js)$/.test(originalSpecifier);
  const hadTsExt = /\.(?:[cm]?ts|tsx)$/.test(originalSpecifier);
  const hadNoExt = !/\.(?:[cm]?[jt]s|[jt]sx|d\.[cm]?ts|json|sql|md|txt|jsonl|ndjson)$/i.test(path.posix.basename(originalSpecifier));
  if (hadJsExt) return rel.replace(/\.(?:tsx?|d\.ts)$/, '.js').replace(/\.mts$/, '.mjs').replace(/\.cts$/, '.cjs');
  if (hadTsExt) {
    // Workspace `.ts` sources under `packages/` (outside `tests/nsh-quickjs/`) cannot keep `.ts` imports without `allowImportingTsExtensions`.
    if (fromFile.startsWith('packages/') && /\.(?:[cm]?ts|tsx)$/.test(fromFile) && !fromFile.includes('/tests/nsh-quickjs/')) {
      return rel.replace(/\.(?:tsx?|d\.ts)$/, '.js').replace(/\.mts$/, '.mjs').replace(/\.cts$/, '.cjs');
    }
    return rel;
  }
  if (hadNoExt) return rel.replace(/\.(?:tsx?|[cm]?js|d\.ts)$/, '');
  return rel.replace(/\.(?:tsx?|d\.ts)$/, '.js');
}

function applyTextEdits(text, edits) {
  if (edits.length === 0) return text;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i].end > sorted[i - 1].start) {
      throw new Error(`Overlapping AST text edits at [${sorted[i].start}, ${sorted[i].end}] vs [${sorted[i - 1].start}, ${sorted[i - 1].end}]`);
    }
  }
  let out = text;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
}

/** Collects all top-level declared & imported identifier names in a SourceFile. */
function collectTopLevelBindings(sf) {
  const names = new Set();
  for (const stmt of sf.statements) {
    if (stmt.kind === K.ImportDeclaration) {
      const clause = stmt.importClause;
      if (clause?.name) names.add(clause.name.text);
      if (clause?.namedBindings?.kind === K.NamespaceImport) names.add(clause.namedBindings.name.text);
      if (clause?.namedBindings?.kind === K.NamedImports) {
        for (const el of clause.namedBindings.elements) names.add(el.name.text);
      }
    } else if (stmt.kind === K.VariableStatement) {
      for (const decl of stmt.declarationList.declarations) {
        for (const n of bindingNames(decl.name)) names.add(n);
      }
    } else if (
      (stmt.kind === K.FunctionDeclaration ||
        stmt.kind === K.ClassDeclaration ||
        stmt.kind === K.InterfaceDeclaration ||
        stmt.kind === K.TypeAliasDeclaration ||
        stmt.kind === K.EnumDeclaration ||
        stmt.kind === K.ModuleDeclaration) &&
      stmt.name?.text
    ) {
      names.add(stmt.name.text);
    }
  }
  return names;
}

function collectBlockScopeBindings(block) {
  const names = new Set();
  for (const stmt of block.statements ?? []) {
    if (stmt.kind === K.VariableStatement) {
      for (const decl of stmt.declarationList.declarations) {
        for (const n of bindingNames(decl.name)) names.add(n);
      }
    } else if (
      (stmt.kind === K.FunctionDeclaration ||
        stmt.kind === K.ClassDeclaration ||
        stmt.kind === K.InterfaceDeclaration ||
        stmt.kind === K.TypeAliasDeclaration ||
        stmt.kind === K.EnumDeclaration) &&
      stmt.name?.text
    ) {
      names.add(stmt.name.text);
    }
  }
  return names;
}

function isNonReferenceIdentifier(id) {
  const parent = id.parent;
  if (!parent) return false;
  if (parent.kind === K.PropertyAccessExpression && parent.name === id) return true;
  if (parent.kind === K.QualifiedName && parent.right === id) return true;
  if (parent.kind === K.PropertyAssignment && parent.name === id) return true;
  if (parent.kind === K.PropertySignature && parent.name === id) return true;
  if (parent.kind === K.PropertyDeclaration && parent.name === id) return true;
  if (parent.kind === K.MethodDeclaration && parent.name === id) return true;
  if (parent.kind === K.MethodSignature && parent.name === id) return true;
  if (parent.kind === K.GetAccessor && parent.name === id) return true;
  if (parent.kind === K.SetAccessor && parent.name === id) return true;
  if (parent.kind === K.EnumMember && parent.name === id) return true;
  if (parent.kind === K.BindingElement && parent.propertyName === id) return true;
  if (parent.kind === K.LabeledStatement && parent.label === id) return true;
  if (parent.kind === K.BreakStatement && parent.label === id) return true;
  if (parent.kind === K.ContinueStatement && parent.label === id) return true;
  if (parent.kind === K.ImportSpecifier && (parent.propertyName === id || parent.name === id)) return true;
  // In `export { local as alias }`, `propertyName` is the local reference (must be renamed)
  // while `name` is the exported alias (must not be renamed when `propertyName` is present).
  if (parent.kind === K.ExportSpecifier && parent.propertyName && parent.name === id) return true;
  if (parent.kind === K.JsxAttribute && parent.name === id) return true;
  if (parent.kind === K.Parameter && parent.name === id) return true;
  if (parent.kind === K.MetaProperty) return true;
  return false;
}

/**
 * Lexical-scope-aware identifier renamer over TypeScript AST (never regex).
 * Skips edits overlapping already-edited import/export statements (`skipRanges`),
 * inner-scope shadowed parameters/locals, property accesses, comments, and strings.
 */
function collectLexicalRenameEdits(sf, renames, skipRanges) {
  if (renames.size === 0) return [];
  const edits = [];
  const scopeStack = [];
  const isShadowed = (name) => scopeStack.some((set) => set.has(name));
  const inSkipRange = (start, end) => skipRanges.some((r) => start >= r.start && end <= r.end);

  const visit = (node) => {
    if (!node) return;
    if (node.kind === K.ImportDeclaration) return; // imports are rewritten structurally
    if (node.kind === K.ExportDeclaration && node.moduleSpecifier) return; // re-exports are rewritten structurally

    if (node.kind === K.Identifier) {
      const target = renames.get(node.text);
      if (target && !isShadowed(node.text) && !isNonReferenceIdentifier(node)) {
        const start = node.getStart(sf);
        const end = node.getEnd();
        if (!inSkipRange(start, end)) {
          if (node.parent?.kind === K.ShorthandPropertyAssignment && node.parent.name === node) {
            edits.push({ start, end, replacement: `${node.text}: ${target}` });
          } else if (
            node.parent?.kind === K.ExportSpecifier &&
            !node.parent.propertyName &&
            node.parent.name === node &&
            node.parent.parent?.parent?.moduleSpecifier === undefined
          ) {
            edits.push({ start, end, replacement: target });
          } else {
            edits.push({ start, end, replacement: target });
          }
        }
      }
      return;
    }

    // Push lexical scope for functions, blocks, loops, catch clauses, and generic declarations.
    let pushed = false;
    const scope = new Set();
    if (
      node.kind === K.FunctionDeclaration ||
      node.kind === K.FunctionExpression ||
      node.kind === K.ArrowFunction ||
      node.kind === K.FunctionType ||
      node.kind === K.ConstructorType ||
      node.kind === K.MethodDeclaration ||
      node.kind === K.MethodSignature ||
      node.kind === K.Constructor ||
      node.kind === K.GetAccessor ||
      node.kind === K.SetAccessor
    ) {
      if (node.kind === K.FunctionExpression && node.name?.text) scope.add(node.name.text);
      for (const tp of node.typeParameters ?? []) if (tp.name?.text) scope.add(tp.name.text);
      for (const param of node.parameters ?? []) {
        for (const n of bindingNames(param.name)) scope.add(n);
      }
      if (node.kind === K.FunctionDeclaration && node.name?.text && node.parent?.kind !== K.SourceFile) {
        scope.add(node.name.text);
      }
      if (node.kind === K.FunctionDeclaration && node.name?.text && node.parent?.kind === K.SourceFile) {
        // Visit the top-level declaration name in outer scope BEFORE pushing parameter scope.
        visit(node.name);
        scopeStack.push(scope);
        for (const tp of node.typeParameters ?? []) visit(tp);
        for (const param of node.parameters ?? []) visit(param);
        if (node.type) visit(node.type);
        if (node.body) visit(node.body);
        scopeStack.pop();
        return;
      }
      if (scope.size > 0) {
        scopeStack.push(scope);
        pushed = true;
      }
    } else if (node.kind === K.Block || node.kind === K.CaseBlock) {
      for (const n of collectBlockScopeBindings(node)) scope.add(n);
      if (scope.size > 0) {
        scopeStack.push(scope);
        pushed = true;
      }
    } else if (node.kind === K.ForStatement || node.kind === K.ForInStatement || node.kind === K.ForOfStatement) {
      const init = node.initializer;
      if (init?.kind === K.VariableDeclarationList) {
        for (const d of init.declarations) for (const n of bindingNames(d.name)) scope.add(n);
      }
      if (scope.size > 0) {
        scopeStack.push(scope);
        pushed = true;
      }
    } else if (node.kind === K.CatchClause) {
      if (node.variableDeclaration?.name) {
        for (const n of bindingNames(node.variableDeclaration.name)) scope.add(n);
      }
      if (scope.size > 0) {
        scopeStack.push(scope);
        pushed = true;
      }
    } else if (
      node.kind === K.ClassDeclaration ||
      node.kind === K.InterfaceDeclaration ||
      node.kind === K.TypeAliasDeclaration
    ) {
      if (node.parent?.kind === K.SourceFile && node.name?.text) {
        visit(node.name);
        for (const tp of node.typeParameters ?? []) if (tp.name?.text) scope.add(tp.name.text);
        scopeStack.push(scope);
        node.forEachChild((child) => {
          if (child !== node.name) visit(child);
        });
        scopeStack.pop();
        return;
      }
      for (const tp of node.typeParameters ?? []) if (tp.name?.text) scope.add(tp.name.text);
      if (scope.size > 0) {
        scopeStack.push(scope);
        pushed = true;
      }
    }

    node.forEachChild(visit);
    if (pushed) scopeStack.pop();
  };

  visit(sf);
  return edits;
}

/** Checks whether a SourceFile contains any unshadowed lexical reference to a symbol name. */
function hasLexicalReference(sf, targetName, excludedStatement = null) {
  let found = false;
  const scopeStack = [];
  const isShadowed = (name) => scopeStack.some((set) => set.has(name));

  const visit = (node) => {
    if (!node || found || node === excludedStatement) return;
    if (node.kind === K.ImportDeclaration) return;
    if (node.kind === K.ExportDeclaration && node.moduleSpecifier) return;
    if (node.kind === K.Identifier && node.text === targetName && !isShadowed(targetName) && !isNonReferenceIdentifier(node)) {
      found = true;
      return;
    }
    let pushed = false;
    const scope = new Set();
    if (node.kind === K.Block || node.kind === K.CaseBlock) {
      for (const n of collectBlockScopeBindings(node)) scope.add(n);
    } else if (
      node.kind === K.FunctionDeclaration ||
      node.kind === K.FunctionExpression ||
      node.kind === K.ArrowFunction ||
      node.kind === K.MethodDeclaration
    ) {
      for (const param of node.parameters ?? []) for (const n of bindingNames(param.name)) scope.add(n);
    }
    if (scope.size > 0) {
      scopeStack.push(scope);
      pushed = true;
    }
    node.forEachChild(visit);
    if (pushed) scopeStack.pop();
  };
  visit(sf);
  return found;
}

/** Computes a statement deletion span including trailing newline and single-statement leading trivia if blank-separated. */
function statementRemovalSpan(sf, stmt) {
  const text = sf.text;
  let start = stmt.getStart(sf);
  let end = stmt.getEnd();
  // Walk back to start of line if only horizontal whitespace precedes the statement.
  let lineStart = start;
  while (lineStart > 0 && (text[lineStart - 1] === ' ' || text[lineStart - 1] === '\t')) lineStart -= 1;
  if (lineStart === 0 || text[lineStart - 1] === '\n') start = lineStart;
  // Consume one trailing newline so deleting a line doesn't leave extra blank lines.
  if (text[end] === '\r' && text[end + 1] === '\n') end += 2;
  else if (text[end] === '\n') end += 1;
  return { start, end };
}

/** Collects property accesses (`ns.foo`) and `vi.spyOn(ns, 'foo')` targets for a namespace binding. */
function collectNamespaceMemberAccesses(sf, bindingName) {
  const props = new Set();
  const walkProps = (n) => {
    if (!n) return;
    if (
      n.kind === K.PropertyAccessExpression &&
      n.expression?.kind === K.Identifier &&
      n.expression.text === bindingName &&
      n.name?.text
    ) {
      props.add(n.name.text);
    } else if (
      n.kind === K.CallExpression &&
      n.expression?.kind === K.PropertyAccessExpression &&
      n.expression.name?.text === 'spyOn' &&
      n.arguments?.[0]?.kind === K.Identifier &&
      n.arguments[0].text === bindingName &&
      n.arguments?.[1]?.kind === K.StringLiteral
    ) {
      props.add(n.arguments[1].text);
    }
    n.forEachChild(walkProps);
  };
  walkProps(sf);
  return props;
}

/** Formats grouped named import or export statements deterministically. */
function formatImportExportStatements(keyword, groups, quote = "'") {
  const sortedSpecs = [...groups.keys()].sort((a, b) => {
    const aRel = a.startsWith('.');
    const bRel = b.startsWith('.');
    if (aRel !== bRel) return aRel ? 1 : -1;
    return compareStrings(a, b);
  });
  const lines = [];
  for (const spec of sortedSpecs) {
    const rawItems = groups.get(spec);
    // Deduplicate identical (imported, local) keeping value over type if both appear.
    const dedup = new Map();
    for (const item of rawItems) {
      const key = `${item.imported}\0${item.local}`;
      const existing = dedup.get(key);
      if (!existing || (existing.isTypeOnly && !item.isTypeOnly)) {
        dedup.set(key, item);
      }
    }
    const items = [...dedup.values()].sort(
      (a, b) => compareStrings(a.imported, b.imported) || compareStrings(a.local, b.local),
    );
    if (items.length === 0) continue;
    const allType = items.every((i) => i.isTypeOnly);
    const parts = items.map((i) => {
      const prefix = !allType && i.isTypeOnly ? 'type ' : '';
      return i.imported === i.local ? `${prefix}${i.imported}` : `${prefix}${i.imported} as ${i.local}`;
    });
    const kw = allType ? `${keyword} type` : keyword;
    const single = `${kw} { ${parts.join(', ')} } from ${quote}${spec}${quote};`;
    if (single.length <= 100 && parts.length <= 4) {
      lines.push(single);
    } else {
      lines.push(`${kw} {\n${parts.map((p) => `  ${p},`).join('\n')}\n} from ${quote}${spec}${quote};`);
    }
  }
  return lines.join('\n');
}

function targetSpecifier(pkg, subpath) {
  return subpath ? `@byok-sdk/${pkg}/${subpath}` : `@byok-sdk/${pkg}`;
}

function subpathForFile(pkg, relWithinPkg, symbolName, plan) {
  const rules = plan.fileSubpathRules?.[pkg] ?? [];
  for (const rule of rules) {
    if (!rule.match.test(relWithinPkg)) continue;
    if (rule.onlyColliding) {
      // Only route colliding symbols to kernel/{approval,attempt,run}; non-colliding stay on root.
      const matchSub = Object.values(plan.renameResolution?.subpathExports ?? {}).some(
        (entry) => entry.package === pkg && entry.subpath === rule.subpath && entry.name === symbolName,
      );
      if (matchSub) return rule.subpath;
      continue;
    }
    return rule.subpath;
  }
  return '';
}

function renderTsconfigJson(template) {
  const cfg = { extends: '../../tsconfig.json' };
  if (template?.tsconfigLib?.length) {
    cfg.compilerOptions = { lib: [...template.tsconfigLib] };
  }
  cfg.include = ['src'];
  return `${JSON.stringify(cfg, null, 2)}\n`;
}

function renderTsconfigBuildJson(template) {
  const compilerOptions = {
    noEmit: false,
    emitDeclarationOnly: true,
    declaration: true,
    ...(template?.stripInternal ? { stripInternal: true } : {}),
    rootDir: 'src',
    outDir: 'dist',
  };
  const exclude = [
    'src/**/*.test.ts',
    'src/__tests__/**',
    'src/**/__tests__/**',
    'src/fixtures/**',
    ...(template?.tsconfigBuildExclude ?? []),
  ];
  return `${JSON.stringify({ extends: './tsconfig.json', compilerOptions, exclude }, null, 2)}\n`;
}

function formatJsArrayLiteral(items) {
  return `[${items.map((item) => (item instanceof RegExp ? item.toString() : JSON.stringify(item))).join(', ')}]`;
}

function renderTsupConfig(pkg, template, existingPkgFiles) {
  const tsup = template.tsup ?? {};
  const builds = tsup.builds ?? [];
  const filteredBuilds = builds
    .map((b) => {
      const present = b.entry.filter((e) => existingPkgFiles.has(`packages/${pkg}/${e}`));
      return { ...b, entry: present.length > 0 ? present : b.entry.slice(0, 1) };
    })
    .filter((b) => b.entry.length > 0);

  const hasJournalHelper = Boolean(tsup.defineJournalWorker) && existingPkgFiles.has(`packages/${pkg}/scripts/journal-worker-source.ts`);
  const hasWorkspaceExternals = Boolean(tsup.useWorkspaceExternals) && existingPkgFiles.has(`packages/${pkg}/scripts/workspace-externals.ts`);
  const hasClientVersion = Boolean(tsup.defineClientVersion);
  const hasRelayCmd = Boolean(tsup.relayEntryCmdOnSuccess) && existingPkgFiles.has(`packages/${pkg}/src/adapters/npm-acp/relay-entry.ts`);

  const hasSharedNeutralModules = filteredBuilds.some((b) => Boolean(b.sharedNeutralModules?.length));
  const hasInlineWorkspaceSource = filteredBuilds.some((b) => Boolean(b.inlineWorkspaceSource));
  const hasWorkspaceSources = filteredBuilds.some((b) => Boolean(b.workspaceSources)) && existingPkgFiles.has(`packages/${pkg}/scripts/workspace-sources.ts`);

  const imports = [];
  if (hasClientVersion) imports.push(`import { readFileSync } from 'node:fs';`);
  if (hasRelayCmd) imports.push(`import { writeFile } from 'node:fs/promises';`);
  if (hasSharedNeutralModules || hasInlineWorkspaceSource) imports.push(`import path from 'node:path';`);
  if (hasInlineWorkspaceSource) imports.push(`import { fileURLToPath } from 'node:url';`);
  imports.push(`import { defineConfig } from 'tsup';`);
  if (hasJournalHelper) imports.push(`import { journalWorkerSource } from './scripts/journal-worker-source';`);
  if (hasWorkspaceExternals) imports.push(`import { workspaceExternals } from './scripts/workspace-externals';`);
  if (hasWorkspaceSources) imports.push(`import { workspaceSources } from './scripts/workspace-sources';`);

  const preamble = [];
  if (hasClientVersion) {
    preamble.push(
      `const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: unknown };`,
      `if (typeof manifest.version !== 'string') throw new Error('packages/${pkg}/package.json must declare a string version');`,
    );
  }

  const renderBuild = (b) => {
    const lines = [
      `  {`,
      `    entry: ${JSON.stringify(b.entry)},`,
      `    format: ['esm'],`,
      `    target: 'es2022',`,
      `    platform: '${b.platform}',`,
    ];
    if (b.outDir) lines.push(`    outDir: ${JSON.stringify(b.outDir)},`);
    if (b.removeNodeProtocol === false) lines.push(`    removeNodeProtocol: false,`);
    lines.push(
      `    dts: false,`,
      `    sourcemap: true,`,
      `    clean: ${b.clean === false ? 'false' : filteredBuilds.length > 1 ? 'false' : 'true'},`,
    );
    if (hasRelayCmd && b.entry.includes('src/adapters/npm-acp/relay-entry.ts')) {
      lines.push(
        `    async onSuccess() {`,
        `      await writeFile(new URL('./dist/adapters/npm-acp/relay-entry.cmd', import.meta.url), '@node "%~dp0relay-entry.js" %*\\r\\n');`,
        `    },`,
      );
    }
    lines.push(
      `    splitting: ${b.splitting ? 'true' : 'false'},`,
      b.chunkSideEffectTreeshake
        ? `    treeshake: { moduleSideEffects: id => !(/(?:^|\\/)chunk-[^/]+\\.js$/.test(id) || id.startsWith('@byok-sdk/')) },`
        : b.sdkTreeshake
          ? `    treeshake: { moduleSideEffects: id => !id.startsWith('@byok-sdk/') },`
          : `    treeshake: true,`,
      `    minifyWhitespace: true,`,
    );
    if (b.noExternal?.length) lines.push(`    noExternal: ${formatJsArrayLiteral(b.noExternal)},`);
    const plugins = [];
    if (hasWorkspaceExternals && b.useWorkspaceExternals !== false) plugins.push(`workspaceExternals()`);
    if (hasWorkspaceSources && b.workspaceSources) plugins.push(`workspaceSources()`);
    if (b.inlineWorkspaceSource) {
      plugins.push(`{
      name: 'inline-workspace-source',
      setup(build) {
        const packagesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
        build.onResolve({ filter: /^@byok-sdk\\/(kernel|platform|runtime)(\\/internal)?$/ }, args => {
          const [pkg, entry = 'index'] = args.path.slice('@byok-sdk/'.length).split('/');
          return { path: path.join(packagesRoot, pkg, 'src', \`\${entry}.ts\`) };
        });
      },
    }`);
    }
    if (tsup.mcpHttpCorePlugin && existingPkgFiles.has(`packages/${pkg}/src/mcp-server/http.ts`)) {
      plugins.push(`{
      name: 'mcp-http-core-entry',
      setup(build) {
        build.onResolve({ filter: /^\\.\\/index\\.js$/ }, args => {
          if (args.importer.replace(/\\\\/g, '/').endsWith('/src/mcp-server/http.ts')) {
            return { path: './index.js', external: true };
          }
          return undefined;
        });
        build.onResolve({ filter: /^\\.\\.\\/mcp-server\\/(?:http|index)\\.js$/ }, args => {
          if (args.importer.replace(/\\\\/g, '/').endsWith('/src/mcp/loopback-gateway.ts')) {
            return {
              path: args.path.endsWith('/http.js') ? '#byok-mcp-server-http' : '#byok-mcp-server',
              external: true,
              sideEffects: false,
            };
          }
          return undefined;
        });
      },
    }`);
    }
    if (tsup.deviceCliControlPlugin && existingPkgFiles.has(`packages/${pkg}/src/internal/cli-control.ts`)) {
      plugins.push(`{
      name: 'device-cli-control-entry',
      setup(build) {
        build.onResolve({ filter: /\\/util\\/daemon-owner\\.js$/ }, args => {
          if (!args.importer.replace(/\\\\/g, '/').endsWith('/src/internal/cli-control.ts')) {
            return { path: '#byok-device-cli-control', external: true, sideEffects: false };
          }
          return undefined;
        });
      },
    }`);
    }
    if (b.lazyInputImageUploadPlugin && existingPkgFiles.has(`packages/${pkg}/src/input-image-upload.ts`)) {
      plugins.push(`{
      name: 'lazy-input-image-upload',
      setup(build) {
        build.onResolve({ filter: /^\\.\\/input-image-upload\\.js$/ }, args =>
          args.kind === 'dynamic-import' ? { path: args.path, external: true } : undefined);
      },
    }`);
    }
    if (tsup.thinPiBinHelperPlugin && b.entry.includes('src/bin/byok-pi-rpc.ts') && existingPkgFiles.has(`packages/${pkg}/src/bin/byok-pi-rpc.ts`)) {
      plugins.push(`{
      name: 'thin-pi-bin-helper-entry',
      setup(build) {
        build.onResolve({ filter: /^\\.\\.\\/lifecycle\\/sdk-reserved-helper-command\\.js$/ }, args => {
          if (/\\/src\\/bin\\/byok-pi-(?:rpc|prepared|durable)\\.ts$/.test(args.importer.replace(/\\\\/g, '/'))) {
            return { path: '../index.js', external: true };
          }
          return undefined;
        });
      },
    }`);
    }
    if (b.sharedNeutralModules?.length) {
      const pairs = b.sharedNeutralModules
        .filter((rel) => existingPkgFiles.has(`packages/${pkg}/src/${rel}`))
        .map((rel) => `[${JSON.stringify(rel)}, ${JSON.stringify(`./${rel.replace(/\.ts$/, '.js')}`)}]`);
      if (pairs.length > 0) {
        plugins.push(`{
      name: 'shared-neutral-modules',
      setup(build) {
        const shared = new Map<string, string>([${pairs.join(', ')}]);
        const marker = '/packages/${pkg}/src/';
        build.onResolve({ filter: /^\\./ }, args => {
          if (!args.importer) return undefined;
          const resolved = path.posix.normalize(
            path.posix.join(path.posix.dirname(args.importer.replace(/\\\\/g, '/')), args.path.replace(/\\.js$/, '.ts')),
          );
          const idx = resolved.lastIndexOf(marker);
          if (idx < 0) return undefined;
          const target = shared.get(resolved.slice(idx + marker.length));
          return target ? { path: target, external: true } : undefined;
        });
      },
    }`);
      }
    }
    if (plugins.length > 0) lines.push(`    esbuildPlugins: [${plugins.join(', ')}],`);
    if (b.external?.length) lines.push(`    external: ${formatJsArrayLiteral(b.external)},`);
    const defines = [];
    if (hasClientVersion) defines.push(`      __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),`);
    if (hasJournalHelper) defines.push(`      __BYOK_JOURNAL_WORKER_SOURCE__: JSON.stringify(journalWorkerSource()),`);
    if (defines.length > 0) {
      lines.push(`    define: {`, ...defines, `    },`);
    }
    lines.push(
      `    esbuildOptions(options) {`,
      `      options.legalComments = 'inline';`,
      ...(b.chunkNames ? [`      options.chunkNames = ${JSON.stringify(b.chunkNames)};`] : []),
      ...(b.preserveSymlinks ? [`      options.preserveSymlinks = true;`] : []),
      `    },`,
      `  }`,
    );
    return lines.join('\n');
  };

  const head = `${imports.join('\n')}\n${preamble.length > 0 ? `\n${preamble.join('\n')}\n` : ''}`;
  if (filteredBuilds.length === 1) {
    const single = renderBuild(filteredBuilds[0]).replace(/^  /gm, '');
    return `${head}\nexport default defineConfig(${single});\n`;
  }
  return `${head}\nexport default defineConfig([\n${filteredBuilds.map(renderBuild).join(',\n')},\n]);\n`;
}

function renderVitestConfig(pkg, template, existingPkgFiles) {
  const v = template.vitest ?? { globalSetup: true };
  const hasExclude = Boolean(v.exclude?.length);
  const hasClientVersion = Boolean(v.defineClientVersion);
  const journalHelperPath = typeof v.defineJournalWorker === 'string'
    ? v.defineJournalWorker
    : v.defineJournalWorker ? './scripts/journal-worker-source' : undefined;
  const hasJournalHelper = Boolean(journalHelperPath) && existingPkgFiles.has(
    path.posix.normalize(path.posix.join(`packages/${pkg}`, `${journalHelperPath}.ts`)),
  );
  const selfAliases = (v.selfAlias ?? []).filter((a) =>
    existingPkgFiles.has(path.posix.normalize(path.posix.join(`packages/${pkg}`, a.entry))),
  );
  const setupFiles = (v.setupFiles ?? []).filter((sf) =>
    existingPkgFiles.has(path.posix.normalize(path.posix.join(`packages/${pkg}`, sf))),
  );
  const imports = [];
  if (hasClientVersion) imports.push(`import { readFileSync } from 'node:fs';`);
  if (selfAliases.length > 0) imports.push(`import { fileURLToPath } from 'node:url';`);
  imports.push(
    hasExclude
      ? `import { configDefaults, defineConfig } from 'vitest/config';`
      : `import { defineConfig } from 'vitest/config';`,
  );
  if (hasJournalHelper) imports.push(`import { journalWorkerSource } from '${journalHelperPath}';`);

  const preamble = [];
  if (hasClientVersion) {
    preamble.push(
      `const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: unknown };`,
      `if (typeof manifest.version !== 'string') throw new Error('packages/${pkg}/package.json must declare a string version');`,
    );
  }
  const defines = [];
  if (hasClientVersion) defines.push(`    __BYOK_CLIENT_PACKAGE_VERSION__: JSON.stringify(manifest.version),`);
  if (hasJournalHelper) defines.push(`    __BYOK_JOURNAL_WORKER_SOURCE__: JSON.stringify(journalWorkerSource()),`);

  const resolveBlock = selfAliases.length > 0
    ? `  resolve: {\n    alias: [\n${selfAliases.map((a) => `      { find: /^${a.specifier.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}$/, replacement: fileURLToPath(new URL(${JSON.stringify(a.entry)}, import.meta.url)) },`).join('\n')}\n    ],\n  },\n`
    : '';

  const testLines = [];
  if (v.dir) testLines.push(`    dir: ${JSON.stringify(v.dir)},`);
  if (v.globalSetup) testLines.push(`    globalSetup: ['../../scripts/vitest/tmp-root.mjs'],`);
  if (setupFiles.length > 0) testLines.push(`    setupFiles: ${JSON.stringify(setupFiles)},`);
  if (hasExclude) {
    testLines.push(`    exclude: [...configDefaults.exclude, ${v.exclude.map((e) => `'${e}'`).join(', ')}],`);
  }
  if (v.maxWorkers) testLines.push(`    maxWorkers: ${v.maxWorkers},`);
  if (v.testTimeout) testLines.push(`    testTimeout: ${v.testTimeout},`);
  if (v.hookTimeout) testLines.push(`    hookTimeout: ${v.hookTimeout},`);

  const head = `${imports.join('\n')}\n${preamble.length > 0 ? `\n${preamble.join('\n')}\n` : ''}`;
  const defineBlock = defines.length > 0 ? `  define: {\n${defines.join('\n')}\n  },\n` : '';
  return `${head}\nexport default defineConfig({\n${resolveBlock}${defineBlock}  test: {\n${testLines.join('\n')}\n  },\n});\n`;
}

function renderPackageJson(pkg, template, { version, nodeEngine, derivedDeps, derivedDevDeps }) {
  const manifest = {
    name: `@byok-sdk/${pkg}`,
    version,
  };
  if (template.byok) manifest.byok = template.byok;
  manifest.description = template.description;
  manifest.type = 'module';
  manifest.license = 'Apache-2.0';
  manifest.repository = {
    type: 'git',
    url: 'git+https://github.com/aimpact-inc/byok-sdk.git',
    directory: `packages/${pkg}`,
  };
  manifest.bugs = { url: 'https://github.com/aimpact-inc/byok-sdk/issues' };
  manifest.homepage = 'https://github.com/aimpact-inc/byok-sdk#readme';
  manifest.engines = { node: nodeEngine };
  manifest.sideEffects = false;
  manifest.main = './dist/index.js';
  manifest.module = './dist/index.js';
  manifest.types = './dist/index.d.ts';
  if (template.bin) manifest.bin = template.bin;
  manifest.exports = template.exports;
  if (template.imports) manifest.imports = template.imports;
  manifest.files = [...template.files];
  manifest.publishConfig = { access: 'public' };
  manifest.scripts = template.scripts;

  const allDeps = { ...template.externalDependencies };
  for (const dep of derivedDeps) allDeps[`@byok-sdk/${dep}`] = 'workspace:*';
  const sortedDeps = Object.fromEntries(Object.entries(allDeps).sort(([a], [b]) => compareStrings(a, b)));
  if (Object.keys(sortedDeps).length > 0) manifest.dependencies = sortedDeps;

  if (template.optionalDependencies && Object.keys(template.optionalDependencies).length > 0) {
    manifest.optionalDependencies = Object.fromEntries(
      Object.entries(template.optionalDependencies).sort(([a], [b]) => compareStrings(a, b)),
    );
  }
  if (template.peerDependencies && Object.keys(template.peerDependencies).length > 0) {
    manifest.peerDependencies = Object.fromEntries(
      Object.entries(template.peerDependencies).sort(([a], [b]) => compareStrings(a, b)),
    );
  }
  if (template.peerDependenciesMeta && Object.keys(template.peerDependenciesMeta).length > 0) {
    manifest.peerDependenciesMeta = template.peerDependenciesMeta;
  }

  const allDevDeps = { ...(template.devDependencies ?? {}) };
  for (const dep of derivedDevDeps) {
    const name = `@byok-sdk/${dep}`;
    if (!sortedDeps[name]) allDevDeps[name] = 'workspace:*';
  }
  const sortedDevDeps = Object.fromEntries(Object.entries(allDevDeps).sort(([a], [b]) => compareStrings(a, b)));
  if (Object.keys(sortedDevDeps).length > 0) manifest.devDependencies = sortedDevDeps;

  return `${JSON.stringify(manifest, null, 2)}\n`;
}

function renderAllowlistBarrel(barrelPath, entriesBySource) {
  const lines = [
    '// Generated by scripts/stage-e/migrate.mjs — allowlist public barrel.',
  ];
  const sortedSources = [...entriesBySource.keys()].sort(compareStrings);
  for (const srcRel of sortedSources) {
    const items = entriesBySource.get(srcRel);
    const values = [...items.values].sort(compareStrings);
    const types = [...items.types].sort(compareStrings);
    const spec = formatRelativeSpecifier(barrelPath, srcRel, './index.js');
    if (values.length > 0) {
      if (values.length <= 4 && values.join(', ').length <= 72) {
        lines.push(`export { ${values.join(', ')} } from '${spec}';`);
      } else {
        lines.push(`export {\n${values.map((v) => `  ${v},`).join('\n')}\n} from '${spec}';`);
      }
    }
    if (types.length > 0) {
      if (types.length <= 4 && types.join(', ').length <= 72) {
        lines.push(`export type { ${types.join(', ')} } from '${spec}';`);
      } else {
        lines.push(`export type {\n${types.map((t) => `  ${t},`).join('\n')}\n} from '${spec}';`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Loads repo-local `package-homes.mjs` and optional `migration-plan.mjs` with cache busting for test isolation. */
async function loadRepoAuthorities(root, planOverride) {
  const homesPath = path.join(root, 'scripts/architecture/package-homes.mjs');
  if (!existsSync(homesPath)) throw new Error(`Missing ${homesPath}`);
  const bust = `?t=${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const { homes } = await import(`${pathToFileURL(homesPath).href}${bust}`);

  const archPath = path.join(root, 'scripts/architecture/byok-rust-architecture.toml');
  if (!existsSync(archPath)) throw new Error(`Missing ${archPath}`);
  const archDirections = readArchitecture(readFileSync(archPath, 'utf8'));

  const tsvPath = path.join(root, 'scripts/api-surface/public-name-map.tsv');
  if (!existsSync(tsvPath)) throw new Error(`Missing ${tsvPath}`);
  const nameMap = parsePublicNameMap(readFileSync(tsvPath, 'utf8'), 'scripts/api-surface/public-name-map.tsv');
  if (nameMap.errors.length > 0) {
    throw new Error(`Invalid public-name-map.tsv:\n${nameMap.errors.slice(0, 10).join('\n')}`);
  }

  let plan = planOverride;
  if (!plan) {
    const repoPlanPath = path.join(root, 'scripts/stage-e/migration-plan.mjs');
    if (existsSync(repoPlanPath) && path.resolve(repoPlanPath) !== path.resolve(scriptDir, 'migration-plan.mjs')) {
      const mod = await import(`${pathToFileURL(repoPlanPath).href}${bust}`);
      plan = mod.defaultPlan ?? mod;
    } else {
      plan = defaultPlan;
    }
  }
  return { homes, archDirections, nameMap, plan };
}

/**
 * Executes the 5-phase migration pipeline (virtually for `--dry-run`/`--check`,
 * and atomically committing to disk + git when executing).
 */
export async function runMigration({
  root = defaultRoot,
  dryRun = false,
  check = false,
  reportUnused = false,
  plan: planOverride = undefined,
} = {}) {
  const absRoot = path.resolve(root);
  const { homes, archDirections, nameMap, plan } = await loadRepoAuthorities(absRoot, planOverride);
  const oldPkgSet = new Set(plan.OLD_PACKAGES);
  const targetPkgSet = new Set(plan.TARGET_PACKAGES);
  const { homeOf, entries: homeEntries } = buildHomeResolver(homes);
  const { canReach, isAllowed } = buildDirectionGraph(archDirections, plan.typescriptDirections);

  // Discover all existing workspace files and preload contents into virtual memory.
  const initialFiles = walkRepoFiles(absRoot, ['packages', 'examples', 'scripts']);
  const initialSet = new Set(initialFiles);
  const trackedSet = gitTrackedFiles(absRoot);
  const virtualFiles = new Map();
  const readDisk = (rel) => {
    if (!virtualFiles.has(rel)) {
      const abs = path.join(absRoot, rel);
      if (existsSync(abs) && statSync(abs).isFile()) {
        virtualFiles.set(rel, readFileSync(abs, 'utf8'));
      }
    }
    return virtualFiles.get(rel);
  };

  const shouldRewriteAst = (rel) => {
    if (!isCodeFile(rel) || isDeclarationFile(rel)) return false;
    if (rel.startsWith('scripts/stage-e/')) return false;
    const segs = rel.split('/');
    if (segs.some((s) => SKIP_AST_DIR_SEGMENTS.has(s))) return false;
    if (segs.includes('golden')) return false;
    return true;
  };

  // =========================================================================
  // PHASE 0: Pre-flight plan resolution & fail-closed validation
  // =========================================================================
  // Parse all workspace code files ONCE directly from disk (native Go fs) and reuse across Phase 0 & Phase 2!
  const initialCodeFiles = initialFiles.filter((f) => {
    if (shouldRewriteAst(f)) return true;
    const pkg = packageOfPath(f);
    return pkg && oldPkgSet.has(pkg) && f.startsWith(`packages/${pkg}/src/`) && isCodeFile(f);
  });
  const initialAsts = parseVirtualSources(absRoot, initialCodeFiles);
  const preMoveInfo = new Map();
  const preMoveProdSet = new Set();
  for (const [rel, sf] of initialAsts) {
    const pkg = packageOfPath(rel);
    if (pkg && oldPkgSet.has(pkg) && rel.startsWith(`packages/${pkg}/src/`)) {
      preMoveInfo.set(rel, inspectSourceFile(sf));
      if (isProdSourceFile(rel)) preMoveProdSet.add(rel);
    }
  }

  const resolvePreMoveOrigin = (file, name, seen = new Set()) => {
    const info = preMoveInfo.get(file);
    const key = `${file}\0${name}`;
    if (!info || name === '*' || name === '(side effect)' || seen.has(key)) return { file, name };
    if (info.declared.has(name)) {
      const decl = info.declared.get(name);
      if (decl.node.kind === K.ExportDeclaration) {
        const localName = decl.localName ?? name;
        const importedFrom = info.imports.find(
          (imp) => imp.form === 'import' && imp.symbols.some((s) => s.local === localName),
        );
        if (importedFrom) {
          seen.add(key);
          if (!importedFrom.specifier.startsWith('.')) return null;
          const sym = importedFrom.symbols.find((s) => s.local === localName);
          const next = resolveRelativeCandidate(file, importedFrom.specifier, (c) => preMoveInfo.has(c));
          return next && sym ? resolvePreMoveOrigin(next, sym.imported, seen) : null;
        }
      }
      return { file, name };
    }
    seen.add(key);
    const fwd = info.forwards.get(name);
    if (fwd) {
      const next = resolveRelativeCandidate(file, fwd.specifier, (c) => preMoveInfo.has(c));
      return next ? resolvePreMoveOrigin(next, fwd.name, seen) : { file, name };
    }
    for (const star of info.stars) {
      const next = resolveRelativeCandidate(file, star.specifier, (c) => preMoveInfo.has(c));
      if (!next) continue;
      const nextInfo = preMoveInfo.get(next);
      if (nextInfo?.declared.has(name) || nextInfo?.forwards.has(name) || nextInfo?.stars.length) {
        return resolvePreMoveOrigin(next, name, seen);
      }
    }
    return { file, name };
  };

  const resolveTestTargetPackage = (relPath) => {
    const override = matchPrefixMap(plan.testOverrides, relPath);
    if (override) return { target: override.value, reason: 'override' };

    const pkg = packageOfPath(relPath);
    // Co-located unit test outside `__tests__/` and `fixtures/`
    if (!relPath.includes('/__tests__/') && !relPath.includes('/fixtures/')) {
      const sibling = relPath.replace(/\.(?:test|spec)(\.[^.]+)$/, '$1');
      const h = homeOf(sibling) ?? homeOf(relPath);
      if (h && targetPkgSet.has(h)) return { target: h, reason: 'colocated' };
    }
    // Nested `__tests__/` under a homed subdirectory (e.g. `src/adapters/pi/__tests__/*`)
    const beforeTests = relPath.split('/__tests__/')[0];
    if (beforeTests !== relPath && beforeTests !== `packages/${pkg}/src`) {
      const h = homeOf(`${beforeTests}/`);
      if (h && targetPkgSet.has(h)) return { target: h, reason: 'subdir-home' };
    }

    // Primary SUT relative imports (resolving through `entry` barrels)
    const info = preMoveInfo.get(relPath);
    const sutHomes = new Set();
    for (const imp of info?.imports ?? []) {
      if (!imp.specifier.startsWith('.')) continue;
      const resolved = resolveRelativeCandidate(relPath, imp.specifier, (c) => preMoveInfo.has(c));
      if (!resolved || !preMoveProdSet.has(resolved)) continue;
      for (const sym of imp.symbols) {
        const orig = resolvePreMoveOrigin(resolved, sym.imported);
        const h = orig ? homeOf(orig.file) : undefined;
        if (h && h !== 'entry') sutHomes.add(h);
      }
    }
    if (sutHomes.size === 1) {
      const [only] = sutHomes;
      if (targetPkgSet.has(only)) return { target: only, reason: 'single-sut' };
    }
    if (sutHomes.size > 1) {
      const arr = [...sutHomes];
      if (arr.every((h) => targetPkgSet.has(h))) {
        const maximals = arr.filter((h) => arr.every((other) => other === h || canReach(h, other)));
        if (maximals.length === 1) return { target: maximals[0], reason: 'dag-maximal-sut' };
      }
      return { target: undefined, reason: `ambiguous multi-package SUT homes: [${arr.sort().join(', ')}]` };
    }
    return { target: undefined, reason: 'no relative SUT imports' };
  };

  const moves = []; // { from, to, category }
  const dissolvedDeletes = new Set();
  const unmappedFiles = [];
  const dualPathConflicts = [];
  const destinationSources = new Map(); // to -> [from...]
  const dissolvedBarrels = new Set(); // old entry barrel paths

  const planMove = (from, to, category) => {
    if (from === to) return;
    if (!destinationSources.has(to)) destinationSources.set(to, []);
    destinationSources.get(to).push(from);
    if (initialSet.has(from) && initialSet.has(to)) {
      dualPathConflicts.push({ from, to });
    }
    moves.push({ from, to, category });
  };

  const mapAssetOrOverride = (relPath) => {
    if (Object.hasOwn(plan.collisionRenames ?? {}, relPath)) {
      return { to: plan.collisionRenames[relPath], category: 'collision-rename' };
    }
    if (Object.hasOwn(plan.productRelocations ?? {}, relPath)) {
      return { to: plan.productRelocations[relPath], category: 'product-relocation' };
    }
    const asset = matchPrefixMap(plan.assetMoves, relPath);
    if (asset) {
      const to = asset.isDir ? `${asset.value}${relPath.slice(asset.key.length)}` : asset.value;
      return { to, category: 'asset' };
    }
    return undefined;
  };

  for (const relPath of initialFiles) {
    const pkg = packageOfPath(relPath);
    const inOldPkg = pkg !== undefined && oldPkgSet.has(pkg);

    // 1. Check explicit asset/product/plugin moves outside old packages (e.g. ADR-0013 plugins, bot-collaboration personal-host).
    if (!inOldPkg) {
      const mapped = mapAssetOrOverride(relPath);
      if (mapped) {
        planMove(relPath, mapped.to, mapped.category);
        continue;
      }
      // Check files inside kept packages (e.g. `bot-collaboration/src/personal-host-device.ts` -> `cli`)
      if (pkg && relPath.startsWith(`packages/${pkg}/src/`) && isProdSourceFile(relPath)) {
        const h = homeOf(relPath);
        if (h && targetPkgSet.has(h) && h !== pkg) {
          const rest = relPath.slice(`packages/${pkg}/src/`.length);
          planMove(relPath, `packages/${h}/src/${rest}`, 'src');
        }
      }
      continue;
    }

    // 2. Inside a dissolved old package: top-level config/README/LICENSE files are dissolved.
    const relInPkg = relPath.slice(`packages/${pkg}/`.length);
    if (!relInPkg.includes('/') && plan.DISSOLVED_PACKAGE_CONFIG_FILES.has(relInPkg)) {
      dissolvedDeletes.add(relPath);
      continue;
    }

    // 3. Dissolved `entry` barrel (`packages/<old>/src/index.ts`).
    if (homeOf(relPath) === 'entry') {
      dissolvedBarrels.add(relPath);
      dissolvedDeletes.add(relPath);
      continue;
    }

    // 4. Explicit collisionRenames / productRelocations / assetMoves.
    const explicit = mapAssetOrOverride(relPath);
    if (explicit) {
      planMove(relPath, explicit.to, explicit.category);
      continue;
    }

    // 5. Production source files via `package-homes.mjs`.
    if (relPath.startsWith(`packages/${pkg}/src/`) && isProdSourceFile(relPath)) {
      const h = homeOf(relPath);
      if (h && targetPkgSet.has(h)) {
        const rest = relPath.slice(`packages/${pkg}/src/`.length);
        planMove(relPath, `packages/${h}/src/${rest}`, 'src');
      } else {
        unmappedFiles.push({ file: relPath, reason: h ? `home "${h}" has no relocation target` : 'missing from package-homes.mjs' });
      }
      continue;
    }

    // 6. Test/fixture/support code files inside dissolved packages.
    if (relPath.startsWith(`packages/${pkg}/src/`) && isCodeFile(relPath) && isTestOrFixtureFile(relPath)) {
      const routed = resolveTestTargetPackage(relPath);
      if (routed.target) {
        const rest = relPath.slice(`packages/${pkg}/src/`.length);
        planMove(relPath, `packages/${routed.target}/src/${rest}`, `test:${routed.reason}`);
      } else {
        unmappedFiles.push({ file: relPath, reason: `unmapped test (${routed.reason})` });
      }
      continue;
    }

    // 7. Everything else inside a dissolved package fails closed!
    unmappedFiles.push({ file: relPath, reason: 'unmapped file in dissolved package (add to package-homes.mjs or migration-plan.mjs)' });
  }

  moves.sort((a, b) => compareStrings(a.from, b.from));

  const destinationCollisions = [];
  for (const [to, froms] of destinationSources) {
    if (froms.length > 1) destinationCollisions.push({ to, froms: [...froms].sort(compareStrings) });
  }

  // Plan validity errors ALWAYS fail closed (even in `--dry-run`).
  const planErrors = [];
  for (const u of unmappedFiles) planErrors.push(`unmapped file: ${u.file} (${u.reason})`);
  for (const c of destinationCollisions) planErrors.push(`destination collision on ${c.to}: [${c.froms.join(', ')}]`);
  for (const d of dualPathConflicts) planErrors.push(`both old and new paths exist: ${d.from} and ${d.to} (resolve merge conflict before re-running)`);

  if (planErrors.length > 0) {
    return {
      ok: false,
      planErrors,
      blockers: [],
      moves,
      writes: new Map(),
      deletes: dissolvedDeletes,
      summary: { unmappedFiles, destinationCollisions, dualPathConflicts },
    };
  }

  // Build canonical `oldPath -> newPath` map including ALREADY-moved files (for re-runs after `git merge main`).
  const oldToNew = new Map();
  const newToOld = new Map();
  for (const [oldEntry, home] of homeEntries) {
    if (home === 'entry') {
      dissolvedBarrels.add(oldEntry);
      continue;
    }
    if (!targetPkgSet.has(home) || oldEntry.endsWith('/')) continue;
    const pkg = packageOfPath(oldEntry);
    if (!pkg || !oldPkgSet.has(pkg)) continue;
    const rest = oldEntry.slice(`packages/${pkg}/src/`.length);
    const to = plan.collisionRenames?.[oldEntry] ?? `packages/${home}/src/${rest}`;
    oldToNew.set(oldEntry, to);
  }
  for (const [from, to] of Object.entries(plan.collisionRenames ?? {})) oldToNew.set(from, to);
  for (const [from, to] of Object.entries(plan.productRelocations ?? {})) oldToNew.set(from, to);
  for (const [from, to] of Object.entries(plan.assetMoves ?? {})) {
    if (!from.endsWith('/')) oldToNew.set(from, to);
  }
  for (const m of moves) {
    oldToNew.set(m.from, m.to);
    newToOld.set(m.to, m.from);
  }

  // Helper to predict canonical destination of any historical old path (including dir-homed files).
  const canonicalTargetOf = (candidateOldPath) => {
    if (oldToNew.has(candidateOldPath)) return oldToNew.get(candidateOldPath);
    const asset = matchPrefixMap(plan.assetMoves, candidateOldPath);
    if (asset) return asset.isDir ? `${asset.value}${candidateOldPath.slice(asset.key.length)}` : asset.value;
    const pkg = packageOfPath(candidateOldPath);
    if (pkg && oldPkgSet.has(pkg) && candidateOldPath.startsWith(`packages/${pkg}/src/`)) {
      const h = homeOf(candidateOldPath);
      if (h && targetPkgSet.has(h)) {
        const rest = candidateOldPath.slice(`packages/${pkg}/src/`.length);
        return `packages/${h}/src/${rest}`;
      }
    }
    return undefined;
  };

  // =========================================================================
  // PHASE 1 (Virtual): Apply state-convergent moves in memory
  // =========================================================================
  const postMoveFiles = new Set(initialFiles);
  for (const m of moves) {
    const content = readDisk(m.from);
    if (content !== undefined) virtualFiles.set(m.to, content);
    virtualFiles.delete(m.from);
    postMoveFiles.delete(m.from);
    postMoveFiles.add(m.to);
  }
  for (const del of dissolvedDeletes) {
    virtualFiles.delete(del);
    postMoveFiles.delete(del);
  }

  // Snapshot pre-Phase-2 content of every existing file so `writes` tracks exact diffs vs post-move disk state.
  const baselineAfterMoves = new Map();
  const readPostMove = (rel) => {
    if (virtualFiles.has(rel)) return virtualFiles.get(rel);
    if (!postMoveFiles.has(rel)) return undefined;
    const text = readDisk(rel);
    if (text !== undefined) baselineAfterMoves.set(rel, text);
    return text;
  };
  for (const m of moves) {
    if (virtualFiles.has(m.to)) baselineAfterMoves.set(m.to, virtualFiles.get(m.to));
  }

  // Reuse Phase 0 ASTs (content is byte-identical across moves) — zero redundant TS parses!
  const allCodeFiles = [...postMoveFiles].filter(shouldRewriteAst).sort(compareStrings);
  const prodFilesPostMove = allCodeFiles.filter((f) => {
    const pkg = packageOfPath(f);
    return (pkg && f.startsWith(`packages/${pkg}/src/`) && isProdSourceFile(f)) || Object.values(plan.productRelocations ?? {}).includes(f);
  });
  const postMoveAsts = new Map();
  const unparsedCodeFiles = [];
  for (const rel of allCodeFiles) {
    const orig = newToOld.get(rel) ?? rel;
    const sf = initialAsts.get(orig);
    if (sf) postMoveAsts.set(rel, sf);
    else unparsedCodeFiles.push(rel);
  }
  if (unparsedCodeFiles.length > 0) {
    for (const [rel, sf] of parseVirtualSources(absRoot, unparsedCodeFiles, virtualFiles)) {
      postMoveAsts.set(rel, sf);
    }
  }
  const postMoveInfo = new Map();
  for (const [rel, sf] of postMoveAsts) {
    const orig = newToOld.get(rel) ?? rel;
    postMoveInfo.set(rel, preMoveInfo.get(orig) ?? inspectSourceFile(sf));
  }

  // Index live declared symbols per target package (and globally by name) for true post-move origin grounding.
  const liveDeclsByPkgSym = new Map();
  const liveDeclsBySym = new Map();
  for (const rel of prodFilesPostMove) {
    const info = postMoveInfo.get(rel);
    if (!info) continue;
    const pkg = packageOfPath(rel) ?? 'product';
    // Skip root barrels (`src/index.ts`) when locating original declaring files.
    if (pkg !== 'product' && rel === `packages/${pkg}/src/index.ts` && info.barrel) continue;
    for (const [symName, meta] of info.declared) {
      const entry = { file: rel, pkg, kind: meta.kind, node: meta.node, isReexport: meta.node.kind === K.ExportDeclaration };
      const k = `${pkg}\0${symName}`;
      if (!liveDeclsByPkgSym.has(k)) liveDeclsByPkgSym.set(k, []);
      liveDeclsByPkgSym.get(k).push(entry);
      if (!liveDeclsBySym.has(symName)) liveDeclsBySym.set(symName, []);
      liveDeclsBySym.get(symName).push(entry);
    }
  }
  const pickPrimaryDecl = (list) => {
    if (!list || list.length === 0) return undefined;
    // Prefer actual declarations over local re-exports (`export { x };`), then deterministic path order.
    const sorted = [...list].sort((a, b) => Number(a.isReexport) - Number(b.isReexport) || compareStrings(a.file, b.file));
    return sorted[0];
  };

  // Resolve pre-move old package entry exports (`@byok-sdk/<old>[/<subpath>]#name`) to their moved declaring file.
  const preMoveOldEntryOrigins = new Map(); // `${entry}\0${name}` -> newFilePath
  const oldPkgManifests = new Map();
  for (const oldPkg of plan.OLD_PACKAGES) {
    const absManifest = path.join(absRoot, 'packages', oldPkg, 'package.json');
    if (!existsSync(absManifest)) continue;
    const manifest = JSON.parse(readFileSync(absManifest, 'utf8'));
    oldPkgManifests.set(oldPkg, manifest);
    for (const [subKey, expVal] of Object.entries(manifest.exports ?? {})) {
      if (subKey === './package.json') continue;
      const distTarget = typeof expVal === 'string'
        ? expVal
        : expVal?.import ?? expVal?.default ?? expVal?.node?.import ?? expVal?.types;
      if (typeof distTarget !== 'string' || !distTarget.startsWith('./dist/')) continue;
      const srcCandidate = `packages/${oldPkg}/src/${distTarget.slice('./dist/'.length).replace(/\.(?:d\.ts|js)$/, '.ts')}`;
      if (!preMoveInfo.has(srcCandidate)) continue;
      const entryName = subKey === '.' ? `@byok-sdk/${oldPkg}` : `@byok-sdk/${oldPkg}/${subKey.slice(2)}`;
      const entryInfo = preMoveInfo.get(srcCandidate);
      const collectExports = (file, seen = new Set()) => {
        if (seen.has(file)) return [];
        seen.add(file);
        const info = preMoveInfo.get(file);
        if (!info) return [];
        const names = [...info.declared.keys(), ...info.forwards.keys()];
        for (const st of info.stars) {
          const next = resolveRelativeCandidate(file, st.specifier, (c) => preMoveInfo.has(c));
          if (next) names.push(...collectExports(next, seen));
        }
        return names;
      };
      for (const expName of new Set(collectExports(srcCandidate))) {
        const orig = resolvePreMoveOrigin(srcCandidate, expName);
        if (!orig) continue;
        const movedFile = canonicalTargetOf(orig.file) ?? (postMoveFiles.has(orig.file) ? orig.file : undefined);
        if (movedFile) preMoveOldEntryOrigins.set(`${entryName}\0${expName}`, movedFile);
      }
    }
  }

  // =========================================================================
  // PHASE 2: Symbol table, AST specifier rewrites, renames, collapses & removals
  // =========================================================================
  const subpathExports = plan.renameResolution?.subpathExports ?? {};
  const duplicateConstants = plan.renameResolution?.duplicateConstants ?? [];
  const deferredRenames = plan.renameResolution?.deferredRenames ?? new Set();

  // Map duplicate constant `(file, oldName)` -> canonical descriptor
  const dupByFileOldName = new Map();
  const dupByOldName = new Map();
  for (const dc of duplicateConstants) {
    for (const dup of dc.duplicates) {
      dupByFileOldName.set(`${dup.file}\0${dup.oldName}`, dc);
      dupByOldName.set(`${dc.package}\0${dup.oldName}`, dc);
    }
    dupByOldName.set(`${dc.package}\0${dc.canonical.oldName}`, dc);
  }

  const removeSymbolNames = new Set();
  const symbolByEntryAndName = new Map(); // `${entry}\0${name}` -> descriptor
  const symbolByOldName = new Map(); // fallback lookup by symbol name when resolving relative barrels
  const declarationRenames = new Map(); // file -> Map<oldName, newName> (files still needing declaration edit)
  const historicalDeclRenames = new Map(); // file -> Map<oldName, newName> (all TSV renames for caller rewrites)
  const recordDeclRename = (file, oldName, newName, needsDeclEdit = true) => {
    if (!file || oldName === newName) return;
    if (!historicalDeclRenames.has(file)) historicalDeclRenames.set(file, new Map());
    historicalDeclRenames.get(file).set(oldName, newName);
    if (needsDeclEdit) {
      if (!declarationRenames.has(file)) declarationRenames.set(file, new Map());
      declarationRenames.get(file).set(oldName, newName);
    }
  };

  const reverseOldByNew = new Map();
  for (const [oldPath, newPath] of oldToNew) {
    const oldPkg = packageOfPath(oldPath);
    if (!oldPkg) continue;
    if (!reverseOldByNew.has(newPath)) reverseOldByNew.set(newPath, new Set());
    reverseOldByNew.get(newPath).add(oldPkg);
  }
  const historicalOldPkgsOf = (newFile) => {
    const found = new Set(reverseOldByNew.get(newFile) ?? []);
    const targetPkg = packageOfPath(newFile);
    if (targetPkg && newFile.startsWith(`packages/${targetPkg}/src/`)) {
      const rest = newFile.slice(`packages/${targetPkg}/src/`.length);
      for (const oldPkg of plan.OLD_PACKAGES) {
        if (homeOf(`packages/${oldPkg}/src/${rest}`) === targetPkg) {
          found.add(oldPkg);
        }
      }
    }
    return found;
  };
  const pickPrimaryDeclForEntry = (list, entry) => {
    if (!list || list.length === 0) return undefined;
    const entryMatch = /^@byok-sdk\/([^/]+)(?:\/(.+))?$/.exec(entry ?? '');
    const entryPkg = entryMatch?.[1];
    const entrySub = entryMatch?.[2];
    if (entryPkg) {
      const byEntryPkg = list.filter((e) => e.pkg === entryPkg || historicalOldPkgsOf(e.file).has(entryPkg));
      if (byEntryPkg.length > 0) {
        if (entrySub) {
          const bySub = byEntryPkg.filter((e) => {
            const rest = e.file.slice(`packages/${e.pkg}/src/`.length);
            return rest === `${entrySub}.ts` || rest.startsWith(`${entrySub}/`);
          });
          if (bySub.length > 0) return pickPrimaryDecl(bySub);
        }
        return pickPrimaryDecl(byEntryPkg);
      }
    }
    return pickPrimaryDecl(list);
  };

  for (const row of nameMap.tsRows.values()) {
    if (row.decision === 'remove') {
      removeSymbolNames.add(row.name);
      symbolByEntryAndName.set(`${row.entry}\0${row.name}`, {
        decision: 'remove',
        oldName: row.name,
        newName: row.name,
        targetPackage: 'none',
        targetSubpath: '',
        originFile: undefined,
      });
      continue;
    }

    let pkg = row.target_package;
    let newName = row.name;
    let targetSubpath = '';
    let originFile;

    // 1. Check kernel/module subpath collision overrides
    const subOverride = row.rust_path !== '-' ? subpathExports[row.rust_path] : undefined;
    if (row.decision === 'rename' && subOverride) {
      pkg = subOverride.package;
      newName = subOverride.name;
      targetSubpath = subOverride.subpath;
      originFile = subOverride.file;
      if (postMoveFiles.has(originFile)) {
        const info = postMoveInfo.get(originFile);
        const needsDeclEdit = Boolean(info?.declared.has(row.name) && !info.declared.has(newName));
        recordDeclRename(originFile, row.name, newName, needsDeclEdit);
      }
    } else if (row.decision === 'rename' && dupByOldName.has(`${pkg}\0${row.name}`)) {
      // 2. Duplicate-constant collapse
      const dc = dupByOldName.get(`${pkg}\0${row.name}`);
      pkg = dc.package;
      newName = dc.targetName;
      targetSubpath = dc.subpath;
      originFile = dc.canonical.file;
      if (postMoveFiles.has(originFile)) {
        const info = postMoveInfo.get(originFile);
        const needsDeclEdit = Boolean(info?.declared.has(dc.canonical.oldName) && !info.declared.has(newName));
        recordDeclRename(originFile, dc.canonical.oldName, newName, needsDeclEdit);
      }
    } else {
      // 3. Regular rename (unless deferred) or keep name
      const isDeferred = deferredRenames instanceof Set ? deferredRenames.has(`${pkg}::${row.name}`) : false;
      if (row.decision === 'rename' && !isDeferred && row.rust_path !== '-') {
        newName = row.rust_path.split('::').pop();
      }
      // Ground `originFile` and actual owning package in the moved source AST (pre-move barrel trace first,
      // then live declarations in `pkg`, then live declarations matched by historical entry package/subpath).
      const tracedFile = preMoveOldEntryOrigins.get(`${row.entry}\0${row.name}`);
      const primaryDecl =
        pickPrimaryDeclForEntry(liveDeclsByPkgSym.get(`${pkg}\0${row.name}`), row.entry) ??
        pickPrimaryDeclForEntry(liveDeclsByPkgSym.get(`${pkg}\0${newName}`), row.entry) ??
        pickPrimaryDeclForEntry(liveDeclsBySym.get(row.name), row.entry) ??
        pickPrimaryDeclForEntry(liveDeclsBySym.get(newName), row.entry);
      if (tracedFile && postMoveFiles.has(tracedFile)) {
        originFile = tracedFile;
      } else if (primaryDecl) {
        originFile = primaryDecl.file;
      }
      if (originFile) {
        const actualPkg = packageOfPath(originFile) ?? 'product';
        if (targetPkgSet.has(actualPkg) || actualPkg === 'product') {
          pkg = actualPkg;
        }
        if (pkg !== 'product') {
          const relWithinPkg = originFile.slice(`packages/${pkg}/`.length);
          targetSubpath = subpathForFile(pkg, relWithinPkg, newName, plan);
        }
        if (row.decision === 'rename' && newName !== row.name && !isDeferred) {
          const info = postMoveInfo.get(originFile);
          const needsDeclEdit = Boolean(info?.declared.has(row.name) && !info.declared.has(newName));
          recordDeclRename(originFile, row.name, newName, needsDeclEdit);
        }
      } else if (row.entry && Object.hasOwn(plan.oldEntrySubpathDefaults ?? {}, row.entry)) {
        const fallbackSpec = plan.oldEntrySubpathDefaults[row.entry];
        const m = /^@byok-sdk\/([^/]+)(?:\/(.+))?$/.exec(fallbackSpec);
        if (m && m[1] === pkg && m[2]) targetSubpath = m[2];
      }
    }

    const descriptor = {
      decision: row.decision,
      oldName: row.name,
      newName,
      targetPackage: pkg,
      targetSubpath,
      originFile,
      entry: row.entry,
    };
    symbolByEntryAndName.set(`${row.entry}\0${row.name}`, descriptor);
    if (!symbolByOldName.has(row.name)) symbolByOldName.set(row.name, descriptor);
  }

  // Locate origin files of `remove` symbols from live AST.
  const removeOrigins = new Map(); // file -> Set<symName>
  for (const sym of removeSymbolNames) {
    for (const entry of liveDeclsBySym.get(sym) ?? []) {
      if (!removeOrigins.has(entry.file)) removeOrigins.set(entry.file, new Set());
      removeOrigins.get(entry.file).add(sym);
    }
  }

  // O(1) index from `(originFile, name)` -> descriptor (avoids O(N*M) scan during cross-package relative rewrites).
  const symbolByOriginAndName = new Map();
  for (const desc of symbolByEntryAndName.values()) {
    if (!desc.originFile) continue;
    const kOld = `${desc.originFile}\0${desc.oldName}`;
    if (!symbolByOriginAndName.has(kOld)) symbolByOriginAndName.set(kOld, desc);
    const kNew = `${desc.originFile}\0${desc.newName}`;
    if (!symbolByOriginAndName.has(kNew)) symbolByOriginAndName.set(kNew, desc);
  }

  const resolvePostMoveOrigin = (file, symName, seen = new Set()) => {
    const key = `${file}\0${symName}`;
    if (seen.has(key)) return { file, name: symName };
    if (historicalDeclRenames.get(file)?.has(symName) || symbolByOriginAndName.has(key)) {
      return { file, name: symName };
    }
    seen.add(key);
    const info = postMoveInfo.get(file);
    if (!info) return { file, name: symName };
    if (info.declared.has(symName)) {
      const decl = info.declared.get(symName);
      if (decl.node.kind !== K.ExportDeclaration) return { file, name: symName };
      const localName = decl.localName ?? symName;
      const imp = info.imports.find((i) => i.form === 'import' && i.specifier.startsWith('.') && i.symbols.some((s) => s.local === localName));
      if (imp) {
        const sym = imp.symbols.find((s) => s.local === localName);
        const next = resolveRelativeCandidate(file, imp.specifier, (c) => postMoveInfo.has(c));
        if (next && sym) return resolvePostMoveOrigin(next, sym.imported, seen);
      }
      return { file, name: symName };
    }
    const fwd = info.forwards.get(symName);
    if (fwd) {
      if (fwd.specifier.startsWith('.')) {
        const next = resolveRelativeCandidate(file, fwd.specifier, (c) => postMoveInfo.has(c));
        if (next) return resolvePostMoveOrigin(next, fwd.name, seen);
      } else {
        const m = /^@byok-sdk\/([^/]+)(?:\/(.+))?$/.exec(fwd.specifier);
        if (m && targetPkgSet.has(m[1])) {
          const decl = pickPrimaryDecl(liveDeclsByPkgSym.get(`${m[1]}\0${fwd.name}`));
          if (decl) return { file: decl.file, name: fwd.name };
        }
      }
    }
    for (const star of info.stars) {
      if (star.specifier.startsWith('.')) {
        const next = resolveRelativeCandidate(file, star.specifier, (c) => postMoveInfo.has(c));
        if (!next) continue;
        const nextInfo = postMoveInfo.get(next);
        if (nextInfo?.declared.has(symName) || nextInfo?.forwards.has(symName) || nextInfo?.stars.length) {
          return resolvePostMoveOrigin(next, symName, seen);
        }
      } else {
        const m = /^@byok-sdk\/([^/]+)(?:\/(.+))?$/.exec(star.specifier);
        if (m && targetPkgSet.has(m[1])) {
          const decl = pickPrimaryDecl(liveDeclsByPkgSym.get(`${m[1]}\0${symName}`));
          if (decl) return { file: decl.file, name: symName };
        }
      }
    }
    // Check if `file` already re-exports the renamed target of `symName` from a relative source (post-move re-runs).
    for (const imp of info.imports) {
      if (!imp.specifier.startsWith('.')) continue;
      const next = resolveRelativeCandidate(file, imp.specifier, (c) => postMoveInfo.has(c));
      if (!next) continue;
      const renamedTarget = historicalDeclRenames.get(next)?.get(symName);
      if (renamedTarget && (info.declared.has(renamedTarget) || info.forwards.has(renamedTarget))) {
        return { file: next, name: symName };
      }
    }
    return { file, name: symName };
  };

  // Resolve `(filePath, exportedName)` -> target descriptor (for relative imports that cross packages).
  const lookupSymbolFromFile = (targetNewFile, symName) => {
    const resolved = resolvePostMoveOrigin(targetNewFile, symName);
    const originPath = resolved.file;
    const originSym = resolved.name;
    const dup = dupByFileOldName.get(`${originPath}\0${originSym}`) ?? dupByFileOldName.get(`${targetNewFile}\0${symName}`);
    if (dup) {
      return {
        decision: 'rename',
        oldName: symName,
        newName: dup.targetName,
        targetPackage: dup.package,
        targetSubpath: dup.subpath,
        originFile: dup.canonical.file,
      };
    }
    const indexed = symbolByOriginAndName.get(`${originPath}\0${originSym}`) ?? symbolByOriginAndName.get(`${targetNewFile}\0${symName}`);
    if (indexed) return indexed;
    const targetPkg = packageOfPath(originPath) ?? 'product';
    const renamedTo = historicalDeclRenames.get(originPath)?.get(originSym) ?? historicalDeclRenames.get(targetNewFile)?.get(symName);
    const finalName = renamedTo ?? originSym;
    let subpath = '';
    if (targetPkg !== 'product') {
      const relWithinPkg = originPath.slice(`packages/${targetPkg}/`.length);
      subpath = subpathForFile(targetPkg, relWithinPkg, finalName, plan);
    }
    return {
      decision: 'internal',
      oldName: symName,
      newName: finalName,
      targetPackage: targetPkg,
      targetSubpath: subpath,
      originFile: originPath,
    };
  };

  const oldPackageNames = new Set(plan.OLD_PACKAGES.map((p) => `@byok-sdk/${p}`));
  const writes = new Map();
  const astRewrittenFiles = [];
  const appliedDeclRenames = [];
  const collapsedDuplicates = [];
  const deletedRemoveDecls = [];
  const remainingRemoveCallers = [];

  for (const relPath of allCodeFiles) {
    const sf = postMoveAsts.get(relPath);
    if (!sf) continue;
    const prevText = sf.text;
    if (isHandPorted(relPath, prevText, plan)) continue;
    // Byte-pinned upstream byok-rust snapshot (`packages/bot-collaboration/src/rule-cases.test.ts` asserts exact SHA-256).
    if (relPath.startsWith('packages/bot-collaboration/tests/rule-cases/')) continue;

    const currentPkg = packageOfPath(relPath);
    const originalPath = newToOld.get(relPath) ?? relPath;
    const fileWasMoved = newToOld.has(relPath);
    const topBindings = collectTopLevelBindings(sf);
    const edits = [];
    const skipRanges = [];
    const fileLocalRenames = new Map();
    const extraImportsToPrepend = new Map(); // spec -> [{ imported, local, isTypeOnly }]

    // 2a. Declaration renames owned by this file
    const declMap = declarationRenames.get(relPath);
    if (declMap) {
      for (const [oldName, newName] of declMap) {
        fileLocalRenames.set(oldName, newName);
        appliedDeclRenames.push({ file: relPath, oldName, newName });
      }
    }

    // 2b. Duplicate-constant collapses owned by this file
    const dupStatementsToRemove = new Set();
    for (const stmt of sf.statements) {
      if (stmt.kind !== K.VariableStatement || !hasModifier(stmt, K.ExportKeyword)) continue;
      const decls = stmt.declarationList.declarations;
      if (decls.length !== 1 || decls[0].name.kind !== K.Identifier) continue;
      const declName = decls[0].name.text;
      const dc = dupByFileOldName.get(`${relPath}\0${declName}`);
      if (!dc) continue;
      dupStatementsToRemove.add(stmt);
      const span = statementRemovalSpan(sf, stmt);
      edits.push({ start: span.start, end: span.end, replacement: '' });
      skipRanges.push(span);
      collapsedDuplicates.push({ file: relPath, oldName: declName, targetName: dc.targetName, canonicalFile: dc.canonical.file });
      if (hasLexicalReference(sf, declName, stmt)) {
        const spec = formatRelativeSpecifier(relPath, dc.canonical.file, './index.js');
        if (!extraImportsToPrepend.has(spec)) extraImportsToPrepend.set(spec, []);
        extraImportsToPrepend.get(spec).push({ imported: dc.targetName, local: dc.targetName, isTypeOnly: false });
        fileLocalRenames.set(declName, dc.targetName);
      }
    }

    // 2c. `remove` symbol declarations owned by this file
    const removedHere = removeOrigins.get(relPath);
    if (removedHere) {
      for (const stmt of sf.statements) {
        if (!hasModifier(stmt, K.ExportKeyword)) continue;
        let symName;
        if (stmt.kind === K.VariableStatement && stmt.declarationList.declarations.length === 1) {
          symName = stmt.declarationList.declarations[0].name.text;
        } else if (stmt.name?.text) {
          symName = stmt.name.text;
        }
        if (symName && removedHere.has(symName)) {
          const span = statementRemovalSpan(sf, stmt);
          edits.push({ start: span.start, end: span.end, replacement: '' });
          skipRanges.push(span);
          deletedRemoveDecls.push({ file: relPath, symbol: symName });
        }
      }
    }

    // Track local names claimed by rewritten imports (and their canonical `(targetSpec, exportName)` source)
    // so collapsing synonyms share one local binding while colliding symbols from different modules stay aliased!
    const claimedLocals = new Set(topBindings);
    const claimedLocalSource = new Map();
    const decideLocalBinding = (oldLocal, newExportName, hadExplicitAlias, targetSpec) => {
      if (hadExplicitAlias) return { local: oldLocal, renameLocal: false };
      if (oldLocal === newExportName) return { local: newExportName, renameLocal: false };
      const sourceKey = `${targetSpec}\0${newExportName}`;
      // Share the same local binding ONLY when collapsing synonyms to the exact same `(targetSpec, newExportName)`.
      if (claimedLocalSource.get(newExportName) === sourceKey) {
        return { local: newExportName, renameLocal: true };
      }
      if (!claimedLocals.has(newExportName)) {
        claimedLocals.add(newExportName);
        claimedLocalSource.set(newExportName, sourceKey);
        return { local: newExportName, renameLocal: true };
      }
      return { local: oldLocal, renameLocal: false };
    };

    // 2d. Rewrite ImportDeclaration & ExportDeclaration statements
    for (const stmt of sf.statements) {
      if (stmt.kind !== K.ImportDeclaration && stmt.kind !== K.ExportDeclaration) continue;
      const specNode = stmt.moduleSpecifier;
      if (!specNode || specNode.kind !== K.StringLiteral) continue;
      const spec = specNode.text;
      const quote = sf.text[specNode.getStart(sf)] === '"' ? '"' : "'";
      const isExport = stmt.kind === K.ExportDeclaration;
      const keyword = isExport ? 'export' : 'import';

      const isOldPkgSpec = oldPackageNames.has(packageNameFromSpecifier(spec));
      const isRelSpec = spec.startsWith('.');
      const privateRedirect = plan.crossPackagePrivateImports?.[spec];
      const isCrossPrivateSpec = Boolean(privateRedirect && currentPkg !== privateRedirect.ownerPackage);
      const isBotCollabMovedSpec =
        spec === '@byok-sdk/bot-collaboration/personal-host' ||
        spec === '@byok-sdk/bot-collaboration/host-kit' ||
        spec === '@byok-sdk/bot-collaboration/rules' ||
        spec === '@byok-sdk/bot-collaboration';
      const isDeviceCliControlSubpathCheck = spec === '@byok-sdk/device' && currentPkg !== 'device';
      const isHostNodeSubpathCheck = spec === '@byok-sdk/host/node' && currentPkg !== 'host';
      const isBotCollabNodeSubpathCheck = spec === '@byok-sdk/bot-collaboration' && currentPkg !== 'bot-collaboration';

      if (!isOldPkgSpec && !isRelSpec && !isBotCollabMovedSpec && !isCrossPrivateSpec && !isDeviceCliControlSubpathCheck && !isHostNodeSubpathCheck) continue;

      if (isCrossPrivateSpec) {
        const span = { start: specNode.getStart(sf), end: specNode.getEnd() };
        edits.push({ start: span.start, end: span.end, replacement: `${quote}${privateRedirect.targetSpecifier}${quote}` });
        skipRanges.push(span);
        continue;
      }

      // Helper to inspect named elements on import/export
      const getNamedElements = () => {
        if (isExport) {
          if (stmt.exportClause?.kind !== K.NamedExports) return null;
          return stmt.exportClause.elements.map((el) => ({
            imported: el.propertyName?.text ?? el.name.text,
            local: el.name.text,
            hadAlias: Boolean(el.propertyName),
            isTypeOnly: Boolean(stmt.isTypeOnly || el.isTypeOnly),
          }));
        }
        const clause = stmt.importClause;
        if (!clause || clause.name || clause.namedBindings?.kind !== K.NamedImports) return null;
        return clause.namedBindings.elements.map((el) => ({
          imported: el.propertyName?.text ?? el.name.text,
          local: el.name.text,
          hadAlias: Boolean(el.propertyName),
          isTypeOnly: Boolean(clause.isTypeOnly || el.isTypeOnly),
        }));
      };

      // --- Case 1: Relative specifier ---
      if (isRelSpec) {
        // Idempotency fast-path: if file did NOT move and specifier already resolves to an existing
        // non-moving file in the same package (or non-old package), check only for duplicate-constant/rename redirects.
        const resolvedCurrent = resolveRelativeCandidate(relPath, spec, (c) => postMoveFiles.has(c));
        const resolvedOriginal =
          resolveRelativeCandidate(originalPath, spec, (c) => initialSet.has(c) || oldToNew.has(c) || dissolvedBarrels.has(c)) ??
          (!fileWasMoved ? resolvedCurrent : undefined);

        // If the original path wasn't in initialSet (e.g. a new file merged from `main` referencing an already-moved file),
        // try resolving against `canonicalTargetOf`!
        let targetOld = resolvedOriginal;
        if (!targetOld && fileWasMoved) {
          const joined = path.posix.normalize(path.posix.join(path.posix.dirname(originalPath), spec));
          const stem = joined.replace(/\.(?:d\.[cm]?ts|[cm]?js)$/, '');
          for (const cand of [joined, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.js`, `${stem}.mjs`, `${joined}/index.ts`]) {
            if (dissolvedBarrels.has(cand) || canonicalTargetOf(cand)) {
              targetOld = cand;
              break;
            }
          }
        }

        // Handle relative import to a dissolved `entry` barrel (e.g. `../index.js` inside an old package)
        if (targetOld && dissolvedBarrels.has(targetOld)) {
          const oldBarrelPkg = packageOfPath(targetOld);
          const syntheticEntry = `@byok-sdk/${oldBarrelPkg}`;
          const elements = getNamedElements();
          if (elements) {
            const groups = new Map();
            const addGroup = (targetSpec, item) => {
              if (!groups.has(targetSpec)) groups.set(targetSpec, []);
              groups.get(targetSpec).push(item);
            };
            for (const el of elements) {
              const desc = symbolByEntryAndName.get(`${syntheticEntry}\0${el.imported}`) ?? symbolByOldName.get(el.imported);
              if (!desc) continue;
              if (desc.decision === 'remove') {
                remainingRemoveCallers.push({ file: relPath, symbol: el.imported, form: keyword });
                continue;
              }
              let targetSpec;
              if (desc.targetPackage === currentPkg && desc.originFile && postMoveFiles.has(desc.originFile)) {
                targetSpec = formatRelativeSpecifier(relPath, desc.originFile, spec);
              } else if (desc.targetPackage === 'product' && desc.originFile) {
                targetSpec = formatRelativeSpecifier(relPath, desc.originFile, spec);
              } else {
                targetSpec = targetSpecifier(desc.targetPackage, desc.targetSubpath);
              }
              const binding = isExport
                ? { local: el.hadAlias ? el.local : desc.newName, renameLocal: false }
                : decideLocalBinding(el.local, desc.newName, el.hadAlias, targetSpec);
              if (binding.renameLocal) fileLocalRenames.set(el.local, binding.local);
              addGroup(targetSpec, { imported: desc.newName, local: binding.local, isTypeOnly: el.isTypeOnly });
            }
            const replacement = formatImportExportStatements(keyword, groups, quote);
            const span = { start: stmt.getStart(sf), end: stmt.getEnd() };
            if (replacement !== sf.text.slice(span.start, span.end)) {
              edits.push({ start: span.start, end: span.end, replacement });
              skipRanges.push(span);
            }
          }
          continue;
        }

        const targetNew =
          (targetOld ? canonicalTargetOf(targetOld) ?? (postMoveFiles.has(targetOld) ? targetOld : undefined) : undefined) ??
          resolvedCurrent;
        if (!targetNew) continue;

        const targetPkg = packageOfPath(targetNew);
        const bothInSamePkg = currentPkg !== undefined && currentPkg === targetPkg;
        const targetIsTestOrAsset = !isProdSourceFile(targetNew);
        const targetInExamples = targetNew.startsWith('examples/');
        const currentInExamples = relPath.startsWith('examples/');
        const currentIsTest = isTestOrFixtureFile(relPath);
        // Tests may exercise concrete modules across packages without publishing those names.
        if (bothInSamePkg || currentIsTest || targetIsTestOrAsset || (currentInExamples && targetInExamples) || relPath.startsWith('scripts/')) {
          const elements = getNamedElements();
          if (elements) {
            const groups = new Map();
            let changed = false;
            const defaultRelSpec = formatRelativeSpecifier(relPath, targetNew, spec);
            if (defaultRelSpec !== spec) changed = true;
            let anySymbolRewrite = false;
            for (const el of elements) {
              const dup = dupByFileOldName.get(`${targetNew}\0${el.imported}`);
              if (dup) {
                const canonSpec = formatRelativeSpecifier(relPath, dup.canonical.file, spec);
                const binding = isExport
                  ? { local: el.hadAlias ? el.local : dup.targetName, renameLocal: false }
                  : decideLocalBinding(el.local, dup.targetName, el.hadAlias, canonSpec);
                if (binding.renameLocal) fileLocalRenames.set(el.local, binding.local);
                if (!groups.has(canonSpec)) groups.set(canonSpec, []);
                groups.get(canonSpec).push({ imported: dup.targetName, local: binding.local, isTypeOnly: el.isTypeOnly });
                changed = true;
                anySymbolRewrite = true;
                continue;
              }
              const resolvedOrig = resolvePostMoveOrigin(targetNew, el.imported);
              const renamed =
                historicalDeclRenames.get(targetNew)?.get(el.imported) ??
                historicalDeclRenames.get(resolvedOrig.file)?.get(resolvedOrig.name);
              const newExportName = renamed ?? el.imported;
              if (renamed) {
                changed = true;
                anySymbolRewrite = true;
              }
              const binding = isExport
                ? { local: el.hadAlias ? el.local : newExportName, renameLocal: false }
                : decideLocalBinding(el.local, newExportName, el.hadAlias, defaultRelSpec);
              if (binding.renameLocal) fileLocalRenames.set(el.local, binding.local);
              if (!groups.has(defaultRelSpec)) groups.set(defaultRelSpec, []);
              groups.get(defaultRelSpec).push({ imported: newExportName, local: binding.local, isTypeOnly: el.isTypeOnly });
            }
            if (changed) {
              // If only the specifier changed and there are no splits or symbol renames, splice ONLY the specifier literal!
              if (groups.size === 1 && groups.has(defaultRelSpec) && !anySymbolRewrite) {
                const span = { start: specNode.getStart(sf), end: specNode.getEnd() };
                edits.push({ start: span.start, end: span.end, replacement: `${quote}${defaultRelSpec}${quote}` });
                skipRanges.push(span);
              } else {
                const span = { start: stmt.getStart(sf), end: stmt.getEnd() };
                const replacement = formatImportExportStatements(keyword, groups, quote);
                if (replacement !== sf.text.slice(span.start, span.end)) {
                  edits.push({ start: span.start, end: span.end, replacement });
                  skipRanges.push(span);
                }
              }
            }
          } else {
            const newRelSpec = formatRelativeSpecifier(relPath, targetNew, spec);
            if (newRelSpec !== spec) {
              const span = { start: specNode.getStart(sf), end: specNode.getEnd() };
              edits.push({ start: span.start, end: span.end, replacement: `${quote}${newRelSpec}${quote}` });
              skipRanges.push(span);
            }
          }
          continue;
        }

        // Cross-package relative import to a production file that moved into a DIFFERENT target package!
        if (targetPkg && targetPkgSet.has(targetPkg)) {
          const elements = getNamedElements();
          if (elements) {
            const groups = new Map();
            for (const el of elements) {
              const desc = lookupSymbolFromFile(targetNew, el.imported);
              if (removeSymbolNames.has(el.imported)) {
                remainingRemoveCallers.push({ file: relPath, symbol: el.imported, form: keyword });
                continue;
              }
              const pkgSpec = targetSpecifier(desc.targetPackage, desc.targetSubpath);
              const binding = isExport
                ? { local: el.hadAlias ? el.local : desc.newName, renameLocal: false }
                : decideLocalBinding(el.local, desc.newName, el.hadAlias, pkgSpec);
              if (binding.renameLocal) fileLocalRenames.set(el.local, binding.local);
              if (!groups.has(pkgSpec)) groups.set(pkgSpec, []);
              groups.get(pkgSpec).push({ imported: desc.newName, local: binding.local, isTypeOnly: el.isTypeOnly });
            }
            const span = { start: stmt.getStart(sf), end: stmt.getEnd() };
            const replacement = formatImportExportStatements(keyword, groups, quote);
            if (replacement !== sf.text.slice(span.start, span.end)) {
              edits.push({ start: span.start, end: span.end, replacement });
              skipRanges.push(span);
            }
          } else {
            const relWithinPkg = targetNew.slice(`packages/${targetPkg}/`.length);
            const sub = subpathForFile(targetPkg, relWithinPkg, '', plan);
            const pkgSpec = targetSpecifier(targetPkg, sub);
            const span = { start: specNode.getStart(sf), end: specNode.getEnd() };
            edits.push({ start: span.start, end: span.end, replacement: `${quote}${pkgSpec}${quote}` });
            skipRanges.push(span);
          }
        } else if (targetInExamples) {
          // Production file relocated into `examples/desktop-bot-app/` referenced relatively
          const newRelSpec = formatRelativeSpecifier(relPath, targetNew, spec);
          if (newRelSpec !== spec) {
            const span = { start: specNode.getStart(sf), end: specNode.getEnd() };
            edits.push({ start: span.start, end: span.end, replacement: `${quote}${newRelSpec}${quote}` });
            skipRanges.push(span);
          }
        }
        continue;
      }

      // --- Case 2: Old package specifier (`@byok-sdk/{core,protocol,keys,client,cloud,cloud-dataplane,server}[/...]`) or moved bot-collaboration symbols ---
      const resolveEntrySymbol = (entrySpec, symName) => {
        if (isDeviceCliControlSubpathCheck) {
          const decl = pickPrimaryDecl(liveDeclsByPkgSym.get(`device\0${symName}`));
          if (decl) {
            const desc = lookupSymbolFromFile(decl.file, symName);
            if (desc?.targetSubpath === 'internal/cli-control') return desc;
          }
          return undefined;
        }
        if (isHostNodeSubpathCheck) {
          const decl = pickPrimaryDecl(liveDeclsByPkgSym.get(`host\0${symName}`));
          if (decl) {
            const desc = lookupSymbolFromFile(decl.file, symName);
            if (desc && desc.targetSubpath === '') return desc;
          }
          return undefined;
        }
        if (isBotCollabNodeSubpathCheck) {
          const decl = pickPrimaryDecl(liveDeclsByPkgSym.get(`bot-collaboration\0${symName}`));
          if (decl) {
            const desc = lookupSymbolFromFile(decl.file, symName);
            if (desc?.targetSubpath === 'node') return desc;
          }
        }
        const direct = symbolByEntryAndName.get(`${entrySpec}\0${symName}`);
        if (direct) return direct;
        const traced = preMoveOldEntryOrigins.get(`${entrySpec}\0${symName}`);
        if (traced && postMoveFiles.has(traced)) return lookupSymbolFromFile(traced, symName);
        if (isOldPkgSpec) {
          const byName = symbolByOldName.get(symName);
          if (byName) return byName;
          const liveDecl = pickPrimaryDecl(liveDeclsBySym.get(symName));
          if (liveDecl) return lookupSymbolFromFile(liveDecl.file, symName);
        }
        return undefined;
      };
      const descriptorToTargetSpec = (desc, fallbackSpec) => {
        if (desc.targetPackage === currentPkg && desc.originFile && postMoveFiles.has(desc.originFile)) {
          return formatRelativeSpecifier(relPath, desc.originFile, './index.js');
        }
        if (desc.targetPackage === 'product' && desc.originFile) {
          return formatRelativeSpecifier(relPath, desc.originFile, './index.js');
        }
        if (targetPkgSet.has(desc.targetPackage)) {
          return targetSpecifier(desc.targetPackage, desc.targetSubpath);
        }
        return fallbackSpec;
      };
      const collectMemberAccessesOf = (bindingName) => collectNamespaceMemberAccesses(sf, bindingName);
      const resolveUniqueSpecForSymbols = (entrySpec, symNames) => {
        if (symNames.size === 0) return undefined;
        const targets = new Set();
        for (const symName of symNames) {
          const desc = resolveEntrySymbol(entrySpec, symName);
          if (!desc || desc.decision === 'remove') return undefined;
          const tSpec = descriptorToTargetSpec(desc, undefined);
          if (!tSpec) return undefined;
          targets.add(tSpec);
        }
        return targets.size === 1 ? [...targets][0] : undefined;
      };

      const elements = getNamedElements();
      if (elements) {
        const groups = new Map();
        let anyChanged = isOldPkgSpec;
        for (const el of elements) {
          const desc = resolveEntrySymbol(spec, el.imported);
          if (!desc) {
            if (isOldPkgSpec) {
              const fallback = plan.oldEntrySubpathDefaults?.[spec] ?? spec;
              if (!groups.has(fallback)) groups.set(fallback, []);
              groups.get(fallback).push({ imported: el.imported, local: el.local, isTypeOnly: el.isTypeOnly });
            } else {
              if (!groups.has(spec)) groups.set(spec, []);
              groups.get(spec).push({ imported: el.imported, local: el.local, isTypeOnly: el.isTypeOnly });
            }
            continue;
          }
          if (desc.decision === 'remove') {
            remainingRemoveCallers.push({ file: relPath, symbol: el.imported, form: keyword });
            anyChanged = true;
            continue;
          }

          const targetSpec = descriptorToTargetSpec(desc, spec);
          if (targetSpec !== spec || desc.newName !== el.imported) anyChanged = true;
          const binding = isExport
            ? { local: el.hadAlias ? el.local : desc.newName, renameLocal: false }
            : decideLocalBinding(el.local, desc.newName, el.hadAlias, targetSpec);
          if (binding.renameLocal) fileLocalRenames.set(el.local, binding.local);
          if (!groups.has(targetSpec)) groups.set(targetSpec, []);
          groups.get(targetSpec).push({ imported: desc.newName, local: binding.local, isTypeOnly: el.isTypeOnly });
        }

        if (anyChanged) {
          const span = { start: stmt.getStart(sf), end: stmt.getEnd() };
          const replacement = formatImportExportStatements(keyword, groups, quote);
          if (replacement !== sf.text.slice(span.start, span.end)) {
            edits.push({ start: span.start, end: span.end, replacement });
            skipRanges.push(span);
          }
        }
      } else if (isOldPkgSpec) {
        // Namespace (`import * as ns from '@byok-sdk/...'`), default, or star re-export:
        // inspect actual accessed member symbols (`ns.foo`, `vi.spyOn(ns, 'foo')`) first,
        // then fall back to `oldEntrySubpathDefaults`.
        let resolvedNsSpec;
        if (!isExport && stmt.importClause?.namedBindings?.kind === K.NamespaceImport) {
          const nsName = stmt.importClause.namedBindings.name.text;
          resolvedNsSpec = resolveUniqueSpecForSymbols(spec, collectMemberAccessesOf(nsName));
        }
        const nextSpec = resolvedNsSpec ?? plan.oldEntrySubpathDefaults?.[spec];
        if (nextSpec && nextSpec !== spec) {
          const span = { start: specNode.getStart(sf), end: specNode.getEnd() };
          edits.push({ start: span.start, end: span.end, replacement: `${quote}${nextSpec}${quote}` });
          skipRanges.push(span);
        }
      }
    }

    // 2e. Dynamic `import('...')` / `require('...')` / `import('...').T` specifiers
    const visitDynamic = (node) => {
      if (node.kind === K.ImportType && node.argument?.literal?.kind === K.StringLiteral) {
        const litNode = node.argument.literal;
        const spec = litNode.text;
        const quote = sf.text[litNode.getStart(sf)] === '"' ? '"' : "'";
        let qualNode = node.qualifier;
        while (qualNode?.left) qualNode = qualNode.left;
        const qualName = qualNode?.text;
        let nextSpec;
        let nextQualName;
        if (oldPackageNames.has(packageNameFromSpecifier(spec)) && qualName) {
          const traced = preMoveOldEntryOrigins.get(`${spec}\0${qualName}`);
          const desc =
            symbolByEntryAndName.get(`${spec}\0${qualName}`) ??
            (traced && postMoveFiles.has(traced) ? lookupSymbolFromFile(traced, qualName) : undefined) ??
            symbolByOldName.get(qualName);
          if (desc) {
            if (desc.decision === 'remove') {
              remainingRemoveCallers.push({ file: relPath, symbol: qualName, form: 'import-type' });
            } else if (desc.targetPackage === currentPkg && desc.originFile && postMoveFiles.has(desc.originFile)) {
              nextSpec = formatRelativeSpecifier(relPath, desc.originFile, './index.js');
              nextQualName = desc.newName;
            } else if (desc.targetPackage === 'product' && desc.originFile) {
              nextSpec = formatRelativeSpecifier(relPath, desc.originFile, './index.js');
              nextQualName = desc.newName;
            } else if (targetPkgSet.has(desc.targetPackage)) {
              nextSpec = targetSpecifier(desc.targetPackage, desc.targetSubpath);
              nextQualName = desc.newName;
            }
          } else if (Object.hasOwn(plan.oldEntrySubpathDefaults ?? {}, spec)) {
            nextSpec = plan.oldEntrySubpathDefaults[spec];
          }
        } else if (Object.hasOwn(plan.oldEntrySubpathDefaults ?? {}, spec)) {
          nextSpec = plan.oldEntrySubpathDefaults[spec];
        } else if (spec.startsWith('.')) {
          const targetOld = resolveRelativeCandidate(originalPath, spec, (c) => initialSet.has(c) || oldToNew.has(c));
          const targetNew = targetOld ? canonicalTargetOf(targetOld) : undefined;
          if (targetNew) {
            const targetPkg = packageOfPath(targetNew);
            if (!isTestOrFixtureFile(relPath) && targetPkg && targetPkg !== currentPkg && isProdSourceFile(targetNew) && targetPkgSet.has(targetPkg)) {
              const relWithinPkg = targetNew.slice(`packages/${targetPkg}/`.length);
              nextSpec = targetSpecifier(targetPkg, subpathForFile(targetPkg, relWithinPkg, qualName ?? '', plan));
            } else {
              nextSpec = formatRelativeSpecifier(relPath, targetNew, spec);
            }
          }
        }
        if (nextSpec && nextSpec !== spec) {
          const span = { start: litNode.getStart(sf), end: litNode.getEnd() };
          if (!skipRanges.some((r) => span.start >= r.start && span.end <= r.end)) {
            edits.push({ start: span.start, end: span.end, replacement: `${quote}${nextSpec}${quote}` });
            skipRanges.push(span);
          }
        }
        if (qualNode && nextQualName && nextQualName !== qualName) {
          const qSpan = { start: qualNode.getStart(sf), end: qualNode.getEnd() };
          if (!skipRanges.some((r) => qSpan.start >= r.start && qSpan.end <= r.end)) {
            edits.push({ start: qSpan.start, end: qSpan.end, replacement: nextQualName });
            skipRanges.push(qSpan);
          }
        }
      } else if (
        node.kind === K.CallExpression &&
        (node.expression.kind === K.ImportKeyword || (node.expression.kind === K.Identifier && node.expression.text === 'require')) &&
        node.arguments[0]?.kind === K.StringLiteral
      ) {
        const litNode = node.arguments[0];
        const spec = litNode.text;
        const quote = sf.text[litNode.getStart(sf)] === '"' ? '"' : "'";
        let nextSpec;
        const privateRedirect = plan.crossPackagePrivateImports?.[spec];
        if (privateRedirect && currentPkg !== privateRedirect.ownerPackage) {
          nextSpec = privateRedirect.targetSpecifier;
        } else if (oldPackageNames.has(packageNameFromSpecifier(spec))) {
          // Resolve by destructured/accessed symbols first (e.g. `import('@byok-sdk/client/adapters').then(({ assignOwnedProcessToJob }) => ...)` -> `@byok-sdk/platform`).
          const dynSyms = extractDynamicSymbols(sf, node);
          if (dynSyms.size > 0) {
            const targets = new Set();
            let allResolved = true;
            for (const symName of dynSyms) {
              const traced = preMoveOldEntryOrigins.get(`${spec}\0${symName}`);
              const desc =
                symbolByEntryAndName.get(`${spec}\0${symName}`) ??
                (traced && postMoveFiles.has(traced) ? lookupSymbolFromFile(traced, symName) : undefined) ??
                symbolByOldName.get(symName);
              if (!desc || desc.decision === 'remove') {
                allResolved = false;
                break;
              }
              if (desc.targetPackage === currentPkg && desc.originFile && postMoveFiles.has(desc.originFile)) {
                targets.add(formatRelativeSpecifier(relPath, desc.originFile, './index.js'));
              } else if (desc.targetPackage === 'product' && desc.originFile) {
                targets.add(formatRelativeSpecifier(relPath, desc.originFile, './index.js'));
              } else if (targetPkgSet.has(desc.targetPackage)) {
                targets.add(targetSpecifier(desc.targetPackage, desc.targetSubpath));
              } else {
                allResolved = false;
                break;
              }
            }
            if (allResolved && targets.size === 1) nextSpec = [...targets][0];
          }
          if (!nextSpec && Object.hasOwn(plan.oldEntrySubpathDefaults ?? {}, spec)) {
            nextSpec = plan.oldEntrySubpathDefaults[spec];
          }
        } else if (spec.startsWith('.')) {
          const targetOld = resolveRelativeCandidate(originalPath, spec, (c) => initialSet.has(c) || oldToNew.has(c));
          const targetNew = targetOld ? canonicalTargetOf(targetOld) : undefined;
          if (targetNew) {
            const targetPkg = packageOfPath(targetNew);
            if (!isTestOrFixtureFile(relPath) && targetPkg && targetPkg !== currentPkg && isProdSourceFile(targetNew) && targetPkgSet.has(targetPkg)) {
              const relWithinPkg = targetNew.slice(`packages/${targetPkg}/`.length);
              nextSpec = targetSpecifier(targetPkg, subpathForFile(targetPkg, relWithinPkg, '', plan));
            } else {
              nextSpec = formatRelativeSpecifier(relPath, targetNew, spec);
            }
          }
        }
        if (nextSpec && nextSpec !== spec) {
          const span = { start: litNode.getStart(sf), end: litNode.getEnd() };
          if (!skipRanges.some((r) => span.start >= r.start && span.end <= r.end)) {
            edits.push({ start: span.start, end: span.end, replacement: `${quote}${nextSpec}${quote}` });
            skipRanges.push(span);
          }
        }
      }
      node.forEachChild(visitDynamic);
    };
    visitDynamic(sf);

    // 2f. Apply lexical-scope-aware identifier renames
    if (fileLocalRenames.size > 0) {
      edits.push(...collectLexicalRenameEdits(sf, fileLocalRenames, skipRanges));
    }

    // 2g. Prepend any new imports needed for collapsed duplicate constants referenced in-file
    if (extraImportsToPrepend.size > 0) {
      const prefixBlock = `${formatImportExportStatements('import', extraImportsToPrepend, "'")}\n`;
      const insertPos = sf.statements.length > 0 ? sf.statements[0].getStart(sf) : 0;
      edits.push({ start: insertPos, end: insertPos, replacement: prefixBlock });
    }

    if (edits.length > 0) {
      const nextText = applyTextEdits(prevText, edits);
      if (nextText !== prevText) {
        if (!baselineAfterMoves.has(relPath)) baselineAfterMoves.set(relPath, prevText);
        virtualFiles.set(relPath, nextText);
        writes.set(relPath, nextText);
        astRewrittenFiles.push(relPath);
      }
    }
  }

  // =========================================================================
  // PHASE 3: Deterministic barrels, derived `package.json`, build configs & cleanup
  // =========================================================================
  // Incrementally re-parse only files modified by Phase 2 (preserves exact AST info while avoiding full re-parse).
  const postPhase2Asts = new Map(postMoveAsts);
  const postPhase2Info = new Map(postMoveInfo);
  if (astRewrittenFiles.length > 0) {
    const reparsed = parseVirtualSources(absRoot, astRewrittenFiles, virtualFiles);
    for (const [rel, sf] of reparsed) {
      postPhase2Asts.set(rel, sf);
      postPhase2Info.set(rel, inspectSourceFile(sf));
    }
  }

  // Check for any remaining references to `remove` symbols across all non-test production files.
  const removeSymList = [...removeSymbolNames];
  for (const rel of allCodeFiles) {
    if (isTestOrFixtureFile(rel)) continue;
    const sf = postPhase2Asts.get(rel);
    if (!sf || isHandPorted(rel, sf.text, plan)) continue;
    for (const sym of removeSymList) {
      if (!sf.text.includes(sym)) continue;
      if (hasLexicalReference(sf, sym)) {
        remainingRemoveCallers.push({ file: rel, symbol: sym, form: 'reference' });
      }
    }
  }

  const isRegeneratedBarrel = (pkg, rel, info) => {
    if (!pkg || !info?.barrel) return false;
    const isBarrelSlot =
      rel === `packages/${pkg}/src/index.ts` ||
      (pkg === 'store' && (rel === 'packages/store/src/sqlite.ts' || rel === 'packages/store/src/postgres-migrate.ts')) ||
      (pkg === 'host' && rel === 'packages/host/src/node.ts') ||
      (pkg === 'bot-collaboration' && rel === 'packages/bot-collaboration/src/node.ts');
    if (!isBarrelSlot) return false;
    return !isManualBarrel(rel, readPostMove(rel), plan);
  };

  // Scan cross-package imports (production, examples, and cross-package tests) to preserve
  // cross-package-used symbols in transitional allowlist barrels while pruning unused `internal` exports.
  const crossPkgImportedSymbols = new Map(); // `${targetPkg}\0${subpath}` -> Set<symName>
  const crossPkgTestImportedSymbols = new Map(); // `${targetPkg}\0${subpath}` -> Set<symName>
  const allImportedFiles = new Set();
  // Collect cross-package star/named re-export targets of any local shim file (e.g. `export * from '@byok-sdk/platform'`).
  const collectExternalReexportTargets = (relFile, symName, seen = new Set()) => {
    const out = [];
    if (seen.has(relFile)) return out;
    seen.add(relFile);
    const info = postPhase2Info.get(relFile);
    if (!info) return out;
    const fwd = info.forwards.get(symName);
    if (fwd) {
      if (fwd.specifier.startsWith('.')) {
        const next = resolveRelativeCandidate(relFile, fwd.specifier, (c) => postMoveFiles.has(c));
        if (next) out.push(...collectExternalReexportTargets(next, fwd.name, seen));
      } else {
        out.push({ specifier: fwd.specifier, symbol: fwd.name });
      }
    }
    for (const star of info.stars) {
      if (star.specifier.startsWith('.')) {
        const next = resolveRelativeCandidate(relFile, star.specifier, (c) => postMoveFiles.has(c));
        if (next) out.push(...collectExternalReexportTargets(next, symName, seen));
      } else {
        out.push({ specifier: star.specifier, symbol: symName });
      }
    }
    return out;
  };
  const recordCrossPkgSymbol = (bucket, fromPkg, spec, symName) => {
    if (!bucket || symName === '*' || symName === '(side effect)') return;
    const m = /^@byok-sdk\/([^/]+)(?:\/(.+))?$/.exec(spec);
    if (!m) return;
    const [, toPkg, sub = ''] = m;
    if (!targetPkgSet.has(toPkg) || toPkg === fromPkg) return;
    const key = `${toPkg}\0${sub}`;
    if (!bucket.has(key)) bucket.set(key, new Set());
    bucket.get(key).add(symName);
  };
  for (const [rel, info] of postPhase2Info) {
    const fromPkg = packageOfPath(rel);
    if (isRegeneratedBarrel(fromPkg, rel, info)) continue;
    const fromProd = fromPkg && rel.startsWith(`packages/${fromPkg}/src/`) && isProdSourceFile(rel);
    const fromPkgTest = fromPkg && rel.startsWith(`packages/${fromPkg}/src/`) && isTestOrFixtureFile(rel);
    const bucket = fromProd || rel.startsWith('examples/') ? crossPkgImportedSymbols : fromPkgTest ? crossPkgTestImportedSymbols : undefined;
    for (const imp of info.imports) {
      if (imp.specifier.startsWith('.')) {
        const target = resolveRelativeCandidate(rel, imp.specifier, (c) => postMoveFiles.has(c));
        if (target) {
          allImportedFiles.add(target);
          if (bucket) {
            for (const sym of imp.symbols) {
              if (sym.imported === '*' || sym.imported === '(side effect)') continue;
              for (const ext of collectExternalReexportTargets(target, sym.imported)) {
                recordCrossPkgSymbol(bucket, fromPkg, ext.specifier, ext.symbol);
              }
            }
          }
        }
        continue;
      }
      if (imp.form === 'dynamic-import') {
        for (const member of extractDynamicSymbols(postPhase2Asts.get(rel), imp.node)) {
          recordCrossPkgSymbol(bucket, fromPkg, imp.specifier, member);
        }
        continue;
      }
      for (const sym of imp.symbols) {
        if (sym.imported === '*' && sym.local && sym.local !== '*') {
          const sf = postPhase2Asts.get(rel);
          if (sf) {
            for (const member of collectNamespaceMemberAccesses(sf, sym.local)) {
              recordCrossPkgSymbol(bucket, fromPkg, imp.specifier, member);
            }
          }
          continue;
        }
        recordCrossPkgSymbol(bucket, fromPkg, imp.specifier, sym.imported);
      }
    }
  }

  // Index post-Phase-2 declarations per `(targetPackage, subpath)` so distinct subpaths
  // (e.g. `store` root vs `store/sqlite` declaring `putRowInTx`) never shadow each other.
  // Prefer typed `.ts` declarations over untyped `.mjs`/`.js` scripts and direct declarations over local re-exports.
  const postDeclByPkgSub = new Map(); // `${pkg}\0${subpath}` -> Map<symName, { file, kind, isReexport, isUntypedJs }>
  const prodFilesByTargetPkg = new Map();
  for (const pkg of plan.TARGET_PACKAGES) {
    prodFilesByTargetPkg.set(pkg, []);
  }
  for (const rel of allCodeFiles) {
    const pkg = packageOfPath(rel);
    if (!pkg || !targetPkgSet.has(pkg) || !rel.startsWith(`packages/${pkg}/src/`) || !isProdSourceFile(rel)) continue;
    prodFilesByTargetPkg.get(pkg).push(rel);
    const info = postPhase2Info.get(rel);
    if (!info || isRegeneratedBarrel(pkg, rel, info)) continue;
    const relWithinPkg = rel.slice(`packages/${pkg}/`.length);
    const isUntypedJs = /\.[cm]?js$/.test(rel);
    for (const [name, meta] of info.declared) {
      const fileSub = subpathForFile(pkg, relWithinPkg, name, plan);
      const subKey = `${pkg}\0${fileSub}`;
      if (!postDeclByPkgSub.has(subKey)) postDeclByPkgSub.set(subKey, new Map());
      const map = postDeclByPkgSub.get(subKey);
      const isReexport = meta.node.kind === K.ExportDeclaration;
      const prev = map.get(name);
      const better =
        !prev ||
        (prev.isUntypedJs && !isUntypedJs) ||
        (prev.isUntypedJs === isUntypedJs && prev.isReexport && !isReexport);
      if (better) {
        map.set(name, { file: rel, kind: meta.kind, isReexport, isUntypedJs });
      }
    }
  }

  // Classify every `public-name-map.tsv` row for allowlist barrel generation & `--report-unused`.
  const publicAllowedByPkgSub = new Map(); // `${pkg}\0${subpath}` -> Set<finalSymName>
  const unusedReport = {
    prunedInternalSamePackageOrUnused: [],
    keptInternalCrossPackage: [],
    redirectedInternalCrossPackageTests: [],
    removeSymbols: [...removeSymbolNames].sort(compareStrings),
    unreachableProdFiles: [],
  };
  const testSources = new Map();
  const seenInternalKey = new Set();
  for (const desc of symbolByEntryAndName.values()) {
    if (desc.decision === 'remove' || !targetPkgSet.has(desc.targetPackage)) continue;
    const key = `${desc.targetPackage}\0${desc.targetSubpath}`;
    if (desc.decision === 'internal') {
      const dedupKey = `${key}\0${desc.newName}`;
      if (seenInternalKey.has(dedupKey)) continue;
      seenInternalKey.add(dedupKey);
      const isCrossUsed =
        crossPkgImportedSymbols.get(key)?.has(desc.newName) ||
        crossPkgImportedSymbols.get(`${desc.targetPackage}\0`)?.has(desc.newName);
      const isCrossTestUsed =
        !isCrossUsed &&
        (crossPkgTestImportedSymbols.get(key)?.has(desc.newName) ||
          crossPkgTestImportedSymbols.get(`${desc.targetPackage}\0`)?.has(desc.newName));
      if (isCrossUsed) {
        if (!publicAllowedByPkgSub.has(key)) publicAllowedByPkgSub.set(key, new Set());
        publicAllowedByPkgSub.get(key).add(desc.newName);
        unusedReport.keptInternalCrossPackage.push({ package: desc.targetPackage, subpath: desc.targetSubpath, symbol: desc.newName });
      } else if (isCrossTestUsed) {
        const source = postDeclByPkgSub.get(key)?.get(desc.newName)?.file;
        if (!source) throw new Error(`Cannot resolve test-only import ${desc.targetPackage}/${desc.targetSubpath}#${desc.newName}`);
        unusedReport.redirectedInternalCrossPackageTests.push({ package: desc.targetPackage, subpath: desc.targetSubpath, symbol: desc.newName });
        testSources.set(`${targetSpecifier(desc.targetPackage, desc.targetSubpath)}\0${desc.newName}`, source);
      } else {
        unusedReport.prunedInternalSamePackageOrUnused.push({ package: desc.targetPackage, subpath: desc.targetSubpath, symbol: desc.newName });
      }
      continue;
    }
    if (!publicAllowedByPkgSub.has(key)) publicAllowedByPkgSub.set(key, new Set());
    publicAllowedByPkgSub.get(key).add(desc.newName);
  }
  for (const [key, symSet] of crossPkgImportedSymbols) {
    if (!publicAllowedByPkgSub.has(key)) publicAllowedByPkgSub.set(key, new Set());
    for (const sym of symSet) publicAllowedByPkgSub.get(key).add(sym);
  }

  // An entry can have the same name as another package or subpath. Check the exact
  // entry before relying on historical origins. A test cannot recreate a pruned TSV row.
  for (const [key, symSet] of crossPkgTestImportedSymbols) {
    const [pkg, subpath] = key.split('\0');
    const spec = targetSpecifier(pkg, subpath);
    for (const sym of symSet) {
      const id = `${spec}\0${sym}`;
      if (testSources.has(id) || publicAllowedByPkgSub.get(key)?.has(sym)) continue;
      if (symbolByEntryAndName.has(id)) {
        if (!publicAllowedByPkgSub.has(key)) publicAllowedByPkgSub.set(key, new Set());
        publicAllowedByPkgSub.get(key).add(sym);
      } else {
        const source = postDeclByPkgSub.get(key)?.get(sym)?.file;
        if (source) testSources.set(id, source);
      }
    }
  }

  const generatedBarrels = [];
  const stageWrite = (relPath, content) => {
    const prev = baselineAfterMoves.has(relPath) ? baselineAfterMoves.get(relPath) : readPostMove(relPath);
    virtualFiles.set(relPath, content);
    postMoveFiles.add(relPath);
    if (prev !== content) writes.set(relPath, content);
    else writes.delete(relPath);
  };

  const rewrittenTests = [];
  for (const [rel, info] of postPhase2Info) {
    if (!rel.startsWith('packages/') || !isTestOrFixtureFile(rel)) continue;
    const sf = postPhase2Asts.get(rel);
    const edits = [];
    for (const { specifier, symbols, form, node } of info.imports) {
      if (!specifier.startsWith('@byok-sdk/')) continue;
      if (symbols[0]?.imported === '*' && form === 'import') {
        for (const member of collectNamespaceMemberAccesses(sf, symbols[0].local)) {
          if (testSources.has(`${specifier}\0${member}`)) throw new Error(`Use a named import for ${specifier}#${member} in ${rel}`);
        }
      }
      const groups = new Map();
      const names = form === 'dynamic-import' ? [...extractDynamicSymbols(sf, node)].map(imported => ({ imported })) : symbols;
      for (const sym of names) {
        const source = testSources.get(`${specifier}\0${sym.imported}`);
        const dest = source ? formatRelativeSpecifier(rel, source, './index.js') : specifier;
        if (!groups.has(dest)) groups.set(dest, []);
        groups.get(dest).push(sym);
        if (source) allImportedFiles.add(source);
      }
      if (!groups.size || (groups.size === 1 && groups.has(specifier))) continue;
      if (form === 'import' || form === 'export') {
        edits.push({ start: node.getStart(sf), end: node.getEnd(), replacement: formatImportExportStatements(form, groups) });
      } else {
        if (groups.size !== 1) throw new Error(`Split the mixed dynamic import of ${specifier} in ${rel}`);
        const literal = form === 'import-type' ? node.argument.literal : node.arguments[0];
        edits.push({ start: literal.getStart(sf), end: literal.getEnd(), replacement: `'${[...groups.keys()][0]}'` });
      }
    }
    if (!edits.length) continue;
    stageWrite(rel, applyTextEdits(sf.text, edits));
    rewrittenTests.push(rel);
  }

  // Generate allowlist barrels for active target packages.
  const activeTargetPackages = plan.TARGET_PACKAGES.filter((pkg) => prodFilesByTargetPkg.get(pkg).length > 0);
  const barrelSpecs = [];
  for (const pkg of activeTargetPackages) {
    barrelSpecs.push({ pkg, subpath: '', barrelPath: `packages/${pkg}/src/index.ts` });
    if (pkg === 'store') {
      barrelSpecs.push({ pkg: 'store', subpath: 'sqlite', barrelPath: 'packages/store/src/sqlite.ts' });
      barrelSpecs.push({ pkg: 'store', subpath: 'postgres/migrate', barrelPath: 'packages/store/src/postgres-migrate.ts' });
    } else if (pkg === 'host') {
      barrelSpecs.push({ pkg: 'host', subpath: 'node', barrelPath: 'packages/host/src/node.ts' });
    } else if (pkg === 'bot-collaboration') {
      barrelSpecs.push({ pkg: 'bot-collaboration', subpath: 'node', barrelPath: 'packages/bot-collaboration/src/node.ts' });
    } else if (pkg === 'device') {
      barrelSpecs.push({ pkg: 'device', subpath: 'internal/cli-control', barrelPath: 'packages/device/src/internal/cli-control.ts' });
    }
  }

  for (const { pkg, subpath, barrelPath } of barrelSpecs) {
    const existing = readPostMove(barrelPath);
    if (isManualBarrel(barrelPath, existing, plan)) continue;
    const allowedSyms = new Set(publicAllowedByPkgSub.get(`${pkg}\0${subpath}`) ?? []);
    for (const extraSym of plan.packageTemplates[pkg]?.extraBarrelExports?.[subpath] ?? []) {
      allowedSyms.add(extraSym);
    }
    const decls = postDeclByPkgSub.get(`${pkg}\0${subpath}`) ?? new Map();
    const bySource = new Map();
    for (const sym of [...allowedSyms].sort(compareStrings)) {
      const found = decls.get(sym);
      if (!found) continue;
      if (!bySource.has(found.file)) bySource.set(found.file, { values: new Set(), types: new Set() });
      if (found.kind === 'type') bySource.get(found.file).types.add(sym);
      else bySource.get(found.file).values.add(sym);
      allImportedFiles.add(found.file);
    }
    if (bySource.size === 0 && subpath !== '') continue;
    // If root barrel already exists (e.g. `bot-collaboration/src/index.ts` or `host/src/index.ts` with non-barrel code)
    // and is NOT a pure barrel, do not clobber non-barrel module code!
    const existingInfo = postPhase2Info.get(barrelPath);
    if (existing !== undefined && existingInfo && !existingInfo.barrel && !existing.startsWith('// Generated by scripts/stage-e/migrate.mjs')) {
      continue;
    }
    if (bySource.size > 0) {
      stageWrite(barrelPath, renderAllowlistBarrel(barrelPath, bySource));
      generatedBarrels.push(barrelPath);
    }
  }

  // Compute unreachable production files for `--report-unused`.
  for (const pkg of activeTargetPackages) {
    const template = plan.packageTemplates[pkg];
    const entryFiles = new Set([
      `packages/${pkg}/src/index.ts`,
      ...(template?.tsup?.builds ?? []).flatMap((b) => b.entry.map((e) => `packages/${pkg}/${e}`)),
    ]);
    for (const f of prodFilesByTargetPkg.get(pkg)) {
      if (!entryFiles.has(f) && !allImportedFiles.has(f)) {
        unusedReport.unreachableProdFiles.push(f);
      }
    }
  }

  // Reparse generated entries and redirected tests before deriving package dependencies.
  const finalInfo = new Map(postPhase2Info);
  if (generatedBarrels.length || rewrittenTests.length) {
    const updatedAsts = parseVirtualSources(absRoot, [...generatedBarrels, ...rewrittenTests], virtualFiles);
    for (const [rel, sf] of updatedAsts) {
      finalInfo.set(rel, inspectSourceFile(sf));
    }
  }

  // Determine release version & node engine from authority manifests.
  const readJsonSafe = (rel) => {
    const abs = path.join(absRoot, rel);
    return existsSync(abs) ? JSON.parse(readFileSync(abs, 'utf8')) : undefined;
  };
  const rootManifest = readJsonSafe('package.json') ?? {};
  const versionAuthority =
    readJsonSafe('packages/kernel/package.json') ??
    readJsonSafe('packages/core/package.json') ??
    readJsonSafe('packages/bot-collaboration/package.json') ??
    rootManifest;
  const releaseVersion = versionAuthority.version ?? '0.0.0';
  const nodeEngine = rootManifest.engines?.node ?? '>=24.22.3';
  const rootLicensePath = path.join(absRoot, 'LICENSE');
  const rootLicense = existsSync(rootLicensePath) ? readFileSync(rootLicensePath, 'utf8') : undefined;

  const forbiddenEdges = [];
  const generatedManifests = [];
  const derivedDepsByPkg = new Map();

  for (const pkg of activeTargetPackages) {
    const template = plan.packageTemplates[pkg];
    if (!template) throw new Error(`Missing packageTemplate for target package ${pkg}`);
    const derivedDeps = new Set();
    const derivedDevDeps = new Set();

    for (const [rel, info] of finalInfo) {
      if (packageOfPath(rel) !== pkg || !rel.startsWith(`packages/${pkg}/src/`)) continue;
      const origPath = newToOld.get(rel) ?? rel;
      const isChecks = homeOf(origPath) === 'checks' || homeOf(rel) === 'checks';
      const isProd = isProdSourceFile(rel) && !isChecks;
      for (const imp of info.imports) {
        if (!isProd && imp.specifier.startsWith('.')) {
          const sourcePkg = packageOfPath(path.posix.join(path.posix.dirname(rel), imp.specifier));
          if (sourcePkg && sourcePkg !== pkg && targetPkgSet.has(sourcePkg)) derivedDevDeps.add(sourcePkg);
          continue;
        }
        if (!imp.specifier.startsWith('@byok-sdk/')) continue;
        const toPkg = packageNameFromSpecifier(imp.specifier).slice('@byok-sdk/'.length);
        if (toPkg === pkg) continue;
        if (!isProd) {
          if (targetPkgSet.has(toPkg) || plan.PRIVATE_PACKAGES.includes(toPkg) || plan.KEPT_PRODUCT_PACKAGES.includes(toPkg)) {
            derivedDevDeps.add(toPkg);
          }
          continue;
        }
        if (targetPkgSet.has(toPkg)) {
          for (const sym of imp.symbols) {
            if (!isAllowed(pkg, toPkg, sym.imported)) {
              forbiddenEdges.push({ fromPkg: pkg, toPkg, fromFile: rel, symbol: sym.imported });
            } else {
              derivedDeps.add(toPkg);
            }
          }
        } else {
          forbiddenEdges.push({ fromPkg: pkg, toPkg, fromFile: rel, symbol: imp.symbols[0]?.imported ?? '*' });
        }
      }
    }

    const sortedDerived = [...derivedDeps].sort(compareStrings);
    derivedDepsByPkg.set(pkg, sortedDerived);

    const pkgManifestPath = `packages/${pkg}/package.json`;
    stageWrite(
      pkgManifestPath,
      renderPackageJson(pkg, template, {
        version: releaseVersion,
        nodeEngine,
        derivedDeps: sortedDerived,
        derivedDevDeps: [...derivedDevDeps].sort(compareStrings),
      }),
    );
    generatedManifests.push(pkgManifestPath);

    stageWrite(`packages/${pkg}/tsconfig.json`, renderTsconfigJson(template));
    stageWrite(`packages/${pkg}/tsconfig.build.json`, renderTsconfigBuildJson(template));
    stageWrite(`packages/${pkg}/tsup.config.ts`, renderTsupConfig(pkg, template, postMoveFiles));
    stageWrite(`packages/${pkg}/vitest.config.ts`, renderVitestConfig(pkg, template, postMoveFiles));
    if (rootLicense !== undefined) stageWrite(`packages/${pkg}/LICENSE`, rootLicense);
  }

  // Update kept product/private packages & examples `package.json` to replace dissolved `@byok-sdk/*` workspace deps.
  const keptManifestDirs = [
    ...plan.KEPT_PRODUCT_PACKAGES.map((p) => `packages/${p}`),
    ...plan.PRIVATE_PACKAGES.map((p) => `packages/${p}`),
    ...initialFiles
      .filter((f) => /^examples\/[^/]+\/package\.json$/.test(f))
      .map((f) => path.posix.dirname(f)),
  ];
  for (const dir of keptManifestDirs) {
    const manifestRel = `${dir}/package.json`;
    const prevRaw = readPostMove(manifestRel);
    if (!prevRaw) continue;
    const manifest = JSON.parse(prevRaw);
    const hasOldDep = ['dependencies', 'devDependencies', 'peerDependencies'].some((field) =>
      Object.keys(manifest[field] ?? {}).some((name) => oldPackageNames.has(name)),
    );
    if (!hasOldDep) continue;

    const importedRuntime = new Set();
    const importedDev = new Set();
    for (const [rel, info] of finalInfo) {
      if (!rel.startsWith(`${dir}/`)) continue;
      const targetSet = isTestOrFixtureFile(rel) ? importedDev : importedRuntime;
      for (const imp of info.imports) {
        const name = packageNameFromSpecifier(imp.specifier);
        if (name.startsWith('@byok-sdk/') && name !== manifest.name && !oldPackageNames.has(name)) {
          targetSet.add(name);
        }
      }
    }

    const rewriteDepField = (field, addSet, { createIfMissing = false } = {}) => {
      if (!manifest[field] && (!createIfMissing || addSet.size === 0)) return;
      const next = {};
      for (const [k, v] of Object.entries(manifest[field] ?? {})) {
        if (oldPackageNames.has(k)) continue;
        if (field === 'devDependencies' && manifest.dependencies?.[k]) continue;
        next[k] = v;
      }
      for (const name of addSet) {
        if (!(name in next) && !(field === 'devDependencies' && manifest.dependencies?.[name])) {
          next[name] = 'workspace:*';
        }
      }
      const sorted = Object.fromEntries(Object.entries(next).sort(([a], [b]) => compareStrings(a, b)));
      if (Object.keys(sorted).length > 0) manifest[field] = sorted;
      else delete manifest[field];
    };
    rewriteDepField('dependencies', importedRuntime, { createIfMissing: true });
    rewriteDepField('devDependencies', importedDev, { createIfMissing: true });
    rewriteDepField('peerDependencies', new Set(), { createIfMissing: false });
    stageWrite(manifestRel, `${JSON.stringify(manifest, null, 2)}\n`);
  }

  // Fail closed if any non-test AST import/export/dynamic-import still references a dissolved `@byok-sdk/*` package!
  const leftoverDissolvedImports = [];
  for (const [rel, info] of finalInfo) {
    if (isTestOrFixtureFile(rel)) continue;
    // Skip repo verification/architecture scripts outside `packages/` and `examples/` that intentionally inspect old names.
    if (rel.startsWith('scripts/')) continue;
    for (const imp of info.imports) {
      const pkgName = packageNameFromSpecifier(imp.specifier);
      if (oldPackageNames.has(pkgName)) {
        leftoverDissolvedImports.push({ file: rel, specifier: imp.specifier, form: imp.form });
      }
    }
  }

  // Determine dissolved package directories that will be completely empty after moves + dissolvedDeletes.
  const prunedOldPackages = [];
  for (const oldPkg of plan.OLD_PACKAGES) {
    const prefix = `packages/${oldPkg}/`;
    const hadFiles = initialFiles.some((f) => f.startsWith(prefix));
    const remaining = [...postMoveFiles].filter((f) => f.startsWith(prefix));
    if (hadFiles && remaining.length === 0) {
      prunedOldPackages.push(`packages/${oldPkg}`);
    }
  }

  // Deduplicate forbiddenEdges, remainingRemoveCallers, and leftoverDissolvedImports deterministically.
  const dedupByKey = (arr, keyFn) => {
    const seen = new Map();
    for (const item of arr) {
      const k = keyFn(item);
      if (!seen.has(k)) seen.set(k, item);
    }
    return [...seen.entries()].sort(([a], [b]) => compareStrings(a, b)).map(([, v]) => v);
  };
  const uniqueForbiddenEdges = dedupByKey(forbiddenEdges, (e) => `${e.fromPkg}->${e.toPkg}:${e.fromFile}:${e.symbol}`);
  const uniqueRemoveCallers = dedupByKey(remainingRemoveCallers, (r) => `${r.file}:${r.symbol}:${r.form}`);
  const uniqueLeftoverDissolved = dedupByKey(leftoverDissolvedImports, (l) => `${l.file}:${l.specifier}:${l.form}`);

  const blockers = [
    ...uniqueForbiddenEdges.map(
      (e) => `forbidden cross-package edge: ${e.fromPkg} -> ${e.toPkg} (${e.fromFile} imports ${e.symbol})`,
    ),
    ...uniqueRemoveCallers.map(
      (r) => `remaining caller of removed symbol ${r.symbol}: ${r.file} (${r.form})`,
    ),
    ...uniqueLeftoverDissolved.map(
      (l) => `unresolved dissolved package import: ${l.file} -> ${l.specifier} (${l.form})`,
    ),
  ];

  const hasChanges = moves.length > 0 || writes.size > 0 || dissolvedDeletes.size > 0 || prunedOldPackages.length > 0;

  const summary = {
    movesCount: moves.length,
    movesByCategory: Object.fromEntries(
      [...Map.groupBy(moves, (m) => m.category).entries()]
        .map(([k, v]) => [k, v.length])
        .sort(([a], [b]) => compareStrings(a, b)),
    ),
    astRewrittenFilesCount: astRewrittenFiles.length,
    appliedDeclRenamesCount: appliedDeclRenames.length,
    collapsedDuplicatesCount: collapsedDuplicates.length,
    deletedRemoveDeclsCount: deletedRemoveDecls.length,
    generatedBarrelsCount: generatedBarrels.length,
    generatedManifestsCount: generatedManifests.length,
    totalFileWritesCount: writes.size,
    dissolvedDeletesCount: dissolvedDeletes.size,
    prunedOldPackages,
    derivedDepsByPkg: Object.fromEntries(derivedDepsByPkg),
    forbiddenEdgesCount: uniqueForbiddenEdges.length,
    remainingRemoveCallersCount: uniqueRemoveCallers.length,
    leftoverDissolvedImportsCount: uniqueLeftoverDissolved.length,
    hasChanges,
  };

  if (dryRun) {
    return {
      ok: true,
      planErrors: [],
      blockers,
      moves,
      writes,
      deletes: dissolvedDeletes,
      prunedOldPackages,
      forbiddenEdges: uniqueForbiddenEdges,
      remainingRemoveCallers: uniqueRemoveCallers,
      unusedReport,
      summary,
    };
  }

  if (check) {
    return {
      ok: blockers.length === 0 && !hasChanges,
      planErrors: [],
      blockers,
      moves,
      writes,
      deletes: dissolvedDeletes,
      prunedOldPackages,
      forbiddenEdges: uniqueForbiddenEdges,
      remainingRemoveCallers: uniqueRemoveCallers,
      unusedReport,
      summary,
    };
  }

  // Execute mode: fail closed BEFORE mutating disk if any forbidden edge or remaining `remove` caller exists!
  if (blockers.length > 0) {
    return {
      ok: false,
      planErrors: [],
      blockers,
      moves,
      writes,
      deletes: dissolvedDeletes,
      prunedOldPackages,
      forbiddenEdges: uniqueForbiddenEdges,
      remainingRemoveCallers: uniqueRemoveCallers,
      unusedReport,
      summary,
    };
  }

  // Commit Phase 1: state-convergent `git mv` (preserving rename history).
  for (const m of moves) {
    const absFrom = path.join(absRoot, m.from);
    const absTo = path.join(absRoot, m.to);
    if (!existsSync(absFrom) && existsSync(absTo)) continue;
    mkdirSync(path.dirname(absTo), { recursive: true });
    if (trackedSet.has(m.from)) {
      execFileSync('git', ['mv', m.from, m.to], { cwd: absRoot, stdio: 'pipe' });
    } else {
      writeFileSync(absTo, readFileSync(absFrom));
      rmSync(absFrom);
    }
  }

  // Commit Phase 2 & 3 file writes (only changed files!).
  for (const [relPath, content] of [...writes.entries()].sort(([a], [b]) => compareStrings(a, b))) {
    const abs = path.join(absRoot, relPath);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, normalizeLf(content));
  }

  // Commit Phase 3 dissolved file deletions & empty directory pruning.
  for (const relPath of [...dissolvedDeletes].sort(compareStrings)) {
    const abs = path.join(absRoot, relPath);
    if (!existsSync(abs)) continue;
    if (trackedSet.has(relPath)) {
      execFileSync('git', ['rm', '-f', '--', relPath], { cwd: absRoot, stdio: 'pipe' });
    } else {
      rmSync(abs);
    }
  }
  for (const oldDir of prunedOldPackages) {
    const absDir = path.join(absRoot, oldDir);
    if (existsSync(absDir)) rmSync(absDir, { recursive: true, force: true });
  }

  return {
    ok: true,
    planErrors: [],
    blockers: [],
    moves,
    writes,
    deletes: dissolvedDeletes,
    prunedOldPackages,
    forbiddenEdges: [],
    remainingRemoveCallers: [],
    unusedReport,
    summary,
  };
}

function parseCliArgs(argv) {
  const opts = { root: defaultRoot, dryRun: false, check: false, reportUnused: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--report-unused') opts.reportUnused = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--root') {
      opts.root = path.resolve(argv[i + 1] ?? '');
      i += 1;
    } else if (arg.startsWith('--root=')) {
      opts.root = path.resolve(arg.slice('--root='.length));
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

if (import.meta.main) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = await runMigration(opts);

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: result.ok,
            planErrors: result.planErrors,
            blockers: result.blockers,
            summary: result.summary,
            ...(opts.reportUnused ? { unusedReport: result.unusedReport } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      if (result.planErrors.length > 0) {
        console.error(`stage-e migrate: FAILED pre-flight with ${result.planErrors.length} plan error(s):`);
        for (const err of result.planErrors.slice(0, 50)) console.error(`  - ${err}`);
        if (result.planErrors.length > 50) console.error(`  ... and ${result.planErrors.length - 50} more`);
      } else {
        const mode = opts.dryRun ? 'dry-run' : opts.check ? 'check' : 'apply';
        const s = result.summary;
        console.log(`stage-e migrate (${mode}):`);
        console.log(`  moves: ${s.movesCount} (${Object.entries(s.movesByCategory).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'})`);
        console.log(`  AST file rewrites: ${s.astRewrittenFilesCount}, decl renames: ${s.appliedDeclRenamesCount}, collapsed duplicate constants: ${s.collapsedDuplicatesCount}, deleted remove decls: ${s.deletedRemoveDeclsCount}`);
        console.log(`  generated barrels: ${s.generatedBarrelsCount}, generated manifests: ${s.generatedManifestsCount}, total file writes: ${s.totalFileWritesCount}`);
        console.log(`  dissolved files deleted: ${s.dissolvedDeletesCount}, pruned old packages: ${s.prunedOldPackages.join(', ') || 'none'}`);
        console.log(`  derived internal deps:`);
        for (const [pkg, deps] of Object.entries(s.derivedDepsByPkg)) {
          console.log(`    @byok-sdk/${pkg}: [${deps.join(', ')}]`);
        }
        if (result.blockers.length > 0) {
          const label = opts.dryRun ? 'pre-execution blockers (would fail closed on execute)' : 'FAIL-CLOSED blockers';
          console.error(`  ${label}: ${result.blockers.length}`);
          for (const b of result.blockers.slice(0, 40)) console.error(`    - ${b}`);
          if (result.blockers.length > 40) console.error(`    ... and ${result.blockers.length - 40} more`);
        }
        if (opts.check && s.hasChanges) {
          console.error(`  --check failed: migration is not converged (${s.movesCount} pending moves, ${s.totalFileWritesCount} file writes, ${s.dissolvedDeletesCount} deletes).`);
        }
        if (opts.reportUnused && result.unusedReport) {
          const u = result.unusedReport;
          console.log(`  --report-unused:`);
          console.log(`    internal exports pruned (same-package or zero-caller): ${u.prunedInternalSamePackageOrUnused.length}`);
          console.log(`    internal exports kept (cross-package prod/examples): ${u.keptInternalCrossPackage.length}`);
          console.log(`    internal names redirected to source (cross-package tests): ${u.redirectedInternalCrossPackageTests.length}`);
          console.log(`    unreachable prod files: ${u.unreachableProdFiles.length}`);
          for (const f of u.unreachableProdFiles.slice(0, 30)) console.log(`      - ${f}`);
          if (u.unreachableProdFiles.length > 30) console.log(`      ... and ${u.unreachableProdFiles.length - 30} more`);
        }
      }
    }

    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`stage-e migrate: ${error.stack ?? error.message}`);
    process.exitCode = 1;
  }
}
