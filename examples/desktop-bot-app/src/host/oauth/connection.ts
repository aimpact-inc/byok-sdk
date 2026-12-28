import type { SecretStore } from '@byok-sdk/platform';
import { z } from 'zod';
import type { OAuthConnect, OAuthLogin, OAuthLoginEvent, OAuthLoginMode, OAuthView } from '../../bridge/domains/oauth.ts';
import { BridgeError, type BridgeErrorCode } from '../../bridge/protocol.ts';
import type { RoleLocale } from '../conversation/catalog.ts';
import { parseHostExternalUrl } from '../external-url.ts';
import { OAuthHttpError, type NativeOAuth, type OAuthConsent } from './native.ts';

const credentialSchema = z.strictObject({ refreshToken: z.string().min(1), mode: z.enum(['browser', 'device-code']) });
type Credential = z.infer<typeof credentialSchema>;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

function decodeSecret<T>(text: string, schema: z.ZodType<T>, message: string): T {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(message); }
  const decoded = schema.safeParse(value);
  if (!decoded.success) throw new Error(message);
  return decoded.data;
}

export class OAuthConsentRequired extends Error {}

interface AccessToken { readonly value: string; readonly expiresAt: number }
interface Attempt { readonly controller: AbortController; login: OAuthLogin | null; done: Promise<void> }
export interface OAuthAccess {
  readonly locale: RoleLocale;
  request(input: URL, init?: RequestInit): Promise<Response>;
}

export interface OAuthAccount {
  readonly subject: string;
  readonly email: string;
  readonly scopes: string;
  readonly locale: RoleLocale;
  readonly expired: 0 | 1;
}

export interface AccountStore {
  read(): OAuthAccount | undefined;
  set(account: Omit<OAuthAccount, 'expired'>): void;
  expire(): void;
  clear(): void;
}

export interface ConnectionOptions {
  readonly oauth: NativeOAuth;
  readonly secrets: SecretStore<string>;
  readonly credentialName: string;
  readonly externalOrigins: readonly string[];
  readonly shutdownSignal: AbortSignal;
  readonly changed: () => void;
  readonly onAuthEvent: (event: OAuthLoginEvent) => void;
  readonly now?: () => number;
}

interface ConnectionProvider<Service extends string> {
  readonly name: string;
  readonly failure: string;
  readonly expired: BridgeErrorCode;
  readonly baseScopes: readonly string[];
  readonly serviceScopes: Readonly<Record<Service, readonly string[]>>;
}

export class OAuthConnection<Service extends string> {
  readonly #now: () => number;
  #attempt?: Attempt;
  #access?: AccessToken;
  #operations: Promise<unknown> = Promise.resolve();

  readonly #services: Service[];

  constructor(
    private readonly provider: ConnectionProvider<Service>,
    private readonly accounts: AccountStore,
    private readonly options: ConnectionOptions,
  ) {
    this.#services = Object.keys(provider.serviceScopes) as Service[];
    this.#now = options.now ?? Date.now;
  }

  view(): OAuthView<Service> {
    const account = this.accounts.read();
    return {
      state: this.#attempt ? 'signing_in' : account?.expired ? 'expired' : account ? 'connected' : 'none',
      email: account?.email ?? null,
      services: Object.fromEntries(this.#services.map(service => [service, this.#granted(account?.scopes ?? '', service)])) as OAuthView<Service>['services'],
      login: this.#attempt?.login ?? null,
    };
  }

  connect({ mode = 'browser', services: requested, locale = 'en' }: OAuthConnect<Service>): OAuthView<Service> {
    if (this.#attempt) return this.view();
    const controller = new AbortController();
    const attempt: Attempt = { controller, login: mode === 'browser' ? { mode } : null, done: Promise.resolve() };
    this.#attempt = attempt;
    attempt.done = this.#run(async () => {
      let event: OAuthLoginEvent;
      try {
        const signal = AbortSignal.any([controller.signal, this.options.shutdownSignal]);
        signal.throwIfAborted();
        const prior = this.accounts.read();
        const priorScopes = prior?.scopes.split(/\s+/) ?? [];
        const scope = [...this.provider.baseScopes, ...this.#services.flatMap(service =>
          this.provider.serviceScopes[service].filter(scope => requested.includes(service) || priorScopes.includes(scope)),
        )].join(' ');
        let email = '';
        const accept = async (grant: OAuthConsent, account: { subject: string; email: string }) => {
          signal.throwIfAborted();
          const credential: Credential = { mode, refreshToken: grant.refresh_token };
          await this.options.secrets.set(this.options.credentialName, JSON.stringify(credential));
          this.accounts.set({ ...account, scopes: grant.scope, locale });
          this.#cache(grant);
          email = account.email;
        };
        if (mode === 'browser') {
          await this.options.oauth.browser(scope, locale, AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]), accept);
        } else {
          await this.options.oauth.device(scope, signal, (url, userCode) => {
            const verificationUrl = parseHostExternalUrl(url, this.options.externalOrigins);
            if (!verificationUrl) throw new Error(`${this.provider.name} gave an invalid device sign-in link`);
            attempt.login = { mode, verificationUrl, userCode };
            this.#emit({ state: 'challenge', verificationUrl, userCode });
          }, accept);
        }
        event = { state: 'succeeded', email };
      } catch (error) {
        event = controller.signal.aborted || this.options.shutdownSignal.aborted ? { state: 'cancelled' }
          : { state: 'failed', code: error instanceof OAuthHttpError ? error.oauthCode ?? this.provider.failure : this.provider.failure, message: messageOf(error) };
      }
      this.#attempt = undefined;
      this.#emit(event);
    });
    this.#emit({ state: 'starting' });
    return this.view();
  }

  async cancel(): Promise<OAuthView<Service>> {
    this.#attempt?.controller.abort();
    await this.#attempt?.done;
    return this.view();
  }

  async disconnect(): Promise<OAuthView<Service>> {
    await this.cancel();
    return this.#run(async () => {
      const { oauth, secrets, credentialName, shutdownSignal } = this.options;
      if (oauth.canRevoke) {
        const credential = await this.#credential();
        if (credential) {
          await oauth.revoke(credential.refreshToken, shutdownSignal);
          this.#access = undefined;
          await secrets.delete(credentialName);
        }
      } else {
        this.#access = undefined;
        await secrets.delete(credentialName);
      }
      this.accounts.clear();
      this.options.changed();
      return this.view();
    });
  }

  async use<T>(service: Service, operation: (access: OAuthAccess) => Promise<T>): Promise<T> {
    return this.#run(async () => {
      const account = this.accounts.read();
      if (account?.expired) throw this.#expiredError();
      const requireConsent = () => new OAuthConsentRequired(`Grant access to ${service} in Settings › Connectors first.`);
      if (!account || !this.#granted(account.scopes, service)) throw requireConsent();
      const getAccess = async () => {
        if (this.#access && this.#access.expiresAt > this.#now()) return this.#access.value;
        const credential = await this.#credential();
        if (!credential) throw this.#expire();
        try {
          const token = await this.options.oauth.refresh(credential.mode, credential.refreshToken, this.options.shutdownSignal);
          if (token.refresh_token) {
            await this.options.secrets.set(this.options.credentialName, JSON.stringify({ ...credential, refreshToken: token.refresh_token }));
          }
          if (token.scope !== undefined && token.scope !== account.scopes) {
            this.accounts.set({ ...account, scopes: token.scope });
            this.options.changed();
            if (!this.#granted(token.scope, service)) throw requireConsent();
          }
          return this.#cache(token);
        } catch (error) {
          if (error instanceof OAuthHttpError && error.oauthCode === 'invalid_grant') throw this.#expire();
          throw error;
        }
      };
      const request = async (url: URL, init?: RequestInit) => {
        const send = async () => {
          const headers = new Headers(init?.headers);
          headers.set('Authorization', `Bearer ${await getAccess()}`);
          return fetch(url, { ...init, headers, signal: this.options.shutdownSignal, redirect: 'error' });
        };
        const response = await send();
        if (response.status !== 401) return response;
        await response.body?.cancel();
        this.#access = undefined;
        return send();
      };
      await getAccess();
      return operation({ locale: account.locale, request });
    });
  }

  #granted(scope: string, service: Service): boolean {
    const scopes = scope.split(/\s+/);
    return this.provider.serviceScopes[service].every(required => scopes.includes(required));
  }

  #expiredError(): BridgeError {
    return new BridgeError(this.provider.expired, `Reconnect your ${this.provider.name} account to continue.`);
  }

  #expire(): BridgeError {
    this.#access = undefined;
    this.accounts.expire();
    this.options.changed();
    return this.#expiredError();
  }

  async #credential(): Promise<Credential | undefined> {
    const secret = await this.options.secrets.get(this.options.credentialName);
    return secret === undefined ? undefined : decodeSecret(secret, credentialSchema, `The stored ${this.provider.name} credential could not be read`);
  }

  #cache(token: { access_token: string; expires_in: number }): string {
    this.#access = { value: token.access_token, expiresAt: this.#now() + token.expires_in * 1000 };
    return this.#access.value;
  }

  #emit(event: OAuthLoginEvent): void {
    this.options.changed();
    this.options.onAuthEvent(event);
  }

  // Serialize account changes with connector operations so a disconnect cannot publish stale file mappings afterward.
  #run<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.#operations.then(operation);
    this.#operations = pending.catch(() => {});
    return pending;
  }
}
