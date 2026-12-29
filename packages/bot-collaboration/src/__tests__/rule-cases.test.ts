import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { BUDGETS } from './rule-cases/budgets.js';
import { CARDS } from './rule-cases/cards.js';
import { COMMANDS } from './rule-cases/commands.js';
import { DEEDS } from './rule-cases/deeds.js';
import { MESSAGES } from './rule-cases/messages.js';
import { QUESTIONS } from './rule-cases/questions.js';
import { REPORTS } from './rule-cases/reports.js';
import { THREADS } from './rule-cases/threads.js';
import { TURNS } from './rule-cases/turns.js';
import { type Compare, type Table, recordedCases, recordedFile } from './support/recorded.js';

/*
 * The rules against 813 recorded answers of the earlier rules. A case has the same answer here, or one of the
 * two lists below names it. The test also fails when an entry of a list is not true any more, so never change
 * a list to make it pass: find out first which side is right.
 */

const COMPARE: Table<Compare> = {
  ...THREADS, ...TURNS, ...MESSAGES, ...COMMANDS, ...CARDS, ...QUESTIONS, ...DEEDS, ...REPORTS, ...BUDGETS,
};

/** Cases without a rule here, by their lines: where the behavior belongs, or why it is gone. */
const NOT_PORTED: Table<{ readonly why: string; readonly lines: readonly number[] }> = {
  'news for a message of the owner': { why: 'a message is its own root, so it never has news', lines: [636, 640] },
  'a result that the owner saw before it ended': { why: 'every result is new when its run ends', lines: [631] },
  'a result that is applied twice': { why: 'the command `end` finds no run', lines: [55, 70] },
  'an emoji that is not one': { why: 'the border checks it', lines: [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19] },
  'a reply that does not match its digest': { why: 'the text of a reply comes from the store', lines: [645, 646] },
  'a card without a row': { why: 'a command names a row', lines: [681] },
  'a turn charged to another root': { why: 'a test added it by hand, and no command makes one', lines: [276, 365, 579] },
  'an offer that cannot be written': { why: 'the Host writes offers, and blocks the turn when it cannot', lines: [539] },
  'a sealed routine, whose offer the Host makes': { why: 'the Host writes offers', lines: [166, 549] },
  'too many images in one message': { why: 'the border checks it, and the rules only what one turn takes together', lines: [486] },
  'a turn that ended before': { why: 'the command `end` finds no run', lines: [448, 550] },
  'a turn id that exists': { why: '`decideOnce` answers a repeated request', lines: [263, 285, 381, 511] },
  'a turn that does not wait': { why: 'the command `start` took it out of the queue', lines: [653, 654, 655] },
  'a run that holds its slot': { why: 'the refusal `thread_busy`', lines: [662] },
  'a run that starts twice': { why: 'the refusal `thread_busy`', lines: [118] },
  'cost limits': { why: 'nothing reports a cost', lines: [1, 113, 126, 675, 676] },
  'a message with the authority of a Bot': { why: 'the command `send` has only the words of a person', lines: [242, 243, 247, 272] },
};

interface Difference {
  readonly line: number;
  readonly recorded: string;
  readonly here: string;
}

/** Other answers on purpose, by rule. The words are those of the comparison. */
const DIFFERENCES: Table<{ readonly why: string; readonly cases: readonly Difference[] }> = {
  threadStatus: {
    why: 'The action of an approved card has a status of its own: no turn works.',
    cases: [{ line: 689, recorded: 'working action c2 false [] null null', here: 'acting action c2 false [] null null' }],
  },
  sealDueBatches: {
    why: 'A changed model or profile of the Bot does not end the time in which messages join. The turn starts later with the setup of that moment.',
    cases: [
      { line: 239, recorded: '["open","key_changed"]', here: '["open","open"]' },
      { line: 595, recorded: '["key_changed"]', here: '["open"]' },
    ],
  },
  admitUserInput: {
    why: 'The first is the changed setup again. In the second the recording counts the text that frames the messages, and here only the messages '
      + 'count. In the third it leaves a batch open that waits for nothing, and here the end of the run closed it.',
    cases: [
      { line: 240, recorded: 'own 1 true images 0', here: 'earlier 2 true images 0' },
      { line: 291, recorded: 'own 1 true images 0', here: 'earlier 3 true images 0' },
      { line: 606, recorded: 'earlier 0 true images 0', here: 'earlier 0 false images 0' },
    ],
  },
  closeThread: {
    why: 'A turn that never started has no result, so its end does not hide a reply that the owner has not seen.',
    cases: [
      {
        line: 181,
        recorded: '5 ["frozen","later","queued"] [] ["c expired"] ["q"] is the last result',
        here: '5 ["frozen","later","queued"] [] ["c expired"] ["q"] leaves the last result',
      },
      { line: 338, recorded: '10 ["ta"] ["s1"] [] [] is the last result', here: '10 ["ta"] ["s1"] [] [] leaves the last result' },
      { line: 557, recorded: '6000 ["t6"] [] [] [] is the last result', here: '6000 ["t6"] [] [] [] leaves the last result' },
    ],
  },
  commitCommand: {
    why: 'The same, for one turn that the owner cancels.',
    cases: [{ line: 545, recorded: 'cancelled is the last result', here: 'cancelled leaves the last result' }],
  },
  applyTurnOutcome: {
    why: 'The recording has a line for the audit. Here the end of the turn says what was not asked.',
    cases: [{ line: 478, recorded: '[]', here: '["no bot_stopped"]' }],
  },
  applyBotForward: {
    why: 'Only one result cannot pass the same message to the same thread twice, and the end of a run is applied once.',
    cases: [
      { line: 44, recorded: 'no second turn', here: 'a second turn' },
      { line: 46, recorded: 'no second turn', here: 'a second turn' },
    ],
  },
  ownerForward: {
    why: 'A repeated request gets its receipt from `decideOnce`. A new request is a new turn, so a new note of the owner is not lost.',
    cases: [{ line: 648, recorded: 'no second turn', here: 'a second turn' }],
  },
  recordThreadTurnReport: {
    why: 'A turn that still waits takes the news three seconds later, so the end of a run does not have to read the main thread.',
    cases: [{ line: 632, recorded: 'rootA: told of e1 e2 e3 (bot)', here: 'rootA: told of e1 e2 (bot), waits: e3' }],
  },
  settleCardRun: {
    why: 'What somebody learns about an action is never too late. It ends a card that still waits for it, and an unknown end takes it once.',
    cases: [
      { line: 167, recorded: 'unknown: deadline', here: 'unknown, then done' },
      { line: 168, recorded: 'unknown: cancelled', here: 'unknown, then done' },
      { line: 169, recorded: 'unknown: deadline', here: 'done: {"sent":true}' },
      { line: 171, recorded: 'unknown: host_restarted', here: 'unknown, then done' },
    ],
  },
  retryDeclinedResume: {
    why: 'A thread that was closed and opened again is open. The run did not start, so the turn waits there again and the request is not lost.',
    cases: [{ line: 336, recorded: 'false', here: 'true' }],
  },
  admitDeviceSlot: {
    why: 'A device without slots takes no run. The Host checks its configuration when it reads it.',
    cases: [{ line: 668, recorded: 'A device concurrency limit is a positive safe integer', here: 'false' }],
  },
};

const cases = recordedCases().map(recorded => {
  const compare = COMPARE[recorded.rule];
  if (!compare) throw new Error(`nothing compares ${recorded.rule}`);
  return { line: recorded.line, rule: recorded.rule, compared: compare(recorded) };
});

/** An error of a rule counts as an answer, so that one case does not hide the others. */
function answerOf(here: () => string): string {
  try {
    return here();
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : String(error)}`;
  }
}

it('has the cases of byok-rust unchanged', () => {
  // Git on Windows can check the file out with CRLF.
  expect(createHash('sha256').update(recordedFile().replaceAll('\r\n', '\n')).digest('hex'))
    .toBe('b1995ab8b9df3e739c3d8a4243a81b7d8af33ad58d7fccbb243552f18e6a4eaf');
});

it('reads every recorded case, and compares every rule', () => {
  expect(cases).toHaveLength(813);
  expect([...new Set(cases.map(({ rule }) => rule))].sort()).toEqual(Object.keys(COMPARE).sort());
});

it('has no rule for the cases of the first list, and for no others', () => {
  const found = cases.flatMap(({ line, compared }) => 'notPorted' in compared ? [`${line} ${compared.notPorted}`] : []);
  const listed = Object.entries(NOT_PORTED).flatMap(([what, { lines }]) => lines.map(line => `${line} ${what}`));
  expect(found.sort()).toEqual(listed.sort());
});

it.each(Object.keys(COMPARE))('%s answers as recorded, except where the second list says so', rule => {
  const found = cases.flatMap(({ line, rule: other, compared }): Difference[] => {
    if (other !== rule || 'notPorted' in compared) return [];
    const [recorded, here] = [compared.recorded(), answerOf(compared.here)];
    return recorded === here ? [] : [{ line, recorded, here }];
  });
  expect(found).toEqual(DIFFERENCES[rule]?.cases ?? []);
});
