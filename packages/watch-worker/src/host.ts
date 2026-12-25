/**
 * Host-side composable price-watch plugin entry (`@byok-sdk/watch-worker/host`).
 *
 * Provides pure watch rules, the isolated plugin SQLite store (`watch.sqlite`),
 * and the crash-safe hit-confirm-once controller over a narrow injected Host
 * turn-start port. Never imported by the Worker root entry `.`, `./contract`,
 * `./inbox`, or `./custody`, and never pulls in `@byok-sdk/bot-collaboration`.
 */
export {
  isWatchAction,
  newWatchId,
  validateWatchProposal,
  WATCH_RUN_DEADLINE_MS,
  WATCH_TOPOLOGY_UNSUPPORTED,
  watchBranches,
  watchContextPack,
  WatchError,
  watchHitId,
  watchPromptGuidance,
  watchRequest,
  watchTime,
  watchTurnKey,
  watchUsage,
  type Watch,
  type WatchCardPreview,
  type WatchCardWrite,
  type WatchCheck,
  type WatchCheckStatus,
  type WatchConfirmableSpec,
  type WatchConnection,
  type WatchContext,
  type WatchErrorCode,
  type WatchFacts,
  type WatchHit,
  type WatchHitDisposition,
  type WatchPendingWrite,
  type WatchPullPreview,
  type WatchPushPreview,
  type WatchSecretState,
  type WatchState,
} from './host/rules.js';
export {
  WATCH_STORE_SCHEMA_VERSION,
  WatchPluginStore,
  type PendingWatchTurnGroup,
  type RecordInboxPageInput,
  type RecordInboxPageResult,
  type WatchCursor,
} from './host/store.js';
export {
  createWatchHitController,
  type WatchHitController,
  type WatchHitControllerOptions,
  type WatchHostTurnPort,
} from './host/controller.js';
