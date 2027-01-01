import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '@byok-sdk/platform/internal';

/** Who an account signed in as, read from the brain's own files (ADR-066 D1). Private to the device and its Host. */
export interface BrainAccountIdentity {
  readonly email?: string;
  /** The organization or workspace the sign-in belongs to; with `email` it identifies the account. */
  readonly organization?: string;
  readonly organizationName?: string;
}

/** One device-managed sign-in of a brain: its own configuration directory under the store. */
export interface BrainAccount {
  readonly id: string;
  readonly brain: string;
  /** The person's name for it; empty until they give one (the app then shows "Account N"). */
  readonly label: string;
  readonly identity: BrainAccountIdentity;
  /** A paused account is never picked for new work (ADR-066 D5). */
  readonly paused: boolean;
  readonly createdAt: string;
}

const FILE_VERSION = 1;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BRAIN = /^[a-z][a-z0-9-]{0,63}$/;
export const ACCOUNT_LABEL_MAX = 64;

export class BrainAccountStoreError extends Error {
  constructor(readonly code: 'account_store_invalid' | 'account_not_found', message: string) {
    super(message);
    this.name = 'BrainAccountStoreError';
  }
}

function parseAccount(value: unknown): BrainAccount {
  const row = value as Record<string, unknown> | null;
  const identity = row?.identity as Record<string, unknown> | undefined;
  const text = (field: unknown) => typeof field === 'string' && field.length > 0 ? field : undefined;
  if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || !ID.test(row.id)
    || typeof row.brain !== 'string' || !BRAIN.test(row.brain) || typeof row.label !== 'string'
    || typeof row.createdAt !== 'string' || typeof row.paused !== 'boolean' || identity === null || typeof identity !== 'object') {
    throw new BrainAccountStoreError('account_store_invalid', 'account store holds an invalid account');
  }
  const email = text(identity.email);
  const organization = text(identity.organization);
  const organizationName = text(identity.organizationName);
  return Object.freeze({
    id: row.id, brain: row.brain, label: row.label.slice(0, ACCOUNT_LABEL_MAX), paused: row.paused, createdAt: row.createdAt,
    identity: Object.freeze({
      ...(email === undefined ? {} : { email }),
      ...(organization === undefined ? {} : { organization }),
      ...(organizationName === undefined ? {} : { organizationName }),
    }),
  });
}

/**
 * The device's managed accounts (ADR-066 D1): `<root>/accounts.json` lists them in the person's order, and each one's
 * configuration directory is `<root>/<brain>/<id>/home`. The store holds no credential: each brain keeps its own
 * sign-in in that directory (or in the OS keychain under a name derived from it).
 */
export class BrainAccountStore {
  readonly #root: string;
  #accounts: readonly BrainAccount[] = [];
  #loaded = false;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    if (!path.isAbsolute(root)) throw new TypeError('account store root must be an absolute path');
    this.#root = root;
  }

  get root(): string { return this.#root; }

  /** The configuration directory of a managed account (it exists once a sign-in started for it). */
  configDir(brain: string, id: string): string {
    if (!BRAIN.test(brain) || !ID.test(id)) throw new TypeError('invalid account identity');
    return path.join(this.#root, brain, id, 'home');
  }

  /** A fresh id and its directory, for a sign-in that registers the account only once it succeeds. */
  async allocate(brain: string): Promise<{ readonly id: string; readonly configDir: string }> {
    const id = randomUUID();
    const configDir = this.configDir(brain, id);
    await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
    return { id, configDir };
  }

  /** Removes an account's whole directory (a failed or cancelled sign-in, or a removed account). */
  async discard(brain: string, id: string): Promise<void> {
    await fs.rm(path.dirname(this.configDir(brain, id)), { recursive: true, force: true });
  }

  async load(): Promise<void> {
    await this.#serial(async () => {
      if (this.#loaded) return;
      let text: string | undefined;
      try {
        text = await fs.readFile(this.#file(), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (text !== undefined) {
        let parsed: { version?: unknown; accounts?: unknown };
        try {
          parsed = JSON.parse(text) as typeof parsed;
        } catch {
          throw new BrainAccountStoreError('account_store_invalid', 'account store is not JSON');
        }
        if (parsed.version !== FILE_VERSION || !Array.isArray(parsed.accounts)) {
          throw new BrainAccountStoreError('account_store_invalid', `account store version must be ${FILE_VERSION}`);
        }
        this.#accounts = Object.freeze(parsed.accounts.map(parseAccount));
      }
      this.#loaded = true;
    });
  }

  /** The managed accounts of `brain` (or of every brain), in the person's order. */
  list(brain?: string): readonly BrainAccount[] {
    this.#assertLoaded();
    return brain === undefined ? this.#accounts : this.#accounts.filter(account => account.brain === brain);
  }

  get(brain: string, id: string): BrainAccount | undefined {
    this.#assertLoaded();
    return this.#accounts.find(account => account.brain === brain && account.id === id);
  }

  async add(account: Omit<BrainAccount, 'paused' | 'label' | 'createdAt'> & { readonly createdAt?: string }): Promise<BrainAccount> {
    const row = parseAccount({ ...account, label: '', paused: false, createdAt: account.createdAt ?? new Date().toISOString() });
    await this.#write(accounts => [...accounts.filter(existing => !(existing.brain === row.brain && existing.id === row.id)), row]);
    return row;
  }

  async update(brain: string, id: string, change: { readonly label?: string; readonly paused?: boolean; readonly identity?: BrainAccountIdentity }): Promise<BrainAccount> {
    let next: BrainAccount | undefined;
    await this.#write(accounts => accounts.map(account => {
      if (account.brain !== brain || account.id !== id) return account;
      next = parseAccount({
        ...account,
        ...(change.label === undefined ? {} : { label: change.label.trim().slice(0, ACCOUNT_LABEL_MAX) }),
        ...(change.paused === undefined ? {} : { paused: change.paused }),
        ...(change.identity === undefined ? {} : { identity: change.identity }),
      });
      return next;
    }));
    if (next === undefined) throw new BrainAccountStoreError('account_not_found', 'no such account');
    return next;
  }

  /** Sets the order of `brain`'s accounts; `ids` must name each of them once. */
  async reorder(brain: string, ids: readonly string[]): Promise<void> {
    await this.#write(accounts => {
      const own = accounts.filter(account => account.brain === brain);
      if (ids.length !== own.length || new Set(ids).size !== ids.length || !own.every(account => ids.includes(account.id))) {
        throw new BrainAccountStoreError('account_not_found', 'the order must name each account of the brain once');
      }
      const ordered = ids.map(id => own.find(account => account.id === id)!);
      return [...accounts.filter(account => account.brain !== brain), ...ordered];
    });
  }

  /** Forgets the account and deletes its directory. */
  async remove(brain: string, id: string): Promise<void> {
    let found = false;
    await this.#write(accounts => accounts.filter(account => {
      const match = account.brain === brain && account.id === id;
      found ||= match;
      return !match;
    }));
    if (!found) throw new BrainAccountStoreError('account_not_found', 'no such account');
    await this.discard(brain, id);
  }

  #file(): string {
    return path.join(this.#root, 'accounts.json');
  }

  #assertLoaded(): void {
    if (!this.#loaded) throw new Error('BrainAccountStore.load() has not finished');
  }

  async #write(change: (accounts: readonly BrainAccount[]) => readonly BrainAccount[]): Promise<void> {
    await this.#serial(async () => {
      this.#assertLoaded();
      const next = Object.freeze(change(this.#accounts));
      await fs.mkdir(this.#root, { recursive: true, mode: 0o700 });
      await atomicWriteFile(this.#file(), `${JSON.stringify({ version: FILE_VERSION, accounts: next }, null, 2)}\n`, { mode: 0o600 });
      this.#accounts = next;
    });
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.catch(() => {});
    return run;
  }
}
