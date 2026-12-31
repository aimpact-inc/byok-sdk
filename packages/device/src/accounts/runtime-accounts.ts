import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';
import type { RuntimeAccountUsage } from '@byok-sdk/runtime';
import { accountEnvironment } from '@byok-sdk/runtime/internal';
import { ACCOUNT_IDENTITY_READERS, sameAccount, type AccountIdentityReader } from './account-identity.js';
import { RuntimeAccountStore, RuntimeAccountStoreError, type RuntimeAccount } from './account-store.js';
import { SIGN_IN_ARGS, SignInSessions, type SignInChange, type SignInSpawn, type SignInView } from './account-sign-in.js';

/** One runtime the app can sign in to, with its default sign-in and its managed accounts (ADR-066 D7). */
export interface RuntimeAccountsView {
  readonly runtime: string;
  /** Whether the runtime runs several accounts side by side (its descriptor declares `accounts`). */
  readonly multiple: boolean;
  /** The runtime's own default sign-in (`~/.claude`, `~/.codex`, ...). */
  readonly default: { readonly signIn: SignInView | null };
  readonly accounts: readonly (RuntimeAccount & { readonly signIn: SignInView | null })[];
  /** The latest "add another account" sign-in of this runtime. */
  readonly adding: SignInView | null;
}

/** Which sign-in to start: the default one, a new managed account, or an existing managed account again. */
export type SignInTarget = { readonly kind: 'default' } | { readonly kind: 'new' } | { readonly kind: 'account'; readonly id: string };

export interface RuntimeAccountsOptions {
  /** The directory the accounts live under (the daemon passes `<storeDir>/accounts`). */
  readonly root: string;
  readonly adapters: readonly RuntimeAdapter[];
  /** The runtime's login program from the daemon's last runtime scan; undefined when it is not on this computer. */
  executable(runtime: string): string | undefined;
  readonly spawn?: SignInSpawn;
  readonly timeoutMs?: number;
  readonly identityReaders?: Readonly<Record<string, AccountIdentityReader>>;
  /** Deletes the OS keychain items a removed account's runtime keeps for its directory. */
  readonly removeKeychainItems?: (runtime: string, configDir: string) => Promise<void>;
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

/** Claude on macOS: every item for the directory, written as given and as its real path. Other runtimes keep files only. */
async function removeKeychainItems(runtime: string, configDir: string): Promise<void> {
  if (process.platform !== 'darwin' || runtime !== 'claude') return;
  const spellings = new Set([configDir]);
  try { spellings.add(await fs.realpath(configDir)); } catch { /* the directory is already gone */ }
  for (const spelling of spellings) {
    const service = claudeKeychainService(spelling);
    for (let attempt = 0; attempt < KEYCHAIN_DELETE_MAX && await deleteGenericPassword(service); attempt += 1) { /* next item */ }
  }
}

/**
 * The device's accounts of each runtime (ADR-066): the store of managed accounts, the sign-ins that add or renew them,
 * and per-account quota reads. The daemon resolves an offer's `target.account` through {@link configDir}.
 */
export class RuntimeAccounts {
  readonly #store: RuntimeAccountStore;
  readonly #options: RuntimeAccountsOptions;
  readonly #listeners = new Set<() => void>();
  readonly #sessions: SignInSessions;

  constructor(options: RuntimeAccountsOptions) {
    this.#options = options;
    this.#store = new RuntimeAccountStore(options.root);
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

  /** Managed accounts of `runtime` (or every runtime), in the person's order. */
  list(runtime?: string): readonly RuntimeAccount[] {
    return this.#store.list(runtime);
  }

  /** The configuration directory an offer's `target.account` runs in; undefined for an account this device does not have. */
  configDir(runtime: string, accountId: string): string | undefined {
    if (this.#multiple(runtime) === undefined || this.#store.get(runtime, accountId) === undefined) return undefined;
    return this.#store.configDir(runtime, accountId);
  }

  view(): readonly RuntimeAccountsView[] {
    return this.#options.adapters
      .filter(adapter => SIGN_IN_ARGS[adapter.descriptor.id] !== undefined)
      .map(adapter => {
        const runtime = adapter.descriptor.id;
        return {
          runtime,
          multiple: adapter.descriptor.accounts !== undefined,
          default: { signIn: this.#sessions.latest(runtime) },
          accounts: this.#store.list(runtime).map(account => ({ ...account, signIn: this.#sessions.latest(`${runtime}:${account.id}`) })),
          adding: this.#sessions.latest(`${runtime}:new`),
        };
      });
  }

  /** Starts the runtime's login program for `target`. A new account is added only once its sign-in succeeds. */
  async signIn(runtime: string, target: SignInTarget): Promise<SignInChange> {
    const adapter = this.#options.adapters.find(candidate => candidate.descriptor.id === runtime);
    if (adapter === undefined || SIGN_IN_ARGS[runtime] === undefined) {
      return { ok: false, code: 'unsupported', message: `${runtime} has no sign-in the app can run` };
    }
    if (target.kind !== 'default' && adapter.descriptor.accounts === undefined) {
      return { ok: false, code: 'unsupported', message: `${runtime} runs one account only` };
    }
    if (target.kind === 'account' && this.#store.get(runtime, target.id) === undefined) {
      return { ok: false, code: 'account_not_found', message: 'No such account' };
    }
    const slot = target.kind === 'default' ? runtime : `${runtime}:${target.kind === 'new' ? 'new' : target.id}`;
    const running = this.#sessions.running(slot);
    if (running !== undefined) return { ok: true, ...running };
    const executable = this.#options.executable(runtime);
    if (executable === undefined) return { ok: false, code: 'not_installed', message: `${runtime} is not on this computer` };
    let env: Record<string, string>;
    try {
      env = (await adapter.runtimeEnvironment()).env;
    } catch {
      return { ok: false, code: 'not_installed', message: `${runtime} could not start: its environment could not be read` };
    }
    // A second press while the environment was read finds the first sign-in.
    const raced = this.#sessions.running(slot);
    if (raced !== undefined) return { ok: true, ...raced };
    const readIdentity = (this.#options.identityReaders ?? ACCOUNT_IDENTITY_READERS)[runtime];
    // The default sign-in lives where the runtime's own environment points it (its config variable, else its HOME).
    const configDirEnv = adapter.descriptor.accounts?.configDirEnv;
    const defaultDir = configDirEnv === undefined || !env[configDirEnv] ? undefined : env[configDirEnv];
    const defaultIdentity = () => readIdentity?.(defaultDir, env.HOME || undefined);
    if (target.kind === 'default') {
      return this.#sessions.start({
        runtime, slot, accountId: null, executable, env,
        completed: async () => ({ accountId: null }),
        abandoned: async () => {},
      });
    }
    if (target.kind === 'account') {
      const configDir = this.#store.configDir(runtime, target.id);
      return this.#sessions.start({
        runtime, slot, accountId: target.id, executable, env: accountEnvironment({ descriptor: () => ({ id: adapter.descriptor.id, ...(adapter.descriptor.accounts === undefined ? {} : { accounts: adapter.descriptor.accounts }) }) as never }, env, configDir),
        completed: async () => {
          const identity = await readIdentity?.(configDir);
          const others = this.#store.list(runtime).filter(account => account.id !== target.id);
          const duplicate = identity !== undefined && (others.some(account => sameAccount(account.identity, identity))
            || sameAccount(await defaultIdentity(), identity));
          if (identity === undefined || duplicate) {
            // The login program already replaced this folder's sign-in: an account that is not the one recorded (or
            // that cannot be told apart) must never run work under the old name, so the account is signed out.
            await this.#discard(runtime, target.id);
            return { error: identity === undefined ? 'no_identity' : 'duplicate' };
          }
          await this.#store.update(runtime, target.id, { identity });
          return { accountId: target.id };
        },
        abandoned: async () => {},
      });
    }
    const { id, configDir } = await this.#store.allocate(runtime);
    return this.#sessions.start({
      runtime, slot, executable, env: accountEnvironment({ descriptor: () => ({ id: adapter.descriptor.id, ...(adapter.descriptor.accounts === undefined ? {} : { accounts: adapter.descriptor.accounts }) }) as never }, env, configDir),
      completed: async () => {
        const identity = await readIdentity?.(configDir);
        if (identity === undefined) return { error: 'no_identity' };
        if (this.#store.list(runtime).some(account => sameAccount(account.identity, identity))
          || sameAccount(await defaultIdentity(), identity)) {
          return { error: 'duplicate' };
        }
        await this.#store.add({ id, runtime, identity });
        return { accountId: id };
      },
      abandoned: async () => {
        if (this.#store.get(runtime, id) === undefined) {
          await (this.#options.removeKeychainItems ?? removeKeychainItems)(runtime, configDir);
          await this.#store.discard(runtime, id);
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

  async rename(runtime: string, id: string, label: string): Promise<RuntimeAccount> {
    const account = await this.#store.update(runtime, id, { label });
    this.#changed();
    return account;
  }

  async setPaused(runtime: string, id: string, paused: boolean): Promise<RuntimeAccount> {
    const account = await this.#store.update(runtime, id, { paused });
    this.#changed();
    return account;
  }

  async reorder(runtime: string, ids: readonly string[]): Promise<void> {
    await this.#store.reorder(runtime, ids);
    this.#changed();
  }

  /** Signs the account out for good: its directory and, for Claude on macOS, its keychain items are deleted. */
  async remove(runtime: string, id: string): Promise<void> {
    if (this.#store.get(runtime, id) === undefined) throw new RuntimeAccountStoreError('account_not_found', 'no such account');
    const running = this.#sessions.running(`${runtime}:${id}`);
    if (running !== undefined) this.#sessions.cancel(running.sessionId);
    await this.#discard(runtime, id);
  }

  async #discard(runtime: string, id: string): Promise<void> {
    const configDir = this.#store.configDir(runtime, id);
    await (this.#options.removeKeychainItems ?? removeKeychainItems)(runtime, configDir);
    await this.#store.remove(runtime, id);
    this.#changed();
  }

  /** One account's quota (`accountId` null: the default sign-in), read by the runtime's own reader. */
  async usage(runtime: string, accountId: string | null, signal?: AbortSignal): Promise<RuntimeAccountUsage> {
    const adapter = this.#options.adapters.find(candidate => candidate.descriptor.id === runtime);
    if (adapter?.accountUsage === undefined) return { kind: 'unsupported', reason: 'capability_unavailable' };
    if (accountId === null) return adapter.accountUsage({ ...(signal === undefined ? {} : { signal }) });
    const configDir = this.configDir(runtime, accountId);
    if (configDir === undefined) throw new RuntimeAccountStoreError('account_not_found', 'no such account');
    return adapter.accountUsage({ configDir, ...(signal === undefined ? {} : { signal }) });
  }

  /** Stops every running login program. */
  close(): void {
    this.#sessions.close();
  }

  #multiple(runtime: string): RuntimeAdapter | undefined {
    return this.#options.adapters.find(candidate => candidate.descriptor.id === runtime && candidate.descriptor.accounts !== undefined);
  }

  #changed(): void {
    for (const listener of this.#listeners) {
      try { listener(); } catch { /* a listener's failure is its own */ }
    }
  }
}
