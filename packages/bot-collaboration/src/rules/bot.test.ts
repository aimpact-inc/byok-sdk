import { expect, it } from 'vitest';
import { botId, threadId } from '../ids.js';
import { type Bot, botClock, checkTakesWork, hasStoppedSince } from './bot.js';

const bot: Bot = { id: botId('bot'), main: threadId('main'), standing: 'active', mode: 'auto', stoppedAt: null };

it('ends what is from before a stop, also when the Bot works again', () => {
  const again: Bot = { ...bot, stoppedAt: 1_000 };
  expect([999, 1_000, 1_001].map(time => hasStoppedSince(again, time))).toEqual([true, true, false]);
  expect(hasStoppedSince({ ...again, standing: 'suspended' }, 1_001)).toBe(true);
  expect(hasStoppedSince(bot, 0)).toBe(false);
});

it('dates new work after the stop when the clock of the Host is behind', () => {
  const again: Bot = { ...bot, stoppedAt: 1_000 };
  const now = botClock(again, 995);
  expect(hasStoppedSince(again, now)).toBe(false);
  expect(botClock(again, 2_000)).toBe(2_000);
  expect(botClock(bot, 995)).toBe(995);
});

it('says why a Bot takes no work', () => {
  expect(() => checkTakesWork({ ...bot, standing: 'suspended' })).toThrow(expect.objectContaining({ refusal: 'bot_suspended' }));
  expect(() => checkTakesWork({ ...bot, standing: 'archived' })).toThrow(expect.objectContaining({ refusal: 'bot_archived' }));
});
