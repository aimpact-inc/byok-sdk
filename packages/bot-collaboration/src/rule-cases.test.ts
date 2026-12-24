import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

/**
 * byok-rust builds its Bot rules from recorded calls of `src/rules`. It owns the case file and the recorder;
 * `tests/rule-cases/` holds byte-identical copies. This test runs that recorder on the working tree, so a rule whose result
 * changes fails here until byok-rust has the new cases. It sees only the functions in `WATCHED` of record.ts: no prompt text
 * and no outcome schema.
 */
const PIN = {
  commit: '7af519cd2d2f4f5a2303710368cc9c99f28743da',
  folder: 'crates/byok-bot-collaboration/tests/ts',
  sha256: {
    'rule-cases.ndjson': 'b1995ab8b9df3e739c3d8a4243a81b7d8af33ad58d7fccbb243552f18e6a4eaf',
    'export.ts': 'c32b7e0a11e180bc830028802cd77bb5e33b1a8933f26edca05c13c19cdda240',
    'record.ts': '70d2707686043415dcfe7faaa06591f697b66307ce5e2c6ffbb5f23093fba37e',
    'without-host.test.ts': '261edb92cfd1bd0cec186edf44c57450a581c754495701172240b21c35fe47fb',
  },
  /** Cases of `ofWatch`. They leave with the price watch (ADR-0094 §1). */
  watchCases: 8,
};
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const COPIES = fileURLToPath(new URL('../tests/rule-cases/', import.meta.url));

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Row = { [key: string]: Json };
interface Case extends Row { rule: string; args: Json }

/** A thread or a turn that the price watch made. */
const ofWatch = (value: Json): boolean => value !== null && typeof value === 'object'
  && (!Array.isArray(value) && (value.origin === 'watch' || value.source === 'watch') || Object.values(value).some(ofWatch));

const short = (value: Json | undefined, max: number) => {
  const text = value === undefined ? 'absent' : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
};
/** The places where two results differ, so that a long state does not hide the change. */
function changes(pinned: Json | undefined, now: Json | undefined, path: string): string[] {
  if (JSON.stringify(pinned) === JSON.stringify(now)) return [];
  if (pinned && now && typeof pinned === 'object' && typeof now === 'object' && Array.isArray(pinned) === Array.isArray(now)) {
    const [a, b] = [pinned as Row, now as Row];
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(key => changes(a[key], b[key], path ? `${path}.${key}` : key));
  }
  return [`${path}: byok-rust has ${short(pinned, 300)}, this tree gives ${short(now, 300)}`];
}

/** Every case that is only in one of the two files. A call that both make with another result is one entry, and comes first. */
function differences(pinned: string[], recorded: string[]): string[] {
  const [before, after] = [new Set(pinned), new Set(recorded)];
  const call = ({ rule, args, before: rows }: Case) => JSON.stringify([rule, args, rows]);
  const added = recorded.filter(line => !before.has(line)).map(line => JSON.parse(line) as Case);
  const title = (row: Case, what: string) => `${row.rule}${ofWatch(row) ? ' [price watch]' : ''}, ${what}\n    args: ${short(row.args, 600)}`;
  const changed: string[] = [], gone: string[] = [];
  for (const [index, line] of pinned.entries()) {
    if (after.has(line)) continue;
    const row = JSON.parse(line) as Case, where = `line ${index + 1} of rule-cases.ndjson`;
    const same = added.findIndex(other => call(other) === call(row));
    if (same < 0) { gone.push(title(row, `${where}: not recorded any more, because its input or an earlier result changed`)); continue; }
    const [now] = added.splice(same, 1);
    changed.push([title(row, `${where}: another result`), ...changes(row, now, '')].join('\n    '));
  }
  return [...changed, ...gone, ...added.map(row => `${title(row, 'a call that byok-rust does not have')}\n    result: ${short(row.error ?? row.result, 300)}`)];
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 1 << 28 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed:\n${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

const lines = (file: string) => readFileSync(file, 'utf8').trimEnd().split('\n');

/** The cases of this working tree, with uncommitted files. Git writes only into `folder`. */
function record(folder: string): string[] {
  const objects = join(folder, 'objects');
  mkdirSync(objects);
  const env = { GIT_INDEX_FILE: join(folder, 'index'), GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: [resolve(ROOT, run('git', ['rev-parse', '--git-path', 'objects'], {})), process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES]
      .filter(Boolean).join(delimiter) };
  run('git', ['add', '--all', '--', 'packages'], env);
  const tree = run('git', ['write-tree'], env);
  for (const name of Object.keys(PIN.sha256)) copyFileSync(join(COPIES, name), join(folder, name));
  // The recorder unpacks what COMMIT names. Everything else of it stays as byok-rust wrote it.
  const script = readFileSync(join(COPIES, 'export.ts'), 'utf8').split(/(?<=^const COMMIT = ')[0-9a-f]{40}(?=';$)/m);
  if (script.length !== 2) throw new Error('export.ts of byok-rust does not name its commit in one place any more');
  writeFileSync(join(folder, 'export.ts'), script.join(tree));
  try { run('bun', [join(folder, 'export.ts'), ROOT], env); } catch (error) {
    throw new Error('The recorder of byok-rust runs the unit tests of the rules, and it stopped. Fix a failing test first. A test that '
      + 'needs a Host belongs in a file that export.ts does not list, such as coalesce-host.test.ts. A change of the recorder starts in '
      + `byok-rust.\n${(error as Error).message}`);
  }
  return lines(join(folder, 'rule-cases.ndjson'));
}

// On Windows, Git may check the copies out with CRLF, and the recorder needs `tar` and symlinks. The rules do not depend on
// the platform.
const check = it.skipIf(process.platform === 'win32');

check('holds the files of byok-rust unchanged', () => {
  const found = Object.keys(PIN.sha256).map(name => [name, createHash('sha256').update(readFileSync(join(COPIES, name))).digest('hex')]);
  expect(Object.fromEntries(found), `tests/rule-cases/ must be a copy of ${PIN.folder} of byok-rust. Change it there first.`).toEqual(PIN.sha256);
  expect(lines(join(COPIES, 'rule-cases.ndjson')).filter(line => ofWatch(JSON.parse(line) as Json))).toHaveLength(PIN.watchCases);
});

check('gives the results that byok-rust recorded', { timeout: 120_000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'rule-cases-'));
  try {
    const found = differences(lines(join(COPIES, 'rule-cases.ndjson')), record(folder));
    if (found.length === 0) return;
    const rules = [...new Set(found.map(text => text.slice(0, text.search(/[ ,]/))))];
    throw new Error([`${found.length} cases of ${rules.join(', ')} differ from byok-rust ${PIN.commit}.`,
      ...found.slice(0, 20).map(text => `- ${text}`), ...(found.length > 20 ? [`… and ${found.length - 20} more`] : []),
      'If the change is meant:',
      '1. Open an issue in aimpact-inc/byok-rust that names the rule and this commit (ADR-0092 §2).',
      `2. There, set COMMIT in ${PIN.folder}/export.ts to the pushed commit of this change, run it, and update`,
      `   ${PIN.folder}/rule-cases.ndjson, its README.md and tests/ts_cases.rs.`,
      '3. When that is merged, copy the four files into packages/bot-collaboration/tests/rule-cases and update PIN in src/rule-cases.test.ts.',
    ].join('\n'));
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
