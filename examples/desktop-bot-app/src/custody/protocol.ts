/**
 * The custody child's one-shot protocol: the shell (byok-shell) writes one request
 * to its stdin and reads one receipt line from its stdout. Types only, no SDK
 * runtime code.
 */
import type {
  ModelProviderAdapter,
  ModelProviderKind,
  PiModelConfig,
  ProviderAuthMode,
  ProviderModelCapability,
  ProviderProfileRef,
} from '@byok-sdk/runtime';
import type { ImportSource, ImportSources } from '../keys/import-sources.ts';

/** App-local custody IPC configuration payload projected onto `@byok-sdk/device`'s `Providers`. */
export interface ProviderConfiguration {
  pi_model?: PiModelConfig;
  adapter: ModelProviderAdapter;
  auth_mode: ProviderAuthMode;
  base_url: string;
  capabilities: readonly ProviderModelCapability[];
  display_name: string;
  enabled?: boolean;
  model: string;
  profile_ref: ProviderProfileRef;
  provider_kind: ModelProviderKind;
}

/** Secret-free status receipt returned over the custody IPC boundary. */
export interface ProviderStatus {
  pi_model?: PiModelConfig;
  adapter: ModelProviderAdapter;
  auth_mode: ProviderAuthMode;
  base_url: string;
  capabilities: readonly ProviderModelCapability[];
  created_at: string;
  display_name: string;
  enabled: boolean;
  model: string;
  profile_ref: ProviderProfileRef;
  profile_revision: string;
  profile_hash: string;
  provider_kind: ModelProviderKind;
  secret_configured: boolean;
  configuration_pending: boolean;
  updated_at: string;
}

/**
 * A data-source API secret the owner enters (ADR-058 D5) through the keys custody flow, by its catalog name.
 * Defined here so the core custody protocol stays free of `src/watch/*` and `@byok-sdk/watch-worker`.
 */
export type WatchCredential = `source:${string}`;

/** The argv command under which the Host executable re-enters as the custody child. */
export const CUSTODY_COMMAND = 'byok-desktop-custody';

/** A change carries the secret once, to the custody child only. */
export type CustodyChange =
  | { readonly op: 'configure'; readonly configuration: ProviderConfiguration; readonly secret?: string }
  | { readonly op: 'replace_secret'; readonly profileRef: string; readonly secret: string }
  /** Writes a profile with a key custody reads from the owner's cc-switch provider (ADR-0071): no key crosses the bridge. */
  | { readonly op: 'import'; readonly configuration: ProviderConfiguration; readonly source: ImportSource }
  /** Removes a provider profile and its key from the OS store together (#2840). It carries no secret. */
  | { readonly op: 'remove'; readonly profileRef: string }
  /** A reviewed local MCP program. The secret never enters the Host bridge. */
  | { readonly op: 'tool_credential'; readonly revision: string; readonly secret: string }
  /** An access token for an MCP server the person added by address (#3265). The Host sends it as `Bearer` to that server only. */
  | { readonly op: 'tool_token'; readonly revision: string; readonly secret: string }
  /** A data-source API secret for watches (ADR-058 D5): stored in the OS store and read only by the Cloudflare custody role. */
  | { readonly op: 'watch_credential'; readonly credential: WatchCredential; readonly secret: string };

export interface ToolCredentialStored { readonly revision: string; readonly stored: true }

/** The receipt of a stored watch credential: which one, never its value. */
export interface WatchCredentialStored { readonly credential: WatchCredential; readonly stored: true }

/** The receipt of a removed provider profile: which one, and whether the store held it. */
export interface ProviderRemoved { readonly profileRef: string; readonly removed: boolean }

/** A change that writes a provider profile or its key, and answers with the profile's status. */
export type ProviderWrite = Extract<CustodyChange, { readonly op: 'configure' | 'replace_secret' | 'import' }>;

/** The status a change answers with: a watch credential's receipt, a removal's receipt, or the provider profile's status. */
export type CustodyStatusOf<C extends CustodyChange> = C extends { readonly op: 'watch_credential' } ? WatchCredentialStored
  : C extends { readonly op: 'tool_credential' | 'tool_token' } ? ToolCredentialStored
  : C extends { readonly op: 'remove' } ? ProviderRemoved : ProviderStatus;

/**
 * `list` and `sources` carry nothing but their op: no secret goes in, and what comes out holds none. `sources` reads
 * the setups an owner has elsewhere (ADR-0071); custody reads them because cc-switch keeps keys beside the rest.
 */
export type CustodyRequest = CustodyChange | { readonly op: 'list' } | { readonly op: 'sources' };

/** A change's committed profile status, or a list's statuses: secret-free, as the registry reports them. */
export type CustodyResult =
  | { readonly status: ProviderStatus | WatchCredentialStored | ToolCredentialStored | ProviderRemoved }
  | { readonly statuses: readonly ProviderStatus[] }
  | { readonly sources: ImportSources };

/** What crosses back to the shell: the result, or the refusal. */
export type CustodyReceipt =
  | ({ readonly ok: true } & CustodyResult)
  | { readonly ok: false; readonly code: string; readonly message: string };

/** A receipt that committed or answered. */
export type CustodyAnswer = Extract<CustodyReceipt, { ok: true }>;

export class CustodyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CustodyError';
    this.code = code;
  }
}
