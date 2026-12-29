import { mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HostItemRecord } from '@aimpact-inc/gen-ui-host';
import { asksOf } from '@byok-sdk/bot-collaboration/next/rules';
import type { CardId, ThreadId, TurnView } from '@byok-sdk/bot-collaboration/next';
import type { Outcome } from '@byok-sdk/host/extensions';
import { afterEach, describe, expect, it } from 'vitest';
import type { ReportLayoutSpec } from '../../reports/layout/report-layout.ts';
import { BotsStage } from '../../test/bots-stage.test-support.ts';
import { testCaller } from '../../test/report-store.test-support.ts';
import { type ActionGroup, mainThread, OWNER } from '../bots/contract.ts';
import { cardItem } from '../conversation/cards.ts';
import type { HostStore } from '../store/store.ts';
import {
  createLocalReportSaveExtension,
  formatCorrelationTrailer,
  localReportSaveCorrelationKey,
  localReportSaveFilename,
  parseCorrelationTrailer,
  writeLocalReportAtomic,
  type LocalReportSaveExtensionOptions,
} from './local-report-save.ts';

const EXTENSION_ID = 'example-renewals';
const SAVE_ACTION = `${EXTENSION_ID}/save_local_report`;
const DRAFT = { reportId: 'r1', rev: 1, format: 'markdown' };

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeReportRecord(id: 'r1', rev: number, title: string, body: string) {
  const spec: ReportLayoutSpec = {
    schemaVersion: 'dynamic_report.v2',
    root: 'root',
    elements: [
      { id: 'root', type: 'report_root', props: { title, layout: 'report' }, children: ['sec'] },
      { id: 'sec', type: 'section', props: { heading: 'Summary' }, children: ['blk', 'note'] },
      { id: 'blk', type: 'data_block', props: { sourceId: 's_1', emphasis: 'primary' } },
      { id: 'note', type: 'narrative', props: { markdown: body, citations: ['s_1'] } },
    ],
    sources: [{ sourceId: 's_1', kind: 'crm_renewals', binding: { batch: 'wk-50' } }],
  };
  const record = {
    recordVersion: 1,
    itemId: id,
    presentation: 'report',
    rev,
    components: [],
    bindings: {},
    hostBoundByComponentId: {},
  } as unknown as HostItemRecord;
  return { spec, record, requests: {} };
}

async function listOutputFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return [];
    throw error;
  }
}

describe('the file of a saved report', () => {
  it('writes deterministically with EOF correlation trailer, reconciles duplicates, and fails closed on tampering or symlinks', async () => {
    const dir = await tempDir('local-save-unit-');
    const outputDir = path.join(dir, 'exports');
    const key = localReportSaveCorrelationKey({ botId: 'crm-bot', reportId: 'r1', rev: 2, format: 'markdown' });
    const fileName = localReportSaveFilename('r1', 2, key);
    expect(fileName).toBe(`r1-rev2-${key.slice(0, 16)}.md`);
    expect(parseCorrelationTrailer(`# Title\n\n${formatCorrelationTrailer(key, 'r1', 2)}\n`)).toEqual({
      key, reportId: 'r1', rev: 2,
    });
    expect(() => localReportSaveCorrelationKey({ botId: 'crm-bot', reportId: 'r0', rev: 1, format: 'markdown' }))
      .toThrow(/reportId/);

    const report = {
      id: 'r1' as const,
      botId: 'crm-bot',
      threadId: 'th-1',
      turnId: 't-1',
      at: 1,
      ...makeReportRecord('r1', 2, 'Renewals Rev 2', 'Contract CTR-1001 due in 5 days.'),
    };

    const first = await writeLocalReportAtomic({
      outputDir,
      botId: 'crm-bot',
      reportId: 'r1',
      rev: 2,
      format: 'markdown',
      cardId: 'card-1',
      readReport: () => report,
      signal: new AbortController().signal,
    });
    expect(first).toEqual({
      status: 'saved',
      correlationKey: key,
      fileName,
      reportId: 'r1',
      rev: 2,
      reconciled: false,
    });
    expect(await listOutputFiles(outputDir)).toEqual([fileName]);
    const written = await readFile(path.join(outputDir, fileName), 'utf8');
    expect(written).toContain('# Renewals Rev 2');
    expect(written).toContain('Contract CTR-1001 due in 5 days.');
    expect(parseCorrelationTrailer(written)).toEqual({ key, reportId: 'r1', rev: 2 });

    // Second write / lost-receipt retry reconciles existing artifact without overwriting or creating a duplicate file.
    const retry = await writeLocalReportAtomic({
      outputDir,
      botId: 'crm-bot',
      reportId: 'r1',
      rev: 2,
      format: 'markdown',
      cardId: 'card-2',
      readReport: () => report,
      signal: new AbortController().signal,
    });
    expect(retry).toEqual({
      status: 'already_saved',
      correlationKey: key,
      fileName,
      reportId: 'r1',
      rev: 2,
      reconciled: true,
    });
    expect(await listOutputFiles(outputDir)).toEqual([fileName]);

    // Tampered existing file fails closed with correlation_mismatch without overwriting.
    const tampered = '# Tampered content without matching trailer\n';
    await writeFile(path.join(outputDir, fileName), tampered, 'utf8');
    await expect(writeLocalReportAtomic({
      outputDir,
      botId: 'crm-bot',
      reportId: 'r1',
      rev: 2,
      format: 'markdown',
      cardId: 'card-3',
      readReport: () => report,
      signal: new AbortController().signal,
    })).rejects.toThrow(/correlation_mismatch/);
    expect(await readFile(path.join(outputDir, fileName), 'utf8')).toBe(tampered);

    // Symlink output directory is refused fail-closed.
    const symlinkDir = path.join(dir, 'symlink-exports');
    await symlink(outputDir, symlinkDir);
    await expect(writeLocalReportAtomic({
      outputDir: symlinkDir,
      botId: 'crm-bot',
      reportId: 'r1',
      rev: 2,
      format: 'markdown',
      cardId: 'card-4',
      readReport: () => report,
      signal: new AbortController().signal,
    })).rejects.toThrow(/invalid_output_dir/);
  });
});

/** The report r1 of a Bot, as its first turn wrote it. */
function writeReport(store: HostStore, bot: string, thread: ThreadId): void {
  const written = store.writeReport(testCaller(bot, 'report', { thread }), id => ({ ok: true, value: makeReportRecord(id as 'r1', 1, 'CRM Renewals W50', 'Contract CTR-1001 due in 5 days.') }));
  if (!written.ok) throw new Error(`The report was refused: ${JSON.stringify(written.failure)}`);
}

/** The action alone, as the Host calls it. `crash` loses the receipt of the next save. */
async function saver(options: Partial<LocalReportSaveExtensionOptions> = {}) {
  const outputDir = options.outputDir ?? path.join(await tempDir('local-save-'), 'exports');
  const stage = await BotsStage.open();
  const bot = await stage.bot('crm-bot');
  const main = mainThread(bot);
  writeReport(stage.store, bot, main);
  const extension = createLocalReportSaveExtension({ extensionId: EXTENSION_ID, outputDir, targetLabel: 'Renewals archive', ...options });
  const open = (): ActionGroup => extension.actions({
    store: stage.store, cliConnectors: {} as never, notion: {} as never, now: () => 0, changed: () => {},
    askedBy: async ({ key }) => key === 'gone' ? null : { bot, thread: main, turn: 't1' as never },
  });
  const calls = (group: ActionGroup) => {
    const [action] = group.actions;
    const call = (key: string, draft: object, signal: AbortSignal) =>
      ({ tenant: stage.host.tenant, id: `call-${key}`, key, input: JSON.stringify(draft), credential: null, signal });
    return {
      check: (draft: object) => action!.check(JSON.stringify(draft)),
      run: (key: string, draft: object = DRAFT, signal = new AbortController().signal) => action!.run(call(key, draft, signal)),
      find: (key: string, draft: object = DRAFT) => action!.find(call(key, draft, new AbortController().signal)),
    };
  };
  return { stage, bot, outputDir, reopen: () => calls(open()), ...calls(open()) };
}
const receiptOf = (outcome: Outcome): unknown => {
  if (outcome.kind !== 'done') throw new Error(`expected done, got ${JSON.stringify(outcome)}`);
  return JSON.parse(outcome.receipt);
};

describe('the action that saves a report', () => {
  it('writes only what the owner confirmed on this computer, once, and shows him the file', async () => {
    const outputDir = path.join(await tempDir('local-save-stage-'), 'exports');
    const extension = createLocalReportSaveExtension({ extensionId: EXTENSION_ID, outputDir, targetLabel: 'Renewals archive' });
    let group: ActionGroup | undefined;
    // The stage has its store only after it has the actions.
    const store = {
      report: (bot: string, id: string) => stage.store.report(bot, id),
      loggedTurns: (thread: string, after: number) => stage.store.loggedTurns(thread, after),
    } as HostStore;
    const stage: BotsStage = await BotsStage.open(({ askedBy }) => [
      group = extension.actions({ store, cliConnectors: {} as never, notion: {} as never, now: () => 0, changed: () => {}, askedBy }),
    ]);
    try {
      const bot = await stage.bot('crm-bot');
      const work = await stage.thread('work', null, bot);
      const { host } = stage;
      writeReport(stage.store, bot, work);

      const propose = async (draft: object): Promise<CardId> => {
        await stage.say(work, 'Save the renewals');
        const { cards } = await stage.finish(work, { result: { confirmable_action: [{ action: SAVE_ACTION, summary: 'Save it', draft }] } });
        const [ask] = asksOf(await stage.state(work));
        if (ask?.kind !== 'card' || cards.length !== 1) throw new Error('The Bot proposed nothing');
        return ask.card;
      };
      const decide = async (id: CardId, verdict: 'approve' | 'approve_always' | 'reject') => {
        const card = await host.turns.bots.card(host.tenant, id);
        await host.command({ intent: { kind: 'decide_card', card: id, new: `after-${id}` as never, by: OWNER, shown: card!.digest, verdict } });
        await stage.advance();
      };
      const shown = async (id: CardId) => {
        const { items } = await host.views.turns(host.tenant, OWNER, work, 'newest');
        const view = items.flatMap(({ cards }: TurnView) => cards).find(({ card }) => card.id === id);
        const ask = asksOf(await stage.state(work)).find(other => other.kind === 'card' && other.card === id);
        return cardItem(view!, ask?.kind === 'card' ? ask.step : null, [group!], bot);
      };

      const refused = await propose(DRAFT);
      const subject = { kind: 'extension', extensionId: EXTENSION_ID, action: SAVE_ACTION, report: { reportId: 'r1', rev: 1 }, risk: 'medium' };
      expect(await shown(refused)).toMatchObject({ phase: 'pending', undoability: 'not-undoable', subject });
      // Nobody can allow this for good.
      await expect(decide(refused, 'approve_always')).rejects.toThrow();
      await decide(refused, 'reject');
      expect(await listOutputFiles(outputDir)).toEqual([]);
      await stage.finish(work);

      const saved = await propose(DRAFT);
      await decide(saved, 'approve');
      const files = await listOutputFiles(outputDir);
      expect(files).toHaveLength(1);
      expect(await readFile(path.join(outputDir, files[0]!), 'utf8')).toContain('Contract CTR-1001 due in 5 days.');
      const item = await shown(saved);
      expect(item).toMatchObject({ phase: 'succeeded', confirmedBy: 'owner', subject: { ...subject, resultSummary: `Saved r1 rev 1 (${files[0]})` } });
      expect(JSON.stringify(item)).not.toContain(outputDir);
      expect(stage.errors).toEqual([]);
    } finally {
      await stage.dispose();
    }
  }, 30_000);

  it('does not write a version that is gone, a card that nobody has or a save that was stopped', async () => {
    const { stage, outputDir, check, run, find } = await saver();
    try {
      expect(check(DRAFT)).toBeNull();
      expect(check({ ...DRAFT, reportId: '../r1' })).toMatch(/no id of a report/);
      expect(await run('gone')).toMatchObject({ kind: 'not_done' });
      expect(await run('stopped', DRAFT, AbortSignal.abort())).toEqual({ kind: 'not_done', why: expect.stringMatching(/^cancelled:/) });
      expect(await run('rev', { ...DRAFT, rev: 2 })).toEqual({ kind: 'not_done', why: expect.stringMatching(/^report_revision_changed:/) });
      expect(await run('missing', { ...DRAFT, reportId: 'r9' })).toEqual({ kind: 'not_done', why: expect.stringMatching(/^report_not_found:/) });
      expect(await listOutputFiles(outputDir)).toEqual([]);
      expect(await find('rev')).toEqual({ kind: 'not_done', why: 'local_save_failed: The report was not saved' });
    } finally {
      await stage.dispose();
    }
  });

  it('finds a save whose receipt got lost, also after a restart, and never writes it again', async () => {
    let writes = 0;
    const { stage, outputDir, run, find, reopen } = await saver({
      hooks: { beforeCommit: () => { writes += 1; }, afterCommit: () => { throw new Error('the app closes'); } },
    });
    try {
      const found = receiptOf(await run('lost'));
      expect(found).toMatchObject({ status: 'already_saved', reportId: 'r1', rev: 1, reconciled: true });
      expect(receiptOf(await find('lost'))).toEqual(found);
      expect(receiptOf(await reopen().find('lost'))).toEqual(found);
      expect(writes).toBe(1);
      expect(await listOutputFiles(outputDir)).toHaveLength(1);
    } finally {
      await stage.dispose();
    }
  });

  it('writes nothing after its time is over, and a look waits for a save that is still on its way', async () => {
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { stage, outputDir, run, find } = await saver({ hooks: { beforeCommit: async () => { entered.resolve(); await gate.promise; } } });
    try {
      const stop = new AbortController();
      const running = run('late', DRAFT, stop.signal);
      await entered.promise;
      stop.abort();
      const looking = find('late');
      gate.resolve();
      expect(await running).toMatchObject({ kind: 'not_done' });
      expect(await looking).toMatchObject({ kind: 'not_done' });
      expect(await listOutputFiles(outputDir)).toEqual([]);
    } finally {
      await stage.dispose();
    }
  });

  it('tells the kind of an error but no part of a folder name', async () => {
    const folder = path.join(await tempDir('local-save-'), 'My Clients', 'Acme Deal');
    const { stage, outputDir, run } = await saver({
      outputDir: folder,
      hooks: { beforeCommit: () => { throw Object.assign(new Error(`EACCES: permission denied, open '${folder}/x.tmp'`), { code: 'EACCES' }); } },
    });
    try {
      expect(outputDir).toBe(folder);
      expect(await run('denied')).toEqual({ kind: 'not_done', why: 'local_save_failed: The report could not be saved (EACCES)' });
    } finally {
      await stage.dispose();
    }
  });

  it('calls it unclear when the folder is away or holds something else under the name', async () => {
    const { stage, outputDir, run, find } = await saver();
    try {
      // Nobody has made the folder, or its drive is not there.
      expect(await find('away')).toMatchObject({ kind: 'unknown' });
      expect(await listOutputFiles(path.dirname(outputDir))).toEqual([]);
      receiptOf(await run('saved'));
      await rename(outputDir, `${outputDir}-away`);
      expect(await find('saved')).toMatchObject({ kind: 'unknown' });
      await rename(`${outputDir}-away`, outputDir);
      const [file] = await listOutputFiles(outputDir);
      await writeFile(path.join(outputDir, file!), 'half of a report');
      const unclear = await find('saved');
      expect(unclear).toMatchObject({ kind: 'unknown' });
      expect(JSON.stringify(unclear)).not.toContain(outputDir);
      expect(await run('again')).toEqual({ kind: 'not_done', why: expect.stringMatching(/^correlation_mismatch:/) });
      expect(await readFile(path.join(outputDir, file!), 'utf8')).toBe('half of a report');
    } finally {
      await stage.dispose();
    }
  });
});
