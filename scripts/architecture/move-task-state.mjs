// One-shot Stage E migration. Run from the SDK root before rebuilding the API goldens.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { API } from 'typescript/unstable/sync';
import { SyntaxKind as K } from 'typescript/unstable/ast';
import { formatPublicNameMap, mapFile, parsePublicNameMap } from '../api-surface/public-name-map.mjs';

const owner = '@byok-sdk/kernel';
const legacy = new Set(['@byok-sdk/protocol', '@byok-sdk/protocol/constants']);
const source = 'packages/protocol/src/task-state.ts';
const target = 'packages/kernel/src/task-state.ts';
const entry = 'packages/kernel/src/index.ts';
const names = new Set(['TASK_STATES', 'TASK_TRANSITIONS', 'TaskState']);
const read = file => readFileSync(file, 'utf8');

function decisions() {
  const { tsRows, rustOnlyRows, errors } = parsePublicNameMap(read(mapFile));
  if (errors.length) throw new Error(errors.join('\n'));
  const rows = [...tsRows.values()];
  const moved = new Map(), keep = [];
  for (const row of rows) {
    if ((!legacy.has(row.entry) && row.entry !== owner) || !names.has(row.name)) {
      keep.push(row);
      continue;
    }
    const prior = moved.get(row.name);
    if (row.target_package !== 'kernel' || row.decision !== 'behavior first' || row.downstream !== '-'
      || (prior && (prior.rust_path !== row.rust_path || prior.kind !== row.kind))) {
      throw new Error('Review the mapping before moving ' + row.entry + ' ' + row.name);
    }
    moved.set(row.name, { ...row, entry: owner });
  }
  if (moved.size !== names.size) throw new Error('Missing task state decisions');
  return formatPublicNameMap([...keep, ...moved.values()], [...rustOnlyRows.values()]);
}

function rewrite(file, text) {
  const edits = [];
  for (const node of file.statements) {
    if (node.kind === K.ExportDeclaration && node.moduleSpecifier?.text === './task-state.js'
      && /packages\/protocol\/src\/(index|constants)\.ts$/.test(file.fileName.replaceAll('\\', '/'))) {
      if (!node.exportClause?.elements?.every(item => names.has(item.name.text))) throw new Error('Unmapped task-state export');
      edits.push([node.getStart(), node.end + Number(text[node.end] === '\n'), '']);
      continue;
    }
    if (node.kind !== K.ImportDeclaration || !legacy.has(node.moduleSpecifier.text)) continue;
    const clause = node.importClause;
    const binding = clause?.namedBindings;
    if (binding?.kind !== K.NamedImports) continue;
    const moved = [], keep = [];
    for (const item of binding.elements) {
      const name = item.propertyName?.text ?? item.name.text;
      (names.has(name) ? moved : keep).push(item.getText());
    }
    if (!moved.length) continue;
    if (clause.name || node.attributes || node.getText().includes('/*') || node.getText().includes('//')) {
      throw new Error('Review mixed import with comments, default or attributes in ' + file.fileName);
    }
    const render = (members, entry) => {
      const list = members.length > 4 ? '\n  ' + members.join(',\n  ') + ',\n' : ' ' + members.join(', ') + ' ';
      return 'import ' + (clause.isTypeOnly ? 'type ' : '') + '{' + list + "} from '" + entry + "';";
    };
    const lines = keep.length ? [render(keep, node.moduleSpecifier.text)] : [];
    lines.push(render(moved, owner));
    edits.push([node.getStart(), node.end, lines.join('\n')]);
  }
  for (const [start, end, replacement] of edits.reverse()) text = text.slice(0, start) + replacement + text.slice(end);
  return text;
}

function move() {
  if (existsSync(source) === existsSync(target)) throw new Error('Expected exactly one task-state implementation');
  const nextMap = decisions();
  const root = process.cwd();
  const files = execFileSync('git', ['ls-files', '-z', 'packages/*/src/*.ts', 'examples/*/src/*.ts'], { encoding: 'utf8' })
    .split('\0').filter(file => file && /\b(TASK_STATES|TASK_TRANSITIONS|TaskState)\b/.test(read(file)))
    .map(file => path.resolve(file));
  const config = path.resolve('.move-task-state.json').replaceAll('\\', '/');
  const api = new API({ cwd: root, fs: {
    readFile: file => file === config ? JSON.stringify({ compilerOptions: { noResolve: true, noLib: true }, files }) : undefined,
    fileExists: file => file === config ? true : undefined,
  } });
  const pending = new Map();
  try {
    const program = api.updateSnapshot({ openProjects: [config] }).getProject(config).program;
    for (const file of files) {
      const text = read(file);
      const next = rewrite(program.getSourceFile(file), text);
      if (next !== text) pending.set(file, next);
    }
  } finally { api.close(); }
  if (existsSync(source)) {
    if (existsSync(entry)) throw new Error('The kernel entry already exists; refusing to overwrite it');
    const test = 'packages/protocol/src/__tests__/task-state.test.ts';
    const movedTest = 'packages/kernel/src/__tests__/task-state.test.ts';
    if (!existsSync(test) || existsSync(movedTest)) throw new Error('Expected the protocol task-state tests');
    mkdirSync(path.dirname(movedTest), { recursive: true });
    execFileSync('git', ['mv', source, target]);
    execFileSync('git', ['mv', test, movedTest]);
    writeFileSync(entry, "export { TASK_STATES, TASK_TRANSITIONS, type TaskState } from './task-state.js';\n");
    execFileSync('git', ['add', entry]);
  }
  for (const [file, text] of pending) writeFileSync(file, text);
  if (read(mapFile) !== nextMap) writeFileSync(mapFile, nextMap);
  console.log('Moved task state and updated ' + pending.size + ' source files.');
}

move();
