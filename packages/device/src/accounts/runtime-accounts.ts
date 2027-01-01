import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { BrainAdapter } from '@byok-sdk/brain/internal';
import type { BrainAccountUsage } from '@byok-sdk/brain';
import { accountEnvironment } from '@byok-sdk/brain/internal';
import { ACCOUNT_IDENTITY_READERS, sameAccount, type AccountIdentityReader } from './account-identity.js';
import { BrainAccountStore, BrainAccountStoreError, type BrainAccount } from './account-store.js';
import { SIGN_IN_ARGS, SignInSessions, type SignInChange, type SignInSpawn, type SignInView } from './account-sign-in.js';

/** One brain the app can sign in to, with its default sign-in and its managed accounts (ADR-066 D7). */
export interface BrainAccountsView {
  readonly brain: string;
  /** Whether the brain runs several accounts side by side (its descriptor declares `accounts`). */
  readonly multiple: boolean;
  /** The brain's own default sign-in (`~/.claude`, `~/.codex`, ...). */
  readonly default: { readonly signIn: SignInView | null };
  readonly accounts: readonly (BrainAccount & { readonly signIn: SignInView | null })[];
  /** The latest "add another account" sign-in of this brain. */
  readonly adding: SignInView | null;
}

/** Which sign-in to start: the default one, a new managed account, or an existing managed account again. */
export type SignInTarget = { readonly kind: 'default' } | { readonly kind: 'new' } | { readonly kind: 'account'; readonly id: string };

export interface BrainAccountsOptions {
  /** The directory the accounts live under (the daemon passes `<storeDir>/accounts`). */
  readonly root: string;
  readonly adapters: readonly BrainAdapter[];
  /** The brain's login program from the daemon's last brain scan; undefined when it is not on this computer. */
  executable(brain: string): string | undefined;
  readonly spawn?: SignInSpawn;
  readonly timeoutMs?: number;
  readonly identityReaders?: Readonly<Record<string, AccountIdentityReader>>;
  /** Deletes the OS keychain items a removed account's brain keeps for its directory. */
  readonly removeKeychainItems?: (brain: string, configDir: string) => Promise<void>;
}

/**
 * The macOS keychain service Claude Code (2.1+) stores a non-default configuration directory's sign-in under:
 * `Claude Code-credentials-` and the first 8 hex digits of the SHA-256 of the NFC-normalized directory.
 */
export function claudeKeychainService(configDir: string): string {
  return `Claude Code-credentials-${createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8)}`;
}

const KEYCHAIN_DELETE_MAX = 8;

function deleteGenericPassword(service: string): Promise<boolean> {
  return new Promise(resolve => {
    execFile('/usr/bin/security', ['delete-generic-password', '-s', service], { timeout: 10_000 }, error => resolve(error === null));
  });
}

/** Claude on macOS: every item for the directory, written as given and as its real path. Other brains keep files only. */
async function removeKeychainItems(brain: string, configDir: string): Promise<void> {
  if (process.platform !== 'darwin' || brain !== 'claude') return;
  const spellings = new Set([configDir]);
  try { spellings.add(await fs.realpath(configDir)); } catch { /* the directory is already gone */ }
  for (const spelling of spellings) {
    const service = claudeKeychainService(spelling);
    for (let attempt = 0; attempt < KEYCHAIN_DELETE_MAX && await deleteGenericPassword(service); attempt += 1) { /* next item */ }
  }
}

/**
 * The device's accounts of each brain (ADR-066): the store of managed accounts, the sign-ins that add or renew them,
 * and per-account quota reads. The daemon resolves an offer's `target.account` through {@link configDir}.
 */
export class BrainAccounts {
  readonly #store: BrainAccountStore;
  readonly #options: BrainAccountsOptions;
  readonly #listeners = new Set<() => void>();
  readonly #sessions: SignInSessions;

  constructor(options: BrainAccountsOptions) {
    this.#options = options;
    this.#store = new BrainAccountStore(options.root);
    this.#sessions = new SignInSessions({
      changed: () => this.#changed(),
      ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  }

  load(): Promise<void> {
    return this.#store.load();
  }

  /** Calls `listener` after any account or sign-in change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Managed accounts of `brain` (or every brain), in the person's order. */
  list(brain?: string): readonly BrainAccount[] {
    return this.#store.list(brain);
  }

  /** The configuration directory an offer's `target.account` runs in; undefined for an account this device does not have. */
  configDir(brain: string, accountId: string): string | undefined {
    if (this.#multiple(brain) === undefined || this.#store.get(brain, accountId) === undefined) return undefined;
    return this.#store.configDir(brain, accountId);
  }

  view(): readonly BrainAccountsView[] {
    return this.#options.adapters
      .filter(adapter => SIGN_IN_ARGS[adapter.descriptor.id] !== undefined)
      .map(adapter => {
        const brain = adapter.descriptor.id;
        return {
          brain,
          multiple: adapter.descriptor.accounts !== undefined,
          default: { signIn: this.#sessions.latest(brain) },
          accounts: this.#store.list(brain).map(account => ({ ...account, signIn: this.#sessions.latest(`${brain}:${account.id}`) })),
          adding: this.#sessions.latest(`${brain}:new`),
        };
      });
  }

  /** Starts the brain's login program for `target`. A new account is added only once its sign-in succeeds. */
  async signIn(brain: string, target: SignInTarget): Promise<SignInChange> {
    const adapter = this.#options.adapters.find(candidate => candidate.descriptor.id === brain);
    if (adapter === undefined || SIGN_IN_ARGS[brain] === undefined) {
      return { ok: false, code: 'unsupported', message: `${brain} has no sign-in the app can run` };
    }
    if (target.kind !== 'default' && adapter.descriptor.accounts === undefined) {
      return { ok: false, code: 'unsupported', message: `${brain} runs one account only` };
    }
    if (target.kind === 'account' && this.#store.get(brain, target.id) === undefined) {
      return { ok: false, code: 'account_not_found', message: 'No such account' };
    }
    const slot = target.kind === 'default' ? brain : `${brain}:${target.kind === 'new' ? 'new' : target.id}`;
    const running = this.#sessions.running(slot);
    if (running !== undefined) return { ok: true, ...running };
    const executable = this.#options.executable(brain);
    if (executable === undefined) return { ok: false, code: 'not_installed', message: `${brain} is not on this computer` };
    let env: Record<string, string>;
    try {
      env = (await adapter.brainEnvironment()).env;
    } catch {
      return { ok: false, code: 'not_installed', message: `${brain} could not start: its environment could not be read` };
    }
    // A second press while the environment was read finds the first sign-in.
    const raced = this.#sessions.running(slot);
    if (raced !== undefined) return { ok: true, ...raced };
    const readIdentity = (this.#options.identityReaders ?? ACCOUNT_IDENTITY_READERS)[brain];
    // The default sign-in lives where the brain's own environment points it (its config variable, else its HOME).
    const configDirEnv = adapter.descriptor.accounts?.configDirEnv;
    const defaultDir = configDirEnv === undefined || !env[configDirEnv] ? undefined : env[configDirEnv];
    const defaultIdentity = () => readIdentity?.(defaultDir, env.HOME || undefined);
    if (target.kind === 'default') {
      return this.#sessions.start({
        brain, slot, accountId: null, executable, env,
        completed: async () => ({ accountId: null }),
        abandoned: async () => {},
      });
    }
    if (target.kind === 'account') {
      const configDir = this.#store.configDir(brain, target.id);
      return this.#sessions.start({
        brain, slot, accountId: target.id, executable, env: accountEnvironment({ descriptor: () => ({ id: adapter.descriptor.id, ...(adapter.descriptor.accounts === undefined ? {} : { accounts: adapter.descriptor.accounts }) }) as never }, env, configDir),
        completed: async () => {
          const identity = await readIdentity?.(configDir);
          const others = this.#store.list(brain).filter(account => account.id !== target.id);
          const duplicate = identity !== undefined && (others.some(account => sameAccount(account.identity, identity))
            || sameAccount(await defaultIdentity(), identity));
          if (identity === undefined || duplicate) {
            // The login program already replaced this folder's sign-in: an account that is not the one recorded (or
            // that cannot be told apart) must never run work under the old name, so the account is signed out.
            await this.#discard(brain, target.id);
            return { error: identity === undefined ? 'no_identity' : 'duplicate' };
          }
          await this.#store.update(brain, target.id, { identity });
          return { accountId: target.id };
        },
        abandoned: async () => {},
      });
    }
    const { id, configDir } = await this.#store.allocate(brain);
    return this.#sessions.start({
      brain, slot, executable, env: accountEnvironment({ descriptor: () => ({ id: adapter.descriptor.id, ...(adapter.descriptor.accounts === undefined ? {} : { accounts: adapter.descriptor.accounts }) }) as never }, env, configDir),
      completed: async () => {
        const identity = await readIdentity?.(configDir);
        if (identity === undefined) return { error: 'no_identity' };
        if (this.#store.list(brain).some(account => sameAccount(account.identity, identity))
          || sameAccount(await defaultIdentity(), identity)) {
          return { error: 'duplicate' };
        }
        await this.#store.add({ id, brain, identity });
        return { accountId: id };
      },
      abandoned: async () => {
        if (this.#store.get(brain, id) === undefined) {
          await (this.#options.removeKeychainItems ?? removeKeychainItems)(brain, configDir);
          await this.#store.discard(brain, id);
        }
      },
    });
  }

  cancelSignIn(sessionId: string): SignInChange {
    return this.#sessions.cancel(sessionId);
  }

  submitSignInCode(sessionId: string, code: string): SignInChange {
    return this.#sessions.submitCode(sessionId, code);
  }

  async rename(brain: string, id: string, label: string): Promise<BrainAccount> {
    const account = await this.#store.update(brain, id, { label });
    this.#changed();
    return account;
  }

  async setPaused(brain: string, id: string, paused: boolean): Promise<BrainAccount> {
    const account = await this.#store.update(brain, id, { paused });
    this.#changed();
    return account;
  }

  async reorder(brain: string, ids: readonly string[]): Promise<void> {
    await this.#store.reorder(brain, ids);
    this.#changed();
  }

  /** Signs the account out for good: its directory and, for Claude on macOS, its keychain items are deleted. */
  async remove(brain: string, id: string): Promise<void> {
    if (this.#store.get(brain, id) === undefined) throw new BrainAccountStoreError('account_not_found', 'no such account');
    const running = this.#sessions.running(`${brain}:${id}`);
    if (running !== undefined) this.#sessions.cancel(running.sessionId);
    await this.#discard(brain, id);
  }

  async #discard(brain: string, id: string): Promise<void> {
    const configDir = this.#store.configDir(brain, id);
    await (this.#options.removeKeychainItems ?? removeKeychainItems)(brain, configDir);
    await this.#store.remove(brain, id);
    this.#changed();
  }

  /** One account's quota (`accountId` null: the default sign-in), read by the brain's own reader. */
  async usage(brain: string, accountId: string | null, signal?: AbortSignal): Promise<BrainAccountUsage> {
    const adapter = this.#options.adapters.find(candidate => candidate.descriptor.id === brain);
    if (adapter?.accountUsage === undefined) return { kind: 'unsupported', reason: 'capability_unavailable' };
    if (accountId === null) return adapter.accountUsage({ ...(signal === undefined ? {} : { signal }) });
    const configDir = this.configDir(brain, accountId);
    if (configDir === undefined) throw new BrainAccountStoreError('account_not_found', 'no such account');
    return adapter.accountUsage({ configDir, ...(signal === undefined ? {} : { signal }) });
  }

  /** Stops every running login program. */
  close(): void {
    this.#sessions.close();
  }

  #multiple(brain: string): BrainAdapter | undefined {
    return this.#options.adapters.find(candidate => candidate.descriptor.id === brain && candidate.descriptor.accounts !== undefined);
  }

  #changed(): void {
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* a listener's failure is its own */ }
    }
  }
}
