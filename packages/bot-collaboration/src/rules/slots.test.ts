import { installationId, runId } from '@byok-sdk/kernel';
import { expect, it } from 'vitest';
import { botId, threadId } from '../ids.js';
import { type Holder, type Slots, WORKERS_PER_BOT, freeSlot, fullFor, newSlots, takeSlot, withThread, withoutThread } from './slots.js';
import type { Origin, Thread, Title } from './thread.js';

const workers = newSlots({ kind: 'bot', bot: botId('bot') });
const device = newSlots({ kind: 'device', device: installationId('device') });

function filled(slots: Slots, count: number): Slots {
  const holders = Array.from({ length: count }, (_, n): Holder => ({ kind: 'thread', thread: threadId(`w${n}`) }));
  return { ...slots, holders };
}

function thread(id: string, origin: Origin): Thread {
  return {
    id: threadId(id),
    bot: botId('bot'),
    origin,
    title: 'T' as Title,
    createdAt: 0,
    turns: 0,
    provider: null,
    providerReason: null,
    replaces: null,
    account: null,
    state: { kind: 'open', queue: [], asks: [], session: { kind: 'none', reset: null }, shelf: null },
    running: null,
    last: null,
    quietSince: null,
    cleared: null,
    untold: [],
  };
}

it('says what a thread waits for', () => {
  const room = { workers, device, deviceLimit: 16, homeTaken: false };
  const fullBot = { ...room, workers: filled(workers, WORKERS_PER_BOT) };
  expect([fullFor(fullBot, false), fullFor(fullBot, true)]).toEqual(['bot', null]);
  // Whoever has to write in the home waits for another run there, a turn from outside in every thread.
  const homeTaken = { ...room, homeTaken: true };
  expect([fullFor(homeTaken, false), fullFor(homeTaken, true)]).toEqual(['home', 'home']);
});

it('gives a run of a product a slot of the device like any other, and takes it back', () => {
  const run = runId('product');
  const busy = filled(device, 8);
  // The last slot belongs to main threads.
  expect(takeSlot(busy, run, 9)).toBeNull();
  const taken = takeSlot(busy, run, 10);
  if (!taken) throw new Error('no slot');
  expect(taken.holders).toHaveLength(9);
  expect(fullFor({ workers, device: taken, deviceLimit: 9, homeTaken: false }, true)).toBe('device');
  expect(freeSlot(taken, run)).toEqual(busy);
});

it.each([0, 1, 2, 3])('keeps one slot for a main thread that starts after %i others', before => {
  let taken = withThread(filled(device, before), thread('main', { kind: 'main' }));
  for (let others = before; others < 3; others += 1) {
    expect(fullFor({ workers, device: taken, deviceLimit: 4, homeTaken: false }, false)).toBeNull();
    taken = withThread(taken, thread(`later${others}`, { kind: 'owner' }));
  }
  expect(fullFor({ workers, device: taken, deviceLimit: 4, homeTaken: false }, false)).toBe('device');
  expect(fullFor({ workers, device: taken, deviceLimit: 4, homeTaken: false }, true)).toBe('device');
  expect(withoutThread(taken, threadId('main')).holders).toHaveLength(3);
});
