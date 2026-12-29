import type { Mode, TurnEnd } from '@byok-sdk/bot-collaboration/rules';
import type { RoutineScheduleFields } from '@byok-sdk/wire';
import { BridgeError } from '../../bridge/protocol.ts';

/** `bot.autonomy` lists at most this many suggestions, the latest. */
export const SUGGESTIONS_MAX = 20;

/** One thing that a Bot in `observe` wanted to do. The fields are what the Bot asked for, never a summary by a model. */
export type SuggestionView = { readonly id: string; readonly turnId: string; readonly at: number } & (
  | { readonly action: 'create_routine'; readonly prompt: string; readonly schedule: RoutineScheduleFields }
  | { readonly action: 'open_thread'; readonly title: string });

/** Whether a Bot starts work by itself, and what it would have done while it only observed, the newest first. */
export interface BotAutonomyView {
  /** `observe`: routines and new threads that the owner did not ask for are only suggested. `auto`: they happen. */
  readonly autonomy: Mode;
  readonly suggested: readonly SuggestionView[];
}

/** What this file reads of a `TurnView`. The window imports the file, so it takes types only from the entry `./rules`. */
type Observed = { readonly end: TurnEnd | null };

/** What the Bot would have done in one turn, the last first. A changed routine is no suggestion: the routine stays as the owner knows it. */
function suggestionsOf({ end }: Observed): SuggestionView[] {
  if (end === null) return [];
  return end.refused.flatMap(({ wanted, why }, index): SuggestionView[] => {
    if (why !== 'only_observes' || wanted.kind !== 'deed') return [];
    const { deed } = wanted;
    const base = { id: `${end.turn}:${index}`, turnId: end.turn, at: end.at };
    if (deed.kind === 'plan') return [{ ...base, action: 'create_routine', prompt: deed.prompt, schedule: deed.schedule }];
    if (deed.kind === 'open') return [{ ...base, action: 'open_thread', title: deed.title }];
    return [];
  }).reverse();
}

/** `observed` is the first page of `Views.observed`, so its turns come with the newest first. */
export function autonomyView(mode: Mode, observed: readonly Observed[]): BotAutonomyView {
  return { autonomy: mode, suggested: observed.flatMap(suggestionsOf).slice(0, SUGGESTIONS_MAX) };
}

/** The params of `bot.setAutonomy`. */
export function autonomyParams(params: unknown): { botId: string; autonomy: Mode } {
  const value = typeof params === 'object' && params !== null && !Array.isArray(params) ? params as Record<string, unknown> : {};
  if (typeof value.botId !== 'string' || value.botId === '' || (value.autonomy !== 'observe' && value.autonomy !== 'auto')) {
    throw new BridgeError('invalid_params', 'bot.setAutonomy needs { botId, autonomy: observe | auto }');
  }
  return { botId: value.botId, autonomy: value.autonomy };
}
