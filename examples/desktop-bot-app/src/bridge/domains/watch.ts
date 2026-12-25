/**
 * The watch bridge domain (ADR-059 D9, D10, D14; ADR-058 D5): Settings › Connectors › Cloudflare. The owner signs in
 * with `cf auth login --no-browser` (device-code) or `cf auth login`, checks status via `cf auth whoami`, connects a
 * watch Worker, writes and deletes data-source secrets, rotates the inbox key, updates the Worker's template,
 * disconnects, signs out, and pauses, resumes or removes a watch. Data-source secrets are entered through
 * `keys.submit` (`watch_credential`), never here; Cloudflare account credentials stay inside `cf`.
 */
import type { BridgeDomain } from '../domain.ts';

/** Pure bridge wire view types for Settings › Connectors › Cloudflare (zero `@byok-sdk/watch-worker` or `host/watch/*` imports). */
export type WatchViewState = 'active' | 'paused' | 'removed';
export type WatchViewSecretState = 'in_worker' | 'in_custody' | 'missing';
export type WatchViewHealth = 'ok' | 'source_error' | 'inbox_full' | 'calendar_expired';
export type WatchViewCheckError =
  | 'source_http_error' | 'source_timeout' | 'source_too_large' | 'source_not_json'
  | 'source_not_number' | 'secret_missing' | 'source_failed';

export type WatchUpgradeImpactReasonView =
  | 'source_removed' | 'params_incompatible' | 'cadence_incompatible' | 'window_incompatible'
  | 'config_invalid' | 'secret_missing' | 'secret_not_in_worker' | 'calendar_expired' | 'calendar_recovered';
export type WatchUpgradeImpactSeverityView = 'breaking' | 'action_required' | 'recovered';

export interface WatchUpgradeImpactItemView {
  readonly watchId: string;
  readonly title: string;
  readonly sourceId: string;
  readonly state: 'active' | 'paused';
  readonly severity: WatchUpgradeImpactSeverityView;
  readonly reasons: readonly WatchUpgradeImpactReasonView[];
  readonly configMessage?: string;
  readonly missingSecrets: readonly string[];
  readonly pendingSecrets: readonly string[];
}

export interface WatchUpgradeImpactView {
  readonly totalWatches: number;
  readonly affectedCount: number;
  readonly breakingCount: number;
  readonly actionRequiredCount: number;
  readonly recoveredCount: number;
  readonly items: readonly WatchUpgradeImpactItemView[];
}

/** Non-secret Cloudflare account entry reported by `cf auth whoami` for Settings › Connectors › Cloudflare. */
export interface CloudflareAccountInfo {
  readonly id: string;
  readonly name?: string;
}

/** Current `cf` CLI sign-in state read from `cf auth whoami` (ADR-058 D5). Never stored in ledger or sent to models. */
export type CloudflareAuthState =
  | { readonly status: 'unknown' }
  | { readonly status: 'cli_missing'; readonly message: string }
  | { readonly status: 'signed_out'; readonly checkedAt: number }
  | {
    readonly status: 'signed_in';
    readonly accounts: readonly CloudflareAccountInfo[];
    readonly email?: string;
    readonly checkedAt: number;
  };

/** Active `cf auth login` flow shown in Settings › Connectors › Cloudflare (ADR-058 D5). */
export type CloudflareLoginState =
  | { readonly status: 'idle' }
  | { readonly status: 'starting'; readonly mode: 'device-code' | 'browser'; readonly startedAt: number }
  | {
    readonly status: 'challenge';
    readonly mode: 'device-code';
    readonly verificationUrl: string;
    readonly userCode: string;
    readonly startedAt: number;
  };

/** Host-to-UI bridge event emitted during `cf auth login` (ADR-058 D5). */
export type CloudflareLoginEvent =
  | { readonly state: 'starting'; readonly mode: 'device-code' | 'browser' }
  | { readonly state: 'challenge'; readonly mode: 'device-code'; readonly verificationUrl: string; readonly userCode: string }
  | { readonly state: 'succeeded'; readonly accounts: readonly CloudflareAccountInfo[]; readonly email?: string }
  | { readonly state: 'cancelled' }
  | { readonly state: 'failed'; readonly code: string; readonly message: string };

export interface WatchLoginParams {
  /** Default `'device-code'` (`cf auth login --no-browser`). `'browser'` runs `cf auth login` as a local convenience. */
  readonly mode?: 'device-code' | 'browser';
}

export type WatchConnectionView =
  | { readonly state: 'none' }
  /**
   * A connect began and may have created the Worker `scriptName` (the Host stopped during it, or it failed after the
   * upload): only a disconnect clears it, once the owner has deleted that Worker in the dashboard.
   */
  | { readonly state: 'interrupted'; readonly accountId: string; readonly scriptName: string }
  | {
    readonly state: 'connected' | 'upgrade_needed';
    readonly accountId: string;
    readonly url: string;
    readonly scriptName: string;
    readonly generation: number;
  };

export interface WatchRowView {
  readonly id: string;
  readonly botId: string;
  readonly threadId: string;
  readonly title: string;
  readonly version: number;
  readonly state: WatchViewState;
  /** From the last `/v1/status`; null before one was read. */
  readonly health: WatchViewHealth | null;
  readonly lastCheckedAt: number | null;
  readonly nextCheckAt: number | null;
  readonly lastValue: number | null;
  readonly lastAsOf: number | null;
  readonly lastError: WatchViewCheckError | null;
  readonly pendingHits: number;
  /** Hit Turns in the watch's thread. */
  readonly hitTurns: number;
  /** The ledger holds it but the Worker's current generation does not yet: it gets no check until it is written back (D5). */
  readonly restoring: boolean;
  readonly unit: string;
}

export interface WatchPushEndpointView {
  readonly sourceId: string;
  readonly label: string;
  readonly vendor: string;
  readonly url: string;
}

export interface WatchView {
  readonly connection: WatchConnectionView;
  /** Native `cf` CLI login state from `cf auth whoami` (ADR-058 D5). */
  readonly auth: CloudflareAuthState;
  /** Active device-code or browser login flow, if one is in progress. */
  readonly login: CloudflareLoginState;
  readonly secrets: readonly { readonly name: string; readonly state: WatchViewSecretState; readonly optional?: boolean }[];
  /** Public Worker inbound URLs for `signed_vendor_push` sources while connected (ADR-063 D2.3). */
  readonly pushEndpoints: readonly WatchPushEndpointView[];
  readonly watches: readonly WatchRowView[];
  /** D10, ADR-063 D4.3: deterministic pull estimate + unpredictable push watch count; `today` is the Worker's own count. */
  readonly usage: {
    readonly projected: {
      readonly checksPerDay: number; readonly rowWritesPerDay: number; readonly requestsPerDay: number;
      readonly pushWatchCount: number;
      readonly rowWritesShare: number; readonly requestsShare: number; readonly warn: boolean;
    };
    readonly today: { readonly day: string; readonly checks: number; readonly rowWrites: number; readonly alarms: number } | null;
    readonly freeTier: { readonly requestsPerDay: number; readonly rowWritesPerDay: number; readonly workerRequestsPerDay: number };
  };
  readonly statusReadAt: number | null;
  readonly lastError: { readonly code: string; readonly message: string; readonly at: number } | null;
  /** Standing-watch impact against this build's catalog while `connection.state === 'upgrade_needed'`; null otherwise. */
  readonly upgradeImpact: WatchUpgradeImpactView | null;
  /** Dashboard link where the owner deletes the Worker after disconnect (ADR-058 D5). */
  readonly links: { readonly workers: string };
}

/**
 * Where the renderer may open a `cf auth login` verification link or the Workers dashboard link (`links.ts` checks the
 * exact origin): Cloudflare's own sign-in and dashboard pages.
 */
export const CLOUDFLARE_LINK_ORIGINS: readonly string[] = Object.freeze([
  'https://dash.cloudflare.com',
  'https://cloudflare.com',
  'https://www.cloudflare.com',
]);

export interface WatchMethods {
  /** The connection, `cf auth whoami` state, login challenge, watches and usage; null when this build ships no watch template. */
  'watch.view': { params: undefined; result: WatchView | null };
  /** Reads `cf auth whoami` and the Worker's `/v1/status` again. */
  'watch.refresh': { params: undefined; result: WatchView };
  /** Starts `cf auth login --no-browser` (default device-code) or `cf auth login` and emits `watch.auth` events. */
  'watch.login': { params: WatchLoginParams | undefined; result: WatchView };
  /** Cancels an in-progress `cf auth login`. */
  'watch.cancelLogin': { params: undefined; result: WatchView };
  /** Signs out of Cloudflare via `cf auth logout` and refreshes `cf auth whoami`. */
  'watch.logout': { params: undefined; result: WatchView };
  /** `cloudflare_connect`: deploys the watch Worker through `cf` using `cf`'s native sign-in. */
  'watch.connect': { params: { accountId: string }; result: WatchView };
  'watch.putSecret': { params: { name: string }; result: WatchView };
  'watch.deleteSecret': { params: { name: string }; result: WatchView };
  'watch.rotateInboxKey': { params: undefined; result: WatchView };
  /** `cloudflare_upgrade_template` (ADR-059 D5): seal, drain, deploy this app's template as the next generation via `cf`, rewrite the watches. */
  'watch.upgradeTemplate': { params: undefined; result: WatchView };
  /** Writes back the watches a template switch has not restored yet; never switches again. */
  'watch.restoreWatches': { params: undefined; result: WatchView };
  'watch.disconnect': { params: undefined; result: WatchView };
  /** The owner's press is the confirmation (ADR-059 D9). */
  'watch.setState': { params: { watchId: string; state: 'active' | 'paused' | 'removed' }; result: WatchView };
}

export const WATCH_DOMAIN = {
  renderer: [
    'watch.view', 'watch.refresh', 'watch.login', 'watch.cancelLogin', 'watch.logout', 'watch.connect',
    'watch.putSecret', 'watch.deleteSecret', 'watch.rotateInboxKey', 'watch.upgradeTemplate', 'watch.restoreWatches',
    'watch.disconnect', 'watch.setState',
  ],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<WatchMethods>;
