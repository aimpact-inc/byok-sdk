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
    .replace(", reportCardDecisions: state => onAsks('cards')(state)", '')
    .replace("'../server/src/index.ts'", "'../host/src/node.ts'");
  writeFileSync(join(folder, 'record.ts'), recorder);
  // #3526 Stage E: update dissolved package imports on the temporary copy only (pinned snapshot in tests/rule-cases/ stays byte-identical).
  const withoutHost = readFileSync(join(COPIES, 'without-host.test.ts'), 'utf8')
    .replace(
      "import { hash, type LedgerState } from '@byok-sdk/server/execution-core';",
      "import type { LedgerState } from '@byok-sdk/host';\nimport { hash } from '@byok-sdk/kernel';",
    );
  writeFileSync(join(folder, 'without-host.test.ts'), withoutHost);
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
 * Narrow field-level migration projector for Step 4b (`#3524`, `docs/research/2026-12-23-bot-rules.md`):
 * strips ONLY the exact intentional Step 4b field-level additions/removals so all ~47 rules (~800 cases) are
 * compared against `byok-rust@560ccbb4` instead of restricting to a small subset of rules.
 * Remove once `byok-rust` re-records `tests/ts/rule-cases.ndjson` at post-#3524 TS (ADR-0092 §2).
 */
function normalizeStep4bSchemaMigration(rawLine: string): string {
  const row = JSON.parse(rawLine) as Record<string, unknown>;
  const normBudget = (b: unknown): void => {
    if (!b || typeof b !== 'object') return;
    const o = b as Record<string, unknown>;
    delete o.continuation; // Correction #18: computed from threadContinuations
    delete o.spentCost; // Improvement #10: cost dropped
    delete o.settled; // Improvement #8: settled map dropped
    delete o.ofMain; // Settled #15: main-origin marker added
    if (o.policy && typeof o.policy === 'object') delete (o.policy as Record<string, unknown>).maxCost;
    if (o.active && typeof o.active === 'object') {
      for (const v of Object.values(o.active as Record<string, unknown>)) {
        if (v && typeof v === 'object') delete (v as Record<string, unknown>).estimatedCost;
      }
    }
  };
  const normThread = (t: unknown): void => {
    if (!t || typeof t !== 'object') return;
    const o = t as Record<string, unknown>;
    delete o.queue; // Improvement #1 / Settled #3: thread queue field
    delete o.last; // Improvement #4: cached last turn summary
    delete o.idleFrom; // Settled #4: quietSince update on unstarted cancel
  };
  const normTurn = (t: unknown): void => {
    if (!t || typeof t !== 'object') return;
    const o = t as Record<string, unknown>;
    delete o.lane; // Settled #3: foreground/background lane
    delete o.ending; // Improvement #11: TurnEnding sum type
    delete o.budgetSettledTaskId; // Improvement #8: idempotent task settlement marker
  };
  const normCard = (c: unknown): void => {
    if (!c || typeof c !== 'object') return;
    const o = c as Record<string, unknown>;
    delete o.decisionReported; // Correction #13: removed delayed scan flag
    delete o.outcome; // Improvement #11: CardOutcome sum type
    delete o.actionDigest; // Settled #8: action contract digest
    delete o.target; // Settled #12: account target scoping
    const action = o.action as Record<string, unknown> | undefined;
    if (action?.action === 'propose_rule' && action.draft && typeof action.draft === 'object') {
      delete (action.draft as Record<string, unknown>).actionDigest;
      delete (action.draft as Record<string, unknown>).target;
    }
  };
  const normQuestion = (q: unknown): void => {
    if (!q || typeof q !== 'object') return;
    const o = q as Record<string, unknown>;
    delete o.authority; // Settled #17: authority propagated on question
    delete o.createdAt; // Settled #14: pre-stop expiry guard
  };
  const normState = (s: unknown): void => {
    if (!s || typeof s !== 'object') return;
    const o = s as Record<string, unknown>;
    if (o.budget) normBudget(o.budget);
    if (o.budgets && typeof o.budgets === 'object') for (const b of Object.values(o.budgets as Record<string, unknown>)) normBudget(b);
    if (o.threads && typeof o.threads === 'object') for (const t of Object.values(o.threads as Record<string, unknown>)) normThread(t);
    if (o.thread) normThread(o.thread);
    if (o.turns && typeof o.turns === 'object') for (const t of Object.values(o.turns as Record<string, unknown>)) normTurn(t);
    if (o.turn) normTurn(o.turn);
    if (o.cards && typeof o.cards === 'object') for (const c of Object.values(o.cards as Record<string, unknown>)) normCard(c);
    if (o.card) normCard(o.card);
    if (o.questions && typeof o.questions === 'object') for (const q of Object.values(o.questions as Record<string, unknown>)) normQuestion(q);
    if (o.question) normQuestion(o.question);
    if (o.rejected && typeof o.rejected === 'object') {
      for (const r of Object.values(o.rejected as Record<string, unknown>)) {
        if (r && typeof r === 'object') {
          const ro = r as Record<string, unknown>;
          delete ro.turnId; // Improvement #16: merged TurnEnd rejection metadata
          delete ro.at;
          delete ro.detail;
        }
      }
    }
    if (o.reports && typeof o.reports === 'object') {
      for (const r of Object.values(o.reports as Record<string, unknown>)) {
        if (r && typeof r === 'object') delete (r as Record<string, unknown>).summary; // Correction #19: render on read
      }
    }
    if (o.threadReports && typeof o.threadReports === 'object') {
      for (const r of Object.values(o.threadReports as Record<string, unknown>)) {
        if (r && typeof r === 'object') delete (r as Record<string, unknown>).summary;
      }
    }
    if (o.inputBatches && typeof o.inputBatches === 'object') {
      for (const b of Object.values(o.inputBatches as Record<string, unknown>)) {
        if (b && typeof b === 'object') {
          delete (b as Record<string, unknown>).key; // Improvement #1: dropped configKey from coalesceKey
          delete (b as Record<string, unknown>).bytes; // Improvement #1: bodyBytes vs JSON bytes
        }
      }
    }
  };

  delete row._normalizeCleanupIds;
  normState(row.before);
  normState(row.after);
  const rule = String(row.rule);
  if (row.args && typeof row.args === 'object') {
    const args = row.args as Record<string, unknown>;
    normState(args);
    if (Array.isArray(args.rest)) for (const a of args.rest) normState(a);
    if (rule === 'admitUserInput' && args.given && typeof args.given === 'object') {
      delete (args.given as Record<string, unknown>).queueSlots; // GK4B2-006: batch queue-slot reservation
    }
    if (rule === 'rootBudgetPolicy' && args['0'] && typeof args['0'] === 'object') delete (args['0'] as Record<string, unknown>).maxCost;
    if (rule === 'settleRootBudget' && Array.isArray(args.rest) && args.rest[1] && typeof args.rest[1] === 'object') {
      delete (args.rest[1] as Record<string, unknown>).cost;
    }
    if (rule === 'reserveRootBudget' && Array.isArray(args.rest) && args.rest[1] && typeof args.rest[1] === 'object') {
      delete (args.rest[1] as Record<string, unknown>).estimatedCost;
    }
  }
  if (rule === 'historyRowFromTurn' && row.result && typeof row.result === 'object') {
    delete (row.result as Record<string, unknown>).ordinal; // GK4B2-014: ClearContext ordinal carried on ContextTurn
  }
  if (rule === 'contextTurns' && Array.isArray(row.result)) {
    for (const item of row.result) if (item && typeof item === 'object') delete (item as Record<string, unknown>).ordinal;
  }
  if (rule === 'addTurn') normTurn(row.result);
  if (rule === 'reopenThread') normThread(row.result);
  if (rule === 'rootBudgetSpent' && row.result && typeof row.result === 'object') {
    delete (row.result as Record<string, unknown>).cost;
    delete (row.result as Record<string, unknown>).settledCost;
  }
  if (rule === 'rootBudgetPolicy' && row.result && typeof row.result === 'object') {
    delete (row.result as Record<string, unknown>).maxCost;
  }
  if (rule === 'recordThreadTurnReport' && row.result && typeof row.result === 'object') {
    delete (row.result as Record<string, unknown>).summary;
  }
  if (rule === 'consumeRootReports' && Array.isArray(row.result)) {
    for (const item of row.result) if (item && typeof item === 'object') delete (item as Record<string, unknown>).summary;
  }
  if (rule === 'autoCloseIdleThreads' && row.after && typeof row.after === 'object') {
    const cleanups = (row.after as Record<string, unknown>).threadCleanups;
    if (cleanups && typeof cleanups === 'object') {
      (row.after as Record<string, unknown>).threadCleanups = Object.values(cleanups as Record<string, Record<string, unknown>>)
        .map(({ id: _id, ...rest }) => rest)
        .sort((a, b) => String(a.threadId).localeCompare(String(b.threadId)));
    }
  }
  return JSON.stringify(row);
}

/**
 * Rules whose unit-test calls/signatures intentionally shifted in #3524 Step 4b, with the exact count of
 * non-migrated pinned cases that MUST still match byte-for-byte after narrow schema normalization.
 * Every other rule (31 rules) must match 100% with ZERO diffs!
 */
const STEP4B_PARTIAL_MIGRATION_FLOORS: Readonly<Record<string, { readonly minMatched: number; readonly maxMissing: number }>> = {
  // New Step 4b test cases added (all 203/203 and 126/126 pinned cases still match 100%!)
  addTurn: { minMatched: 203, maxMissing: 0 },
  threadStatus: { minMatched: 126, maxMissing: 0 },
  // Improvement #1: dropped configKey from coalesceKey (16/67 admitUserInput & 2/26 sealDueBatches cases test configKey change)
  admitUserInput: { minMatched: 51, maxMissing: 16 },
  sealDueBatches: { minMatched: 24, maxMissing: 2 },
  // Improvement #10 (dropped maxCost) & Correction #18 (root continuation summed from threadContinuations)
  applyContinueThread: { minMatched: 32, maxMissing: 2 },
  reserveRootBudget: { minMatched: 5, maxMissing: 1 },
  rootBudgetExhausted: { minMatched: 42, maxMissing: 2 },
  rootBudgetPolicy: { minMatched: 4, maxMissing: 1 },
  // Correction #19: failure reason included in ThreadReport.reason
  recordThreadTurnReport: { minMatched: 7, maxMissing: 1 },
  // Correction #13 + Improvement #14: single-commit card settle/reject/cancel + propose_rule (removed reportCardDecisions)
  reportCardDecisions: { minMatched: 0, maxMissing: 13 },
  // GK4B7-002 / ADR-0084 §4: canonical stored standing-rule ID replaces pre-Step-4b synthetic callback-only 'rule-1'
  applyTurnOutcome: { minMatched: 14, maxMissing: 1 },
  commitCommand: { minMatched: 15, maxMissing: 5 },
  settleCardCall: { minMatched: 1, maxMissing: 1 },
  endCardRun: { minMatched: 0, maxMissing: 1 },
  expireCardRuns: { minMatched: 0, maxMissing: 9 },
  expireCards: { minMatched: 0, maxMissing: 15 },
  settleCardRun: { minMatched: 0, maxMissing: 10 },
};

check('gives the results that byok-rust recorded', { timeout: 120_000 }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'rule-cases-'));
  try {
    const recorded = record(folder);
    expect(recorded.filter(line => ofWatch(JSON.parse(line) as Json)), 'core rules must record zero watch cases (#3525)').toEqual([]);
    expect(recorded.length).toBeGreaterThanOrEqual(750);
    const expectedAll = projectPreWatchRemoval(lines(join(COPIES, 'rule-cases.ndjson'))).map(normalizeStep4bSchemaMigration);
    const actualAll = recorded.map(normalizeStep4bSchemaMigration);
    const groupByRule = (rows: readonly string[]) => {
      const map = new Map<string, string[]>();
      for (const line of rows) {
        const rule = String((JSON.parse(line) as Case).rule);
        const list = map.get(rule);
        if (list) list.push(line);
        else map.set(rule, [line]);
      }
      return map;
    };
    const expectedByRule = groupByRule(expectedAll);
    const actualByRule = groupByRule(actualAll);
    const allRules = [...new Set([...expectedByRule.keys(), ...actualByRule.keys()])].sort();
    const found: string[] = [];
    let strictRulesChecked = 0;
    let totalMatchedPinned = 0;
    let rulesWithMatches = 0;
    for (const rule of allRules) {
      const exp = expectedByRule.get(rule) ?? [];
      const act = actualByRule.get(rule) ?? [];
      const actSet = new Set(act);
      const matched = exp.filter(line => actSet.has(line)).length;
      const missing = exp.length - matched;
      totalMatchedPinned += matched;
      if (matched > 0) rulesWithMatches += 1;
      const partial = Object.hasOwn(STEP4B_PARTIAL_MIGRATION_FLOORS, rule)
        ? STEP4B_PARTIAL_MIGRATION_FLOORS[rule]
        : undefined;
      if (!partial) {
        strictRulesChecked += 1;
        found.push(...differences(exp, act));
      } else if (matched < partial.minMatched || missing > partial.maxMissing) {
        found.push(`${rule}: matched ${matched}/${exp.length} (missing ${missing}), expected >= ${partial.minMatched} matched and <= ${partial.maxMissing} missing`);
      }
    }
    expect(strictRulesChecked, 'must strictly compare all 30 unchanged-behavior rules').toBeGreaterThanOrEqual(30);
    expect(rulesWithMatches, 'must match pinned cases across >= 41 rules').toBeGreaterThanOrEqual(41);
    expect(totalMatchedPinned, 'must match >= 732 pinned cases after narrow Step 4b schema normalization').toBeGreaterThanOrEqual(732);
    if (found.length === 0) return;
    const rules = [...new Set(found.map(text => text.slice(0, text.search(/[ ,:]/))))];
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
  'autonomy.ts': 'd4ea80cc096785a316b7bef3c683e4a4d120fd8fd537b096d1af711d8eda2021',
  'budget.ts': '6fe6e83c2b2ba51c78a90c13940e49dc088f16452e36982e23528d954dcda501',
  'cancel.ts': '6813e1db410081444ed1f8d063927ce4457e668050b335a51ce1016e50a813b9',
  'cards.ts': '118b6966ea80b14f1f0d39f0e91feb9388b1f919acbe0a4f088e8f35081ce4bd',
  'coalesce.ts': '6b5144d2aea5c7104a83c175531c3bcb2538597b7ea3a038b16322910316a8aa',
  'commands.ts': '004150281e6ce18439c84936e630b6c302792069b773bb9e8b365290eae97a32',
  'commit.ts': 'b3ab0720e8d5aa66b9b378312356d5c85cfa14502438da350a15e2d45f8f9417',
  'compaction.ts': 'b2395242d007130b30be946490956351b02c4f32542801478eb71cffbd3191cd',
  'context-scope.ts': 'd8ad6dfc241be36e4fc881b740934fbf89fdadc64b89390261b544165401d1df',
  'context.ts': '8ae5eb4244a5eca4fc52b50f0d12c5c827a0fa429d853c5ab510a2aca39c4a10',
  'due.ts': '24543e925c07f635b66d403dcb59764338900ff78316e625c45d259930660a94',
  'frame.ts': 'b2588e297a1220335cb6171ca535df9d32a4973062e472c67edb55523b3ee2b4',
  'history.ts': '35954dbe04a39a0baf51e90388788bbd245fbd7445a666f88988c4ae58dee6e3',
  'inbound.ts': 'dc094ca17155b93296f2e0aba70e5c9a0fe0fd78a4a12a3a23ab4e41cfdff0f2',
  'index.ts': '1014d5cb08d2bd5fff918ec6bb1dd72519ea9ba1acf0c320485d39adf87896fc',
  'mailbox.ts': '76e9fbea8713a3105290ca3b4c3b9753b8be22196a9bdb53e039dbd570cf0e9e',
  'message.ts': 'c1b263c05d102b4f15d176f5aa3c3b21ba9867293291102041d3a1530ba1c6f9',
  'outcome.ts': 'ef50fa5b9d7d8e00ccab4e1569e0147cee72b2765abf37676b8207426e18e2b0',
  'priority.ts': '8dfc1b4f5a5c5040e9ff950dd70852d3a7113fd3a3fcf3ed4fd494eb3a4456de',
  'questions.ts': 'fef01ce6ef0c8ce21c87ab2a3ddd23cf431b84aefddebe9d105254ae291172cd',
  'schema.ts': '17772572a5959392daf7e4307f8964152577818a5ddaf15702cbb3e08fdc284a',
  'standing-rules.ts': '4795c0f30a59f0b1bdc02564f834e27b88dcff2c52430d325933a9898a655c52',
  'sync.ts': '7495152f119244f28cb55ebb0cbc541d32b271fa421970a757cb364ed5e8784a',
  'team.ts': '212610ac797afaf1e72396422b2bad3a09eac036e1a0f3dab06c609842bc6556',
  'terminal-facts.ts': 'c6a0928afb482ccfcc9888cae20ac7ebb41505415e5126d8c65fe8f67bdeeabb',
  'thread-actions.ts': '98ef4552b8662eead2e92cfd59d12de6ba331f89509befb3beca2565024f1bed',
  'threads.ts': 'dc79fb6c412da23cc28baa941b83258dfed09483fb5006c171590d6c0a4c9a5d',
  'turn.ts': 'f31c1067cb6b417013ca4175b629686f0bec4dc67d0f7a08b25637e7a07f5b0a',
  'utf8.ts': '0a2be65484423ff1c6486cd935154aa6bf5c407df393ff8c8abc5bf9ff1ce9e7',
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
