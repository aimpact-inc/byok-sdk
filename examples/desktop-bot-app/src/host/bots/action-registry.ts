/** Everything that the Bots of this app can propose. */
import { type BotId, type DraftChoices, OfferError, Reader, cardId, checkDraft } from '@byok-sdk/bot-collaboration/next';
import { type Call, type Outcome, Registry } from '@byok-sdk/host/extensions';
import type { CardFailureCode } from '../conversation/card-types.ts';
import type { ActionGroup, Asker } from './contract.ts';
import type { HostRows } from './rows.ts';

/** So many actions fit into the result of one turn. */
const ACTIONS_MAX = 16;
const NAME_MAX_CHARS = 128;
/** What a product may not call its actions, so that nobody takes one of them for an action of the app. */
const RESERVED = new Set(['byok', 'host', 'system', 'watch', 'k8', 'rule', 'bot', 'remote']);
const LOGICAL_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;

/** What a Bot can propose now, and the values that its drafts can have. */
export interface Offer {
  readonly names: readonly string[];
  readonly draftChoices: DraftChoices;
}

export class DesktopActions {
  readonly registry = new Registry();

  /** @throws {Error} for more than 16 actions, and for two with the same name. */
  constructor(readonly groups: readonly ActionGroup[]) {
    const actions = groups.flatMap(group => group.actions);
    if (actions.length > ACTIONS_MAX) throw new Error(`An app has at most ${ACTIONS_MAX} actions, not ${actions.length}`);
    for (const action of actions) this.registry.addAction(action);
  }

  offer(bot: BotId): Offer {
    const offers = this.groups.map(group => group.offer(bot));
    const names = offers.flatMap(offer => offer.names);
    const choices = offers.flatMap(offer => Object.entries(offer.draftChoices)).filter(([name]) => names.includes(name));
    return { names, draftChoices: Object.fromEntries(choices) };
  }

  /** When a Bot should propose what, for the instructions of every Bot. */
  get guidance(): readonly string[] {
    return this.groups.flatMap(({ guidance }) => guidance ?? []);
  }
}

/** An action of the app did not happen. The window has its own words for each code; the Bot reads the English ones. */
export const notDone = (code: CardFailureCode, words: string): Outcome => ({ kind: 'not_done', why: `${code}: ${words}` });

/**
 * Checks the actions of a product extension. Every name is `<extensionId>/<action>`.
 *
 * @throws {Error} for an id or a name that does not fit, for an action that the owner could allow for good, and for an input
 * schema that no turn can offer.
 */
export function checkExtension(extensionId: string, { actions }: Pick<ActionGroup, 'actions'>): void {
  const [head = ''] = extensionId.split(/[._-]/u);
  if (!LOGICAL_ID.test(extensionId)) throw new Error(`The id of an extension is no logical id: ${JSON.stringify(extensionId)}`);
  if (RESERVED.has(extensionId) || RESERVED.has(head)) throw new Error(`The id of an extension is reserved: ${JSON.stringify(extensionId)}`);
  if (actions.length === 0) throw new Error(`The extension ${extensionId} has no action`);
  for (const { definition: { about: { name, inputSchema }, repeatable } } of actions) {
    const [space, action = '', ...more] = name.split('/');
    if (space !== extensionId || !LOGICAL_ID.test(action) || more.length > 0 || name.length > NAME_MAX_CHARS) {
      throw new Error(`The action ${JSON.stringify(name)} has to be named ${extensionId}/<action>`);
    }
    if (repeatable) throw new Error(`The owner decides about ${name} each time, so it cannot be repeatable`);
    try {
      checkDraft(name, inputSchema);
    } catch (error) {
      if (!(error instanceof OfferError)) throw error;
      throw new Error(`The input schema of ${name} has to be closed and bounded: \`additionalProperties: false\` for each object, \`maxLength\` for each text and \`maxItems\` for each list. ${error.message}`, { cause: error });
    }
  }
}

/** Which turn proposed the card of a call. It needs the open Host, so ask it only in an action. */
export function askedBy(rows: HostRows): (call: Call) => Promise<Asker | null> {
  return async ({ key }) => {
    const reader = new Reader(rows.store);
    const card = await reader.card(rows.tenant, cardId(key));
    const thread = card && await reader.thread(rows.tenant, card.about.thread);
    return thread && { bot: thread.bot, thread: thread.id, turn: card.about.turn };
  };
}
