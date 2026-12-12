import { afterEach, expect, it, vi } from 'vitest';
import { openTeam, teamHelper, type TestTeam } from './__tests__/team.test-support';
import { reactionMessageKey } from './rules/threads';

let fixture: TestTeam | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
const t = teamHelper(() => fixture!);

it('ADR-057 on the Host: two reader threads run in parallel, keep their own history and status, and close independently', async () => {
  fixture = await openTeam();
  const host = t.host();
  expect(host.threads('main').map(thread => thread.origin)).toEqual(['main']);
  const a = await host.openThread('main', { requestId: 'a', title: 'Trip' });
  const b = await host.openThread('main', { requestId: 'b', title: 'Taxes' });
  expect(await host.openThread('main', { requestId: 'a', title: 'Trip' })).toBe(a);
  expect(host.threadStatus(a)).toEqual({ threadId: a, status: 'idle' });

  const first = await host.input('a1', 'Book the flights', { threadId: a });
  await t.running(first);
  expect(host.threadStatus(a)).toMatchObject({ status: 'working', reason: { kind: 'running', turnId: first } });
  // The other reader can run while the first is still active.
  const second = await host.input('b1', 'File the return', { threadId: b });
  await t.running(second);
  expect(host.threadStatus(b)).toMatchObject({ status: 'working', reason: { kind: 'running', turnId: second } });
  await t.finish(first, { status_note: 'Flights held until Friday' });
  // Each thread's ContextPack holds only its own history.
  expect(JSON.stringify(t.context(second).history)).not.toContain('Book the flights');
  expect(t.context(second).thread).toEqual({ id: b, title: 'Taxes', origin: 'owner', provider: 'default' });
  expect(host.threadStatus(a)).toMatchObject({ status: 'ready_for_review', reason: { kind: 'reply', turnId: first } });
  await host.markThreadViewed(a);
  expect(host.threadStatus(a)).toEqual({ threadId: a, status: 'idle', note: 'Flights held until Friday' });

  // The owner forwards the first message to the main thread: a new root with the quoted text, once.
  const forwarded = await host.forward({ turnId: first, inputId: first }, { botId: 'main', threadId: host.mainThreadId() });
  expect(await host.forward({ turnId: first, inputId: first }, { botId: 'main', threadId: host.mainThreadId() })).toBe(forwarded);
  expect(host.snapshot().turns[forwarded]).toMatchObject({ root: forwarded, threadId: host.mainThreadId(), authority: 'owner', forwardedFrom: { turnId: first, inputId: first } });
  expect(host.snapshot().turns[forwarded]!.request).toContain('Book the flights');

  // Closing b lets its running Turn finish; a new input there is refused, and the main thread never closes.
  await host.closeThread(b);
  expect(host.threadStatus(b)).toMatchObject({ status: 'resolved', reason: { kind: 'closed' } });
  await expect(host.input('b2', 'One more', { threadId: b })).rejects.toMatchObject({ code: 'thread_closed' });
  await expect(host.closeThread(host.mainThreadId())).rejects.toMatchObject({ code: 'main_thread' });
  await t.finish(second);
  await vi.waitFor(async () => { await host.drain(); expect(host.snapshot().turns[second]!.conclusion).toBe('succeeded'); });
  await host.reopenThread(b);
  expect(host.threadStatus(b).status).not.toBe('resolved');
});

it('#2751 on the Host: Bot reacts at Turn end via outcome react, sees past reactions on the history line, and cannot react across threads', async () => {
  fixture = await openTeam({ routeMessages: true });
  const host = t.host();
  const main = host.mainThreadId();
  const topic = await host.openThread('main', { requestId: 'other', title: 'Other' });

  const first = await host.input('m1', 'Summarize Q3', { threadId: main });
  await t.running(first);
  expect(host.snapshot().schemas[first]!.properties!.react!.items!.properties!.messageRef!.enum).toEqual([first]);
  expect((t.context(first) as { messageRefs?: string[] }).messageRefs).toEqual([first]);
  // No mid-Turn reaction write before outcome commits.
  const firstKey = reactionMessageKey({ turnId: first, inputId: first });
  expect(host.snapshot().reactions[firstKey]).toBeUndefined();

  await t.finish(first, { react: [{ messageRef: first, emoji: '👍' }] });
  expect(host.snapshot().reactions[firstKey]).toEqual(['👍']);

  // Another thread's Turn never lists `first` in its react enum.
  const other = await host.input('o1', 'Other topic', { threadId: topic });
  await t.running(other);
  expect(host.snapshot().schemas[other]!.properties!.react!.items!.properties!.messageRef!.enum).toEqual([other]);
  await t.finish(other, {});

  // Next Turn in `main` sees both human inputs in its react enum, and sees its own past reaction briefly on the message line.
  const second = await host.input('m2', 'Anything else?', { threadId: main });
  await t.running(second);
  expect(host.snapshot().schemas[second]!.properties!.react!.items!.properties!.messageRef!.enum).toEqual([first, second]);
  expect(t.context(second)).not.toHaveProperty('reactions');
  expect(t.context(second).history.recent[0]!.lines[0]).toEqual({ speaker: 'user', text: 'Summarize Q3 [reacted: 👍]' });

  // Idempotent repeat on `first` plus a new reaction on `second`.
  await t.finish(second, { react: [{ messageRef: first, emoji: '👍' }, { messageRef: first, emoji: '🎉' }, { messageRef: second, emoji: '❤️' }] });
  expect(host.snapshot().reactions[firstKey]).toEqual(['👍', '🎉']);
  expect(host.snapshot().reactions[reactionMessageKey({ turnId: second, inputId: second })]).toEqual(['❤️']);
});
