import type { McpHttpServerConfig, McpRemoteClient, McpStdioServerConfig } from '@byok-sdk/runtime';
import { createHash, randomBytes } from 'node:crypto';
import {
  OAuthError,
  OAuthErrorCode,
  assertSecureTokenEndpoint,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  extractWWWAuthenticateParams,
  LATEST_PROTOCOL_VERSION,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  type AuthorizationServerMetadata,
  type FetchLike,
  type OAuthTokens,
} from '@modelcontextprotocol/client';
import { z } from 'zod';
import { OsCredentialEntry, type DeviceCredentialConfig } from './device-credential-store.js';
import { MCP_DEFAULT_REQUEST_TIMEOUT_MS, McpStdioClient } from '@byok-sdk/runtime/internal';
import { listenForMcpOAuthCallback } from '../mcp/oauth-loopback.js';

const AUTHORIZATION_TIMEOUT_MS = 5 * 60_000;
const credentialSchema = z.object({
  clientId: z.string().min(1),
  issuer: z.string().min(1),
  resource: z.string().min(1),
  refreshToken: z.string().min(1).nullable(),
});

type Credential = z.infer<typeof credentialSchema>;
type AccessToken = { value: string; expiresAt: number };

export type McpRemoteConnectionState = 'none' | 'connected' | 'expired';
/** `registration_required`: OAuth without dynamic client registration, which a public client cannot use. */
export type McpRemoteAuthRequirement = 'none' | 'oauth' | 'registration_required' | 'token' | 'transport_unsupported';
export type McpAuthorizationResult =
  | { readonly state: 'succeeded' }
  | { readonly state: 'failed'; readonly code: string; readonly message: string }
  | { readonly state: 'cancelled' };
export type McpAuthorizationEvent = McpAuthorizationResult
  | { readonly state: 'starting' }
  | { readonly state: 'challenge'; readonly authorizationUrl: string };

export interface McpAuthorizeOptions {
  readonly serverUrl: string;
  readonly openUrl: (authorizationUrl: string) => void | Promise<void>;
  readonly onProgress?: (event: McpAuthorizationEvent) => void;
  readonly signal?: AbortSignal;
}

export interface McpRemoteOAuthOptions extends DeviceCredentialConfig {
  readonly productId: string;
  readonly storeDir: string;
  readonly nativeAssetRoot?: string;
}

/** Open a Host-approved stdio server with only its explicit child environment. */
export async function connectMcpStdio(config: McpStdioServerConfig, signal?: AbortSignal): Promise<McpRemoteClient> {
  const client = new McpStdioClient({ command: config.command, args: config.args, env: config.env }, { env: {} });
  await client.connect(signal);
  return client;
}

/** Open a Host-approved Streamable HTTP server. Headers go to its origin only: redirects stay same-origin. */
export async function connectMcpHttp(config: McpHttpServerConfig, signal?: AbortSignal): Promise<McpRemoteClient> {
  const client = new McpStdioClient({ url: endpoint(config.url).href, ...(config.headers ? { headers: config.headers } : {}) }, { env: {} });
  await client.connect(signal);
  return client;
}

function endpoint(value: string | URL): URL {
  const url = assertSecureTokenEndpoint(value);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.hash) {
    throw new Error('Invalid MCP OAuth endpoint');
  }
  return url;
}

function oauthFetch(signal?: AbortSignal): FetchLike {
  return (url, init) => {
    const deadline = AbortSignal.timeout(MCP_DEFAULT_REQUEST_TIMEOUT_MS);
    return fetch(endpoint(url), {
      ...init,
      redirect: init?.redirect ?? 'error',
      signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
    });
  };
}

async function discover(server: URL, fetchFn: FetchLike): Promise<{
  issuer: string;
  resource: string;
  metadata: AuthorizationServerMetadata;
  scope?: string;
}> {
  const response = await fetchFn(server, { headers: { accept: 'text/event-stream' } });
  const challenge = response.status === 401 ? extractWWWAuthenticateParams(response) : undefined;
  await response.body?.cancel();
  const resourceMetadataUrl = challenge?.resourceMetadataUrl;
  const protectedResource = await discoverOAuthProtectedResourceMetadata(
    server, resourceMetadataUrl === undefined ? undefined : { resourceMetadataUrl }, fetchFn,
  );
  const resourceUrl = endpoint(protectedResource.resource);
  if (resourceUrl.href !== server.href && resourceUrl.href !== `${server.origin}/`) {
    throw new Error('OAuth metadata describes a different MCP resource');
  }
  const issuer = protectedResource.authorization_servers?.[0];
  if (issuer === undefined) throw new Error('MCP resource metadata did not advertise an authorization server');
  const metadata = await discoverAuthorizationServerMetadata(endpoint(issuer), { fetchFn });
  if (metadata === undefined) throw new Error('MCP authorization server did not publish metadata');
  const scope = challenge?.scope ?? protectedResource.scopes_supported?.join(' ');
  return { issuer, resource: protectedResource.resource, metadata, ...(scope ? { scope } : {}) };
}

function rememberAccess(tokens: OAuthTokens): AccessToken {
  return { value: tokens.access_token, expiresAt: Date.now() + (tokens.expires_in ?? Infinity) * 1_000 };
}

/** Device-local OAuth for Streamable HTTP MCP endpoints. Share one instance per Host. */
export class McpRemoteOAuth {
  readonly #access = new Map<string, AccessToken>();
  readonly #operations = new Map<string, Promise<unknown>>();

  constructor(private readonly options: McpRemoteOAuthOptions) {}

  async status(serverUrl: string): Promise<McpRemoteConnectionState> {
    const url = endpoint(serverUrl).href;
    const credential = await this.#read(url);
    return credential === undefined ? 'none' : credential.refreshToken === null ? 'expired' : 'connected';
  }

  /**
   * What a Streamable HTTP server asks for, read from one `initialize` request and the server's own RFC 9728 metadata.
   * With `headers`, a refusal means the server rejected that credential. Throws when the server cannot be reached.
   */
  async probe(serverUrl: string, options: { readonly headers?: Readonly<Record<string, string>>; readonly signal?: AbortSignal } = {}):
    Promise<McpRemoteAuthRequirement> {
    const url = endpoint(serverUrl);
    const fetchFn = oauthFetch(options.signal);
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { ...options.headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {
        protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: this.options.productId, version: '0' },
      } }),
    });
    await response.body?.cancel();
    if (response.ok) return 'none';
    if (response.status === 404 || response.status === 405 || response.status === 406 || response.status === 415) return 'transport_unsupported';
    if (response.status !== 401 && response.status !== 403) throw new Error(`MCP server answered HTTP ${response.status}`);
    if (options.headers !== undefined) return 'token';
    let registration: unknown;
    try {
      ({ metadata: { registration_endpoint: registration } } = await discover(url, fetchFn));
    } catch {
      return 'token';
    }
    return registration === undefined ? 'registration_required' : 'oauth';
  }

  async authorize(options: McpAuthorizeOptions): Promise<McpAuthorizationResult> {
    const { onProgress } = options;
    onProgress?.({ state: 'starting' });
    let result: McpAuthorizationResult;
    const timeout = AbortSignal.timeout(AUTHORIZATION_TIMEOUT_MS);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    try {
      const url = endpoint(options.serverUrl);
      await this.#serialize(url.href, async () => {
        const state = randomBytes(32).toString('base64url');
        const callback = await listenForMcpOAuthCallback(state, signal);
        try {
          const fetchFn = oauthFetch(signal);
          const { issuer, metadata, resource, scope } = await discover(url, fetchFn);
          const redirectUri = callback.redirectUrl;
          const registered = await registerClient(issuer, {
            metadata, fetchFn,
            ...(scope === undefined ? {} : { scope }),
            clientMetadata: {
              client_name: this.options.productId,
              application_type: 'native',
              redirect_uris: [redirectUri.href],
              token_endpoint_auth_method: 'none',
              grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'],
            },
          });
          const clientId = registered.client_id;
          const clientInformation = { client_id: clientId };
          const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
            metadata, clientInformation, redirectUrl: redirectUri, state, resource,
            ...(scope === undefined ? {} : { scope }),
          });
          const authorizationHref = endpoint(authorizationUrl).href;
          signal.throwIfAborted();
          onProgress?.({ state: 'challenge', authorizationUrl: authorizationHref });
          const open = Promise.resolve(options.openUrl(authorizationHref));
          // A callback or cancellation can arrive while the desktop opener is still unwinding.
          const { code, issuer: responseIssuer } = await Promise.race([
            callback.result,
            open.then(() => callback.result),
          ]);
          signal.throwIfAborted();
          const tokens = await exchangeAuthorization(issuer, {
            metadata, clientInformation, authorizationCode: code, codeVerifier, redirectUri, resource, fetchFn,
            ...(responseIssuer === undefined ? {} : { iss: responseIssuer }),
          });
          if (!tokens.refresh_token) throw new Error('The authorization server did not issue a refresh token');
          await this.#write(url.href, { clientId, issuer, resource, refreshToken: tokens.refresh_token });
          this.#access.set(url.href, rememberAccess(tokens));
        } finally {
          callback.close();
        }
      });
      result = { state: 'succeeded' };
    } catch (error) {
      result = options.signal?.aborted === true
        ? { state: 'cancelled' }
        : {
            state: 'failed',
            code: timeout.aborted ? 'timeout' : error instanceof OAuthError ? error.code : 'authorization_failed',
            message: timeout.aborted ? 'MCP authorization timed out.' : 'MCP authorization could not be completed.',
          };
    }
    onProgress?.(result);
    return result;
  }

  async connect(serverUrl: string, signal?: AbortSignal): Promise<McpRemoteClient> {
    const url = endpoint(serverUrl).href;
    const client = new McpStdioClient({ url }, { env: {} }, {
      token: () => this.#token(url),
      onUnauthorized: async () => { await this.#token(url, true); },
    });
    await client.connect(signal);
    return client;
  }

  async disconnect(serverUrl: string): Promise<void> {
    const url = endpoint(serverUrl);
    await this.#serialize(url.href, async () => {
      this.#access.delete(url.href);
      const entry = this.#entry(url.href);
      try {
        const credential = await this.#read(url.href);
        if (credential?.refreshToken == null) return;
        const fetchFn = oauthFetch();
        const metadata = await this.#metadata(credential, fetchFn);
        const revocation = 'revocation_endpoint' in metadata ? metadata.revocation_endpoint : undefined;
        if (revocation === undefined) return;
        if (typeof revocation !== 'string') throw new Error('Invalid OAuth revocation endpoint');
        const response = await fetchFn(revocation, {
          method: 'POST',
          body: new URLSearchParams({
            token: credential.refreshToken, token_type_hint: 'refresh_token', client_id: credential.clientId,
          }),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`OAuth revocation failed (HTTP ${response.status})`);
      } finally {
        await entry.delete();
      }
    });
  }

  #token(url: string, force = false): Promise<string> {
    return this.#serialize(url, async () => {
      const current = this.#access.get(url);
      if (!force && current !== undefined && current.expiresAt > Date.now()) return current.value;
      this.#access.delete(url);
      const credential = await this.#read(url);
      if (credential?.refreshToken == null) throw new Error('MCP authorization is required');
      const fetchFn = oauthFetch();
      const metadata = await this.#metadata(credential, fetchFn);
      let tokens: OAuthTokens;
      try {
        tokens = await refreshAuthorization(credential.issuer, {
          metadata, fetchFn,
          clientInformation: { client_id: credential.clientId },
          refreshToken: credential.refreshToken,
          resource: credential.resource,
        });
      } catch (error) {
        if (error instanceof OAuthError && error.code === OAuthErrorCode.InvalidGrant) {
          await this.#write(url, { ...credential, refreshToken: null });
        }
        throw error;
      }
      await this.#write(url, { ...credential, refreshToken: tokens.refresh_token ?? credential.refreshToken });
      this.#access.set(url, rememberAccess(tokens));
      return tokens.access_token;
    });
  }

  async #metadata(credential: Credential, fetchFn: FetchLike): Promise<AuthorizationServerMetadata> {
    const metadata = await discoverAuthorizationServerMetadata(endpoint(credential.issuer), { fetchFn });
    if (metadata === undefined) throw new Error('MCP authorization server did not publish metadata');
    return metadata;
  }

  #entry(url: string): OsCredentialEntry {
    return new OsCredentialEntry({
      ...this.options,
      account: `remote-mcp/${createHash('sha256').update(url).digest('hex')}`,
      label: 'remote MCP OAuth',
      subject: 'remote MCP authorization',
    });
  }

  async #read(url: string): Promise<Credential | undefined> {
    const raw = await this.#entry(url).read();
    if (raw === undefined) return;
    try {
      return credentialSchema.parse(JSON.parse(raw));
    } catch {
      // A SyntaxError message quotes its input, which here holds the refresh token.
      throw new Error('The stored MCP sign-in is damaged');
    }
  }

  async #write(url: string, credential: Credential): Promise<void> {
    this.#access.delete(url);
    await this.#entry(url).replace(JSON.stringify(credential));
  }

  #serialize<T>(url: string, operation: () => Promise<T>): Promise<T> {
    const pending = Promise.resolve(this.#operations.get(url)).catch(() => {}).then(operation);
    this.#operations.set(url, pending);
    return pending.finally(() => {
      if (this.#operations.get(url) === pending) this.#operations.delete(url);
    });
  }
}
