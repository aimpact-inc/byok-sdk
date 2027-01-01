export interface BrainReadOptions {
  /** Cancels the read and terminates the native processes it owns. */
  readonly signal?: AbortSignal;
}

/** An account quota read. */
export interface BrainAccountUsageOptions extends BrainReadOptions {
  /**
   * Reads the sign-in kept in this configuration directory (ADR-066): the
   * adapter's `descriptor.accounts.configDirEnv` is set to it. Absent: the
   * brain's own default sign-in.
   */
  readonly configDir?: string;
}

export interface BrainListModelsOptions extends BrainReadOptions {
  /** Re-read the catalog even when this adapter has a cached result for the installation. */
  readonly refresh?: boolean;
}

/** A selector and optional native picker metadata. */
export interface BrainModelEntry {
  readonly id: string;
  readonly resolvedId?: string;
  readonly displayName?: string;
  readonly effortLevels?: readonly string[];
  /** Native picker labels and descriptions, in the same order as effortLevels. */
  readonly effortDetails?: readonly {
    readonly id: string;
    readonly displayName?: string;
    readonly description?: string;
  }[];
  readonly defaultEffort?: string;
  readonly effortUnavailableReason?: string;
  readonly serviceTiers?: readonly string[];
  /** Native picker labels and descriptions, in the same order as serviceTiers. */
  readonly serviceTierDetails?: readonly {
    readonly id: string;
    readonly displayName?: string;
    readonly description?: string;
  }[];
  readonly defaultServiceTier?: string;
  readonly disabled?: { readonly reason: string };
  readonly default?: true;
  readonly provider?: { readonly id: string; readonly displayName?: string };
}

export interface BrainUnsupportedVersion {
  readonly installedVersion?: string;
  readonly requiredVersion: string;
}

export type BrainModelCatalog =
  | { readonly kind: 'ok'; readonly models: readonly BrainModelEntry[] }
  | { readonly kind: 'unauthenticated'; readonly detail?: string }
  | { readonly kind: 'unsupported'; readonly reason: string; readonly code?: 'version_unsupported'; readonly installedVersion?: string; readonly requiredVersion?: string };

export interface BrainAccountUsageWindow {
  readonly label: string;
  /** Consumed fraction, between zero and one. */
  readonly usedRatio: number;
  /** Absolute UTC instant in ISO 8601 format. */
  readonly resetsAt?: string;
  readonly id?: string;
  readonly durationMs?: number;
  readonly scope?: { readonly kind: 'account' } | { readonly kind: 'model' | 'models'; readonly name: string };
}

export type BrainAccountUsageUnsupportedReason =
  | 'version_unsupported' | 'capability_unavailable' | 'unsupported_installation' | 'unsupported_auth_mode'
  | 'unsupported_auth_storage' | 'auth_configuration_unavailable' | 'endpoint_unavailable' | 'quota_unavailable';

/** Explicit local read of account quota. This result is private to the host. */
export type BrainAccountUsage =
  | { readonly kind: 'unavailable'; readonly reason: 'access_token_expired' }
  | { readonly kind: 'reauth_required'; readonly reason?: 'not_authenticated' | 'credentials_missing' | 'scope_missing' | 'credentials_rejected' }
  | { readonly kind: 'unsupported'; readonly reason?: BrainAccountUsageUnsupportedReason; readonly installedVersion?: string; readonly requiredVersion?: string }
  | {
      readonly kind: 'available';
      readonly plan?: string;
      readonly email?: string;
      readonly displayName?: string;
      readonly rateLimited: boolean;
      readonly windows: readonly BrainAccountUsageWindow[];
      readonly credits?: { readonly available: boolean; readonly unlimited?: boolean; readonly balance?: string };
      readonly limitResets?: {
        readonly available: number;
        readonly resets?: readonly {
          readonly id: string;
          readonly status: 'available' | 'redeeming' | 'redeemed' | 'unknown';
          readonly grantedAt?: string;
          readonly expiresAt?: string;
          readonly title?: string;
          readonly description?: string;
        }[];
      };
    };
