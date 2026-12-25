/**
 * The watch views the bridge carries (ADR-058 D5; ADR-059 D9, D10). No field holds a credential: the inbox key stays in the Host.
 *
 * Pure bridge wire DTOs live in `src/bridge/domains/watch.ts` so the core Host and bridge compile without
 * `@byok-sdk/watch-worker`. When the watch plugin is compiled, this module asserts exact structural alignment with
 * `@byok-sdk/watch-worker/{contract,host}` and re-exports the bridge DTOs for plugin consumers.
 */
import type { WatchAction, WatchCheckError, WatchConfig, WatchHealth, WatchUpgradeImpact } from '@byok-sdk/watch-worker/contract';
import type { WatchCardPreview, WatchSecretState, WatchState } from '@byok-sdk/watch-worker/host';
import type {
  WatchUpgradeImpactView, WatchViewCheckError, WatchViewHealth, WatchViewSecretState, WatchViewState,
} from '../../bridge/domains/watch.ts';
import type { WatchCardAction, WatchCardConfig, WatchCardPreviewView } from '../conversation/card-types.ts';

export type {
  CloudflareAccountInfo, CloudflareAuthState, CloudflareLoginEvent, CloudflareLoginState,
  WatchConnectionView, WatchLoginParams, WatchPushEndpointView, WatchRowView,
  WatchUpgradeImpactItemView, WatchUpgradeImpactReasonView, WatchUpgradeImpactSeverityView, WatchUpgradeImpactView,
  WatchView, WatchViewCheckError, WatchViewHealth, WatchViewSecretState, WatchViewState,
} from '../../bridge/domains/watch.ts';

type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _alignment: readonly [
  AssertExact<WatchState, WatchViewState>,
  AssertExact<WatchSecretState, WatchViewSecretState>,
  AssertExact<WatchHealth, WatchViewHealth>,
  AssertExact<WatchCheckError, WatchViewCheckError>,
  AssertExact<WatchUpgradeImpact, WatchUpgradeImpactView>,
  AssertExact<WatchAction, WatchCardAction>,
  AssertExact<WatchConfig, WatchCardConfig>,
  AssertExact<WatchCardPreview, WatchCardPreviewView>,
] = [true, true, true, true, true, true, true, true];
void _alignment;
