import type { WouldDo } from '@byok-sdk/bot-collaboration/host-kit';
import type { RoutineScheduleFields } from '@byok-sdk/protocol';
import { BridgeError } from '../../bridge/protocol.ts';

/** `bot.autonomy` lists at most this many suggestions, the latest. */
export const SUGGESTIONS_MAX = 20;

/**
 * One action a Bot in `observe` would have taken (#1229): K8 recorded it instead of applying it. The fields come from
 * the frozen action itself, never from a model summary.
 */
export type SuggestionView = { readonly id: string; readonly turnId: string; readonly at: number } & (
  | { readonly action: 'create_routine'; readonly prompt: string; readonly schedule: RoutineScheduleFields }
  | { readonly action: 'open_thread'; readonly title: string });

/** A Bot's autonomy (#1229) and what it would have done while observing, newest first. */
export interface BotAutonomyView {
  /** `observe`: routines and autonomous new threads are only suggested. `auto`: they apply. */
  readonly autonomy: 'observe' | 'auto';
  readonly suggested: readonly SuggestionView[];
}

const field = (detail: unknown, key: string): unknown =>
  typeof detail === 'object' && detail !== null && !Array.isArray(detail) ? (detail as Record<string, unknown>)[key] : undefined;
const str = (value: unknown): string => typeof value === 'string' ? value : '';

function suggestion(row: WouldDo): SuggestionView {
  const base = { id: row.id, turnId: row.turnId, at: row.at };
  switch (row.action) {
    case 'create_routine': return { ...base, action: row.action, prompt: str(field(row.detail, 'prompt')), schedule: field(row.detail, 'schedule') as RoutineScheduleFields };
    case 'open_thread': return { ...base, action: row.action, title: str(field(row.detail, 'title')) };
    default: throw new Error(`Unknown would-do action ${String((row as { action: unknown }).action)}`);
  }
}

/** The Bot's autonomy and its latest {@link SUGGESTIONS_MAX} would-do rows, newest first. `rows` is `wouldDoRows` (oldest first). */
export function autonomyView(autonomy: 'observe' | 'auto', rows: readonly WouldDo[]): BotAutonomyView {
  return { autonomy, suggested: rows.slice(-SUGGESTIONS_MAX).reverse().map(suggestion) };
}

/** The params of `bot.setAutonomy`. */
export function autonomyParams(params: unknown): { botId: string; autonomy: 'observe' | 'auto' } {
  const value = typeof params === 'object' && params !== null && !Array.isArray(params) ? params as Record<string, unknown> : {};
  if (typeof value.botId !== 'string' || value.botId === '' || (value.autonomy !== 'observe' && value.autonomy !== 'auto')) {
    throw new BridgeError('invalid_params', 'bot.setAutonomy needs { botId, autonomy: observe | auto }');
  }
  return { botId: value.botId, autonomy: value.autonomy };
}
