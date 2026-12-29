/** How the Host says no to a command of the owner, as the window reads it. */
import { BotError } from '@byok-sdk/bot-collaboration/next';
import { type Refusal, UnfitError } from '@byok-sdk/bot-collaboration/next/rules';
import type { ThreadRefusalCode } from '../../bridge/domains/thread.ts';
import { BridgeError } from '../../bridge/protocol.ts';

/** The codes that begin the message of an `invalid_params`. A refusal that is not here keeps its own name. */
type Codes = Partial<Record<Extract<Refusal, string> | 'not_found' | 'unfit', string>>;

const THREAD_CODES = {
  not_found: 'thread_not_found',
  unfit: 'invalid_text',
  only_main: 'not_main_thread',
  routine_active: 'routine_open',
  no_message: 'message_not_found',
} as const satisfies { readonly [Why in keyof Codes]?: ThreadRefusalCode };

/** Runs a command for a thread. */
export const threadCommand = <T>(work: () => Promise<T>): Promise<T> => refusable(work, THREAD_CODES);

/** The same for a command with a title. */
export const titleCommand = <T>(work: () => Promise<T>): Promise<T> => refusable(work, { ...THREAD_CODES, unfit: 'invalid_title' });

/** Runs a decision about a card. */
export const cardCommand = <T>(work: () => Promise<T>): Promise<T> => refusable(work, {
  not_found: 'card_not_found',
  too_late: 'card_expired',
  already_decided: 'card_decided',
  always_ask: 'standing_rule_action_not_allowed',
});

async function refusable<T>(work: () => Promise<T>, codes: Codes): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const why = whyOf(error);
    if (why === null) throw error;
    throw new BridgeError('invalid_params', `${codes[why] ?? why}: ${(error as Error).message}`);
  }
}

function whyOf(error: unknown): keyof Codes | null {
  if (error instanceof UnfitError) return 'unfit';
  if (!(error instanceof BotError)) return null;
  if (error.code === 'not_found') return 'not_found';
  return typeof error.refusal === 'string' ? error.refusal : null;
}
