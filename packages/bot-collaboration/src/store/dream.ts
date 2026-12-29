/** The rows of the nights in which a Bot cares for its memory. */
import { NEWEST_FIRST } from '@byok-sdk/store';
import type { DreamOccurrence } from '../rules/dream.js';
import { type Dream, nextDreamAt } from '../rules/index.js';
import type { Table } from './table.js';

export const DREAMS: Table<Dream> = { area: 'bot.dream', key: dream => dream.bot, wake: nextDreamAt };

/**
 * The index `night` has the nights of a Bot, the newest first. The index `history` has those of them that got turns of
 * the Bot to read, in the same order.
 */
export const DREAM_OCCURRENCES: Table<DreamOccurrence> = {
  area: 'bot.dream.occurrence',
  key: occurrence => occurrence.turn,
  places: ({ bot, planned, offered }) => {
    const place = { group: bot, at: NEWEST_FIRST - BigInt(planned) };
    const hasHistory = offered !== null && offered.through !== null;
    return [{ index: 'night', ...place }, ...(hasHistory ? [{ index: 'history', ...place }] : [])];
  },
};
