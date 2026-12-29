/**
 * Node-free shared constants, types, and Desktop Agent guidance for guided mobile remote-access
 * setup (#3093, ADR-0079 D1-D3). Imported by the Host, its actions, the bridge types, and desktop NSH TSX.
 */

export const MOBILE_REMOTE_PROVIDERS = ['tailscale', 'cloudflare'] as const;
export type MobileRemoteProvider = (typeof MOBILE_REMOTE_PROVIDERS)[number];

export const REMOTE_SETUP_STEPS = ['sign_in', 'route', 'reachability', 'pair'] as const;
export type RemoteOnboardingStepId = (typeof REMOTE_SETUP_STEPS)[number];

export type RemoteOnboardingStepStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'unavailable';

export const REMOTE_SETUP_OPERATIONS = ['enable', 'continue', 'probe', 'disable'] as const;
export type RemoteSetupOperation = (typeof REMOTE_SETUP_OPERATIONS)[number];

/** Confirmable action branch for Desktop Agent guided mobile remote-access setup (#3093). */
export const REMOTE_SETUP_ACTION = 'remote_setup' as const;

/** Exact HTTPS origins permitted for browser sign-in redirects during remote-access onboarding. */
export const REMOTE_SIGN_IN_ORIGINS: Readonly<Record<MobileRemoteProvider, readonly string[]>> = {
  tailscale: ['https://login.tailscale.com'],
  cloudflare: ['https://dash.cloudflare.com'],
};

/**
 * Host base-instruction guidance appended to every execution template so main routes remote-access
 * requests to a thread and worker threads guide the owner with confirmable cards without ever asking
 * for tokens, secrets, or manual CLI commands.
 */
export const REMOTE_SETUP_GUIDANCE = [
  'Mobile remote access: when the owner asks to connect their phone or set up remote access, open a thread with open_thread if on main.',
  `In the thread, guide the owner step-by-step using a confirmable_action card with action ${REMOTE_SETUP_ACTION} (operations: enable, continue, probe, disable).`,
  'Never ask the owner to paste tokens, API keys, tunnel credentials, or pairing secrets, and never expose manual CLI commands or local port numbers.',
  'Never claim pairing is complete until HTTPS reachability succeeds and the owner scans the pairing QR code in Settings.',
].join(' ');

export interface RemoteSetupDraft {
  readonly operation: RemoteSetupOperation;
  readonly provider?: MobileRemoteProvider;
  readonly hostname?: string;
}

export type RemoteOnboardingErrorCode =
  | 'remote_disabled'
  | 'provider_required'
  | 'provider_unavailable'
  | 'cloudflare_access_unavailable'
  | 'hostname_required'
  | 'hostname_invalid'
  | 'cli_missing'
  | 'sign_in_required'
  | 'sign_in_cancelled'
  | 'sign_in_failed'
  | 'forbidden_target_port'
  | 'route_failed'
  | 'access_policy_failed'
  | 'reachability_failed'
  | 'reachability_required'
  | 'pairing_failed'
  | 'setup_busy';

export interface MobileRemoteProviderAvailability {
  readonly available: boolean;
  readonly reasonCode: RemoteOnboardingErrorCode | null;
}

export interface RemoteOnboardingStepView {
  readonly id: RemoteOnboardingStepId;
  readonly status: RemoteOnboardingStepStatus;
}

export interface MobileRemoteSignInView {
  readonly provider: MobileRemoteProvider;
  readonly url: string | null;
  readonly startedAt: number;
}

export interface MobileRemoteActivePairingSummary {
  readonly pairingId: string;
  readonly hostUrl: string;
  readonly qrPayload: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface MobileRemotePhoneSummary {
  readonly phoneId: string;
  readonly label: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
  readonly connected: boolean;
}

/**
 * Desktop UI view for Settings › Connections › Phone access.
 * Carries zero provider tokens, zero tunnel credentials, and never reveals `activePairing`
 * unless HTTPS reachability has been verified for the current host URL and live remote port.
 */
export interface MobileRemoteSetupView {
  readonly enabled: boolean;
  readonly listening: boolean;
  readonly busy: boolean;
  readonly provider: MobileRemoteProvider | null;
  readonly providers: Readonly<Record<MobileRemoteProvider, MobileRemoteProviderAvailability>>;
  readonly hostname: string | null;
  readonly hostUrl: string | null;
  readonly steps: readonly RemoteOnboardingStepView[];
  readonly nextStep: RemoteOnboardingStepId | 'enable' | 'choose_provider' | 'done';
  /** True when the Host already holds completed step(s) and the user can resume with one "Continue setup" action. */
  readonly resumable: boolean;
  readonly reachabilityVerifiedAt: number | null;
  readonly signIn: MobileRemoteSignInView | null;
  readonly activePairing: MobileRemoteActivePairingSummary | null;
  readonly phones: readonly MobileRemotePhoneSummary[];
  readonly lastError: { readonly code: RemoteOnboardingErrorCode; readonly message: string } | null;
  readonly damaged?: string;
}

/**
 * Strictly non-secret projection returned to Desktop Agent tools and stored as the receipt of a confirmed card.
 * Never carries `qrPayload`, `pairingSecret`, local ports, sign-in URLs/tokens, or provider credentials.
 */
export interface MobileRemoteAgentStatus {
  readonly enabled: boolean;
  readonly listening: boolean;
  readonly provider: MobileRemoteProvider | null;
  readonly providers: Readonly<Record<MobileRemoteProvider, MobileRemoteProviderAvailability>>;
  readonly hostUrl: string | null;
  readonly steps: readonly RemoteOnboardingStepView[];
  readonly nextStep: RemoteOnboardingStepId | 'enable' | 'choose_provider' | 'done';
  readonly resumable: boolean;
  readonly reachable: boolean;
  readonly pairingActive: boolean;
  readonly pairedPhoneCount: number;
  readonly lastErrorCode: RemoteOnboardingErrorCode | null;
}
