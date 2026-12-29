/**
 * What the desktop keeps in the file of the Host, beside the rows of the Bots.
 *
 * Every start of a turn names the rows that decided its place, and fails when one of them has changed since then. So no
 * turn starts with settings that the owner has already changed. The Bots themselves are in `store.sqlite`: their row here
 * is only a {@link STAMP}.
 */
import type { TenantId } from '@byok-sdk/kernel';
import { RUN_STORE_MAX_CONFLICTS, type RowCheck, type RunStore, StoreConflictError } from '@byok-sdk/store';
import type { ProviderConfiguration } from '../settings/types.ts';

/** One kind of row, and what a row says that nobody has written. */
export interface Area<T> {
  readonly name: string;
  readonly none: T;
}

/**
 * A digest of everything that a start takes from a Bot and from Settings. The key is the id of the Bot. `null` until the
 * Bot is ready to work: see `BotRoster`.
 */
export const STAMP: Area<string | null> = { name: 'desktop.stamp', none: null };

/** What the owner set for the models. There is one row, {@link SETTINGS_KEY}. */
export const PROVIDERS: Area<ProviderConfiguration> = { name: 'desktop.providers', none: {} };
export const SETTINGS_KEY = 'settings';

/** Which models have no quota left. The key is the device. */
export const QUOTA: Area<readonly QuotaMark[]> = { name: 'desktop.quota', none: [] };

/** One model of one account that has no quota left. */
export interface QuotaMark {
  readonly provider: string;
  /** `null` for the login that the runtime uses by itself. */
  readonly account: string | null;
  readonly since: number;
  /** When it can be tried again, epoch ms, as {@link since}. */
  readonly until: number;
  /** The turn that found out. */
  readonly turn: string;
  /** When the vendor said that the quota comes back, ISO 8601. */
  readonly resetsAt: string | null;
  readonly scope: string | null;
}

/** A row as it was read. */
export interface Stored<T> {
  readonly value: T;
  /** Holds until the row changes. It goes into the `basis` of a start. */
  readonly check: RowCheck;
}

export class HostRows {
  #store: RunStore | null = null;

  constructor(readonly tenant: TenantId) {}

  /** Takes the store that the Host has opened, and gives it back: the option `store` of `openEmbeddedHost`. */
  over(store: RunStore): RunStore {
    this.#store = store;
    return store;
  }

  get store(): RunStore {
    if (this.#store === null) throw new Error('The Host is not open yet');
    return this.#store;
  }

  async read<T>({ name, none }: Area<T>, key: string): Promise<Stored<T>> {
    const row = await this.store.loadRow(this.tenant, name, key);
    return {
      value: row === null ? none : JSON.parse(row.value) as T,
      check: { area: name, key, revision: row?.revision ?? null },
    };
  }

  /**
   * Writes a row that is still as it was read.
   *
   * @throws {StoreConflictError} when somebody else was faster.
   */
  async write<T>({ check: { area, key, revision } }: Stored<T>, value: T): Promise<Stored<T>> {
    await this.store.writeRows(this.tenant, { rows: [{ area, key, expected: revision, body: JSON.stringify(value) }] });
    return { value, check: { area, key, revision: (revision ?? 0) + 1 } };
  }

  /** Changes a row, whoever else changes it at the same time. The same object from `next` changes nothing. */
  edit<T>(area: Area<T>, key: string, next: (value: T) => T): Promise<Stored<T>> {
    return again(async () => {
      const row = await this.read(area, key);
      const value = next(row.value);
      return value === row.value ? row : this.write(row, value);
    });
  }
}

/** Does something once more as long as somebody else was faster. */
export async function again<T>(work: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof StoreConflictError) || tries === RUN_STORE_MAX_CONFLICTS) throw error;
    }
  }
}
