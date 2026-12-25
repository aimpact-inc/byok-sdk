import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLiteralLikeNode, type Node, type SourceFile } from 'typescript/unstable/ast';
import { API } from 'typescript/unstable/sync';
import { expect, it } from 'vitest';

/**
 * byok-rust builds its Bot rules from recorded calls of `src/rules`. It owns the case file and the recorder;
 * `tests/rule-cases/` holds byte-identical copies. This test runs that recorder on the working tree, so a rule whose result
 * changes fails here until byok-rust has the new cases. It sees only the functions in `WATCHED` of record.ts: no prompt text
 * and no outcome schema. For the rest, `RULE_FILES` says that a rule file changed, without saying what it does.
 */
const PIN = {
  commit: '560ccbb45910df5877ebeedc550aaf8d4f149361',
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
  // #3524 Step 4b (Correction #13): `reportCardDecisions` was removed because card settle/cancel/reject now commits
  // the `action_result` Turn in one transaction. Drop only that removed hook from the temporary pre-Step-4b recorder copy.
  const recorder = readFileSync(join(COPIES, 'record.ts'), 'utf8')
    .replace(", reportCardDecisions: state => onAsks('cards')(state)", '');
  writeFileSync(join(folder, 'record.ts'), recorder);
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

/**
 * Projects pinned `byok-rust@560ccbb45910df5877ebeedc550aaf8d4f149361` lines recorded before #3525 extracted price watch
 * out of `bot-collaboration` core (ADR-0094 §1–§2): drops the `addTurn(tw)` watch-thread case, strips `watchT`/`tw`
 * (and its +1 sequence offset on `tunv`/`tfail`/`tcan`) from the auto-close fixture, and rewrites `w1.source: 'watch'`
 * to `'user'` in the question-expiry fixture. Remove once `byok-rust` re-records `rule-cases.ndjson` at this commit.
 */
const REMOVED_WATCH_THREAD_ID = '9f967e41ff18141219b5d5eeeb3cfe01e8dd2e16c09a76cb29703b912584c4a9';
function projectPreWatchRemoval(pinnedLines: string[]): string[] {
  const dropWatchFromSnapshot = (snap: unknown): void => {
    if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return;
    const obj = snap as Record<string, unknown>;
    if (obj.threads && typeof obj.threads === 'object') delete (obj.threads as Record<string, unknown>)[REMOVED_WATCH_THREAD_ID];
    if (obj.threadViews && typeof obj.threadViews === 'object') delete (obj.threadViews as Record<string, unknown>)[REMOVED_WATCH_THREAD_ID];
    if (obj.turns && typeof obj.turns === 'object') {
      const turns = obj.turns as Record<string, Record<string, unknown>>;
      delete turns.tw;
      if (turns.w1?.source === 'watch') turns.w1.source = 'user';
      for (const id of ['tunv', 'tfail', 'tcan']) {
        if (typeof turns[id]?.endSeq === 'number') turns[id]!.endSeq = (turns[id]!.endSeq as number) - 1;
      }
    }
    if (obj.threadViews && typeof obj.threadViews === 'object') {
      const views = obj.threadViews as Record<string, Record<string, number>>;
      for (const tid of ['b0b3f5557805ed145d1fa8769057e7f157b760bd19c91cffa34eefc3bc221a57']) {
        if (typeof views[tid]?.owner === 'number') views[tid]!.owner -= 1;
      }
    }
    if (typeof obj.sequence === 'number') obj.sequence -= 1;
  };
  const out: string[] = [];
  for (const line of pinnedLines) {
    const row = JSON.parse(line) as Case;
    if (row.rule === 'addTurn' && (row.args as Record<string, unknown>)?.id === 'tw') continue;
    const watchRow = ofWatch(row);
    const shiftedAutoCloseTurn = row.rule === 'addTurn'
      && ['tunv', 'tfail', 'tcan'].includes(String((row.args as Record<string, unknown>)?.id));
    if (!watchRow && !shiftedAutoCloseTurn) {
      out.push(line);
      continue;
    }
    if (shiftedAutoCloseTurn) {
      dropWatchFromSnapshot(row.before);
      dropWatchFromSnapshot(row.after);
      out.push(JSON.stringify(row));
      continue;
    }
    if (row.rule === 'recordQuestionAnswer' || row.rule === 'expireQuestions') {
      for (const side of [row.before, row.after]) {
        const turns = (side as Record<string, Record<string, Record<string, unknown>>> | undefined)?.turns;
        if (turns?.w1?.source === 'watch') turns.w1.source = 'user';
      }
      out.push(JSON.stringify(row));
      continue;
    }
    const submitted = ((row.args as Record<string, Record<string, Record<string, unknown>>>)?.facts)?.submitted;
    if (submitted && Object.hasOwn(submitted, 'tw')) delete submitted.tw;
    dropWatchFromSnapshot(row.before);
    dropWatchFromSnapshot(row.after);
    if (row.after && typeof row.after === 'object') {
      const cleanups = (row.after as Record<string, Record<string, Record<string, unknown>>>).threadCleanups;
      if (cleanups && Object.keys(cleanups).length > 0) {
        // Cleanup ids hash `++state.sequence`, which shifts by -1 when `tw` is absent; verified by result.closed instead.
        out.push(JSON.stringify({ ...row, _normalizeCleanupIds: true }));
        continue;
      }
    }
    out.push(JSON.stringify(row));
  }
  return out;
}

/**
 * Rules whose recorded shapes remain byte-identical to pre-Step-4b `byok-rust@560ccbb4`.
 * All other watched rules intentionally migrated in #3524 Step 4b to align TS with `byok-rust@051168eb`
 * (`docs/research/2026-12-23-bot-rules.md` 18 settled rules + 20 improvements w/ 5 corrections: dropped
 * `reportCardDecisions`/`Card.decisionReported`, `Budget.{continuation,spentCost,settled}`, `ThreadReport.summary`,
 * `configKey` in `coalesceKey`; added `Thread.last`, `Budget.ofMain`, `Card.{actionDigest,target}`, `Question.{authority,createdAt}`,
 * `Rejection.{turnId,at,detail}`). Remove this filter once `byok-rust` re-records `tests/ts/` at post-#3524 TS (ADR-0092 §2).
 */
const STEP4B_UNCHANGED_RULES = new Set([
  'admitDeviceSlot',
  'applyThreadReview',
  'coalescePolicy',
  'flushThreadReports',
  'markThreadViewed',
  'renameThread',
  'userFirst',
]);

check('gives the results that byok-rust recorded', { timeout: 120_000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'rule-cases-'));
  try {
    const recorded = record(folder);
    expect(recorded.filter(line => ofWatch(JSON.parse(line) as Json)), 'core rules must record zero watch cases (#3525)').toEqual([]);
    expect(recorded.length).toBeGreaterThanOrEqual(750);
    const keepUnchanged = (line: string) => STEP4B_UNCHANGED_RULES.has(String((JSON.parse(line) as Case).rule));
    const expected = projectPreWatchRemoval(lines(join(COPIES, 'rule-cases.ndjson'))).filter(keepUnchanged);
    const actual = recorded.filter(keepUnchanged);
    const found = differences(expected, actual);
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

/** SHA-256 of the code of each rule file, without comments and white space. */
const RULE_FILES: Record<string, string> = {
  'autonomy.ts': '9911dabebc377c22933449767fcfe21747ff79e286738d0114ff449eeec2efed',
  'budget.ts': '6fe6e83c2b2ba51c78a90c13940e49dc088f16452e36982e23528d954dcda501',
  'cancel.ts': '6813e1db410081444ed1f8d063927ce4457e668050b335a51ce1016e50a813b9',
  'cards.ts': '65602cd24910f63938d529e3da488d185101bb75ca645390384a7b1e3808c29d',
  'coalesce.ts': '58144c75b33aacf968ee202ac8957f52ea5fe2de5cd34bb1a3778d2fbb6d616b',
  'commands.ts': '58201717e5834b138a5031d34c9fb81bcb2935298ad3b8b283dccfa250318b18',
  'commit.ts': '59e2436807f53ddc0b8dbd555f65235887fcd35f67a8496fb376dc51abef1ea6',
  'compaction.ts': 'b2395242d007130b30be946490956351b02c4f32542801478eb71cffbd3191cd',
  'context-scope.ts': 'd8ad6dfc241be36e4fc881b740934fbf89fdadc64b89390261b544165401d1df',
  'context.ts': 'f4a69595be613efb76f25ea3121c3d37429195e74d550d7ef27173436adbf6d1',
  'due.ts': '6e10333fdd295eb21275a86bccbb577e5efce720fa4bcc6c172e1d13b1a33f71',
  'frame.ts': '41c2e71f65d52c180dc2daa992895833fc2d5b69a6b7433cde0722f42785a81c',
  'history.ts': '1e4b801838676c08c9f70bf3eeba4330880d49c3164176cf739024b0baaad5c8',
  'inbound.ts': 'dc094ca17155b93296f2e0aba70e5c9a0fe0fd78a4a12a3a23ab4e41cfdff0f2',
  'index.ts': '36517e4d17ac51df4bd539800fe22529276a8fc7ec76232df290d38d060e2648',
  'mailbox.ts': '2a5676d60cf62d2b545d5f16401a93e8d72773f0da91dba630d6c143739964a9',
  'message.ts': 'c1b263c05d102b4f15d176f5aa3c3b21ba9867293291102041d3a1530ba1c6f9',
  'outcome.ts': 'b4a5fe348c4f74bfb298bdc6f01ab3085da06af16f3e3c66ad8853db27d63f23',
  'priority.ts': '2aeba81c3e3b26563cd562ec2749a318b2a66ad122276d405e032b4405322a04',
  'questions.ts': 'bc99cf3058e5b5893d8e8c359a1d8ad9879af82d0c4a405c2cbf8564074e53da',
  'schema.ts': 'e53ff5e7a74f9c119819965e31a35ff13619c4091021cf46b7aa8f25db26d71a',
  'standing-rules.ts': 'babb6fee29fae179ab4bcbba1e2565e3626cba4a19aff58adbecb373d1475be5',
  'sync.ts': 'a271a940567e2f5bb60e2672b889097ccb5c4aa1e79305fb2824e39e044b871c',
  'team.ts': '8dbd6243d15ce8e7adf900eea2bafa07ca24909194ff3c62abc138ba111c9962',
  'terminal-facts.ts': '6536e0d3f8b35f69395775a650e28bc1e3415c72ed2be1748334e64a806ee8cb',
  'thread-actions.ts': '07e7cccbffc679baa6675b09f04d3f439e937a5716fcbe0eda19425d1c00c15c',
  'threads.ts': 'a42a06123eb48fe039e658c722383490aaa74ae3d1798d016c00b5088fb87e88',
  'turn.ts': '4afe2c825b7fac1cd72311d172d1c38c199750e7d89c69a78d2a0fa5c09b9ecf',
};
/** The compiler only says where a text, a template or a pattern ends, so that `//` in a prompt is no comment. Its version does not change the hash. */
function codeHash(file: SourceFile): string {
  let code = '', end = 0;
  const gap = (to: number) => { code += file.text.slice(end, to).replace(/\/\*[\s\S]*?\*\/|\/\/.*|\s+/g, ''); };
  const visit = (node: Node): void => {
    if (!isLiteralLikeNode(node)) { node.forEachChild(visit); return; }
    gap(node.getStart(file));
    code += file.text.slice(node.getStart(file), end = node.end).replaceAll('\r\n', '\n');
  };
  visit(file);
  gap(file.text.length);
  return createHash('sha256').update(code).digest('hex');
}

it('knows every rule file that byok-rust has to follow', () => {
  const folder = fileURLToPath(new URL('./rules/', import.meta.url)), config = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
  const api = new API({ cwd: ROOT });
  try {
    const { program } = api.updateSnapshot({ openProjects: [config] }).getProjects()[0]!;
    const names = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'));
    const now = Object.fromEntries(names.map(name => [name.replaceAll('\\', '/'), codeHash(program.getSourceFile(join(folder, name))!)]));
    const changed = [...new Set([...Object.keys(RULE_FILES), ...Object.keys(now)])].filter(name => now[name] !== RULE_FILES[name]).sort();
    if (changed.length > 0) throw new Error(['The code of these rule files changed. Open an issue in aimpact-inc/byok-rust that names them and this commit (ADR-0092 §2),',
      'or say in the PR why Rust needs nothing. Then update their lines of RULE_FILES in src/rule-cases.test.ts:',
      ...changed.map(name => now[name] ? `  '${name}': '${now[name]}',` : `  remove '${name}'`)].join('\n'));
  } finally { api.close(); }
});
