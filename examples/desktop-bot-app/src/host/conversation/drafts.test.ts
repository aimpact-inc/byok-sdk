import type { App } from '@byok-sdk/host';
import { attemptId, tenantId } from '@byok-sdk/kernel';
import { expect, it, vi } from 'vitest';
import { type DraftNews, watchDraft } from './drafts.ts';

type DraftEvent = ReturnType<App['messageDraft']> extends AsyncIterable<infer Event> ? Event : never;

const ATTEMPT = attemptId('run.1');

/** Tells the events, then breaks or waits until the reader leaves. */
function drafting(events: readonly DraftEvent[], broken?: Error) {
  const left = vi.fn();
  async function* messageDraft(_tenant: unknown, _attempt: unknown, { signal }: { signal?: AbortSignal } = {}) {
    yield* events;
    if (broken) throw broken;
    if (events.at(-1)?.kind === 'ended') return;
    await new Promise(resolve => signal?.addEventListener('abort', resolve));
    left();
  }
  const host = { tenant: tenantId('desk'), app: { messageDraft } } as unknown as Parameters<typeof watchDraft>[0];
  const news: (DraftNews | null)[] = [];
  return { news, left, stop: watchDraft(host, ATTEMPT, one => news.push(one)) };
}

const append = (revision: number, offset: number, text: string): DraftEvent => ({ kind: 'append', revision, offset, text });
const open = (revision: number, text: string): DraftNews => ({ revision, draft: { text, state: 'open' } });

it('tells the whole text each time, begins again with a new revision and ends with nothing', async () => {
  const { news } = drafting([append(1, 0, 'Good '), append(1, 5, 'morning'), append(2, 0, 'Hello'), { kind: 'ended' }]);
  await vi.waitFor(() => expect(news).toEqual([open(1, 'Good '), open(1, 'Good morning'), open(2, 'Hello'), null]));
});

it('leaves out the line of next messages while the Bot writes it', async () => {
  const { news, stop } = drafting([append(1, 0, 'Done.\n<!-- next: Go'), append(1, 19, ' on -->')]);
  await vi.waitFor(() => expect(news).toEqual([open(1, 'Done.'), open(1, 'Done.')]));
  stop();
});

it('keeps the text and says why nothing more comes', async () => {
  const gap = drafting([append(1, 0, 'So far'), { kind: 'gap', revision: 1 }]);
  await vi.waitFor(() => expect(gap.news.at(-1)).toEqual({ revision: 1, draft: { text: 'So far', state: 'gap' } }));
  gap.stop();
  const broken = drafting([append(1, 0, 'So far')], new Error('no more'));
  await vi.waitFor(() => expect(broken.news.at(-1)).toEqual({ revision: 1, draft: { text: 'So far', state: 'failed', error: 'no more' } }));
});

it('tells nothing after the stop', async () => {
  const { news, left, stop } = drafting([append(1, 0, 'So far')]);
  await vi.waitFor(() => expect(news).toHaveLength(1));
  stop();
  await vi.waitFor(() => expect(left).toHaveBeenCalled());
  expect(news).toHaveLength(1);
});
