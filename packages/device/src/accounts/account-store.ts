import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from '@byok-sdk/platform/internal';

/** Who an account signed in as, read from the runtime's own files (ADR-066 D1). Private to the device and its Host. */
export interface RuntimeAccountIdentity {
  readonly email?: string;
  /** The organization or workspace the sign-in belongs to; with `email` it identifies the account. */
  readonly organization?: string;
  readonly organizationName?: string;
}

/** One device-managed sign-in of a runtime: its own configuration directory under the store. */
export interface RuntimeAccount {
  readonly id: string;
  readonly runtime: string;
  /** The person's name for it; empty until they give one (the app then shows "Account N"). */
  readonly label: string;
  readonly identity: RuntimeAccountIdentity;
  /** A paused account is never picked for new work (ADR-066 D5). */
  readonly paused: boolean;
  readonly createdAt: string;
}

const FILE_VERSION = 1;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RUNTIME = /^[a-z][a-z0-9-]{0,63}$/;
export const ACCOUNT_LABEL_MAX = 64;

export class RuntimeAccountStoreError extends Error {
  constructor(readonly code: 'account_store_invalid' | 'account_not_found', message: string) {
    super(message);
    this.name = 'RuntimeAccountStoreError';
  }
}

function parseAccount(value: unknown): RuntimeAccount {
  const row = value as Record<string, unknown> | null;
  const identity = row?.identity as Record<string, unknown> | undefined;
  const text = (field: unknown) => typeof field === 'string' && field.length > 0 ? field : undefined;
  if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || !ID.test(row.id)
    || typeof row.runtime !== 'string' || !RUNTIME.test(row.runtime) || typeof row.label !== 'string'
    || typeof row.createdAt !== 'string' || typeof row.paused !== 'boolean' || identity === null || typeof identity !== 'object') {
    throw new RuntimeAccountStoreError('account_store_invalid', 'account store holds an invalid account');
  }
  const email = text(identity.email);
  const organization = text(identity.organization);
  const organizationName = text(identity.organizationName);
  return Object.freeze({
    id: row.id, runtime: row.runtime, label: row.label.slice(0, ACCOUNT_LABEL_MAX), paused: row.paused, createdAt: row.createdAt,
    identity: Object.freeze({
      ...(email === undefined ? {} : { email }),
      ...(organization === undefined ? {} : { organization }),
      ...(organizationName === undefined ? {} : { organizationName }),
    }),
  });
}

/**
 * The device's managed accounts (ADR-066 D1): `<root>/accounts.json` lists them in the person's order, and each one's
 * configuration directory is `<root>/<runtime>/<id>/home`. The store holds no credential: each runtime keeps its own
 * sign-in in that directory (or in the OS keychain under a name derived from it).
 */
export class RuntimeAccountStore {
  readonly #root: string;
  #accounts: readonly RuntimeAccount[] = [];
  #loaded = false;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    if (!path.isAbsolute(root)) throw new TypeError('account store root must be an absolute path');
    this.#root = root;
  }

  get root(): string { return this.#root; }

  /** The configuration directory of a managed account (it exists once a sign-in started for it). */
  configDir(runtime: string, id: string): string {
    if (!RUNTIME.test(runtime) || !ID.test(id)) throw new TypeError('invalid account identity');
    return path.join(this.#root, runtime, id, 'home');
  }

  /** A fresh id and its directory, for a sign-in that registers the account only once it succeeds. */
  async allocate(runtime: string): Promise<{ readonly id: string; readonly configDir: string }> {
    const id = randomUUID();
    const configDir = this.configDir(runtime, id);
    await fs.mkdir(configDir, { recursive: true, mode: 0o700 });
    return { id, configDir };
  }

  /** Removes an account's whole directory (a failed or cancelled sign-in, or a removed account). */
  async discard(runtime: string, id: string): Promise<void> {
    await fs.rm(path.dirname(this.configDir(runtime, id)), { recursive: true, force: true });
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
          throw new RuntimeAccountStoreError('account_store_invalid', 'account store is not JSON');
        }
        if (parsed.version !== FILE_VERSION || !Array.isArray(parsed.accounts)) {
          throw new RuntimeAccountStoreError('account_store_invalid', `account store version must be ${FILE_VERSION}`);
        }
        this.#accounts = Object.freeze(parsed.accounts.map(parseAccount));
      }
      this.#loaded = true;
    });
  }

  /** The managed accounts of `runtime` (or of every runtime), in the person's order. */
  list(runtime?: string): readonly RuntimeAccount[] {
    this.#assertLoaded();
    return runtime === undefined ? this.#accounts : this.#accounts.filter(account => account.runtime === runtime);
  }

  get(runtime: string, id: string): RuntimeAccount | undefined {
    this.#assertLoaded();
    return this.#accounts.find(account => account.runtime === runtime && account.id === id);
  }

  async add(account: Omit<RuntimeAccount, 'paused' | 'label' | 'createdAt'> & { readonly createdAt?: string }): Promise<RuntimeAccount> {
    const row = parseAccount({ ...account, label: '', paused: false, createdAt: account.createdAt ?? new Date().toISOString() });
    await this.#write(accounts => [...accounts.filter(existing => !(existing.runtime === row.runtime && existing.id === row.id)), row]);
    return row;
  }

  async update(runtime: string, id: string, change: { readonly label?: string; readonly paused?: boolean; readonly identity?: RuntimeAccountIdentity }): Promise<RuntimeAccount> {
    let next: RuntimeAccount | undefined;
    await this.#write(accounts => accounts.map(account => {
      if (account.runtime !== runtime || account.id !== id) return account;
      next = parseAccount({
        ...account,
        ...(change.label === undefined ? {} : { label: change.label.trim().slice(0, ACCOUNT_LABEL_MAX) }),
        ...(change.paused === undefined ? {} : { paused: change.paused }),
        ...(change.identity === undefined ? {} : { identity: change.identity }),
      });
      return next;
    }));
    if (next === undefined) throw new RuntimeAccountStoreError('account_not_found', 'no such account');
    return next;
  }

  /** Sets the order of `runtime`'s accounts; `ids` must name each of them once. */
  async reorder(runtime: string, ids: readonly string[]): Promise<void> {
    await this.#write(accounts => {
      const own = accounts.filter(account => account.runtime === runtime);
      if (ids.length !== own.length || new Set(ids).size !== ids.length || !own.every(account => ids.includes(account.id))) {
        throw new RuntimeAccountStoreError('account_not_found', 'the order must name each account of the runtime once');
      }
      const ordered = ids.map(id => own.find(account => account.id === id)!);
      return [...accounts.filter(account => account.runtime !== runtime), ...ordered];
    });
  }

  /** Forgets the account and deletes its directory. */
  async remove(runtime: string, id: string): Promise<void> {
    let found = false;
    await this.#write(accounts => accounts.filter(account => {
      const match = account.runtime === runtime && account.id === id;
      found ||= match;
      return !match;
    }));
    if (!found) throw new RuntimeAccountStoreError('account_not_found', 'no such account');
    await this.discard(runtime, id);
  }

  #file(): string {
    return path.join(this.#root, 'accounts.json');
  }

  #assertLoaded(): void {
    if (!this.#loaded) throw new Error('RuntimeAccountStore.load() has not finished');
  }

  async #write(change: (accounts: readonly RuntimeAccount[]) => readonly RuntimeAccount[]): Promise<void> {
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
