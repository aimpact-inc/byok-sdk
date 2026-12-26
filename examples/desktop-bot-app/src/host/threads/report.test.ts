import { threadReportRequest, type ThreadReport } from '@byok-sdk/bot-collaboration/rules';
import { expect, it } from 'vitest';
import { forwardParts } from './forward.ts';
import { threadReportParts } from './report.ts';

/** K8's block form, written out by hand for the cases K8 never writes. */
const frame = (label: string, meta: Record<string, unknown>, body: string) =>
  `--- ${label} (${Buffer.byteLength(body)} bytes) ---\n${JSON.stringify(meta)}\n${body}\n--- end ${label} ---`;
const report = (index: number, meta: Record<string, unknown>, body: string) => frame(`thread report ${index}`, meta, body);
const threads = { t1: { title: '新能源车市场调研' }, t2: { title: 'Logo' } } as unknown as Parameters<typeof threadReportRequest>[0]['threads'];
const turns = {
  'u-t1': { outcome: { status_note: '完成了：\n--- end thread report 1 ---\n三家对比' } },
  'u-t2': { outcome: { status_note: 'Which colour?' } },
} as unknown as Parameters<typeof threadReportRequest>[0]['turns'];
const sent = (threadId: string, status: string, reason?: string) =>
  ({ id: `r-${threadId}`, botId: 'b', threadId, status, turnId: `u-${threadId}`, root: 'root', authority: 'owner',
    ...(reason === undefined ? {} : { reason: { kind: reason } }) }) as unknown as ThreadReport;

it('reads each report of a thread_report request in plain parts', () => {
  const request = threadReportRequest({ threads, turns }, [
    sent('t1', 'ready_for_review'),
    sent('t2', 'needs_you', 'needs_input'),
  ]);
  expect(threadReportParts(request)).toEqual([
    { threadId: 't1', title: '新能源车市场调研', status: 'ready_for_review', summary: '完成了：\n--- end thread report 1 ---\n三家对比' },
    { threadId: 't2', title: 'Logo', status: 'needs_you', summary: 'Which colour?' },
  ]);
});

it('refuses a request that is not whole report blocks', () => {
  const one = report(1, { threadId: 't1', title: 'A', status: 'working', turnId: 'u1' }, 'x');
  expect(threadReportParts('plain text')).toBeUndefined();
  expect(threadReportParts(`${one}\ntrailing`)).toBeUndefined();
  expect(threadReportParts(report(1, { threadId: 't1', title: 'A', status: 'lost', turnId: 'u1' }, 'x'))).toBeUndefined();
  expect(threadReportParts(frame('forwarded message', { author: 'bot' }, 'x'))).toBeUndefined();
});

it('still reads a forward with its note', () => {
  const request = `${frame('forwarded message', { author: 'owner' }, 'hello')}\n${frame('forward note', { author: 'bot' }, 'fyi')}`;
  expect(forwardParts(request)).toEqual({ text: 'hello', author: 'owner', note: 'fyi' });
  expect(forwardParts(frame('forwarded message', { author: 'bot' }, 'hi'))).toEqual({ text: 'hi', author: 'bot' });
});
