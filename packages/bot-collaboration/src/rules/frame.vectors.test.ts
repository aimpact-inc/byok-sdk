import { expect, it } from 'vitest';
import { canonical, hash } from '@byok-sdk/server/execution-core/canonical';
import { frame, FRAME_META_MAX_BYTES } from './frame';
import vectorsJson from './frame.vectors.json';
import { mailboxDue, reportSummarySnapshot, THREAD_REPORT_DEBOUNCE_MS, type MailboxState, type ThreadReport } from './mailbox';

/**
 * The shared vectors of the report frame and the inbox rules. Other implementations copy `frame.vectors.json` and run
 * the same cases (the flockbook inbox in Rust), so this test is what keeps the file true to the rules.
 */
interface Vectors {
  frame: { name: string; label: string; meta: Record<string, unknown>; body: string; expect: string }[];
  frameRefused: { name: string; label: string; meta: Record<string, unknown>; body: string }[];
  metaMaxBytes: number;
  join: string;
  summary: { name: string; input: string; expect: string }[];
  hash: { name: string; value: unknown; canonical: string; expect: string }[];
  debounceMs: number;
  due: { name: string; createdAt: number[]; dueAt: number }[];
}
const vectors = vectorsJson as unknown as Vectors;

it('frames each vector exactly', () => {
  for (const v of vectors.frame) expect(frame(v.label, v.meta, v.body), v.name).toBe(v.expect);
});

it('refuses a metadata line over the bound', () => {
  expect(vectors.metaMaxBytes).toBe(FRAME_META_MAX_BYTES);
  for (const v of vectors.frameRefused) expect(() => frame(v.label, v.meta, v.body), v.name).toThrow();
});

it('snapshots summaries by trimming and cutting at 300 code points', () => {
  for (const v of vectors.summary) expect(reportSummarySnapshot(v.input), v.name).toBe(v.expect);
});

it('hashes canonical JSON', () => {
  for (const v of vectors.hash) {
    expect(canonical(v.value), v.name).toBe(v.canonical);
    expect(hash(v.value), v.name).toBe(v.expect);
  }
});

it('counts the debounce window from the oldest pending report', () => {
  expect(vectors.debounceMs).toBe(THREAD_REPORT_DEBOUNCE_MS);
  for (const v of vectors.due) {
    const reports: MailboxState['reports'] = {};
    v.createdAt.forEach((createdAt, i) => {
      reports[`r${i}`] = { id: `r${i}`, botId: 'main', threadId: 'w', status: 'ready_for_review', summary: '', turnId: `t${i}`,
        root: 'root', authority: 'bot', createdAt } as ThreadReport;
    });
    expect(mailboxDue({ mailbox: { reports } }), v.name).toEqual([v.dueAt]);
  }
});
