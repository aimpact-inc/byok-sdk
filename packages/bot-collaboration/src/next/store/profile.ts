/** Who a Bot is, and whose. */
import type { TenantId } from '@byok-sdk/kernel';
import type { ExtensionRowStore } from '@byok-sdk/store';
import type { BotId, PersonId } from '../ids.js';
import { type Table, load } from './table.js';

export interface Profile {
  readonly bot: BotId;
  /** The one person who talks with it, and who answers what it asks. It never changes. */
  readonly owner: PersonId;
  readonly name: string;
  /** What the owner and the product always want from this Bot. */
  readonly instructions: string;
}

/** The index `owner` has the Bots of a person, by their ids. */
export const PROFILES: Table<Profile> = {
  area: 'bot.profile',
  key: profile => profile.bot,
  places: profile => [{ index: 'owner', group: profile.owner, at: 0n }],
};

/** The owner of a Bot never changes, so nobody has to check it again at a commit. `null`: there is no such Bot. */
export async function ownerOf(store: ExtensionRowStore, tenant: TenantId, bot: BotId): Promise<PersonId | null> {
  return (await load(store, tenant, PROFILES, bot))?.value.owner ?? null;
}
