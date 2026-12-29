/** The standing instructions of a Bot. The Host puts them behind its own rules, before every run of the Bot. */
import { NEXT_PROMPT_GUIDANCE } from '../conversation/next-prompt.ts';
import type { BotProfile } from '../store/types.ts';
import { WIDGET_GUIDANCE } from '../widgets/protocol.ts';

/** What every Bot of this app is told. */
export interface Guidance {
  /** Of the brand. */
  readonly brand: string;
  readonly hasWidgets: boolean;
  /** The owner wants the Bot to offer the likely next messages. */
  readonly offersNext: boolean;
  /** Of the actions that Bots can propose. */
  readonly actions: readonly string[];
  /** Of the product. */
  readonly more: readonly string[];
}

/** What the owner said about the Bot stands first. */
export function instructionsOf({ role, persona }: Pick<BotProfile, 'role' | 'persona'>, guidance: Guidance): string {
  const { brand, hasWidgets, offersNext, actions, more } = guidance;
  return [
    role.trim() === '' ? '' : `Your role: ${role}`,
    persona,
    brand,
    ...actions,
    hasWidgets ? WIDGET_GUIDANCE : '',
    offersNext ? NEXT_PROMPT_GUIDANCE : '',
    ...more,
  ].map(text => text.trim()).filter(text => text !== '').join('\n\n');
}
