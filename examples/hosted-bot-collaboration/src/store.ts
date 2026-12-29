import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { DeviceTerminal } from '@byok-sdk/host';
import {
  type PostgresExtensionRowMetrics,
  PostgresExtensionRowStore,
  PostgresRunStore,
} from '@byok-sdk/store/postgres';
import type { TenantReadiness } from '@byok-sdk/store';
import type { BotExecutionTemplate, ProviderConfiguration } from '@byok-sdk/bot-collaboration';
import {
  type ApplicationRowEntry,
  type Conclusion,
  type ExecutionTemplate,
  type FrozenInput,
  type HostJobHandler,
  type HostJobRoutineDefinition,
  type HostJobRun,
  type IntentInput,
  type Json,
  type Routine,
  type RoutineCommands,
  concludeOccurrence,
  occurrenceIntentKey,
  occurrenceRun,
} from '@byok-sdk/host';
import { canonical, hash } from '@byok-sdk/kernel';
import {
  BOT_DREAM,
  type BotProviderRuntimeAccess,
  type BotRoutineInput,
  BotRowStore,
  type BotRowStoreOptions,
  type CardStart,
  type ChannelPort,
  type CollaborationState,
  type Delivery,
  type DreamSync,
  type DreamingOptions,
  type HomeReadback,
  type InboundClass,
  type InboundMessage,
  type IntentOutcomeError,
  type PushRoute,
  type ReplyRoute,
  type RetentionInput,
  type RetentionLimits,
  type RetentionResult,
  type SealedRoutineAction,
  type SwitchExport,
  SwitchExportError,
  type SwitchExportMark,
  SwitchExportedError,
  SwitchImportedError,
  type SwitchReceipt,
  type ThreadProviderSelection,
  acceptDeliveryEcho,
  admitUserInput,
  applyHomeTerminal,
  applyManagement,
  applyModels,
  assignThreadProviders,
  availableProviders,
  botOutcomePorts,
  botRoutines,
  boundThreadProvider,
  checkDreamInstruction,
  classifyInbound,
  cleanReplyTokens,
  deliveryRoute,
  dreamHolds,
  dreamPolicy,
  echoCandidates,
  enablePush,
  endable,
  exportMarkOf,
  failHomeFlush,
  homeEnqueued,
  homeHead,
  inboundKey,
  owned,
  planHomeRetry,
  queueNeedsYouNotice,
  readbackDelivery,
  reconcileDreamRoutines,
  recordDream,
  recoverDelivery,
  refuseRoute,
  rememberInbound,
  resealDefinition,
  resendUnknown,
  resolveTurnExecution,
  revokePush,
  routineTurn,
  runtimeIdOf,
  sealSwitchExport,
  sealedDefinition,
  sealedTemplate,
  selectThreadProviders,
  settleDelivery,
  startDelivery,
  stateOf,
  supersedeWaitingRoutine,
  supersededDeliveryIds,
  syncHead,
  syncTail,
  threadHead,
  unknownDelivery,
  updateBot,
  updateDefinition,
  verified,
  verifySwitchExport,
  writeSnapshotBot,
} from '@byok-sdk/bot-collaboration';
import {
  type Card,
  type CheckedOffer,
  type Command,
  type CommandPorts,
  type CommitRequest,
  type CommitResult,
  NO_ACCOUNT_TARGET,
  type OutboxIntent,
  type Turn,
  type TurnCancelResult,
  confirmableActionDigest,
  confirmableSpecOf,
  forwardTurnId,
  outcomeOffer,
  revisionOf,
  turnForIntent,
  turnReactionRefs,
  turnRole,
} from '@byok-sdk/bot-collaboration/host-kit';
import {
  ACTIVE_THREADS_MAX,
  type CardSettle,
  type CardSettleResult,
  type CoalescePolicy,
  type InputFields,
  type IntentCancelResult,
  LATER_MS,
  REACT_TARGETS_MAX,
  type RootBudgetPolicy,
  type SyncOptions,
  type SyncStep,
  THREAD_BACKGROUND_TURNS,
  type ThreadCleanupIntent,
  type ThreadStatus,
  addRoutineThread,
  autoCloseIdleThreads,
  cardCallDue,
  cardRunning,
  coalescePolicy,
  collaborationDue,
  commandBots,
  consumeRootReports,
  defaultActionDigest,
  endCardRun,
  expireUnknownCards,
  flushThreadReports,
  flushThreadUntoldReports,
  hostIntentCancelAnswer,
  inactive,
  isMainThread,
  isValidActionDigest,
  isValidStandingRuleTarget,
  mainThreadId,
  ownerThreadId,
  reactionMessageKey,
  readyThreadCleanups,
  recordCardLaterOutcome,
  recordCardResultTurn,
  recordUntoldTurn,
  requireMain,
  rootBudgetPolicy,
  routineThreadId,
  settleCardCall,
  settleCardRun,
  settleThreadCleanups,
  standingRuleKey,
  startCardRun,
  stateThreadFacts,
  syncTurn,
  terminalSummaryText,
  threadStatus,
  turnCancelAnswer,
  validateCardClaim,
} from '@byok-sdk/bot-collaboration/rules';
/** A K8 `update_routine` action. */
type UpdateRoutineAction = Parameters<typeof updateDefinition>[2];
import { activeBinding, beginSwitch, refusesHomeWrites, requireBound, switchRefusal, bindDevice, deviceRefusals, endSwitch, openSwitch, revokeDevice, DeviceSwitchRefusedError, type DeviceBinding } from './binding';
import { acknowledgedTurnIds, decideCompaction, type IntentCompaction, type IntentCompactionInput } from './compaction';
import { DDL, STORE_VERSION } from './ddl';
import { cancelIntent, commandIntentFacts, freezeIntent, frozenIntent, intentConclusions, liveIntentKey, submittedIntents, syncFacts, turnIntents, writeSyncStep } from './intents';
import { syncDreamSlice } from './dreams';
import { HostedStoreVersionError, inSchema, lockScope, refuseOldWouldDo, SCHEMA } from './transaction';
import { decideMessage, messageCommandId, type AgentMessageInput, type HostedIntentMessageHandler, type MessageDecision } from './messages';
import { decideFinish, type HostedIntentHandler, type TaskEvidence } from './reconcile';
import { archivedRow, commitInStore, commitStored, decideRetention } from './retention';
import { dueRoutine, hostedRoutineCommands, hostJobCommands, hostJobRowKey, loadSlice, planSlice, recordDue, switchDueVersions,
  writeSlice } from './routines';
import {
  appendAuditEntry,
  commitHostedK8Slice,
  createSchemaScopedPool,
  deleteThreadCleanupRow,
  encodeCollaborationRows,
  idOf,
  listReadyThreadCleanupsFromRows,
  loadCollaborationRows,
  loadHostedSliceByPlace,
  loadHostedSliceByPlaceGroups,
  loadHostedSliceKeys,
  loadHostedWholeSmallArea,
  normalizeHostedSliceChronology,
  openHostedK8Slice,
  storedKey,
  writeCollaborationRowDiff,
  type HostedK8Slice,
  type HostedSliceDiff,
} from './layout';
import { hostedSwitchContent, importMarkOf, writeSwitchRows, type SwitchImportMark } from './switch';

export type Publish = (id: string, value: Json) => void;
/** `now` is the clock of the writer. A transaction that settles a delivery must give it, for the outbox index. */
export type Decision<T> = { value: T; outbox: OutboxIntent[]; now?: number };
type CommitExtra = (state: CollaborationState, ports: StorePorts) => { remember?: CommandPorts['remember']; outcome?: CommandPorts['outcome'] };
type Decide<T> = (state: CollaborationState, publish: Publish, client: PoolClient) => Decision<T> | Promise<Decision<T>>;
type TurnHistory = NonNullable<SyncOptions<never>['history']>;
/**
 * The sync options of a scope. In history mode, `history` holds the rows of each Turn that may freeze, by Turn id.
 * The store reads the routines and their sealed templates itself (#793 D2f, #953). The store derives models and
 * coordinator choices from the scope's Host config and device facts.
 */
export type HostedSyncOptions = Omit<SyncOptions<never>, 'history' | 'routines' | 'models' | 'sealedTemplate' | 'providers' | 'providerSummaries' | 'threadOverviewMeta'>
  & { history?: ReadonlyMap<string, TurnHistory>;
    /** External dream history by occurrence key, from K8 dreamReads. Absent entry waits; null records a failed read. */
    dreamHistory?: DreamSync['history'] };
/** `dueAt`: the scope's due time after the sync, the value that it wrote to `scope.due_at` (#793 S4). */
export interface SyncResult { dueAt: number | null }
/** Per-Bot reader session pin set derived from open threads and waiting cleanups (ADR-057 D4, D7). */
export interface ReaderSessionPin {
  readonly botId: string;
  readonly deviceId: string;
  readonly agentRef: FrozenInput['payload']['agentRef'];
  readonly sessionRefs: string[];
}
/**
 * The Host config of one scope (#793 S9). A model template carries the
 * device that a new Bot runs on, so each scope has its own: the user's own devices.
 */
export interface HostConfig {
  models: Record<string, BotExecutionTemplate>;
  providers?: ProviderConfiguration;
  /** Optional outcome offer for contract digest and target binding when staging cards (Settled #8/#12). */
  offer?: CheckedOffer;
  /** Absent means daily dreaming is off (ADR-0049 D2); pass `{}` or options to enable it for this scope. */
  dreaming?: DreamingOptions | false;
}

/** Project the live device inventory for K8 provider selection (ADR-064 D4). */
export function runtimeFromPresence(devices: TenantReadiness['devices']): BotProviderRuntimeAccess {
  const presence = new Map(devices.map(device => [device.deviceId, device.presence]));
  return {
    turnAdmitted(template) {
      const runtimeId = runtimeIdOf(template), hint = presence.get(template.deviceId);
      return hint?.harnesses?.some(harness => harness.id === runtimeId) === true
        && !hint.runtimeUnavailable?.some(runtime => runtime.id === runtimeId);
    },
    describe(deviceId, runtimeId) {
      const harness = presence.get(deviceId)?.harnesses?.find(entry => entry.id === runtimeId);
      if (harness === undefined) return undefined;
      const { readerResourceFolders, capabilities: { resume, durableLane } } = harness;
      return { readerResourceFolders, capabilities: { resume, durableLane } };
    },
  };
}
/**
 * The command ports that the store builds on the state of the open transaction,
 * from the scope's Host config. `manage` is the outcome team management of one task. No caller supplies a port (#793 S9).
 */
export type StorePorts = Omit<CommandPorts, 'intents' | 'deliver' | 'outcome' | 'occurrence' | 'remember' | 'admitInput' | 'routines' | 'submitted' | 'routineOpen'>
  & { manage(taskId: string): NonNullable<CommandPorts['outcome']>['manage'];
    resolveProvider?: NonNullable<CommandPorts['outcome']>['resolveProvider'];
    resolveCardContract?: NonNullable<CommandPorts['outcome']>['resolveCardContract'];
    rootBudget?: RootBudgetPolicy };
const O1_HOSTED_COMMAND_KINDS = new Set<Command['kind']>([
  'mark_thread_viewed',
  'rename_thread',
  'reopen_thread',
  'allow_rule',
  'revoke_rule',
  'set_autonomy',
  'clear_context',
  'decide',
  'answer',
  'cancel_card',
  'input',
  'receive',
  'open_thread',
  'enable_push_route',
  'revoke_push_route',
  'resend_delivery',
]);

/**
 * Production SQL for due unknown-card discovery via canonical `waking_rows (area, wake, tenant_id, key)` (`GK4B4-010`).
 * Parameters: `[$1 = STORE_VERSION, $2 = limit, $3 = String(Math.max(0, Math.floor(now)))]`.
 */
export const UNKNOWN_CARDS_DUE_SQL = `SELECT s.scope, r.body
             FROM extension_rows r
             JOIN scope s
               ON s.scope = r.tenant_id
             WHERE r.area = 'k8.card'
               AND r.wake IS NOT NULL
               AND r.wake <= $3
               AND s.state_version = $1
               AND s.switch_export IS NULL
               AND s.switch_import IS NULL
             ORDER BY r.wake, r.tenant_id, r.key
             LIMIT $2`;

type SliceLoader = (client: PoolClient, scopeKey: string, slice: HostedK8Slice) => Promise<void>;

async function loadOpenBatchesForHostedThread(client: PoolClient, scopeKey: string, slice: HostedK8Slice, threadId: string): Promise<void> {
  const batchIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.batch', 'open_by_thread', threadId);
  if (batchIds.length === 0) return;
  const extraKeys: { area: string; key: string }[] = [];
  for (const bid of batchIds) {
    extraKeys.push({ area: 'k8.turn', key: bid }, { area: 'k8.budget', key: bid });
    for (const iid of slice.state.inputBatches?.[bid]?.inputIds ?? []) {
      extraKeys.push({ area: 'k8.input', key: iid });
    }
  }
  await loadHostedSliceKeys(client, scopeKey, slice, extraKeys);
  // Boundary-sealing an open batch inserts a `user` Turn via `addBatchTurns` -> `insertTurn`,
  // which checks `queuedCount + openAskCountForThread >= 64`.
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open_by_thread', threadId);
  await loadHostedOpenAsks(client, scopeKey, slice);
}

async function loadHostedOpenAsks(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
): Promise<void> {
  const openCardIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.card', 'open', '');
  const openQuestionIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.question', 'open', '');
  const openPendingCardIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.pending_card', 'open', '');
  const originKeys: { area: string; key: string }[] = [];
  for (const cid of openCardIds) {
    const c = slice.state.cards[cid];
    if (c) originKeys.push({ area: 'k8.turn', key: c.turnId });
  }
  for (const qid of openQuestionIds) {
    const q = slice.state.questions[qid];
    if (q) originKeys.push({ area: 'k8.turn', key: q.turnId });
  }
  for (const pid of openPendingCardIds) {
    const p = slice.state.pendingCards?.[pid];
    if (p) originKeys.push({ area: 'k8.turn', key: p.turnId });
  }
  await loadHostedSliceKeys(client, scopeKey, slice, originKeys);
}

async function loadHostedThreadStatusSlice(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  threadId: string,
  viewedTurnId?: string,
): Promise<void> {
  await loadHostedSliceKeys(client, scopeKey, slice, [
    { area: 'k8.thread', key: threadId },
    { area: 'k8.thread_view', key: threadId },
    ...(viewedTurnId ? [{ area: 'k8.turn', key: viewedTurnId }] : []),
  ]);
  const thread = slice.state.threads[threadId];
  if (!thread) return;
  await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.bot', key: thread.botId }]);
  if (thread.last?.turnId) {
    await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.turn', key: thread.last.turnId }]);
  } else if (thread.lastTurnOrdinal > 0) {
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'by_thread_desc', threadId, 1);
  }
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open_by_thread', threadId);
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.batch', 'open_by_thread', threadId);
  await loadHostedOpenAsks(client, scopeKey, slice);
}

async function loadHostedCardSlice(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  cardId: string,
  options?: { readonly loadRule?: boolean; readonly loadBot?: boolean; readonly offer?: CheckedOffer; readonly ruleOwner?: string },
): Promise<void> {
  await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.card', key: cardId }]);
  const card = slice.state.cards[cardId];
  if (!card) return;
  await loadHostedSliceKeys(client, scopeKey, slice, [
    { area: 'k8.turn', key: card.turnId },
    { area: 'k8.turn', key: hash(['action_result', card.id]) },
  ]);
  const origin = slice.state.turns[card.turnId];
  if (!origin) return;
  const ruleKeys: { area: string; key: string }[] = [];
  if (options?.loadRule && card.confirmedBy === 'rule') {
    const spec = options.offer ? confirmableSpecOf(options.offer, card.action.action) : undefined;
    const rawDigest = card.actionDigest ?? (spec ? confirmableActionDigest(spec) : defaultActionDigest(card.action.action));
    const rawTarget = card.target === undefined ? (spec?.target ?? NO_ACCOUNT_TARGET) : card.target;
    if (isValidActionDigest(rawDigest) && isValidStandingRuleTarget(rawTarget)) {
      const owner = options.ruleOwner ?? 'owner';
      ruleKeys.push(
        { area: 'k8.rule', key: standingRuleKey(owner, { scope: 'bot', botId: origin.botId }, card.action.action, rawDigest, rawTarget) },
        { area: 'k8.rule', key: standingRuleKey(owner, { scope: 'all' }, card.action.action, rawDigest, rawTarget) },
      );
    }
    if (typeof card.confirmedRuleId === 'string' && card.confirmedRuleId.length > 0) {
      ruleKeys.push({ area: 'k8.rule', key: card.confirmedRuleId });
    }
  }
  await loadHostedSliceKeys(client, scopeKey, slice, [
    ...(options?.loadBot === false ? [] : [{ area: 'k8.bot', key: origin.botId }]),
    { area: 'k8.thread', key: origin.threadId },
    { area: 'k8.budget', key: origin.root },
    ...ruleKeys,
  ]);
  await loadOpenBatchesForHostedThread(client, scopeKey, slice, origin.threadId);
}

/**
 * Bounded O(active) Postgres channel loader (`GK4B3-009`, `GK4B5-001`, `GK4B6-001`):
 * NEVER scans `k8.inbound` `'all'`, revoked `k8.push_route` rows, or the mixed `'open'` delivery index.
 * Loads active push routes, staged deliveries via `'staged_all'`, unresolved inbound dispositions, `has_reply`,
 * root-indexed inbounds, and staged-route targets FIRST, then loads complete per-inbound reserving deliveries via
 * `'by_inbound'` for EVERY token-bearing inbound present in the final slice, plus authoritative `k8.turn`/`k8.batch`
 * rows for every loaded inbound so `syncTail` dispositions never false-fail!
 */
async function loadHostedChannelActiveSlice(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  options: {
    readonly loadPushRoutes?: boolean;
    readonly loadStagedDeliveries?: boolean;
    readonly loadOpenDispositions?: boolean;
    readonly loadHasReply?: boolean;
    readonly roots?: readonly string[];
  },
): Promise<void> {
  if (options.loadPushRoutes) {
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.push_route', 'active', '');
  }
  const extraKeys: { area: string; key: string }[] = [];
  if (options.loadStagedDeliveries) {
    const stagedIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.delivery', 'staged_all', '');
    for (const did of stagedIds) {
      const row = slice.state.channel?.deliveries[did];
      if (!row) continue;
      extraKeys.push({ area: 'k8.turn', key: row.turnId });
      if (row.route.kind === 'reply') {
        extraKeys.push({ area: 'k8.inbound', key: row.route.inboundId });
      } else {
        extraKeys.push({ area: 'k8.push_route', key: row.route.pushRouteId });
      }
    }
  }
  if (options.loadOpenDispositions) {
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.inbound', 'open_disposition', '');
  }
  if (options.loadHasReply) {
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.inbound', 'has_reply', '');
  }
  if (options.roots && options.roots.length > 0) {
    for (const root of new Set(options.roots)) {
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.inbound', 'by_root_desc', root, 4);
    }
  }
  if (extraKeys.length > 0) await loadHostedSliceKeys(client, scopeKey, slice, extraKeys);
  if (options.loadHasReply) {
    const tokenInboundIds: string[] = [];
    for (const inbound of Object.values(slice.state.channel?.inbounds ?? {})) {
      if (inbound.reply?.token) tokenInboundIds.push(inbound.id);
    }
    if (tokenInboundIds.length > 0) {
      await loadHostedSliceByPlaceGroups(client, scopeKey, slice, 'k8.delivery', 'by_inbound', tokenInboundIds);
    }
  }
  const rootKeys: { area: string; key: string }[] = [];
  for (const inbound of Object.values(slice.state.channel?.inbounds ?? {})) {
    if (inbound.root !== undefined) {
      rootKeys.push(
        { area: 'k8.turn', key: inbound.root },
        { area: 'k8.batch', key: inbound.root },
      );
    }
  }
  if (rootKeys.length > 0) await loadHostedSliceKeys(client, scopeKey, slice, rootKeys);
}

/**
 * O(open + contextWindow) bounded Postgres slice loader for `HostedCollaborationStore.sync` (`GK4B2-016`).
 * Loads only open/untold threads, active asks/batches/reports/home ops, and bounded ContextPack history windows.
 */
async function loadHostedSyncSlice(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  turnLimit: number,
  channel: boolean,
  injectedHistory?: ReadonlyMap<string, TurnHistory>,
): Promise<void> {
  await loadHostedWholeSmallArea(client, scopeKey, slice, 'k8.bot');
  await loadHostedWholeSmallArea(client, scopeKey, slice, 'k8.note');
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.host_intent', 'open', '');
  for (const hostKey of Object.keys(slice.state.hostIntents ?? {})) {
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.reply', 'by_turn', hostKey);
  }
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.thread_cleanup', 'open', '');
  const openPendingCardIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.pending_card', 'open', '');
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.home_op', 'pending_all', '');
  for (const bot of Object.values(slice.state.team.bots)) {
    if (bot.readyRevision !== bot.revision) {
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.home_op', 'failed_rev', `${bot.id}:${bot.revision}`);
    }
  }
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.rejected', 'open', '');
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.rule', 'active', 'owner');

  const openThreadIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.thread', 'open', '');
  const untoldThreadIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.thread', 'untold', '');
  const loadedThreadIds = [...new Set([...openThreadIds, ...untoldThreadIds])];
  const openTurnIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open', '');
  const openOccurrences = await client.query<{ key: string }>(
    'SELECT key FROM occurrence WHERE scope = $1 AND conclusion IS NULL',
    [scopeKey],
  );
  if (openOccurrences.rows.length > 0) {
    await loadHostedSliceKeys(
      client,
      scopeKey,
      slice,
      openOccurrences.rows.map(r => ({ area: 'k8.turn', key: occurrenceIntentKey(idOf(r.key)) })),
    );
  }
  const openBatchIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.batch', 'open', '');
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.batch', 'unprojected', '');
  const openCardIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.card', 'open', '');
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.card', 'unknown', '');
  const openQuestionIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.question', 'open', '');
  const openReportIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.report', 'open', '');
  if (channel) {
    const openRoots = openTurnIds.flatMap(id => {
      const t = slice.state.turns[id];
      return t ? [t.root] : [];
    });
    await loadHostedChannelActiveSlice(client, scopeKey, slice, {
      loadPushRoutes: true,
      loadStagedDeliveries: true,
      loadOpenDispositions: true,
      loadHasReply: true,
      roots: openRoots,
    });
  }

  const threadExtraKeys: { area: string; key: string }[] = [];
  for (const tid of loadedThreadIds) {
    threadExtraKeys.push({ area: 'k8.thread_view', key: tid });
    const th = slice.state.threads[tid];
    if (th?.last?.turnId) threadExtraKeys.push({ area: 'k8.turn', key: th.last.turnId });
    else if (th && th.lastTurnOrdinal > 0) await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'by_thread_desc', tid, 1);
    if (th?.cleared?.waitingTurnIds) {
      for (const wid of th.cleared.waitingTurnIds) threadExtraKeys.push({ area: 'k8.turn', key: wid });
    }
    if (th?.untold) {
      for (const [rootId, turnIds] of Object.entries(th.untold)) {
        threadExtraKeys.push({ area: 'k8.budget', key: rootId });
        for (const turnId of turnIds) {
          threadExtraKeys.push(
            { area: 'k8.turn', key: turnId },
            { area: 'k8.report', key: hash(['thread-report', turnId]) },
          );
        }
      }
    }
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.report', 'by_thread_desc', tid, 1);
  }

  const activeThreadIds = new Set<string>();
  for (const bid of openBatchIds) {
    const b = slice.state.inputBatches?.[bid];
    if (!b) continue;
    activeThreadIds.add(b.threadId);
    threadExtraKeys.push({ area: 'k8.thread', key: b.threadId }, { area: 'k8.turn', key: bid }, { area: 'k8.budget', key: bid });
    for (const iid of b.inputIds) threadExtraKeys.push({ area: 'k8.input', key: iid });
  }
  const consumedReportIds: string[] = [];
  for (const tid of openTurnIds) {
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.rejected', 'by_turn', tid);
    const t = slice.state.turns[tid];
    if (!t) continue;
    if (t.threadId !== undefined) {
      activeThreadIds.add(t.threadId);
      threadExtraKeys.push({ area: 'k8.thread', key: t.threadId });
    }
    if (t.source === 'thread_report') {
      consumedReportIds.push(...await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.report', 'by_consumed_by', t.id));
    }
    threadExtraKeys.push(
      { area: 'k8.budget', key: t.root },
      { area: 'k8.budget', key: t.id },
      { area: 'k8.schema', key: t.id },
    );
    for (const iid of t.inputIds ?? []) threadExtraKeys.push({ area: 'k8.input', key: iid });
    if (t.forwardedFrom) {
      threadExtraKeys.push({ area: 'k8.turn', key: t.forwardedFrom.turnId });
      if (t.forwardedFrom.inputId) threadExtraKeys.push({ area: 'k8.input', key: t.forwardedFrom.inputId });
    }
  }
  for (const cid of openCardIds) {
    const c = slice.state.cards[cid];
    if (c) threadExtraKeys.push({ area: 'k8.turn', key: c.turnId }, { area: 'k8.turn', key: hash(['action_result', c.id]) });
  }
  for (const pid of openPendingCardIds) {
    const p = slice.state.pendingCards?.[pid];
    if (p) threadExtraKeys.push({ area: 'k8.turn', key: p.turnId });
  }
  for (const qid of openQuestionIds) {
    const q = slice.state.questions[qid];
    if (q) threadExtraKeys.push({ area: 'k8.turn', key: q.turnId }, { area: 'k8.turn', key: hash(['answer', q.id]) });
  }
  for (const rid of [...new Set([...openReportIds, ...consumedReportIds])]) {
    const r = slice.state.mailbox?.reports[rid];
    if (r) {
      threadExtraKeys.push(
        { area: 'k8.turn', key: r.turnId },
        { area: 'k8.budget', key: r.root },
        { area: 'k8.thread', key: r.threadId },
        { area: 'k8.thread', key: mainThreadId(r.botId) },
      );
      if (r.reason?.kind === 'question') threadExtraKeys.push({ area: 'k8.question', key: r.reason.questionId });
      else if (r.reason?.kind === 'card') threadExtraKeys.push({ area: 'k8.card', key: r.reason.cardId });
      activeThreadIds.add(mainThreadId(r.botId));
    }
  }
  // GK4B3-007: resolve authoritative local ordinal by identity for injected history rows missing `ordinal` across ClearContext.
  if (injectedHistory) {
    for (const entry of injectedHistory.values()) {
      for (const row of [...entry.rows, ...(entry.background ?? [])]) {
        if (row.ordinal === undefined && slice.state.threads[row.threadId]?.cleared) {
          threadExtraKeys.push({ area: 'k8.turn', key: row.id });
        }
      }
    }
  }
  await loadHostedSliceKeys(client, scopeKey, slice, threadExtraKeys);

  // Load bounded ContextPack window ONLY for threads with open work (never full completed history!).
  const windowLimit = Math.max(turnLimit, REACT_TARGETS_MAX) + 4;
  for (const threadId of activeThreadIds) {
    const recentIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'by_thread_desc', threadId, windowLimit, true);
    const th = slice.state.threads[threadId];
    if (th?.parentThreadId) {
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.thread', key: th.parentThreadId }]);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'by_thread_desc', th.parentThreadId, THREAD_BACKGROUND_TURNS + 4, true);
    }
    const windowExtra: { area: string; key: string }[] = [];
    for (const turnId of recentIds) {
      const turn = slice.state.turns[turnId];
      if (turn) {
        windowExtra.push({ area: 'k8.budget', key: turn.root });
        for (const iid of turn.inputIds ?? []) windowExtra.push({ area: 'k8.input', key: iid });
        for (const ref of turnReactionRefs(turn)) windowExtra.push({ area: 'k8.reaction', key: reactionMessageKey(ref) });
        if (turn.forwardedFrom) {
          windowExtra.push({ area: 'k8.turn', key: turn.forwardedFrom.turnId });
          if (turn.forwardedFrom.inputId) windowExtra.push({ area: 'k8.input', key: turn.forwardedFrom.inputId });
        }
      }
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.card', 'by_turn', turnId);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.question', 'by_turn', turnId);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.reply', 'by_turn', turnId);
    }
    await loadHostedSliceKeys(client, scopeKey, slice, windowExtra);
  }

  const originExtra: { area: string; key: string }[] = [];
  for (const turn of Object.values(slice.state.turns)) {
    originExtra.push({ area: 'k8.budget', key: turn.root });
    if (turn.threadId !== undefined) originExtra.push({ area: 'k8.thread', key: turn.threadId });
    if (turn.forwardedFrom) {
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.reply', 'by_turn', turn.forwardedFrom.turnId);
    }
  }
  await loadHostedSliceKeys(client, scopeKey, slice, originExtra);
  normalizeHostedSliceChronology(slice);
}

/** O(1)/O(open) bounded Postgres slice loader for `HostedCollaborationStore.consume` (`GK4B2-016`). */
async function loadHostedConsumeSlice(
  client: PoolClient,
  scope: string,
  scopeKey: string,
  slice: HostedK8Slice,
  taskId: string,
  channel: boolean,
): Promise<void> {
  await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.reply', key: taskId }]);
  const frozen = await frozenIntent(client, scope, taskId);
  if (!frozen) return;
  await loadHostedSliceKeys(client, scopeKey, slice, [
    { area: 'k8.host_intent', key: frozen.turnId },
    { area: 'k8.turn', key: frozen.turnId },
  ]);
  if (frozen.handler === null && !slice.state.turns[frozen.turnId]) {
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open', '');
  }
  const turn = turnForIntent(slice.state.turns, frozen.turnId);
  if (turn) {
    await loadHostedSliceKeys(client, scopeKey, slice, [
      { area: 'k8.bot', key: turn.botId },
      { area: 'k8.thread', key: turn.threadId },
      { area: 'k8.budget', key: turn.root },
    ]);
  }
  if (channel) {
    await loadHostedChannelActiveSlice(client, scopeKey, slice, {
      loadPushRoutes: true,
      roots: turn ? [turn.root] : [],
    });
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.delivery', 'staged', taskId);
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open', '');
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.batch', 'open', '');
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.report', 'open', '');
  }
}

/** O(1)/O(open) bounded Postgres slice loader for `HostedCollaborationStore.finish` (`GK4B2-016`). */
async function loadHostedFinishSlice(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  intentKey: string,
  evidence: TaskEvidence,
  channel: boolean,
): Promise<void> {
  await loadHostedSliceKeys(client, scopeKey, slice, [
    { area: 'k8.host_intent', key: intentKey },
    { area: 'k8.turn', key: intentKey },
  ]);
  const isHostIntent = Boolean(slice.state.hostIntents && Object.hasOwn(slice.state.hostIntents, intentKey));
  if (isHostIntent) return;

  await loadHostedWholeSmallArea(client, scopeKey, slice, 'k8.bot');
  await loadHostedWholeSmallArea(client, scopeKey, slice, 'k8.note');
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.thread', 'open', '');
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open', '');
  const openBatchIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.batch', 'open', '');
  await loadHostedOpenAsks(client, scopeKey, slice);
  await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.rule', 'active', 'owner');

  const turn = turnForIntent(slice.state.turns, intentKey);
  if (channel) {
    await loadHostedChannelActiveSlice(client, scopeKey, slice, {
      loadPushRoutes: true,
      roots: turn ? [turn.root] : [],
    });
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.delivery', 'staged', evidence.terminal.envelope.task_id);
    await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.report', 'open', '');
  }
  const extraKeys: { area: string; key: string }[] = [];
  for (const bid of openBatchIds) {
    extraKeys.push({ area: 'k8.turn', key: bid }, { area: 'k8.budget', key: bid });
    for (const iid of slice.state.inputBatches?.[bid]?.inputIds ?? []) {
      extraKeys.push({ area: 'k8.input', key: iid });
    }
  }
  for (const tid of Object.keys(slice.state.threads)) {
    extraKeys.push({ area: 'k8.thread_view', key: tid });
  }
  if (turn) {
    extraKeys.push(
      { area: 'k8.schema', key: turn.id },
      { area: 'k8.budget', key: turn.root },
      { area: 'k8.budget', key: turn.id },
      { area: 'k8.thread', key: turn.threadId },
      { area: 'k8.thread_view', key: turn.threadId },
      { area: 'k8.thread', key: mainThreadId(turn.botId) },
    );
    for (const iid of turn.inputIds ?? []) extraKeys.push({ area: 'k8.input', key: iid });
    if (turn.forwardedFrom) {
      extraKeys.push({ area: 'k8.turn', key: turn.forwardedFrom.turnId });
      if (turn.forwardedFrom.inputId) extraKeys.push({ area: 'k8.input', key: turn.forwardedFrom.inputId });
    }
  } else {
    extraKeys.push({ area: 'k8.schema', key: intentKey });
  }

  const doc = evidence.terminal.envelope.type === 'task.complete' && evidence.terminal.envelope.payload.sealed === undefined
    ? evidence.terminal.envelope.payload.document
    : undefined;
  if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
    const record = doc as Record<string, unknown>;
    const addThreadIds = (items: unknown) => {
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (item && typeof item === 'object' && typeof (item as { threadId?: unknown }).threadId === 'string') {
          extraKeys.push({ area: 'k8.thread', key: (item as { threadId: string }).threadId });
        }
      }
    };
    addThreadIds(record.message_thread);
    addThreadIds(record.retitle_thread);
    addThreadIds(record.retarget_thread);
    addThreadIds(record.resolve_thread);
    if (Array.isArray(record.forward_to_thread)) {
      addThreadIds(record.forward_to_thread);
      for (const item of record.forward_to_thread) {
        if (!item || typeof item !== 'object') continue;
        const targetId = (item as { threadId?: unknown }).threadId;
        const ref = (item as { messageRef?: unknown }).messageRef;
        if (typeof targetId === 'string' && typeof ref === 'string' && turn) {
          const quotedRef = turn.inputIds?.includes(ref)
            ? { turnId: turn.id, inputId: ref }
            : turn.forwardedFrom && ref === turn.id
              ? turn.forwardedFrom
              : { turnId: turn.id, inputId: ref };
          extraKeys.push({ area: 'k8.turn', key: forwardTurnId(quotedRef, targetId) });
        }
      }
    }
    if (Array.isArray(record.react) && record.react.length > 0 && turn?.threadId) {
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'by_thread_desc', turn.threadId, REACT_TARGETS_MAX + 8, true);
      for (const t of Object.values(slice.state.turns)) {
        if (t.threadId !== turn.threadId) continue;
        for (const ref of turnReactionRefs(t)) {
          extraKeys.push({ area: 'k8.reaction', key: reactionMessageKey(ref) });
        }
      }
    }
  }
  await loadHostedSliceKeys(client, scopeKey, slice, extraKeys);
  normalizeHostedSliceChronology(slice);
}

async function loadHostedCommandSlice(
  client: PoolClient,
  scopeKey: string,
  slice: HostedK8Slice,
  command: Command,
): Promise<void> {
  switch (command.kind) {
    case 'mark_thread_viewed':
      await loadHostedThreadStatusSlice(client, scopeKey, slice, command.threadId, command.turnId);
      return;
    case 'rename_thread':
    case 'reopen_thread': {
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.thread', key: command.threadId }]);
      const thread = slice.state.threads[command.threadId];
      if (thread) await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.bot', key: thread.botId }]);
      return;
    }
    case 'clear_context': {
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.thread', key: command.threadId }]);
      const thread = slice.state.threads[command.threadId];
      if (thread) {
        await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.bot', key: thread.botId }]);
        await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open_by_thread', command.threadId);
      }
      return;
    }
    case 'set_autonomy':
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.bot', key: command.botId }]);
      return;
    case 'allow_rule': {
      const digest = command.actionDigest === undefined ? hash(['action-contract', command.action]) : command.actionDigest;
      if (isValidActionDigest(digest) && (command.target === undefined || isValidStandingRuleTarget(command.target))) {
        const ruleId = standingRuleKey(
          command.owner,
          command.scope,
          command.action,
          digest,
          command.target,
        );
        await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.rule', key: ruleId }]);
      }
      return;
    }
    case 'revoke_rule':
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.rule', key: command.ruleId }]);
      return;
    case 'decide':
    case 'cancel_card': {
      await loadHostedCardSlice(client, scopeKey, slice, command.cardId, { loadBot: true });
      const card = slice.state.cards[command.cardId];
      const origin = card ? slice.state.turns[card.turnId] : undefined;
      if (command.kind === 'decide' && command.decision === 'confirmed' && card && origin
        && isValidActionDigest(card.actionDigest)
        && isValidStandingRuleTarget(card.target)) {
        const ruleOwner = command.owner ?? 'owner';
        if (card.action.action === 'propose_rule') {
          const draft = card.action.draft as { action?: string };
          if (typeof draft.action === 'string' && draft.action.length > 0) {
            const rid = standingRuleKey(
              ruleOwner,
              { scope: 'bot', botId: origin.botId },
              draft.action,
              card.actionDigest,
              card.target,
            );
            await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.rule', key: rid }]);
          }
        } else if (command.always) {
          const rid = standingRuleKey(
            ruleOwner,
            { scope: 'bot', botId: origin.botId },
            card.action.action,
            card.actionDigest,
            card.target,
          );
          await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.rule', key: rid }]);
        }
      }
      return;
    }
    case 'answer': {
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.question', key: command.questionId }]);
      const q = slice.state.questions[command.questionId];
      if (!q) return;
      const answerTurnId = hash(['answer', q.id]);
      await loadHostedSliceKeys(client, scopeKey, slice, [
        { area: 'k8.turn', key: q.turnId },
        { area: 'k8.turn', key: answerTurnId },
        { area: 'k8.budget', key: answerTurnId },
      ]);
      const origin = slice.state.turns[q.turnId];
      if (!origin) return;
      await loadHostedSliceKeys(client, scopeKey, slice, [
        { area: 'k8.bot', key: origin.botId },
        { area: 'k8.thread', key: origin.threadId },
        { area: 'k8.budget', key: origin.root },
      ]);
      await loadOpenBatchesForHostedThread(client, scopeKey, slice, origin.threadId);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open_by_thread', origin.threadId);
      return;
    }
    case 'input': {
      const inputId = hash(['user', command.threadId, command.key]);
      await loadHostedSliceKeys(client, scopeKey, slice, [
        { area: 'k8.thread', key: command.threadId },
        { area: 'k8.turn', key: inputId },
        { area: 'k8.input', key: inputId },
        { area: 'k8.budget', key: inputId },
      ]);
      const thread = slice.state.threads[command.threadId];
      if (!thread) return;
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.bot', key: thread.botId }]);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open_by_thread', command.threadId);
      await loadOpenBatchesForHostedThread(client, scopeKey, slice, command.threadId);
      // Settled #1 & #6 (Correction #20): 64-slot queue check counts open asks on this thread.
      await loadHostedOpenAsks(client, scopeKey, slice);
      return;
    }
    case 'receive': {
      const threadId = mainThreadId(command.botId);
      const inputId = hash(['user', threadId, command.key]);
      await loadHostedSliceKeys(client, scopeKey, slice, [
        { area: 'k8.bot', key: command.botId },
        { area: 'k8.thread', key: threadId },
        { area: 'k8.turn', key: inputId },
        { area: 'k8.input', key: inputId },
        { area: 'k8.budget', key: inputId },
        { area: 'k8.inbound', key: command.key },
      ]);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.turn', 'open_by_thread', threadId);
      await loadOpenBatchesForHostedThread(client, scopeKey, slice, threadId);
      await loadHostedOpenAsks(client, scopeKey, slice);
      return;
    }
    case 'open_thread': {
      const targetId = ownerThreadId(command.botId, command.requestId);
      await loadHostedSliceKeys(client, scopeKey, slice, [
        { area: 'k8.bot', key: command.botId },
        { area: 'k8.thread', key: targetId },
      ]);
      const openThreadIds = await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.thread', 'by_bot_open', command.botId);
      for (const tid of openThreadIds) {
        await loadHostedThreadStatusSlice(client, scopeKey, slice, tid);
      }
      return;
    }
    case 'enable_push_route': {
      if (typeof command.conversation.id === 'string' && command.conversation.id.trim()) {
        await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.bot', key: command.conversation.id }]);
      }
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.push_route', 'active', '');
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.delivery', 'pending', '');
      return;
    }
    case 'revoke_push_route': {
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.push_route', key: command.routeId }]);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.delivery', 'pending', '');
      return;
    }
    case 'resend_delivery': {
      await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.delivery', key: command.deliveryId }]);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.delivery', 'by_resend_of', command.deliveryId);
      await loadHostedSliceByPlace(client, scopeKey, slice, 'k8.push_route', 'active', '');
      const old = slice.state.channel?.deliveries[command.deliveryId];
      if (old) {
        if (old.route.kind === 'reply') {
          await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.inbound', key: old.route.inboundId }]);
        } else {
          await loadHostedSliceKeys(client, scopeKey, slice, [{ area: 'k8.push_route', key: old.route.pushRouteId }]);
        }
      }
      return;
    }
    default:
      return;
  }
}

/** The K4 callback commands. Only `finish`, `consume` and `fire` build them. */
const CALLBACK_KINDS = new Set<Command['kind']>(['outcome', 'message', 'occurrence']);
/** `commit()` takes no K4 callback command (#793 D2f-6). Nothing was written: no scope row and no command record. */
export class CallbackCommandError extends Error {
  constructor(readonly kind: Command['kind']) {
    super(`commit() does not take the K4 callback command ${kind}`);
    this.name = 'CallbackCommandError';
  }
}
/** `commit()` takes no inbound `receive` command: `receive()` runs it, with the store's `remember` port (#793 D2b-out-3). */
export class InboundCommandError extends Error {
  constructor() {
    super('commit() does not take the inbound receive command; receive() runs it');
    this.name = 'InboundCommandError';
  }
}
/**
 * Who the Host is on its channels: the owner principal, and the Host's own bot ids by channel.
 * It is Host configuration from verified identity, never a field of the message.
 */
export interface InboundIdentity { owner: string; self?: Record<string, readonly string[]> }
export interface HostedStoreOptions {
  /**
   * The Host config of a scope: its model templates (#793 S9). Every port and sync reads it. A store
   * method awaits it once, and never while it holds a connection, so a product may read the one scope's record when it is
   * asked, from the store's own pool too. Runtime access comes from the Host's device authority for that scope.
   */
  host: (scope: string) => Promise<HostConfig & { runtime?: BotProviderRuntimeAccess }>;
  /** The Host has a channel: a K4 callback queues its channel deliveries. */
  channel?: boolean;
  /** Optional link builder for executor `needs_you` IM notifications (ADR-057 D10 R9). */
  threadLink?: (threadId: string) => string;
  /**
   * User-adjustable per-root execution duration and cost budget.
   * Defaults to `DEFAULT_ROOT_BUDGET`.
   */
  rootBudget?: RootBudgetPolicy;
  /**
   * Input coalescing: the policy that K8 `coalescePolicy` returns for the ContextPack budget that
   * the Host gives each sync in `limits`. Each sync checks it against that budget. Without it, each input keeps its own Turn.
   */
  coalesce?: CoalescePolicy;
  /**
   * The handlers of the Host's own Host job routines (#793 S14), by type. The store checks a Host job
   * routine against them, and the outbox sender runs them. A Host job may return only a summary: a result with `execution`
   * concludes its occurrence `failed` (owner Q4 A).
   */
  hostJobs?: Readonly<Record<string, HostJobHandler>>;
  /**
   * The handlers of the Host's own intents (#955), by name. `enqueueHostIntent` stores the name on the
   * intent row, and the terminal transaction of a `task.complete` result runs that handler.
   */
  hostIntents?: Readonly<Record<string, HostedIntentHandler>>;
  /**
   * The Agent message handlers of Host intents (#1362), by the `hostIntents` name. The consume
   * transaction runs the handler synchronously and returns its disposition. An accepted message is recorded without its
   * body and not delivered. A Host intent whose execution has `messageEgress` needs one.
   */
  hostIntentMessages?: Readonly<Record<string, HostedIntentMessageHandler>>;
}
/** A Host intent (#955): its key, its stable task id, and its conclusion once it has one. */
export interface HostIntent { key: string; taskId: string; conclusion?: Conclusion }
/**
 * The sender's view of one delivery step (#793 D2b-out-2). `none`: the claim changed nothing. `moved`: it changed the entity
 * or its wait, and there is nothing to call. `send`: the claim committed; send `body` on `route` now. `readback`: read back
 * the row's `unknown` attempt `attempt`, and give its result with that attempt and `lease`, the `next_at` that the claim wrote.
 */
export type DeliveryClaim = { kind: 'none' } | { kind: 'moved' } | { kind: 'readback'; attempt: number; lease: number }
  | { kind: 'send'; attempt: number; route: ReplyRoute | PushRoute; body: string };
/** The outbox index times of a delivery that the sender owns: its lease, and the wait of an `unknown` row. */
export interface DeliveryTimes {
  leaseMs: number;
  /** The channel has a readback. An `unknown` row is read back at the next pass, and `readbackMs` after each readback. */
  readback: boolean;
  readbackMs: number;
}
/** How long an `unknown` delivery with no readback waits: only an echo or a manual resend changes it (#793 D2b-out E6). */
export const UNKNOWN_WAIT_MS = 3_600_000;
type SendResult = Awaited<ReturnType<ChannelPort['send']>>;
type ReadbackResult = Awaited<ReturnType<NonNullable<ChannelPort['readback']>>>;

/**
 * The sender's view of one card claim (ADR-058 D4). `none`: nothing to start; `changed` when the claim failed the card because
 * the offer no longer has its branch. `start`: the claim committed the card's run, so call the connector's `start` once.
 */
export type CardClaim = { kind: 'none'; changed: boolean } | { kind: 'start'; card: CardStart };
/** Why a claimed start did not take the card over: it threw, or it outlasted the sender's `connectorStartTimeoutMs`. */
export type CardStartFailure = { error: unknown } | { end: 'start_timeout' };
type HomeOperation = CollaborationState['team']['homeOperations'][number];
/**
 * The sender's view of one Agent home claim (#793 S13). `none`: nothing to flush now. `flush`: read back each request of
 * `op` in order, then settle with `retries` (the operation's retry count at the claim) as the fence. `lease` is the
 * `next_at` that the claim wrote; a settle that plans an enqueue keeps it until `homeEnqueued`.
 */
export type HomeClaim = { kind: 'none' } | { kind: 'flush'; op: HomeOperation; retries: number; lease: number };
/** One settle of an Agent home flush: a terminal readback, a retry plan (no request is terminal), or a step that threw. */
export type HomeStep = { terminal: HomeReadback } | { retry: true } | { error: unknown };
/** The outbox key of an Agent home operation's row. */
export const homeRowKey = (sequence: number): string => JSON.stringify(['home', sequence]);
/** The outbox key of a card's connector call row. An array key never equals a projection id. */
export const cardRowKey = (cardId: string): string => JSON.stringify(['card', cardId]);
/** The error of a Host job result that carries `execution` (owner Q4 A): its occurrence concludes `failed` with it. */
export const HOST_JOB_EXECUTION_UNSUPPORTED = 'host_job_execution_unsupported';
/**
 * The sender's view of one Host job claim (#793 S14). `none`: nothing to run. `run`: call the handler of `run.type` once, then
 * settle with `tries`, which is also the K4 `attempt`.
 */
export type HostJobClaim = { kind: 'none' } | { kind: 'run'; tries: number; run: Omit<HostJobRun, 'signal'> };
/**
 * One Host job settle: a valid summary, with `unsupported` when the result carried `execution`, or a handler that threw,
 * timed out or returned no JSON summary.
 */
export type HostJobOutcome = { summary: Json; unsupported: boolean } | { error: unknown };
/** The stored text of a failed outbox step: the error message, cut to 1024 characters. */
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 1024);

/**
 * Snapshots the Turn ids of `state` and the input count of each input batch. The returned function gives the
 * device of each Bot of a row that adds work since: a new Turn that is not concluded (a cancel concludes the Turn that it
 * seals), a new input batch or one that took another input. In insertion order, once each. A row whose
 * Bot is not in the team is left to the rule that reads it.
 */
function addedDevices(state: CollaborationState): () => string[] {
  const turns = new Set(Object.keys(state.turns));
  const inputs = new Map(Object.values(state.inputBatches ?? {}).map(batch => [batch.id, batch.inputIds.length]));
  return () => {
    const bots = [...Object.values(state.turns).filter(turn => !turns.has(turn.id) && !turn.conclusion).map(turn => turn.botId),
      ...Object.values(state.inputBatches ?? {}).filter(batch => inputs.get(batch.id) !== batch.inputIds.length).map(batch => batch.botId)];
    return [...new Set(bots.flatMap(botId => state.team.bots[botId] ? [state.team.bots[botId]!.execution.deviceId] : []))];
  };
}
/** The devices of the Bots that K8 `commandBots` names for `command`, once each, in its order. */
function commandDevices(state: CollaborationState, command: Command): string[] {
  return [...new Set(commandBots(state, command).map(botId => state.team.bots[botId]!.execution.deviceId))];
}
/** The open work of a device during its switch (#957), by kind. `homes`: sequences of sent Agent home writes with no terminal readback. */
export interface DeviceWork { intents: string[]; turns: string[]; batches: string[]; homes: number[] }
/** The open work of `deviceId` in `state` and the intent rows. The caller's transaction reads it. */
async function openWork(client: PoolClient, scopeKey: string, state: CollaborationState, deviceId: string): Promise<DeviceWork> {
  const bots = state.team.bots, onDevice = (botId: string) => Object.hasOwn(bots, botId) && bots[botId]!.execution.deviceId === deviceId;
  const intents = (await client.query<{ key: string }>(`SELECT key FROM intent WHERE scope = $1 AND conclusion IS NULL AND input->>'deviceId' = $2
    ORDER BY ordinal`, [scopeKey, deviceId])).rows.map(row => idOf(row.key));
  return { intents,
    turns: Object.values(state.turns).filter(turn => !turn.conclusion && onDevice(turn.botId)).map(turn => turn.id),
    batches: Object.values(state.inputBatches ?? {}).filter(batch => batch.state === 'open' && onDevice(batch.botId)).map(batch => batch.id),
    // A home write that was never sent is not work on the device: it moves with the exported state.
    homes: state.team.homeOperations.filter(op => op.status === 'pending' && op.sent && op.request.deviceId === deviceId).map(op => op.sequence) };
}

/**
 * The H store of the #739 D1 commit contract (#793 D2a, #3524 Step 4b row-based Postgres store):
 * one Postgres transaction holds the row-level `extension_rows`/`extension_places` state change,
 * the command record and the outbox rows. A commit locks its scope row first, so the commits of one scope
 * run one at a time. H has no K4 to deduplicate terminals and messages, so it records callbacks too.
 */
export class HostedCollaborationStore {
  private readonly channel: boolean;
  private readonly threadLink?: (threadId: string) => string;
  private readonly coalesce?: CoalescePolicy;
  private readonly rootBudget?: RootBudgetPolicy;
  private readonly host: HostedStoreOptions['host'];
  /** The Host job handlers by type (#793 S14). */
  readonly hostJobs: ReadonlyMap<string, HostJobHandler>;
  /** The Host intent handlers by name (#955). */
  private readonly hostIntents: ReadonlyMap<string, HostedIntentHandler>;
  /** The Host intent message handlers by name (#1362). */
  private readonly hostIntentMessages: ReadonlyMap<string, HostedIntentMessageHandler>;
  constructor(private readonly pool: Pool, readonly schema: string, options: HostedStoreOptions) {
    if (typeof options?.host !== 'function') throw new Error('The Host config of each scope is required');
    this.host = options.host;
    this.hostJobs = new Map(Object.entries(options.hostJobs ?? {}));
    this.hostIntents = new Map(Object.entries(options.hostIntents ?? {}));
    this.hostIntentMessages = new Map(Object.entries(options.hostIntentMessages ?? {}));
    for (const name of this.hostIntentMessages.keys()) {
      if (!this.hostIntents.has(name)) throw new Error(`A Host intent message handler needs the Host intent handler ${name}`);
    }
    this.channel = options.channel === true;
    this.threadLink = options.threadLink;
    // The ContextPack budget comes with each sync, so the construction checks every bound except that one.
    if (options.coalesce) this.coalesce = coalescePolicy(options.coalesce, Number.MAX_SAFE_INTEGER);
    if (!SCHEMA.test(schema)) throw new Error('Invalid hosted collaboration schema name');
    if (options.rootBudget) this.rootBudget = rootBudgetPolicy(options.rootBudget);
  }

  /** Create the current hosted schema, refusing unsupported stored layouts. */
  async migrate(): Promise<void> {
    await this.transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`hosted-collaboration:${this.schema}`]);
      const schemaDdl = await client.query<{ sql: string }>("SELECT format('CREATE SCHEMA IF NOT EXISTS %I', $1::text) AS sql", [this.schema]);
      await client.query(schemaDdl.rows[0]!.sql);
      await client.query(DDL);
      await refuseOldWouldDo(client);
    }, false);
  }

  /**
   * Opens a strict O(1) row-based {@link BotRowStore} backed directly by the canonical Step 4
   * Postgres `extension_rows` / `extension_places` / `runs` / `requests` / `queues` tables in this schema.
   */
  rowStore(
    options?: Omit<BotRowStoreOptions, 'runStore'>,
  ): {
    readonly bot: BotRowStore;
    readonly rows: PostgresExtensionRowStore;
    readonly runs: PostgresRunStore;
    readonly metrics: PostgresExtensionRowMetrics;
  } {
    const metrics: PostgresExtensionRowMetrics = { rowsRead: 0, rowsWritten: 0, placesRead: 0, placesWritten: 0, checksRun: 0 };
    const scopedPool = createSchemaScopedPool(this.pool, this.schema);
    const rows = new PostgresExtensionRowStore(scopedPool, metrics);
    const runs = new PostgresRunStore(scopedPool, { now: () => new Date() }, { metrics });
    const bot = new BotRowStore(rows, { runStore: runs, ...options });
    return { bot, rows, runs, metrics };
  }

  /**
   * Runs one command through the commit contract. `scope` is the scope that the authenticated caller owns;
   * a request for another scope is a `scope_mismatch` conflict. A throw leaves every row unchanged.
   *
   * This is the command entry's call, so it refuses the K4 callback commands (`outcome`, `message`, `occurrence`) with
   * `CallbackCommandError` before any write (#793 D2f-6). They come only from `finish`, `consume` and `fire`, which build
   * them from SDK evidence or a due slot.
   *
   * A new `cancel_turn` of a Turn with a frozen intent runs the K4 cancel in the same transaction, in L's order (K8
   * host.ts `cancelTurn`): the commit, the cancel of the intent, then the version switch check (#793 D2f-4).
   *
   * `end_routine` (§55c) runs on the routine slice of the scope: the store
   * gives the K8 rule its `routines` port, and a new acceptance writes the slice back.
   *
   * The store builds every command port from the scope's Host config (#793 S9). `clock` is the Host clock.
   *
   * A new command is admitted as L admits it (K8 host.ts `admitCommand`, #975): it is refused, and writes nothing, while a
   * device of a Bot that K8 `commandBots` names is frozen for an owner switch (`DeviceSwitchingError`) or owned by L
   * (`DeviceBindingError` with `mode`). The check runs after the replay lookup, so an exact replay returns its first result.
   *
   * With `requireBinding` (the command entry's commits, #793 S10), a new commit also checks, under the scope lock, that each
   * Bot of the work that the commit added (see `addedDevices`) runs on a device with an active H binding, and throws
   * `DeviceBindingError` otherwise, so the commit rolls back. A frozen device passes that check: only the admission refuses
   * the freeze, so H and L refuse the same commands. It reads what the K8 rule produced, so H keeps no copy of the
   * inbound classification.
   */
  commit(scope: string, request: CommitRequest<Command>, clock: () => number, options: { requireBinding?: boolean } = {}): Promise<CommitResult> {
    if (CALLBACK_KINDS.has(request.command.kind)) return Promise.reject(new CallbackCommandError(request.command.kind));
    if (request.command.kind === 'receive') return Promise.reject(new InboundCommandError());
    return this.commitWith(scope, request, clock, undefined, options.requireBinding === true ? 'binding' : 'owner');
  }

  /**
   * The owner cancel of a Turn: the answer of K8 `turnCancelAnswer` and the keyless commit
   * run in one transaction under the scope lock. An answer other than `cancelled` writes nothing and cancels no intent.
   */
  async cancelTurn(scope: string, turnId: string, clock: () => number): Promise<TurnCancelResult> {
    let answer: Omit<TurnCancelResult, 'turnId'> | undefined;
    const committed = await this.commitWith(scope, { scope, commandId: randomUUID(), command: { kind: 'cancel_turn', turnId } }, clock, undefined, 'binding', undefined,
      async (state, client) => {
        answer = turnCancelAnswer(state, await commandIntentFacts(client, scope, state.turns), turnId);
        return answer !== undefined;
      });
    return { turnId, ...(committed ? { result: 'cancelled' } : answer!) };
  }

  /**
   * The inbound channel entry (#793 D2b-out-3). K8 `classifyInbound` sorts the message:
   * - `echo`: in one transaction under the scope lock, K8 `echoCandidates` and `acceptDeliveryEcho` settle the one delivery
   *   that the echo names, or an `unmatched_echo` audit line is written; then the reply tokens are cleaned. The delivery index
   *   follows the entity. An echo never creates input.
   * - `owner_input`: the K8 `receive` command, under the command id `hash(['receive', inboundKey])`, so a
   *   redelivered event replays. With a channel, the store's `remember` port (K8 `rememberInbound`) keeps the inbound and its
   *   reply route.
   * - every other kind: an audit line only, one for each delivery.
   * Returns the kind and, for an admitted input, its Turn or open input batch id. The authenticated command entry calls it with the scope of its owner,
   * and with `identity` from the Host's configuration, never from the message.
   */
  async receive(scope: string, message: InboundMessage, identity: InboundIdentity, clock: () => number): Promise<{ kind: InboundClass; id?: string }> {
    const kind = classifyInbound(message, identity.owner, identity.self), { channel, conversation, platformMessageId, sender } = message;
    const turnOf = (result: CommitResult) => {
      if (result.disposition.outcome !== 'accepted') throw new Error(`Inbound refused: ${JSON.stringify(result.disposition)}`);
      return result.disposition.value as string;
    };
    if (kind === 'echo') {
      await this.changeInRows(
        scope,
        undefined,
        async (tx, scopeKey, slice) => {
          if (message.deliveryId !== undefined) {
            await loadHostedSliceKeys(tx, scopeKey, slice, [{ area: 'k8.delivery', key: message.deliveryId }]);
          } else {
            await loadHostedSliceByPlace(tx, scopeKey, slice, 'k8.delivery', 'by_platform_msg', platformMessageId);
          }
          await loadHostedChannelActiveSlice(tx, scopeKey, slice, { loadHasReply: true });
          await loadHostedSliceByPlace(tx, scopeKey, slice, 'k8.turn', 'open', '');
          await loadHostedSliceByPlace(tx, scopeKey, slice, 'k8.batch', 'open', '');
          await loadHostedSliceByPlace(tx, scopeKey, slice, 'k8.report', 'open', '');
        },
        async (state, _publish, client) => {
          const now = clock(), matches = echoCandidates(state, message);
          if (matches.length !== 1 || !acceptDeliveryEcho(matches[0]!, platformMessageId)) state.audit.push(`Delivery unmatched_echo: ${channel} ${platformMessageId}`.slice(0, 1024));
          cleanReplyTokens(await intentConclusions(client, scope, Object.keys(state.turns).map(id => liveIntentKey(state.turns, id))), state, now);
          return { value: undefined, outbox: [], now };
        },
      );
      return { kind };
    }
    if (kind === 'owner_input') {
      const key = inboundKey(message);
      const command: Command = { kind: 'receive', inbound: kind, key, botId: conversation.id, request: message.text, sender: sender!.id };
      // Input that reaches a device that is switching, or was switched to L, is refused (#957, #975). Input
      // for an unbound or revoked device is still taken and held by the sync (#956): the channel entry is not the command entry.
      const result = await this.commitWith(scope, { scope, commandId: hash(['receive', key]), command }, clock,
        state => ({ remember: this.channel ? (root: string) => rememberInbound(state, message, root) : undefined }), 'owner');
      return { kind, id: turnOf(result) };
    }
    const who = verified(sender) ? ` ${sender.kind}:${sender.id}` : '';
    await this.changeInRows(scope, undefined, async () => {}, async state => {
      state.audit.push(`Inbound ${kind}: ${channel} ${conversation.kind}:${conversation.id} ${platformMessageId}${who}`.slice(0, 1024));
      return { value: undefined, outbox: [], now: clock() };
    });
    return { kind };
  }

  /**
   * The commit body, which takes the callback commands too, with the given routine ports of an outcome. Host code only: the
   * shared K8 vectors reach it through a test subclass.
   */
  protected commitIn(scope: string, request: CommitRequest<Command>, clock: () => number, routines?: RoutineCommands): Promise<CommitResult> {
    const command = request.command;
    return this.commitWith(scope, request, clock, (_state, ports) => routines && command.kind === 'outcome'
      ? { outcome: {
        ...botOutcomePorts({ taskId: command.taskId, routines, manage: ports.manage(command.taskId),
          ...(ports.resolveProvider ? { resolveProvider: ports.resolveProvider } : {}),
          ...(ports.rootBudget ? { rootBudget: ports.rootBudget } : {}) }),
        ...(ports.resolveCardContract ? { resolveCardContract: ports.resolveCardContract } : {}),
      } } : {});
  }

  /**
   * One commit with the store's ports and `extra`, the ports that only the store's own entries add. `owner`: an owner
   * command, admitted (see `commit`). `binding`: an owner command of the command entry, which also needs an
   * active H binding for the work it added. Neither: a callback, committed with no admission.
   */
  private commitWith(scope: string, request: CommitRequest<Command>, clock: () => number, extra?: CommitExtra,
    entry?: 'owner' | 'binding', guard?: (client: PoolClient) => Promise<void>): Promise<CommitResult>;
  /** With `settled`, the commit is skipped and `undefined` returned when the step answers, after the guard and under the scope lock. */
  private commitWith(scope: string, request: CommitRequest<Command>, clock: () => number, extra: CommitExtra | undefined,
    entry: 'owner' | 'binding' | undefined, guard: ((client: PoolClient) => Promise<void>) | undefined,
    settled: (state: CollaborationState, client: PoolClient) => Promise<boolean>): Promise<CommitResult | undefined>;
  private async commitWith(scope: string, request: CommitRequest<Command>, clock: () => number, extra?: CommitExtra,
    entry?: 'owner' | 'binding', guard?: (client: PoolClient) => Promise<void>,
    settled?: (state: CollaborationState, client: PoolClient) => Promise<boolean>): Promise<CommitResult | undefined> {
    const key = storedKey(scope), config = await this.host(scope);
    const decideCommit: Decide<CommitResult | undefined> = async (state, publish, client) => {
      await guard?.(client);
      if (await settled?.(state, client)) return { value: undefined, outbox: [] };
      // The store admits each input with its own policy, so the admission and the sync's
      // seal use one policy.
      const { manage, resolveProvider, resolveCardContract: _resolveCardContract, rootBudget, ...own } = this.ports(config, state, publish, clock), head = revisionOf(state);
      const closing = request.command.kind === 'close_thread'
        || (request.command.kind === 'review_thread' && request.command.action === 'close');
      const slice = request.command.kind === 'end_routine' || closing ? await loadSlice(client, key) : undefined;
      const commands = slice && hostedRoutineCommands(slice, own.now());
      const submitted = closing ? await submittedIntents(client, scope, state.turns, Object.keys(state.turns)) : undefined;
      // Read before the commit, thrown by `admit` after its replay lookup.
      const refusal = entry && await switchRefusal(client, key, commandDevices(state, request.command));
      const opened = request.command.kind === 'open_thread' ? state.team.bots[request.command.botId] : undefined;
      const select = opened && this.threadSelection(config, state, clock, opened.execution.deviceId,
        await deviceRefusals(client, key, [opened.execution.deviceId]));
      const base = { ...own, ...extra?.(state, { ...own, manage, ...(resolveProvider ? { resolveProvider } : {}), ...(rootBudget ? { rootBudget } : {}) }),
        admitInput: (fields: InputFields) => admitUserInput(state, fields, this.coalesce, own.now()),
        routines: commands && { end: (id: string) => commands.lifecycle(endable(commands.list(), id).definition.id, 'completed') },
        ...(submitted ? { submitted: (id: string) => submitted.has(id) } : {}),
        ...(select ? { threadProviders: (botId: string) => {
          const { providers, fallback } = select(botId);
          return { providers: providers.map(provider => provider.key), ...(fallback ? { fallback } : {}) };
        } } : {}),
        ...(slice && closing
          ? { routineOpen: (threadId: string) => botRoutines(Object.values(slice.state.routines)).some(r => r.lifecycle !== 'completed' && routineThreadId(r.owner, r.id) === threadId) } : {}),
        ...(entry ? { admit: () => { if (refusal) throw refusal; } } : {}) };
      const before = entry === 'binding' ? addedDevices(state) : undefined;
      const result = await commitStored(client, scope, state, request, base, this.channel, this.threadLink);
      // A new commit moves the head by 1. A replay returns its first result and writes nothing.
      if (result.revision !== head + 1) return { value: result, outbox: [] };
      if (before) await requireBound(client, key, before());
      const value = result.disposition.outcome === 'accepted'
        ? result.disposition.value as { target?: string; admitted?: boolean; cancel?: string[] } | undefined : undefined;
      if (request.command.kind === 'cancel_turn' && value?.admitted && value.target !== undefined) {
        const now = base.now();
        await cancelIntent(client, scope, liveIntentKey(state.turns, value.target), now);
        await switchDueVersions(client, key, now);
      } else if (closing && value) {
        const now = base.now();
        for (const id of value.cancel ?? []) await cancelIntent(client, scope, liveIntentKey(state.turns, id), now);
        if (value.cancel?.length) await switchDueVersions(client, key, now);
      }
      if (slice && request.command.kind === 'end_routine' && result.disposition.outcome === 'accepted') {
        await writeSlice(client, key, slice);
        await switchDueVersions(client, key, base.now());
      }
      return { value: result, outbox: result.outbox, now: base.now() };
    };
    if (!settled && !guard && O1_HOSTED_COMMAND_KINDS.has(request.command.kind)) {
      return this.changeInRows<CommitResult | undefined>(
        scope,
        request.commandId,
        (client, scopeKey, slice) => loadHostedCommandSlice(client, scopeKey, slice, request.command),
        decideCommit,
      );
    }
    return this.change<CommitResult | undefined>(scope, request.commandId, decideCommit);
  }

  /** The model choices for a new thread, from the scope's provider settings. `deviceId` is the one device that `refusals` covers. */
  private threadSelection(config: Awaited<ReturnType<HostedStoreOptions['host']>>, state: CollaborationState, clock: () => number, deviceId: string,
    refusals: Map<string, unknown>): (botId: string) => ThreadProviderSelection {
    const providerState = { ...state, providers: { ...state.providers, configuration: config.providers } };
    return botId => selectThreadProviders(providerState, botId, config.models, config.runtime, clock(),
      id => id === deviceId && !refusals.has(id));
  }

  /** Single per-scope offer authority (`GK4B2-012`): `HostConfig.offer` wins whenever configured on the scope (even if explicitly `undefined`), falling back to a deployment-wide offer only when `HostConfig` omits `offer`. */
  private resolveOffer(config: HostConfig, fallback?: CheckedOffer): CheckedOffer {
    return 'offer' in config ? (config.offer ?? outcomeOffer({})) : (fallback ?? outcomeOffer({}));
  }

  /**
   * The command ports of one transaction on `state`, from the scope's Host config.
   * The route ports exist only with a channel.
   */
  private ports(config: HostConfig, state: CollaborationState, publish: Publish, now: () => number): StorePorts {
    const { models } = config;
    const offer = this.resolveOffer(config);
    return { now, publish,
      contentDigest: text => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`,
      resolveProvider: (_botId, key) => Object.hasOwn(models, key) ? {} : undefined,
      resolveCardContract: (action) => {
        const spec = confirmableSpecOf(offer, action);
        if (!spec) return undefined;
        return { actionDigest: confirmableActionDigest(spec), target: spec.target === undefined ? NO_ACCOUNT_TARGET : spec.target };
      },
      updatePersona: (botId, persona) => updateBot(state, { botId, persona }, models),
      teamBot: row => writeSnapshotBot(state, row, models, now()),
      ...(this.rootBudget ? { rootBudget: this.rootBudget } : {}),
      ...(this.channel ? { routes: {
        enable: (conversation, channel, target, owner) => enablePush(state, conversation, channel, target, owner, now()).id,
        revoke: routeId => revokePush(state, routeId, now()),
        resend: deliveryId => resendUnknown(state, deliveryId, now()).id,
      } } : {}),
      manage: taskId => (turn, outcome, managed) => applyManagement(state, turn.botId, taskId, outcome, managed) };
  }

  /**
   * Appends one audit line to the scope's `k8.audit` row area in O(1), in its own transaction. The command entry writes
   * an R2 refusal with it before it throws (#793 S10). Adapter data can be unverified, so a line is cut to 1024 characters.
   */
  async audit(scope: string, line: string, _clock: () => number): Promise<void> {
    const key = storedKey(scope);
    await this.transaction(async client => {
      await this.upsertScope(client, key);
      await lockScope(client, key);
      await appendAuditEntry(client, key, line.slice(0, 1024));
    }, false);
  }

  /**
   * Changes a scope's state outside the commit contract, in one transaction. For seeds and fixtures. It writes no outbox
   * row: no projection, and no delivery index row.
   */
  async seed(scope: string, mutate: (state: CollaborationState) => void): Promise<void> {
    await this.change(scope, undefined, state => { mutate(state); return { value: undefined, outbox: [] }; }, false);
  }

  /** The stored state of a scope, with every command record. A scope row of an unknown store version is refused. */
  async read(scope: string): Promise<CollaborationState> {
    return this.transaction(client => this.snapshot(client, storedKey(scope)), true);
  }

  /** Every stored row of a scope, in a fixed order, as text. */
  async dump(scope: string): Promise<string> {
    return this.transaction(async client => {
      const rows = [];
      for (const query of [
        'SELECT state_version, due_at::text, switch_export::text, switch_import::text FROM scope WHERE scope = $1',
        'SELECT area, key, revision::text, wake::text, body FROM extension_rows WHERE tenant_id = $1 ORDER BY area, key',
        'SELECT area, name, grp, at::text, key FROM extension_places WHERE tenant_id = $1 ORDER BY area, name, grp, at, key',
        'SELECT key, ordinal::text, evidence, result::text, root FROM command WHERE scope = $1 ORDER BY key',
        'SELECT key, ordinal::text, kind, body::text FROM outbox WHERE scope = $1 ORDER BY key',
        `SELECT key, task_id, ordinal::text, agent, source, input::text, wait_until::text, submission, tries, next_at::text, last_error,
          cancel_reason, conclusion, started, attempt::text, terminal::text, reconcile_at::text, retry_until::text, retry::text, preparation_error,
          generation, memory_blocked::text FROM intent WHERE scope = $1 ORDER BY key`,
        `SELECT key, generation, task_id, submission, started, attempt::text, terminal::text FROM intent_execution WHERE scope = $1
          ORDER BY key, generation`,
        'SELECT device, ordinal::text, mode, mode_revision::text, revoked_at::text FROM device_binding WHERE scope = $1 ORDER BY device',
        'SELECT kind, identity, expires_at::text FROM retired_identity WHERE scope = $1 ORDER BY kind, identity',
        'SELECT namespace, id, body::text, expires_at::text FROM archived_row WHERE scope = $1 ORDER BY namespace, id',
        `SELECT id, ordinal::text, definition::text, pending::text, lifecycle, status, next_at::text, calendar_errors::text,
          schedule_retry_at::text, schedule_retry_count, last_error::text FROM routine WHERE scope = $1 ORDER BY id`,
        `SELECT key, ordinal::text, routine_id, definition_version, trigger_kind, planned_at::text, recorded_at::text, next_at::text,
          execution_superseded, conclusion, slot_replay_count FROM occurrence WHERE scope = $1 ORDER BY key`,
      ]) rows.push((await client.query({ text: query, values: [storedKey(scope)], rowMode: 'array' })).rows);
      return JSON.stringify(rows);
    }, true);
  }

  /**
   * One Host sync of a scope (#793 D2b-2): the sync rule for each stored Turn, in insertion order, in one transaction
   * under the scope lock. It reads the intent facts in that transaction, and writes each step with the state and the
   * projections. Every frozen instruction lists the scope's Bot routines, in insertion order. A routine Turn joins the FIFO
   * as its occurrence intent, and a routine Turn that ends before that concludes its occurrence (#793 D2f). It writes no
   * command record and keeps the revision. A throw writes nothing.
   *
   * The K8 card steps run at L's positions too (#793 S5): `expireCards` before
   * the Turn steps, and `reportCardDecisions` after them. A decided card's `action_result` Turn starts a new round.
   *
   * It runs to a fixed point: while a round
   * froze, promoted or concluded an intent or an occurrence, or added a Turn (such as an `action_result`), it reads the facts again and
   * runs the Turns again. Each such step happens once per intent, occurrence or Turn, so the rounds end.
   */
  async sync(scope: string, options: HostedSyncOptions): Promise<SyncResult> {
    if (this.coalesce) coalescePolicy(this.coalesce, options.limits.contextMaxBytes);
    const key = storedKey(scope), config = await this.host(scope), models = Object.keys(config.models);
    const dreaming = dreamPolicy(config.dreaming);
    if (dreaming) checkDreamInstruction(options.limits.instructionMaxBytes);
    const runSyncBody: Decide<SyncResult> = async (state, publish, client) => {
      // Re-project the Host's templates (#1357), so a freeze in this sync uses the scope config's current templates (#1358).
      applyModels(state, config.models);
      const published = new Set<string>();
      const slice = await loadSlice(client, key, Object.keys(state.dreams?.open ?? {}));
      slice.state.application = { collaboration: state as unknown as Json };
      reconcileDreamRoutines(slice.state, dreaming, config.models, options.now);
      const routines = botRoutines(Object.values(slice.state.routines));
      const emit: Publish = (id, body) => { publish(id, body); published.add(id); };
      let more = true;
      while (more) {
        syncHead(state, this.coalesce, options.now, emit);
        let facts = await syncFacts(client, scope, state, dreamHolds(slice.state));
        const hasIntent = (turnId: string) => facts.intent(turnId) !== undefined;
        const canDispatch = (botId: string) => {
          const bot = state.team.bots[botId];
          return !!bot && !inactive(bot) && facts.deviceRefusal?.(botId) === undefined;
        };
        // ADR-057 D6: same-root owner input Turns on `main` consume their own root's pending reports; due per-root reports flush.
        if (state.mailbox) {
          for (const turn of Object.values(state.turns)) {
            if (!turn.conclusion && !hasIntent(turn.id) && turn.source === 'user' && isMainThread(state, turn.botId, turn.threadId)) {
              consumeRootReports(state, turn, hasIntent, options.now);
            }
          }
        }
        const resolveTerminalText = (turnId: string) => terminalSummaryText(facts.terminal(turnId));
        const flushedBefore = flushThreadReports(state, hasIntent, options.now, canDispatch, resolveTerminalText);
        if (flushedBefore.length) facts = await syncFacts(client, scope, state, dreamHolds(slice.state));
        const ledger = { ...slice.state, intents: await turnIntents(client, scope, state.turns) };
        // Scope settings own the configuration; the K8 state supplies provider availability facts.
        const providerState = { ...state, providers: { ...state.providers, configuration: config.providers } };
        const boundFor = (botId: string) => () => facts.deviceRefusal?.(botId) === undefined;
        assignThreadProviders(providerState, botId => selectThreadProviders(providerState, botId, config.models, config.runtime,
          options.now, boundFor(botId)));
        const boundProvider = (botId: string, provider: string) => boundThreadProvider(providerState, botId, provider, config.models,
          config.runtime, options.now, boundFor(botId));
        // ADR-064 D6: hosted coordinator capability is enforced by the device on the writer offer.
        const resolveExecution = (turn: Turn) => resolveTurnExecution(providerState, turn, config.models, undefined, boundProvider, options.now);
        const openBefore = new Set(Object.values(state.turns).filter(turn => !turn.conclusion).map(turn => turn.id));
        const blockedBefore = new Set(Object.values(state.turns).filter(turn => turn.status === 'blocked').map(turn => turn.id));
        const steps: Array<[Turn, SyncStep<ExecutionTemplate>]> = [];
        more = false;
        for (const turn of Object.values(state.turns)) {
          if (supersedeWaitingRoutine(slice.state, turn, options.now, emit) || facts.retryResume(turn)) {
            more = true;
            continue;
          }
          const role = turnRole(state, turn.botId, turn);
          const executor = role === 'executor';
          if (executor && turn.threadId !== undefined && !turn.conclusion && !hasIntent(turn.id)
            && threadHead(ledger, state, turn.threadId)?.id !== turn.id) continue;
          const main = isMainThread(state, turn.botId, turn.threadId);
          const providers = !turn.conclusion && !hasIntent(turn.id) && main
            ? availableProviders(ledger, providerState, turn.botId, config.models, config.runtime, options.now, boundFor(turn.botId)) : [];
          // Hosted submission has no device-local binding for paired cloud ingress.
          const step = syncTurn(state, turn, facts, { ...options, offer: this.resolveOffer(config, options.offer), models, routines, history: options.history?.get(turn.id),
            providers: providers.map(provider => provider.key),
            ...(main ? { providerSummaries: providers.map(provider => provider.summary) } : {}),
            sealedTemplate: ref => sealedTemplate(Object.values(slice.state.routines), ref) }, emit, resolveExecution);
          // A queued Turn may have been visited before the thread's current intent settled.
          if (executor && turn.conclusion && openBefore.has(turn.id)) more = true;
          if (step) steps.push([turn, step]);
        }
        const froze = new Set<string>();
        for (const [turn, step] of steps) {
          more = await writeSyncStep(client, scope, state, turn, step, slice, options.now) || more;
          if (step.kind === 'freeze' || step.kind === 'routine') froze.add(turn.id);
        }
        const hasIntentAfter = (turnId: string) => hasIntent(turnId) || froze.has(turnId);
        more = await syncDreamSlice(client, scope, slice, { tenant: scope, policy: dreaming, models: config.models,
          instructionMaxBytes: options.limits.instructionMaxBytes, now: options.now, refused: botId => facts.deviceRefusal!(botId) !== undefined,
          historyMode: options.historyMode, history: options.dreamHistory }) || more;
        const turns = Object.keys(state.turns).length;
        expireUnknownCards(state, options.now);
        // ADR-057 D6 & D10 R9: record immutable executor reports for newly concluded executor Turns, and emit IM needs_you notices.
        const newlyConcludedExec = Object.values(state.turns).filter(turn =>
          turn.threadId !== undefined && !isMainThread(state, turn.botId, turn.threadId)
          && openBefore.has(turn.id) && turn.conclusion !== undefined && state.threads[turn.threadId] !== undefined);
        const newlyBlockedExec = Object.values(state.turns).filter(turn =>
          turn.threadId !== undefined && !isMainThread(state, turn.botId, turn.threadId)
          && !blockedBefore.has(turn.id) && turn.status === 'blocked' && !turn.conclusion && state.threads[turn.threadId] !== undefined);
        const scopedIntentKeys = () => Object.keys(state.turns).map(id => liveIntentKey(state.turns, id));
        const conclusions = this.channel && (newlyConcludedExec.length || newlyBlockedExec.length)
          ? await intentConclusions(client, scope, scopedIntentKeys()) : undefined;
        for (const turn of newlyConcludedExec) {
          recordUntoldTurn(state, turn);
          if (conclusions) {
            const thread = state.threads[turn.threadId!]!;
            const status = threadStatus(thread, stateThreadFacts(state, thread.id));
            const intentFact = facts.intent(turn.id);
            if (status.status === 'needs_you' && status.reason
              && (status.reason.kind === 'failed' || status.reason.kind === 'provider_exhausted')) {
              queueNeedsYouNotice(conclusions, state, turn, intentFact?.taskId ?? turn.id, status.reason.kind, options.now, this.threadLink);
            }
          }
        }
        for (const thread of Object.values(state.threads)) {
          if (thread.origin !== 'main' && thread.untold) {
            flushThreadUntoldReports(state, thread, options.now, hasIntentAfter, resolveTerminalText);
          }
        }
        if (conclusions) {
          for (const turn of newlyBlockedExec) {
            queueNeedsYouNotice(conclusions, state, turn, facts.intent(turn.id)?.taskId ?? turn.id, 'blocked', options.now, this.threadLink);
          }
        }
        const flushedAfter = flushThreadReports(state, hasIntentAfter, options.now, canDispatch, resolveTerminalText);
        settleThreadCleanups(state, options.now, emit);
        const hasAutoCloseCandidate = Object.values(state.threads).some(thread =>
          thread.state === 'open' && (thread.origin === 'owner' || thread.origin === 'bot'));
        let autoClosed: { closed: string[]; cancel: string[] } = { closed: [], cancel: [] };
        if (hasAutoCloseCandidate) {
          const turnIds = Object.keys(state.turns);
          const closeIntents = await commandIntentFacts(client, scope, state.turns);
          const submitted = await submittedIntents(client, scope, state.turns, turnIds);
          autoClosed = autoCloseIdleThreads(state, { intent: closeIntents.intent, submitted: id => submitted.has(id) }, options.now, emit);
          for (const turnId of autoClosed.cancel) await cancelIntent(client, scope, liveIntentKey(state.turns, turnId), options.now);
        }
        more = Object.keys(state.turns).length > turns
          || flushedBefore.length > 0 || flushedAfter.length > 0 || autoClosed.cancel.length > 0 || more;
      }
      await writeSlice(client, key, slice);
      await switchDueVersions(client, key, options.now);
      syncTail(state, state.channel ? await intentConclusions(client, scope, Object.keys(state.turns).map(id => liveIntentKey(state.turns, id))) : undefined, options.now, emit);
      return { value: { dueAt: await this.dueAt(client, key, state) }, outbox: [...published].map(id => ({ kind: 'projection' as const, id })), now: options.now };
    };
    // GK4B2-016: run hosted sync on bounded O(open + contextWindow) row slices when dreaming is off (default).
    if (dreaming === undefined) {
      return this.changeInRows(
        scope,
        undefined,
        (tx, scopeKey, slice) => loadHostedSyncSlice(tx, scopeKey, slice, options.limits.turnLimit, this.channel, options.history),
        runSyncBody,
      );
    }
    return this.change(scope, undefined, runSyncBody);
  }

  /**
   * Owner API for the Main Bot's own routines (#793 D2f): stages the next version of
   * routine `action.routineId` of Bot `botId`. The authenticated command entry calls it. A refusal writes nothing.
   */
  updateRoutine(scope: string, botId: string, action: UpdateRoutineAction, now: number): Promise<void> {
    return this.routineCommand(scope, botId, now, commands => commands.update(updateDefinition(commands.list(), botId, action)));
  }
  /**
   * Owner API for a sealed routine of the Main Bot `botId` (#953), from the owner's member endpoint: adds version 1 with the
   * member's template, checked against the Bot's current execution template. A retry is a no-op while version 1 is the
   * definition. A refusal writes nothing.
   */
  createSealedRoutine(scope: string, botId: string, action: SealedRoutineAction, now: number): Promise<void> {
    return this.routineCommand(scope, botId, now, (commands, execution, state) => {
      const definition = sealedDefinition(commands.list(), botId, action, execution);
      commands.create(definition);
      // D9: a routine has its sealed thread from creation. A sealed routine's prompt is sealed, so the thread has the default title.
      addRoutineThread(state, botId, definition.id, undefined, now);
    });
  }
  /**
   * Owner API (#953): stages version `max(current, pending) + 1` of a sealed routine of the Main Bot `botId` with a new
   * template. A template sealed for another version throws `SealedRoutineVersionError`, and nothing is written. A retry is
   * a no-op while its version is current or staged, also after the Bot's Agent changed: the freeze then reports
   * `sealed_routine_agent_changed`.
   */
  resealRoutine(scope: string, botId: string, action: SealedRoutineAction, now: number): Promise<void> {
    return this.routineCommand(scope, botId, now, (commands, execution) => commands.update(resealDefinition(commands.list(), botId, action, execution)));
  }
  /** Owner API: pauses, resumes or completes a routine of the Main Bot `botId`. */
  setRoutineLifecycle(scope: string, botId: string, id: string, lifecycle: Routine['lifecycle'], now: number): Promise<void> {
    return this.routineCommand(scope, botId, now, commands => commands.lifecycle(owned(commands.list(), botId, id).definition.id, lifecycle));
  }
  private async routineCommand(scope: string, botId: string, now: number,
    run: (commands: ReturnType<typeof hostedRoutineCommands>, execution: ExecutionTemplate, state: CollaborationState) => void): Promise<void> {
    const key = storedKey(scope), config = await this.host(scope);
    return this.change(scope, undefined, async (state, _publish, client) => {
      // H has no Host-wide Bot id, so the caller names the acting Bot. Only the Main Bot owns this API.
      requireMain(state.team, botId);
      // A sealed routine seals the re-projected template of the scope config (#1358).
      applyModels(state, config.models);
      const slice = await loadSlice(client, key);
      run(hostedRoutineCommands(slice, now), state.team.bots[botId]!.execution, state);
      await writeSlice(client, key, slice);
      await switchDueVersions(client, key, now);
      return { value: undefined, outbox: [] };
    });
  }

  /**
   * Host API (#793 S14): adds a Host job routine to `scope`, checked by K4 against
   * the store's handlers. Host code calls it; no Bot command or entry reaches it. A refusal writes nothing.
   */
  addHostJobRoutine(scope: string, definition: HostJobRoutineDefinition, now: number): Promise<void> {
    return this.hostJobCommand(scope, now, commands => commands.create(definition));
  }
  /** Host API for a Host job: stages the next version, which switches once no old work is open. */
  updateHostJobRoutine(scope: string, definition: HostJobRoutineDefinition, now: number): Promise<void> {
    return this.hostJobCommand(scope, now, commands => commands.update(definition));
  }
  /** Host API for a Host job: pauses, resumes or completes it. A Bot routine id is refused. */
  setHostJobLifecycle(scope: string, id: string, lifecycle: Routine['lifecycle'], now: number): Promise<void> {
    return this.hostJobCommand(scope, now, commands => commands.lifecycle(id, lifecycle));
  }
  private hostJobCommand(scope: string, now: number, run: (commands: ReturnType<typeof hostJobCommands>) => void): Promise<void> {
    const key = storedKey(scope);
    return this.change(scope, undefined, async (_state, _publish, client) => {
      const slice = await loadSlice(client, key);
      run(hostJobCommands(slice, now, this.hostJobs));
      await writeSlice(client, key, slice);
      await switchDueVersions(client, key, now);
      return { value: undefined, outbox: [] };
    });
  }

  /**
   * Fires the due slot of routine `id` (#793 D2f-3, scheduler note §2.2), in one
   * transaction: the occurrence row, the routine's next slot, the supersede of its earlier untried intents and
   * the K8 routine Turn commit together, under the scope lock. The K8 `occurrence` command gets no record: the slot
   * is the replay guard. A routine that is not active, or whose slot is not due, is `skipped` with nothing written: another
   * pass fired it, or a command changed it.
   *
   * The fire can create execution, so the owner Bot's device must have an active H binding (#793 D2e), read from the state of
   * this transaction, as the sync builds the routine offer from it. Otherwise it throws `DeviceBindingError` and writes
   * nothing, and the slot stays due. The promotion checks the binding again. An archived or suspended (#1319) owner Bot skips
   * the fence: its routine Turn creates no execution, because the sync ends it before any freeze. A revoke and an archive are both
   * final, so with the fence that slot could never fire.
   *
   * A `bot-dream` routine records its open dream in this transaction. The sync decides whether to skip or promote it,
   * using K8's rule and the device binding of that transaction.
   *
   * A Host job routine (#793 S14) records its occurrence and its `host_job` outbox row, with no
   * K8 command and no fence: a Host job creates no execution. The outbox sender runs it.
   *
   * It runs no version switch: a fire leaves its new occurrence open, so K4 `versionSwitchDue` stays false for the routine.
   */
  fire(scope: string, id: string, now: number): Promise<'fired' | 'skipped'> {
    const key = storedKey(scope);
    return this.transaction(client => this.decideIn(client, key, undefined, async (state, publish) => {
      const slice = await loadSlice(client, key), routine = dueRoutine(slice, id, now);
      if (!routine) return { value: 'skipped' as const, outbox: [] };
      if (routine.definition.hostJob) {
        await writeSlice(client, key, slice, recordDue(slice, scope, routine, now).key);
        return { value: 'fired' as const, outbox: [] };
      }
      if (routine.definition.hostOccurrence?.type === BOT_DREAM) {
        const occurrence = recordDue(slice, scope, routine, now);
        recordDream(state, occurrenceRun(routine, occurrence), now);
        await writeSlice(client, key, slice, occurrence.key);
        return { value: 'fired' as const, outbox: [] };
      }
      const owner = (routine.definition.hostOccurrence?.input as BotRoutineInput | undefined)?.owner;
      const bot = owner === undefined ? undefined : state.team.bots[owner];
      if (!bot) throw new Error('Routine owner Bot not found');
      if (!inactive(bot)) await activeBinding(client, key, bot.execution.deviceId);
      const occurrence = recordDue(slice, scope, routine, now);
      const run = occurrenceRun(routine, occurrence);
      const result = await commitInStore(client, scope, state, { scope, commandId: occurrence.key, command: { kind: 'occurrence', key: occurrence.key } },
        false, { now: () => now, publish, occurrence: () => routineTurn(state, run) });
      await writeSlice(client, key, slice, occurrence.key);
      return { value: 'fired' as const, outbox: result.outbox };
    }), false);
  }

  /**
   * The schedule upkeep of the scope's routines (#793 D2f-3, scheduler note §2.6), under the scope lock. `start` re-plans an
   * active routine with no slot within the horizon. Both phases set `ok` on a `schedule_retrying` routine
   * whose slot is within the horizon. Then a staged version switches when it is due.
   */
  planRoutines(scope: string, now: number, phase: 'start' | 'pass'): Promise<void> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      await lockScope(client, key);
      const slice = await loadSlice(client, key);
      planSlice(slice, now, phase);
      await writeSlice(client, key, slice);
      await switchDueVersions(client, key, now);
    }, false);
  }

  /**
   * The SDK `agentMessage.consume` decision for one Agent message of `scope` (#793 D2c).
   * One transaction under the scope lock checks the frozen binding and the task's accepted reply, and commits the `message`
   * command. A scope with no row has no task, so it is refused with nothing written. A throw writes nothing and leaves the
   * SDK admission pending.
   */
  async consume(scope: string, input: AgentMessageInput, clock: () => number): Promise<MessageDecision> {
    const key = storedKey(scope);
    const refused: MessageDecision = { outcome: 'refused', reasonCode: 'unknown_task' };
    const exists = (client: PoolClient) => client.query('SELECT 1 FROM scope WHERE scope = $1', [key]).then(found => found.rows.length > 0);
    // The scope check runs alone first, so a scope that H does not have reads no Host config, and the config is read with no
    // connection held. The check in the transaction is the one that decides.
    if (!await this.transaction(exists, true)) return refused;
    const config = await this.host(scope);
    return this.transaction(async client => {
      if (!await exists(client)) return refused;
      // GK4B2-016: consume runs on bounded O(1)/O(open) row slices without scanning completed scope history.
      return this.decideInRows(
        client,
        key,
        messageCommandId(input),
        (tx, scopeKey, slice) => loadHostedConsumeSlice(tx, scope, scopeKey, slice, input.taskId, this.channel),
        (state, publish) => decideMessage(client, scope, state, input, this.ports(config, state, publish, clock), this.channel, this.hostIntentMessages),
      );
    }, false);
  }

  /**
   * The terminal transaction of one reconciled task of `scope` (#793 D2d): the outcome command, the
   * projections and the intent's conclusion commit together, under the scope lock. Returns the conclusion that it wrote,
   * or nothing when the intent already had one. A throw writes nothing.
   */
  async finish(scope: string, turnId: string, evidence: TaskEvidence, clock: () => number): Promise<Conclusion | undefined> {
    const config = await this.host(scope);
    const key = storedKey(scope);
    return this.transaction(client => this.decideInRows(
      client,
      key,
      evidence.terminal.envelope.task_id,
      (tx, scopeKey, slice) => loadHostedFinishSlice(tx, scopeKey, slice, turnId, evidence, this.channel),
      async (state, publish) => {
        const turn = turnForIntent(state.turns, turnId);
        const bot = turn && state.team.bots[turn.botId];
        const select = bot && evidence.terminal.envelope.type === 'task.complete'
          ? this.threadSelection(config, state, clock, bot.execution.deviceId, await deviceRefusals(client, key, [bot.execution.deviceId])) : undefined;
        const ports = this.ports(config, state, publish, clock);
        ports.resolveProvider = (botId, provider) => {
          if (!select) return undefined;
          const { providers, fallback } = select(botId);
          if (!providers.some(choice => choice.key === provider)) return undefined;
          return fallback ? { fallback } : {};
        };
        return decideFinish(client, scope, turnId, state, evidence, ports, this.channel, this.hostIntents, this.threadLink);
      },
    ), false);
  }

  /** ADR-057 D7: durable post-close cleanup intents ready for the deployment layer to unpin sessions and clean worktrees (O(open)). */
  readyThreadCleanups(scope: string): Promise<ThreadCleanupIntent[]> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      const head = await client.query<{ state_version: number }>('SELECT state_version FROM scope WHERE scope = $1', [key]);
      if (head.rows[0] && head.rows[0].state_version !== STORE_VERSION) throw new HostedStoreVersionError(head.rows[0].state_version);
      if (head.rows[0]) await refuseOldWouldDo(client, key);
      return listReadyThreadCleanupsFromRows(client, key);
    }, true);
  }

  /** ADR-057 D7: removes a completed post-close cleanup intent in O(1) after session unpin and worktree cleanup finish. */
  completeThreadCleanup(scope: string, cleanupId: string): Promise<boolean> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      await this.upsertScope(client, key);
      await lockScope(client, key);
      return deleteThreadCleanupRow(client, key, cleanupId);
    }, false);
  }

  /**
   * ADR-057 D4, D7: derives the per-Bot pinned reader session references from the committed state, matching L's
   * `pinThreadSessions`: open non-`main` threads with a `session` ordered by active status then latest Turn end time,
   * plus closed threads whose `waiting_turn` cleanup still awaits a running Turn, capped at `BOT_ACTIVE_THREADS_MAX`.
   */
  async readerSessionPins(scope: string): Promise<ReaderSessionPin[]> {
    const state = await this.read(scope);
    const pins: ReaderSessionPin[] = [];
    for (const bot of Object.values(state.team.bots)) {
      const threads = Object.values(state.threads).filter(thread => thread.botId === bot.id && thread.origin !== 'main');
      const sessions = threads.flatMap(thread => {
        if (!thread.session || thread.state !== 'open' || thread.review?.kind === 'park') return [];
        const facts = stateThreadFacts(state, thread.id);
        const status = threadStatus(thread, facts).status;
        const open = status === 'working' || status === 'needs_you' || status === 'waiting';
        const recent = facts.turns.reduce((last, turn) => Math.max(last, turn.endedAt ?? 0), thread.createdAt);
        return [{ ref: thread.session.sessionRef, open, recent }];
      });
      for (const cleanup of Object.values(state.threadCleanups ?? {})) {
        if (cleanup.botId === bot.id && cleanup.status === 'waiting_turn' && cleanup.session) {
          sessions.push({ ref: cleanup.session.sessionRef, open: true, recent: cleanup.closedAt });
        }
      }
      sessions.sort((a, b) => Number(b.open) - Number(a.open) || b.recent - a.recent);
      const sessionRefs = [...new Set(sessions.map(session => session.ref))].slice(0, ACTIVE_THREADS_MAX);
      pins.push({ botId: bot.id, deviceId: bot.execution.deviceId, agentRef: bot.execution.payload.agentRef, sessionRefs });
    }
    return pins;
  }

  /**
   * Host API (#955): the Host's own work in the scope's FIFOs, with Host authority.
   * One transaction under the scope lock saves the intent row with its handler name. Its outcome goes to that handler, never
   * to a Bot Turn. On a Bot's agentRef, it shares that Bot's FIFO. An exact replay returns the same intent, until compaction
   * removes the row. It refuses, with nothing written, a handler that the store does not have, a key that is a Bot Turn, a key
   * whose row has another handler or none, and every refusal of `freezeIntent`: another identity, a retired key, a retry
   * policy, and a device with no active H binding.
   */
  async enqueueHostIntent(scope: string, input: IntentInput, handler: string, clock: () => number): Promise<HostIntent> {
    if (!this.hostIntents.has(handler)) throw new Error(`Unknown Host intent handler: ${handler}`);
    if (input.execution.payload.messageEgress && !this.hostIntentMessages.has(handler)) {
      throw new Error(`Host intent handler ${handler} has no message handler`);
    }
    const scopeKey = storedKey(scope), key = storedKey(input.key);
    return this.change(scope, undefined, async (state, _publish, client) => {
      if (Object.hasOwn(state.turns, input.key)) throw new Error('Host intent identity conflict: the key is a Bot Turn');
      const prior = (await client.query<{ handler: string | null }>('SELECT handler FROM intent WHERE scope = $1 AND key = $2', [scopeKey, key])).rows[0];
      if (prior && prior.handler !== handler) throw new Error('Host intent identity conflict');
      const frozen = await freezeIntent(client, scope, { ...input, handler });
      const row = (await client.query<{ conclusion: Conclusion | null }>('SELECT conclusion FROM intent WHERE scope = $1 AND key = $2', [scopeKey, key])).rows[0]!;
      return { value: { key: input.key, taskId: frozen.taskId, ...(row.conclusion ? { conclusion: row.conclusion } : {}) }, outbox: [], now: clock() };
    });
  }

  /**
   * Records a terminal of `scope` that the reconciliation refused (#955): the reason goes to
   * the open intent's `last_error`, and a reason that differs from the stored one writes one audit line, so a stuck intent
   * adds one line and not one for each pass, in any number of processes.
   */
  async refuseTerminal(scope: string, error: IntentOutcomeError, clock: () => number): Promise<void> {
    await this.changeInRows(scope, undefined, async () => {}, async (state, _publish, client) => {
      const changed = await client.query(`UPDATE intent SET last_error = $3 WHERE scope = $1 AND key = $2 AND conclusion IS NULL
        AND last_error IS DISTINCT FROM $3`, [storedKey(scope), storedKey(error.key), `${error.code}: ${error.message}`]);
      if (changed.rowCount) state.audit.push(`Intent outcome refused ${error.code}: ${error.key} ${error.message}`.slice(0, 1024));
      return { value: undefined, outbox: [], now: clock() };
    });
  }

  /**
   * The settle of the owner's `failStuckIntent` (#955), after the reconciliation refused the terminal of `error.key`: in one
   * transaction under the scope lock, the open intent concludes `failed` with no terminal, its audit line is written, and a
   * staged routine version that is now due switches. A settled intent refuses with `Intent already settled`.
   */
  failIntent(scope: string, error: IntentOutcomeError, clock: () => number): Promise<void> {
    const scopeKey = storedKey(scope);
    return this.changeInRows(scope, undefined, async () => {}, async (state, _publish, client) => {
      const now = clock();
      const settled = await client.query(`UPDATE intent SET conclusion = 'failed', last_error = NULL WHERE scope = $1 AND key = $2
        AND conclusion IS NULL`, [scopeKey, storedKey(error.key)]);
      if (!settled.rowCount) throw new Error(`Intent already settled: ${error.key}`);
      state.audit.push(`Intent failed by owner ${error.code}: ${error.key} ${error.message}`.slice(0, 1024));
      await switchDueVersions(client, scopeKey, now);
      return { value: undefined, outbox: [], now };
    });
  }

  /**
   * Claims the one connector start of card `cardId` (ADR-058 D4), in one transaction under the scope lock, at the clock read
   * after the lock. A card that K8 `cardCallDue` still selects gets its run (`startCardRun`) with the run deadline of its
   * branch in `offer`, and the card index settles its row in the same transaction, so a start is never claimed twice. A card
   * whose branch the offer no longer has fails with no start. A row whose card is gone, or not due, settles with no start. A
   * crash after the claim leaves a running card, which the sync ends at its deadline with `CONNECTOR_OUTCOME_UNKNOWN`.
   */
  async claimCard(scope: string, cardId: string, fallbackOffer: CheckedOffer | undefined, clock: () => number): Promise<CardClaim> {
    const key = storedKey(scope), row = cardRowKey(cardId);
    // GK4B2-012 + #648: resolve the scope-specific authoritative offer from `this.host(scope)` BEFORE acquiring
    // a Postgres connection/lock (honoring the `HostedStoreOptions.host` no-connection-held contract).
    const config = await this.host(scope);
    const liveOffer = this.resolveOffer(config, fallbackOffer);
    return this.transaction(client => this.decideInRows<CardClaim>(
      client,
      key,
      undefined,
      (tx, scopeKey, slice) => loadHostedCardSlice(tx, scopeKey, slice, cardId, { loadRule: true, loadBot: true, offer: liveOffer }),
      async (state, publish) => {
        const now = clock(), card = state.cards[cardId];
        if (!card || !cardCallDue(card)) {
          await client.query(`UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'card' AND settled_at IS NULL`, [key, row, now]);
          return { value: { kind: 'none', changed: false }, outbox: [] };
        }
        const check = validateCardClaim(state, card, confirmableSpecOf(liveOffer, card.action.action), now);
        if (!check.ok) {
          const published = new Set<string>();
          const emit: Publish = (id, body) => { publish(id, body); published.add(id); };
          settleCardCall(card, { error: new Error(check.error) });
          card.outcome = { kind: 'not_run', reason: check.reason, error: check.error };
          recordCardResultTurn(state, card, emit);
          await client.query(`UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'card' AND settled_at IS NULL`, [key, row, now]);
          return { value: { kind: 'none', changed: true }, outbox: [...published].map(id => ({ kind: 'projection' as const, id })), now };
        }
        startCardRun(card, now, check.runDeadlineMs);
        return { value: { kind: 'start', card: { id: card.id, action: card.action.action, draft: card.action.draft, deadlineAt: card.run!.deadlineAt } },
          outbox: [], now };
      },
    ), false);
  }

  /**
   * Indexed cross-tenant O(due unknown cards) discovery via canonical `waking_rows (area, wake, tenant_id, key)`
   * (`GK4B2-019`, `GK4B3-010`, `GK4B3-013`, Settled #13).
   */
  async listUnknownCards(
    limit = 50,
    now?: number,
  ): Promise<Array<{ readonly scope: string; readonly cardId: string; readonly card: { readonly id: string; readonly action: string; readonly draft: Json } }>> {
    const rows = await inSchema(this.pool, this.schema, client => (
      now === undefined
        ? client.query<{ scope: string; body: string }>(
            `SELECT s.scope, r.body
             FROM extension_rows r
             JOIN scope s
               ON s.scope = r.tenant_id
             WHERE r.area = 'k8.card'
               AND r.wake IS NOT NULL
               AND s.state_version = $1
               AND s.switch_export IS NULL
               AND s.switch_import IS NULL
             ORDER BY r.wake, r.tenant_id, r.key
             LIMIT $2`,
            [STORE_VERSION, limit],
          )
        : client.query<{ scope: string; body: string }>(
            UNKNOWN_CARDS_DUE_SQL,
            [STORE_VERSION, limit, String(Math.max(0, Math.floor(now)))],
          )
    ), true);
    const out: Array<{ readonly scope: string; readonly cardId: string; readonly card: { readonly id: string; readonly action: string; readonly draft: Json } }> = [];
    for (const row of rows.rows) {
      const card = JSON.parse(row.body) as Card;
      if (card.outcome?.kind === 'unknown' && card.outcome.later.kind === 'open') {
        out.push({
          scope: JSON.parse(row.scope) as string,
          cardId: card.id,
          card: { id: card.id, action: card.action.action, draft: card.action.draft },
        });
      }
    }
    return out;
  }

  /**
   * Advances an unresolved `unknown` card's next lookup wake (`GK4B3-010`, `GK4B3-013`) so one unresolved
   * card never starves newer cards or other scopes on bounded sender batches; closes as `not_found_out`
   * once the 24h discovery deadline is reached.
   */
  deferUnknownCardFind(scope: string, cardId: string, clock: () => number, backoffMs: number): Promise<boolean> {
    return this.transaction(client => this.decideInRows(
      client,
      storedKey(scope),
      undefined,
      (tx, scopeKey, slice) => loadHostedCardSlice(tx, scopeKey, slice, cardId, { loadBot: false }),
      async (state) => {
        const now = clock();
        const card = state.cards[cardId];
        if (!card || card.outcome?.kind !== 'unknown' || card.outcome.later.kind !== 'open') {
          return { value: false, outbox: [], now };
        }
        const deadline = card.outcome.at + LATER_MS;
        if (now >= deadline) {
          card.outcome = { ...card.outcome, later: { kind: 'not_found_out', at: now } };
          return { value: true, outbox: [], now };
        }
        const prevWake = card.outcome.later.nextFindAt ?? card.outcome.at;
        const nextFindAt = Math.min(deadline, Math.max(now + Math.max(1, backoffMs), prevWake + 1));
        card.outcome = { ...card.outcome, later: { kind: 'open', nextFindAt } };
        return { value: false, outbox: [], now };
      },
    ), false);
  }

  /**
   * Scope-locked first-result commit for a late `connector.find` lookup on an `unknown` card (`GK4B2-019`, Settled #13).
   * Atomically writes the learned outcome + distinct `card:<id>:learned` projection WITHOUT creating another `action_result` Turn;
   * at or beyond the 24h cutoff (`GK4B2-018`), closes as `not_found_out` and rejects the late result.
   */
  reconcileUnknownCard(scope: string, cardId: string, outcome: CardSettle, clock: () => number): Promise<boolean> {
    return this.transaction(client => this.decideInRows(
      client,
      storedKey(scope),
      undefined,
      (tx, scopeKey, slice) => loadHostedCardSlice(tx, scopeKey, slice, cardId, { loadBot: false }),
      async (state, publish) => {
        const now = clock();
        const card = state.cards[cardId];
        const ok = recordCardLaterOutcome(card, outcome, now);
        if (!ok || !card) return { value: false, outbox: [], now };
        const projectionId = `card:${card.id}:learned`;
        publish(projectionId, JSON.parse(JSON.stringify(card)) as Json);
        return { value: true, outbox: [{ kind: 'projection' as const, id: projectionId }], now };
      },
    ), false);
  }

  /**
   * A claimed start that did not take the card over (ADR-058 D4): a throw fails the card with its error, and a start timeout
   * ends it with `CONNECTOR_OUTCOME_UNKNOWN` as `start_timeout`. It writes only while the card still runs; returns whether it
   * wrote. Commits the card conclusion, projection, and `action_result` Turn in ONE transaction (Correction #13).
   */
  failCardStart(scope: string, cardId: string, failure: CardStartFailure, clock: () => number): Promise<boolean> {
    return this.transaction(client => this.decideInRows(
      client,
      storedKey(scope),
      undefined,
      (tx, scopeKey, slice) => loadHostedCardSlice(tx, scopeKey, slice, cardId, { loadBot: true }),
      async (state, publish) => {
        const card = state.cards[cardId];
        if (!card || !cardRunning(card)) return { value: false, outbox: [] };
        const now = clock();
        const published = new Set<string>();
        const emit: Publish = (id, body) => { publish(id, body); published.add(id); };
        if ('end' in failure) endCardRun(card, failure.end, now, state, emit);
        else settleCardCall(card, { error: failure.error }, state, emit);
        return { value: true, outbox: [...published].map(id => ({ kind: 'projection' as const, id })), now };
      },
    ), false);
  }

  /**
   * The Host's `settleCard` (ADR-058 D4): the connector reports the end of a card's effect. One transaction under the scope
   * lock applies K8 `settleCardRun` at the clock read after the lock, committing the settled card, its projection, and its
   * `action_result` Turn together (Correction #13). A settle of a card that is not running, or one at or after its run
   * deadline, is refused.
   */
  settleCard(scope: string, cardId: string, outcome: CardSettle, clock: () => number): Promise<CardSettleResult> {
    return this.transaction(client => this.decideInRows(
      client,
      storedKey(scope),
      undefined,
      (tx, scopeKey, slice) => loadHostedCardSlice(tx, scopeKey, slice, cardId, { loadBot: true }),
      async (state, publish) => {
        const now = clock();
        const published = new Set<string>();
        const emit: Publish = (id, body) => { publish(id, body); published.add(id); };
        return {
          value: settleCardRun(state.cards[cardId], outcome, now, state, emit),
          outbox: [...published].map(id => ({ kind: 'projection' as const, id })),
          now,
        };
      },
    ), false);
  }

  /**
   * Claims the Host job of occurrence `occurrenceKey` (#793 S14), in one transaction under the scope lock, at the clock read
   * after the lock: the row takes a try and a lease before the handler runs. A claim
   * whose lease passed runs the job again, so a handler runs at least once. A row whose
   * occurrence is no longer open settles with no run.
   */
  claimHostJob(scope: string, occurrenceKey: string, clock: () => number, leaseMs: number): Promise<HostJobClaim> {
    const key = storedKey(scope), row = hostJobRowKey(occurrenceKey);
    return this.transaction(async (client): Promise<HostJobClaim> => {
      await lockScope(client, key);
      const now = clock(), slice = await loadSlice(client, key);
      const occurrence = Object.hasOwn(slice.state.occurrences, occurrenceKey) ? slice.state.occurrences[occurrenceKey]! : undefined;
      if (!occurrence?.job || occurrence.intentId || occurrence.conclusion) {
        await client.query(`UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'host_job' AND settled_at IS NULL`, [key, row, now]);
        return { kind: 'none' };
      }
      const hostJob = slice.state.routines[hash(occurrence.routineId)]?.definition.hostJob;
      if (!hostJob) throw new Error('Invalid pending Host job');
      const claimed = await client.query<{ tries: number }>(`UPDATE outbox SET tries = tries + 1, next_at = $3 + $4
        WHERE scope = $1 AND key = $2 AND kind = 'host_job' AND settled_at IS NULL AND next_at <= $3 RETURNING tries`, [key, row, now, leaseMs]);
      const tries = claimed.rows[0]?.tries;
      if (tries === undefined) return { kind: 'none' };
      return { kind: 'run', tries, run: { ...structuredClone(hostJob), occurrenceKey, routineId: occurrence.routineId,
        definitionVersion: occurrence.definitionVersion, trigger: structuredClone(occurrence.trigger), attempt: tries } };
    }, false);
  }

  /**
   * Writes the outcome of one Host job run (#793 S14), in one transaction under the scope lock, fenced by the claim's `tries`:
   * a settle after another claim took the row writes nothing and returns false. A summary is stored and concludes the
   * occurrence `succeeded`; a result with `execution` stores its summary and concludes it `failed`, with
   * `host_job_execution_unsupported` as the row's error, and nothing is promoted, superseded or not (owner Q4 A). Either
   * settles the row, then a staged version switches when it is due. An error keeps the occurrence pending and the row waits
   * `backoffMs`.
   */
  settleHostJob(scope: string, occurrenceKey: string, tries: number, outcome: HostJobOutcome, clock: () => number, backoffMs: number): Promise<boolean> {
    const key = storedKey(scope), row = hostJobRowKey(occurrenceKey);
    return this.transaction(async client => {
      await lockScope(client, key);
      const now = clock();
      if ('error' in outcome) {
        const failed = await client.query(`UPDATE outbox SET last_error = $4, next_at = $5 WHERE scope = $1 AND key = $2 AND tries = $3
          AND settled_at IS NULL`, [key, row, tries, errorText(outcome.error), now + backoffMs]);
        return failed.rowCount === 1;
      }
      const settled = await client.query(`UPDATE outbox SET settled_at = $4, last_error = $5 WHERE scope = $1 AND key = $2 AND tries = $3
        AND settled_at IS NULL`, [key, row, tries, now, outcome.unsupported ? HOST_JOB_EXECUTION_UNSUPPORTED : null]);
      if (settled.rowCount !== 1) return false;
      const concluded = await client.query(`UPDATE occurrence SET job = $3::json, conclusion = $4 WHERE scope = $1 AND key = $2 AND job IS NOT NULL
        AND conclusion IS NULL`, [key, storedKey(occurrenceKey), JSON.stringify({ summary: outcome.summary }), outcome.unsupported ? 'failed' : 'succeeded']);
      if (concluded.rowCount !== 1) throw new Error('Invalid pending Host job');
      await switchDueVersions(client, key, now);
      return true;
    }, false);
  }

  /**
   * Claims the Agent home operation `sequence` (#793 S13), in one transaction under the scope lock, at the clock read after the
   * lock. K8 `homeHead` decides: the operation must be its Bot's oldest pending one, and the Bot must have
   * no intent row with no conclusion. A pending operation that is not a head waits `backoffMs` (never earlier). A head takes
   * a lease (`next_at = now + leaseMs`); the entity is the fence, so `tries` stays 0. A row whose operation is gone or
   * settled settles with no call. While the operation's device refuses new home writes (#957: its switch away from H is
   * open), an operation that was never sent waits `backoffMs` too, and a sent one is read back with no new enqueue
   * (`settleHome`).
   */
  claimHome(scope: string, sequence: number, clock: () => number, leaseMs: number, backoffMs: number): Promise<HomeClaim> {
    const key = storedKey(scope), row = homeRowKey(sequence);
    return this.transaction(client => this.decideIn<HomeClaim>(client, key, undefined, async state => {
      const now = clock(), op = state.team.homeOperations.find(o => o.sequence === sequence);
      if (!op || op.status !== 'pending') {
        await client.query(`UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'home' AND settled_at IS NULL`, [key, row, now]);
        return { value: { kind: 'none' }, outbox: [] };
      }
      const busy = (await client.query<{ busy: boolean }>(`SELECT EXISTS (SELECT 1 FROM intent WHERE scope = $1 AND conclusion IS NULL
        AND input->'payload'->'agentRef'->>'agentId' = $2) AS busy`, [key, op.botId])).rows[0]!.busy;
      // A write that was never sent waits while its device refuses new home writes: it has nothing to read back.
      const unsent = !op.sent && await refusesHomeWrites(client, key, op.request.deviceId);
      if (unsent || !homeHead(state.team, sequence, botId => botId === op.botId && busy)) {
        await client.query('UPDATE outbox SET next_at = GREATEST(next_at, $3) WHERE scope = $1 AND key = $2 AND settled_at IS NULL', [key, row, now + backoffMs]);
        return { value: { kind: 'none' }, outbox: [] };
      }
      const leased = await client.query(`UPDATE outbox SET next_at = $3 + $4
        WHERE scope = $1 AND key = $2 AND kind = 'home' AND settled_at IS NULL AND next_at <= $3`, [key, row, now, leaseMs]);
      if (!leased.rowCount) return { value: { kind: 'none' }, outbox: [] };
      return { value: { kind: 'flush', op: structuredClone(op), retries: op.retries.length, lease: now + leaseMs }, outbox: [] };
    }), false);
  }

  /**
   * Settles one Agent home flush step (#793 S13) with the K8 rule, in one transaction under the scope lock: a terminal runs
   * `applyHomeTerminal` (its projection reaches the outbox), a retry runs `planHomeRetry` and returns the request to enqueue,
   * an error runs `failHomeFlush`. It applies only while the operation is pending with `retries` retries; otherwise it writes
   * nothing and returns `undefined`. It returns the retry count after the step, the fence of the next step. The home index
   * writes the row's `next_at` or `settled_at` in the same transaction. A retry that plans an enqueue then puts `next_at`
   * back to the claim's `lease`: the enqueue runs after this transaction, and no other sender may claim the row before
   * `homeEnqueued` publishes the new `retryAt`.
   */
  settleHome(scope: string, sequence: number, retries: number, step: HomeStep, clock: () => number, lease: number):
    Promise<{ retries: number; enqueue?: HomeOperation['request'] } | undefined> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      const settled = await this.settleHomeIn(client, key, sequence, retries, step, clock);
      if (settled?.enqueue) await setHomeDue(client, key, homeRowKey(sequence), lease);
      return settled;
    }, false);
  }
  private settleHomeIn(client: PoolClient, key: string, sequence: number, retries: number, step: HomeStep, clock: () => number) {
    return this.decideIn(client, key, undefined, async (state, publish) => {
      const now = clock(), op = state.team.homeOperations.find(o => o.sequence === sequence);
      if (!op || op.status !== 'pending' || op.retries.length !== retries) return { value: undefined, outbox: [] };
      const published = new Set<string>();
      let enqueue: HomeOperation['request'] | undefined;
      if ('terminal' in step) applyHomeTerminal(state, op, step.terminal, (id, body) => { publish(id, body); published.add(id); });
      else if ('retry' in step) {
        // The mark comes before the first send, in the transaction that plans it, so a crash or a failed send still counts the
        // write as sent (K8 `HomeOperation.sent`). A device that refuses new home writes gets no enqueue: the row waits.
        if (!await refusesHomeWrites(client, key, op.request.deviceId)) {
          op.sent = true;
          enqueue = structuredClone(planHomeRetry(op, now));
        }
      }
      else failHomeFlush(op, step.error);
      return { value: { retries: op.retries.length, ...enqueue ? { enqueue } : {} }, outbox: [...published].map(id => ({ kind: 'projection' as const, id })), now };
    });
  }

  /**
   * K8 `homeEnqueued` after the enqueue of the operation's latest request (#793 S13), fenced like `settleHome`. It ends the
   * flush's lease: the row is due at the operation's `retryAt`. Returns false when the operation moved on.
   */
  homeEnqueued(scope: string, sequence: number, retries: number, clock: () => number): Promise<boolean> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      const retryAt = await this.decideIn(client, key, undefined, async state => {
        const now = clock(), op = state.team.homeOperations.find(o => o.sequence === sequence);
        if (!op || op.status !== 'pending' || op.retries.length !== retries) return { value: undefined, outbox: [] };
        homeEnqueued(op, now);
        return { value: op.retryAt!, outbox: [], now };
      });
      if (retryAt === undefined) return false;
      await setHomeDue(client, key, homeRowKey(sequence), retryAt);
      return true;
    }, false);
  }

  /**
   * One K8 retention call on `scope` (#793 D2g, #798), in one transaction under the scope lock: the acknowledged roots move
   * into `archived_row`, their ids are retired in `retired_identity`, and the moved command records answer replays until
   * they expire. A refusal or a throw writes nothing. A scope with no row has no rows to retain, so the rule runs on the
   * empty state.
   */
  retain(scope: string, input: RetentionInput, limits: RetentionLimits): Promise<RetentionResult> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      if (!(await client.query('SELECT 1 FROM scope WHERE scope = $1', [key])).rowCount) return decideRetention(client, key, stateOf({}), input, limits);
      return this.decideIn(client, key, undefined, async state => ({ value: await decideRetention(client, key, state, input, limits), outbox: [] }));
    }, false);
  }

  /**
   * Operator compaction of settled intent rows on `scope` (#793 S8): never automatic. In one transaction
   * under the scope lock, the K8 veto `compactVeto` checks each acknowledged Turn, and each settled intent row leaves with a
   * permanent intent tombstone (kind `intent`, `hash(turnId)`) in `retired_identity`. A Turn id with no row counts as
   * already compacted when its intent tombstone exists. A routine intent is refused. A refusal or a throw writes nothing.
   * A scope with no row has no intents.
   */
  compactIntents(scope: string, input: IntentCompactionInput): Promise<IntentCompaction> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      if (!(await client.query('SELECT 1 FROM scope WHERE scope = $1', [key])).rowCount) {
        // No scope row means no intent and no tombstone (`retired_identity` references `scope`), so no lock is needed.
        if (acknowledgedTurnIds(input).length) throw new Error('Acknowledged intent not found');
        return { compactedIntents: 0, alreadyCompactedIntents: 0 };
      }
      return this.decideIn(client, key, undefined, async state => ({ value: await decideCompaction(client, key, state, input), outbox: [] }));
    }, false);
  }

  /**
   * Binds a device of `scope` to H (#793 D2e) and returns its mode revision. A second bind changes nothing. A revoked
   * device id throws `DeviceBindingError` (#793 O1 option A).
   */
  bindDevice(scope: string, deviceId: string): Promise<number> {
    // Through the state transaction, so a bind that frees a held Turn writes the scope's due time with it (#956).
    return this.change(scope, undefined, async (_state, _publish, client) => ({ value: await bindDevice(client, storedKey(scope), deviceId), outbox: [] }));
  }

  /**
   * Revokes a device id of `scope` for good, and raises its mode revision. A second revoke changes nothing. An id that was
   * never bound, also in a new scope, gets a revoked tombstone row.
   */
  revokeDevice(scope: string, deviceId: string, revokedAt: number): Promise<void> {
    return this.change(scope, undefined, async (_state, _publish, client) => {
      await revokeDevice(client, storedKey(scope), deviceId, revokedAt);
      return { value: undefined, outbox: [] };
    });
  }

  /**
   * Opens the owner switch of a device away from H to `target` L (§4.1, #957): the durable freeze, on the expected mode
   * revision. It raises the revision and returns the row read back in the same transaction. From its commit, every write
   * that can create execution for the device throws `DeviceSwitchingError`, and the sync holds the Turns of its Bots. H
   * becomes the owner of an L domain only through `importScope` and `commitImport` (#975).
   */
  beginSwitch(scope: string, deviceId: string, target: 'L', expectedRevision: number): Promise<DeviceBinding> {
    return this.change(scope, undefined, async (_state, _publish, client) =>
      ({ value: await beginSwitch(client, storedKey(scope), deviceId, target, expectedRevision), outbox: [] }));
  }

  /**
   * The drain of a device that H is switching away from (#957): its open work, and with `cancel` the cancel of each item
   * first. Open work is the
   * open intent rows that run on the device, and for the Bots on the device the Turns that are not concluded (held, queued
   * and routine Turns), the open input batches and the Agent home writes to the device that were
   * sent and have no terminal readback. An unsent home write moves with the state export. A cancel uses K8
   * `cancel_turn` for a Turn or a batch, and the
   * K4 cancel for an intent with no Turn. A tried intent concludes only from SDK evidence, so it stays open until the
   * reconciler concludes it. A sent home write is never cancelled: its readback settles it. The drain waits for nothing: the caller syncs the scope,
   * which concludes the cancelled Turns, and calls it again.
   * Returns the work that is still open, and each cancel that threw.
   */
  async drainDevice(scope: string, deviceId: string, expectedRevision: number, options: { cancel?: boolean }, clock: () => number):
    Promise<{ open: DeviceWork; failed: Array<{ id: string; error: unknown }> }> {
    const key = storedKey(scope), failed: Array<{ id: string; error: unknown }> = [];
    // Every transaction of the drain checks the open switch on its revision under the scope lock, so a drain that an abort
    // or a commit overtook stops with the switch refusal (`not_switching`) and cancels nothing more.
    const owned = async (client: PoolClient) => { await openSwitch(client, key, deviceId, expectedRevision); };
    const work = await this.change(scope, undefined, async (state, _publish, client) => {
      await owned(client);
      return { value: await openWork(client, key, state, deviceId), outbox: [] };
    });
    if (!options.cancel) return { open: work, failed };
    const state = await this.read(scope);
    const each = async (id: string, cancel: () => Promise<unknown>) => {
      try { await cancel(); }
      catch (error) { if (error instanceof DeviceSwitchRefusedError) throw error; failed.push({ id, error }); }
    };
    for (const id of [...work.turns, ...work.batches]) {
      // `cancel_turn` is a keyless K8 command: it keeps no record, and a second cancel of a concluded Turn changes nothing.
      await each(id, () => this.commitWith(scope, { scope, commandId: randomUUID(), command: { kind: 'cancel_turn', turnId: id } }, clock,
        undefined, undefined, owned));
    }
    for (const id of work.intents.filter(id => !turnForIntent(state.turns, id))) {
      await each(id, () => this.change(scope, undefined, async (_state, _publish, client) => {
        await owned(client);
        return { value: await cancelIntent(client, scope, id, clock()), outbox: [] };
      }));
    }
    const open = await this.transaction(async client => openWork(client, key, await this.snapshot(client, key), deviceId), true);
    return { open, failed };
  }

  /**
   * Step 3 of a switch away from H (#975): seals the whole scope into a switch export, once each device in `devices` has an
   * open switch away from H at its revision and no open work. The export must name the device of every live Bot. It
   * refuses a pending projection (the sender flushes it first), a card connector call in flight, a pending Host job, and
   * every other state the format refuses (`SwitchExportError`). From the export on, no transaction that locks the scope
   * commits (`SwitchExportedError`), except `commitSwitch` and `abortSwitch`, so the commit away can check that the scope
   * still holds what was exported. Returns the document; `clock` gives its export time.
   */
  exportScope(scope: string, devices: ReadonlyArray<{ deviceId: string; expectedRevision: number }>, clock: () => number): Promise<SwitchExport> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      const prior = await this.exportMark(client, key);
      if (prior) throw new SwitchExportedError(prior.digest);
      const state = await this.snapshot(client, key);
      for (const { deviceId, expectedRevision } of devices) await this.awayFromH(client, key, state, deviceId, expectedRevision);
      const exportedAt = clock();
      const content = await hostedSwitchContent(client, scope, state, { source: 'H', domain: scope, exportedAt,
        devices: devices.map(({ deviceId, expectedRevision }) => ({ deviceId, frozenRevision: expectedRevision })) });
      // A pending Host job would run while the export waits for its commit.
      if (content.outbox.length) {
        throw new SwitchExportError('open_work', `Switch export source: Host job ${content.outbox[0]!.occurrenceKey} is pending; let it run first`);
      }
      const document = sealSwitchExport(content);
      const mark: SwitchExportMark = { digest: document.manifest.digest, exportedAt, devices: document.devices.map(device => ({ ...device })) };
      await client.query('UPDATE scope SET switch_export = $2::json WHERE scope = $1', [key, JSON.stringify(mark)]);
      return document;
    }, false);
  }

  /**
   * Commits the open switch of a device away from H on its frozen revision (#957): L becomes the owner mode, the revision
   * rises, and the freeze ends.
   *
   * The new owner imported and verified the export first (#975): `receipt` must be the digest of this scope's
   * export, and `deviceId` at `expectedRevision` one of its devices. Every device of the export then moves to L in this one
   * transaction, each on its frozen revision and only with no open work, whatever its age (§4.1 gives no timeout path),
   * so a domain is never split between the owners. The scope is sealed again under the export's header and must give the
   * same digest. The export mark stays, so H keeps writing nothing to the scope. After a commit to L, every H write that
   * can create execution for a device refuses with the `mode` reason. Returns the record of `deviceId`.
   */
  commitSwitch(scope: string, deviceId: string, expectedRevision: number, receipt: string): Promise<DeviceBinding> {
    const key = storedKey(scope);
    return this.change(scope, undefined, async (state, _publish, client) => {
      const mark = await this.exportMark(client, key);
      // The device checks first, so a device that is not ready refuses the same way with or without an export.
      await this.awayFromH(client, key, state, deviceId, expectedRevision);
      if (!mark) throw new Error('This scope has not been exported for a switch');
      if (mark.digest !== receipt) throw new Error(`The receipt ${receipt} is not this scope's export ${mark.digest}`);
      if (!mark.devices.some(device => device.deviceId === deviceId && device.frozenRevision === expectedRevision)) {
        throw new Error(`Device ${deviceId} at revision ${expectedRevision} is not a device of the export`);
      }
      const now = sealSwitchExport(await hostedSwitchContent(client, scope, state,
        { source: 'H', domain: scope, devices: mark.devices, exportedAt: mark.exportedAt }));
      if (now.manifest.digest !== mark.digest) throw new Error(`The scope changed after its export: ${now.manifest.digest}, not ${mark.digest}`);
      let committed: DeviceBinding | undefined;
      for (const device of mark.devices) {
        await this.awayFromH(client, key, state, device.deviceId, device.frozenRevision);
        const binding = await endSwitch(client, key, device.deviceId, device.frozenRevision, 'commit');
        if (device.deviceId === deviceId) committed = binding;
      }
      return { value: committed!, outbox: [] };
    });
  }

  /**
   * Ends the open switch of a device on its frozen revision and keeps the old owner (#957): a failed export or verification.
   * An abort of a device of the scope's export ends the export (#975), and the new owner discards its import. After the
   * commit away every device of the export is owned by L, so none aborts.
   */
  abortSwitch(scope: string, deviceId: string, expectedRevision: number): Promise<DeviceBinding> {
    const key = storedKey(scope);
    return this.change(scope, undefined, async (_state, _publish, client) => {
      const mark = await this.exportMark(client, key), binding = await endSwitch(client, key, deviceId, expectedRevision, 'abort');
      if (mark?.devices.some(device => device.deviceId === deviceId)) await client.query('UPDATE scope SET switch_export = NULL WHERE scope = $1', [key]);
      return { value: binding, outbox: [] };
    });
  }

  /**
   * Step 2 of a switch to H (#975): writes an L export into the new scope `scope` and verifies it in the same transaction.
   * The document must verify and come from L, and `scope` must have no row yet (a switch to H opens a new scope). Each
   * device of the export gets a row in mode L at revision 1, owned by the old owner, and the scope gets the import record
   * `scope.switch_import`. Before the transaction commits, the scope is read back with `hostedSwitchContent` under the
   * document's header and must seal to the document's digest; otherwise it throws `SwitchExportError` with `manifest` and
   * writes nothing. From the import until `commitImport`, no transaction that locks the scope commits
   * (`SwitchImportedError`), and every scan leaves it out, so no work runs on it. Returns the receipt the old owner commits
   * away on. `clock` gives the settle time of a concluded Host job's outbox row.
   */
  async importScope(scope: string, document: SwitchExport, clock: () => number): Promise<SwitchReceipt> {
    const manifest = verifySwitchExport(document);
    if (document.source !== 'L') throw new SwitchExportError('invalid', `An H owner imports only an L export, not one from ${document.source}`);
    const key = storedKey(scope), devices = document.devices.map(device => device.deviceId);
    return this.transaction(async client => {
      const created = await client.query('INSERT INTO scope (scope, state_version) VALUES ($1, $2) ON CONFLICT (scope) DO NOTHING',
        [key, STORE_VERSION]);
      if (!created.rowCount) throw new Error(`A switch import needs a new scope: ${scope} exists`);
      const now = clock();
      await this.decideIn(client, key, undefined, async (state, _publish, locked) => {
        await lockScope(locked, key, 'switch');
        // The document's state in its own key order, which the frame keeps and the digest covers.
        for (const field of Object.keys(state)) delete (state as unknown as Record<string, unknown>)[field];
        Object.assign(state, structuredClone(document.collaboration));
        await writeSwitchRows(locked, scope, document, now);
        return { value: undefined, outbox: [], now };
      });
      const mark: SwitchImportMark = { digest: manifest.digest, devices };
      await client.query('UPDATE scope SET switch_import = $2::json WHERE scope = $1', [key, JSON.stringify(mark)]);
      const back = sealSwitchExport(await hostedSwitchContent(client, scope, await this.snapshot(client, key),
        { source: document.source, domain: document.domain, devices: document.devices, exportedAt: document.exportedAt })).manifest.digest;
      if (back !== manifest.digest) throw new SwitchExportError('manifest', `The imported scope reads back as ${back}, not ${manifest.digest}`);
      return { digest: manifest.digest, devices };
    }, false);
  }

  /**
   * Step 4 of a switch to H, after the old owner committed away on the receipt: H owns each device of the import, at
   * revision 2, and the import record is deleted, so work runs on the scope from then on. Only the import of this digest
   * commits, and only while each of its devices is as the import wrote it.
   */
  commitImport(scope: string, digest: string): Promise<void> {
    const key = storedKey(scope);
    // Through the state transaction, so the scope's due time is written for the owned devices (a held Turn is due at once).
    return this.change(scope, undefined, async (_state, _publish, client) => {
      const record = await this.importMark(client, key);
      if (record.digest !== digest) throw new Error(`The switch import is ${record.digest}, not ${digest}`);
      for (const id of record.devices) {
        const moved = await client.query(`UPDATE device_binding SET mode = 'H', mode_revision = 2 WHERE scope = $1 AND device = $2 AND mode = 'L'
          AND mode_revision = 1 AND switching IS NULL AND revoked_at IS NULL`, [key, storedKey(id)]);
        if (!moved.rowCount) throw new Error(`Device ${id} is not an imported device`);
      }
      await client.query('UPDATE scope SET switch_import = NULL WHERE scope = $1', [key]);
      return { value: undefined, outbox: [] };
    });
  }

  /**
   * Deletes an import that was not committed, when the switch does not go ahead: every row of the scope and the scope row,
   * in one transaction. A committed scope has no import record, so it is refused. No work ran on the import.
   */
  discardImport(scope: string): Promise<void> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      await this.importMark(client, key);
      for (const table of ['extension_places', 'extension_rows', 'queues', 'requests', 'runs']) {
        await client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [key]);
      }
      for (const table of ['intent_execution', 'occurrence', 'routine', 'intent', 'outbox', 'command', 'device_binding',
        'retired_identity', 'archived_row', 'scope']) await client.query(`DELETE FROM ${table} WHERE scope = $1`, [key]);
    }, false);
  }

  /**
   * Takes the scope lock as a switch step (#975), which the switch fence lets commit, and reads the export mark. A scope with
   * an uncommitted import takes no switch away: it throws `SwitchImportedError`.
   */
  private async exportMark(client: PoolClient, key: string): Promise<SwitchExportMark | undefined> {
    const { exported, imported } = await switchRecords(client, key);
    if (imported) throw new SwitchImportedError(imported.digest);
    return exported;
  }
  /** Takes the scope lock as a switch step (#975) and reads the import record. Throws when the scope holds none. */
  private async importMark(client: PoolClient, key: string): Promise<SwitchImportMark> {
    const { imported } = await switchRecords(client, key);
    if (!imported) throw new Error('This scope holds no switch import record');
    return imported;
  }
  /** A device whose open switch away from H, at its frozen revision, has no open work left. Throws `DeviceSwitchRefusedError`. */
  private async awayFromH(client: PoolClient, key: string, state: CollaborationState, deviceId: string, expectedRevision: number): Promise<void> {
    await openSwitch(client, key, deviceId, expectedRevision);
    const work = await openWork(client, key, state, deviceId);
    if (Object.values(work).some(items => items.length)) {
      throw new DeviceSwitchRefusedError(deviceId, 'open_work', `Device ${deviceId} still has open work: ${JSON.stringify(work)}`);
    }
  }

  /**
   * D1 and D3 of one delivery outbox row (#793 D2b-out-2), in one transaction under the scope lock, with the K8 rules:
   * - a `sending` entity whose lease (`next_at`) has passed becomes `unknown` (`interrupted`);
   * - an `unknown` entity asks for a readback when the channel has one;
   * - a due `pending` entity takes its route, or is refused (`refuseRoute`, whose push fallback the index picks up), or is
   *   claimed (`startDelivery`) with a lease. The claim commits before the send, and the route stays in memory.
   * A readback claim takes the same lease. `clock` is read after the scope lock, so a claim that waited for the lock takes its
   * lease from the time it holds it. An unsettled row whose entity is not in the state throws: retention archives a delivery
   * only after its row settled, so it is drift.
   */
  claimDelivery(scope: string, id: string, clock: () => number, times: DeliveryTimes): Promise<DeliveryClaim> {
    const key = storedKey(scope), rowKey = storedKey(id);
    return this.transaction(async client => {
      let nextAt: number | undefined;
      const claim = await this.decideInRows(
        client,
        key,
        undefined,
        async (tx, scopeKey, slice) => {
          await loadHostedSliceKeys(tx, scopeKey, slice, [{ area: 'k8.delivery', key: id }]);
          await loadHostedSliceByPlace(tx, scopeKey, slice, 'k8.push_route', 'active', '');
          const row = slice.state.channel?.deliveries[id];
          if (row) {
            if (row.route.kind === 'reply') {
              await loadHostedSliceKeys(tx, scopeKey, slice, [{ area: 'k8.inbound', key: row.route.inboundId }]);
            } else {
              await loadHostedSliceKeys(tx, scopeKey, slice, [{ area: 'k8.push_route', key: row.route.pushRouteId }]);
            }
          }
        },
        async (state): Promise<Decision<DeliveryClaim>> => {
          const now = clock();
          const done = (value: DeliveryClaim): Decision<DeliveryClaim> => ({ value, outbox: [], now });
          const index = (await client.query<{ next_at: string; settled_at: string | null }>(`SELECT next_at::text, settled_at::text FROM outbox
            WHERE scope = $1 AND key = $2 AND kind = 'delivery'`, [key, rowKey])).rows[0];
          if (!index) throw new Error('Delivery outbox row not found');
          if (index.settled_at !== null) return done({ kind: 'none' });
          const deliveries = state.channel?.deliveries, row = deliveries && Object.hasOwn(deliveries, id) ? deliveries[id]! : undefined;
          if (!row) {
            if (await archivedRow(client, key, 'deliveries', id) === undefined) throw new Error('Delivery not found');
            throw new Error('Delivery outbox row unsettled for an archived entity');
          }
          if (row.state === 'sending') {
            if (Number(index.next_at) > now) return done({ kind: 'none' });
            recoverDelivery(row);
            nextAt = times.readback ? now : now + UNKNOWN_WAIT_MS;
            return done({ kind: 'moved' });
          }
          if (row.state === 'unknown') {
            // Another sender's readback holds the row until its lease passes, and a row that waits is not due yet.
            if (Number(index.next_at) > now) return done({ kind: 'none' });
            if (times.readback) {
              nextAt = now + times.leaseMs;
              return done({ kind: 'readback', attempt: row.attempts, lease: nextAt });
            }
            nextAt = now + UNKNOWN_WAIT_MS;
            return done({ kind: 'moved' });
          }
          if (row.state !== 'pending' || (row.nextAttemptAt ?? 0) > now) return done({ kind: 'none' });
          const route = deliveryRoute(state, row, now);
          if (!route) { refuseRoute(state, row); return done({ kind: 'moved' }); }
          if (!startDelivery(row, now)) return done({ kind: 'none' });
          nextAt = now + times.leaseMs;
          return done({ kind: 'send', attempt: row.attempts, route, body: row.body });
        },
      );
      if (nextAt !== undefined) await client.query('UPDATE outbox SET next_at = $3 WHERE scope = $1 AND key = $2', [key, rowKey, nextAt]);
      return claim;
    }, false);
  }

  /**
   * D5 of one delivery (#793 D2b-out-2): the K8 settle of send attempt `attempt`, fenced by that attempt, then the K8 reply
   * token cleanup of the scope, in one transaction under the scope lock. A move into `unknown` sets the row's readback time.
   */
  finishDelivery(scope: string, id: string, attempt: number, outcome: { result: SendResult } | { code: 'send_timeout' | 'send_failed' },
    clock: () => number, times: DeliveryTimes): Promise<void> {
    return this.deliveryStep(
      scope,
      id,
      clock,
      async (tx, scopeKey, slice) => {
        await loadHostedSliceKeys(tx, scopeKey, slice, [{ area: 'k8.delivery', key: id }]);
        await loadHostedChannelActiveSlice(tx, scopeKey, slice, { loadHasReply: true });
        await loadHostedSliceByPlace(tx, scopeKey, slice, 'k8.turn', 'open', '');
        await loadHostedSliceByPlace(tx, scopeKey, slice, 'k8.batch', 'open', '');
        await loadHostedSliceByPlace(tx, scopeKey, slice, 'k8.report', 'open', '');
      },
      async (row, state, client, now) => {
        const was = row.state;
        if ('result' in outcome) settleDelivery(row, attempt, outcome.result, now);
        else unknownDelivery(row, attempt, outcome.code);
        cleanReplyTokens(await intentConclusions(client, scope, Object.keys(state.turns).map(tid => liveIntentKey(state.turns, tid))), state, now);
        return was !== 'unknown' && row.state === 'unknown' ? (times.readback ? now : now + UNKNOWN_WAIT_MS) : undefined;
      },
    );
  }

  /**
   * D2 of one delivery (#793 D2b-out-2): the K8 readback rule, fenced by the attempt that the readback observed. A row that
   * stays `unknown` at that attempt is read back again after `readbackMs`. A result for an earlier attempt changes nothing.
   * `undefined` is missing evidence (the readback threw or passed its deadline): it changes only the wait, with the same fence.
   * The wait is also fenced by `lease`, the `next_at` of the readback claim: a readback that outlasted its lease leaves the
   * lease of a later readback claim alone, so that claim keeps the row (#793 S2).
   */
  readDelivery(scope: string, id: string, attempt: number, lease: number, result: ReadbackResult | undefined, clock: () => number,
    readbackMs: number): Promise<void> {
    return this.deliveryStep(
      scope,
      id,
      clock,
      async (tx, scopeKey, slice) => {
        await loadHostedSliceKeys(tx, scopeKey, slice, [{ area: 'k8.delivery', key: id }]);
      },
      async (row, _state, _client, now) => {
        if (row.supersededBy !== undefined) return;
        if (result !== undefined) readbackDelivery(row, attempt, result, now);
        return row.state === 'unknown' && row.attempts === attempt ? now + readbackMs : undefined;
      },
      lease,
    );
  }

  /**
   * The wait after a step that threw: moves the `next_at` of an unsettled outbox row of `scope` (`id` is the row id, see
   * `SendFailure`) to `waitMs` after the clock, read under the scope lock. It never moves `next_at` earlier, so it cannot
   * shorten the lease of a newer claim.
   */
  deferOutbox(scope: string, id: string | readonly (string | number)[], clock: () => number, waitMs: number): Promise<void> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      await lockScope(client, key);
      await client.query('UPDATE outbox SET next_at = GREATEST(next_at, $3) WHERE scope = $1 AND key = $2 AND settled_at IS NULL',
        [key, JSON.stringify(id), clock() + waitMs]);
    }, false);
  }

  /**
   * One K8 rule on the delivery entity `id`, then the `next_at` that `step` returns, in one transaction under the scope lock.
   * `clock` is read once, after the lock. With `lease`, the `next_at` is written only while the row still holds that lease.
   */
  private deliveryStep(scope: string, id: string, clock: () => number, load: SliceLoader,
    step: (row: Delivery, state: CollaborationState, client: PoolClient, now: number) => Promise<number | undefined>, lease?: number): Promise<void> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      const nextAt = await this.decideInRows(client, key, undefined, load, async (state, _publish, tx) => {
        const now = clock();
        const deliveries = state.channel?.deliveries;
        if (!deliveries || !Object.hasOwn(deliveries, id)) throw new Error('Delivery not found');
        return { value: await step(deliveries[id]!, state, tx, now), outbox: [], now };
      });
      if (nextAt === undefined) return;
      if (lease === undefined) await client.query('UPDATE outbox SET next_at = $3 WHERE scope = $1 AND key = $2', [key, storedKey(id), nextAt]);
      else await client.query('UPDATE outbox SET next_at = $3 WHERE scope = $1 AND key = $2 AND next_at = $4', [key, storedKey(id), nextAt, lease]);
    }, false);
  }

  private change<T>(scope: string, commandId: string | undefined, decide: Decide<T>, indexed = true): Promise<T> {
    // #793 O4: each table stores the scope as JSON text, so two scopes that UTF-8 would merge stay apart.
    const key = storedKey(scope);
    return this.transaction(async client => {
      await this.upsertScope(client, key);
      return this.decideIn(client, key, commandId, decide, indexed);
    }, false);
  }

  private changeInRows<T>(scope: string, commandId: string | undefined, load: SliceLoader, decide: Decide<T>, indexed = true): Promise<T> {
    const key = storedKey(scope);
    return this.transaction(async client => {
      await this.upsertScope(client, key);
      return this.decideInRows(client, key, commandId, load, decide, indexed);
    }, false);
  }

  /** Upsert, then lock: a missing scope row would lock nothing, and two first writes would race. */
  private async upsertScope(client: PoolClient, key: string): Promise<void> {
    await client.query('INSERT INTO scope (scope, state_version) VALUES ($1, $2) ON CONFLICT (scope) DO NOTHING',
      [key, STORE_VERSION]);
  }

  /** O(1)/O(open) transaction path: locks scope, loads ONLY target/open rows, commits ONLY changed rows + incremental outbox indexes + O(open) due_at. */
  private async decideInRows<T>(
    client: PoolClient,
    key: string,
    commandId: string | undefined,
    load: SliceLoader,
    decide: Decide<T>,
    indexed = true,
  ): Promise<T> {
    await lockScope(client, key);
    const slice = await openHostedK8Slice(client, key, commandId);
    await load(client, key, slice);
    const published = new Map<string, Json>();
    const { value, outbox, now } = await decide(slice.state, (id, body) => {
      if (published.has(id) && canonical(published.get(id)!) !== canonical(body)) throw new Error('Projection identity conflict');
      published.set(id, structuredClone(body));
    }, client);
    const diff = await commitHostedK8Slice(client, key, slice);
    if (indexed) {
      await this.indexSliceDiff(client, key, diff, now);
    }
    await this.writeOutbox(client, key, outbox, published);
    await client.query(
      'UPDATE scope SET due_at = $2, retry_at = NULL WHERE scope = $1 AND due_at IS DISTINCT FROM $2',
      [key, await this.dueAtFromRows(client, key)],
    );
    return value;
  }

  /** O(open) `due_at` projection backed exclusively by `extension_places` open indexes (zero settled history scan). */
  private async dueAtFromRows(client: PoolClient, key: string): Promise<number | null> {
    const slice = await openHostedK8Slice(client, key);
    await loadHostedWholeSmallArea(client, key, slice, 'k8.bot');
    await loadHostedSliceByPlace(client, key, slice, 'k8.batch', 'open', '');
    const openCards = await loadHostedSliceByPlace(client, key, slice, 'k8.card', 'open', '');
    await loadHostedSliceByPlace(client, key, slice, 'k8.card', 'unknown', '');
    const openPendingCards = await loadHostedSliceByPlace(client, key, slice, 'k8.pending_card', 'open', '');
    const openQuestions = await loadHostedSliceByPlace(client, key, slice, 'k8.question', 'open', '');
    const openReports = await loadHostedSliceByPlace(client, key, slice, 'k8.report', 'open', '');
    const openThreads = await loadHostedSliceByPlace(client, key, slice, 'k8.thread', 'open', '');
    await loadHostedSliceByPlace(client, key, slice, 'k8.turn', 'open', '');
    const extraKeys: { area: string; key: string }[] = [];
    for (const tid of openThreads) {
      extraKeys.push({ area: 'k8.thread_view', key: tid });
      const th = slice.state.threads[tid];
      if (th?.last?.turnId) extraKeys.push({ area: 'k8.turn', key: th.last.turnId });
      else if (th && th.lastTurnOrdinal > 0) await loadHostedSliceByPlace(client, key, slice, 'k8.turn', 'by_thread_desc', tid, 1);
    }
    for (const cid of openCards) {
      const c = slice.state.cards[cid];
      if (c) extraKeys.push({ area: 'k8.turn', key: c.turnId });
    }
    for (const pid of openPendingCards) {
      const p = slice.state.pendingCards?.[pid];
      if (p) extraKeys.push({ area: 'k8.turn', key: p.turnId });
    }
    for (const qid of openQuestions) {
      const q = slice.state.questions[qid];
      if (q) extraKeys.push({ area: 'k8.turn', key: q.turnId });
    }
    for (const rid of openReports) {
      const r = slice.state.mailbox?.reports[rid];
      if (r) extraKeys.push({ area: 'k8.turn', key: r.turnId });
    }
    await loadHostedSliceKeys(client, key, slice, extraKeys);
    return this.dueAt(client, key, slice.state);
  }

  /** Incremental O(changed rows) outbox index maintenance for `decideInRows`. */
  private async indexSliceDiff(
    client: PoolClient,
    scopeKey: string,
    diff: HostedSliceDiff,
    now: number | undefined,
  ): Promise<void> {
    if (diff.deliveries.size > 0) {
      const inserted: Record<string, Delivery> = {};
      for (const [logicalKey, { before, after }] of diff.deliveries) {
        if (after === undefined || before === after) continue;
        const encodedKey = storedKey(logicalKey);
        const row = JSON.parse(after) as Delivery;
        const was = before === undefined ? undefined : (JSON.parse(before) as Delivery);
        if (!was) inserted[row.id] = row;
        const promoted = was?.state === 'staged';
        if (row.state === 'staged' || (promoted && row.state === 'rejected')) continue;
        if (!was || promoted) {
          await client.query(
            `INSERT INTO outbox (scope, key, ordinal, kind) SELECT $1, $2, coalesce(max(ordinal) + 1, 0), 'delivery'
             FROM outbox WHERE scope = $1`,
            [scopeKey, encodedKey],
          );
        } else if (was.state === row.state && was.nextAttemptAt === row.nextAttemptAt) continue;
        if (row.state === 'accepted' || row.state === 'rejected') {
          if (now === undefined) throw new Error('A settled delivery needs the clock of its writer');
          await client.query('UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND settled_at IS NULL', [scopeKey, encodedKey, now]);
        } else if (row.state === 'pending') {
          await client.query('UPDATE outbox SET next_at = $3 WHERE scope = $1 AND key = $2', [scopeKey, encodedKey, row.nextAttemptAt ?? 0]);
        }
      }
      const superseded = supersededDeliveryIds(inserted);
      if (superseded.size) {
        if (now === undefined) throw new Error('A settled delivery needs the clock of its writer');
        await client.query(
          "UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND kind = 'delivery' AND key = ANY($2::text[]) AND settled_at IS NULL",
          [scopeKey, [...superseded].map(storedKey), now],
        );
      }
    }
    if (diff.cards.size > 0) {
      for (const [cardId, { before, after }] of diff.cards) {
        if (after === undefined || before === after) continue;
        const due = cardCallDue(JSON.parse(after) as Card);
        const was = before !== undefined && cardCallDue(JSON.parse(before) as Card);
        if (due && !was) {
          await client.query(
            `INSERT INTO outbox (scope, key, ordinal, kind) SELECT $1, $2, coalesce(max(ordinal) + 1, 0), 'card'
             FROM outbox WHERE scope = $1`,
            [scopeKey, cardRowKey(cardId)],
          );
        } else if (was && !due) {
          if (now === undefined) throw new Error('A settled card row needs the clock of its writer');
          await client.query(
            `UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'card' AND settled_at IS NULL`,
            [scopeKey, cardRowKey(cardId), now],
          );
        }
      }
    }
    if (diff.homes.size > 0) {
      for (const { before, after } of diff.homes.values()) {
        if (after === undefined || before === after) continue;
        const op = JSON.parse(after) as HomeOperation;
        const was = before === undefined ? undefined : (JSON.parse(before) as HomeOperation);
        if (was && canonical(was as unknown as Json) === canonical(op as unknown as Json)) continue;
        const row = homeRowKey(op.sequence);
        if (op.status !== 'pending') {
          if (was?.status !== 'pending') continue;
          if (now === undefined) throw new Error('A settled home operation needs the clock of its writer');
          await client.query(`UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'home' AND settled_at IS NULL`, [scopeKey, row, now]);
        } else if (!was) {
          await client.query(
            `INSERT INTO outbox (scope, key, ordinal, kind, next_at) SELECT $1, $2, coalesce(max(ordinal) + 1, 0), 'home', $3
             FROM outbox WHERE scope = $1`,
            [scopeKey, row, op.retryAt ?? 0],
          );
        } else if (was.retryAt !== op.retryAt) {
          await setHomeDue(client, scopeKey, row, op.retryAt ?? 0);
        }
      }
    }
  }

  /** Locks the scope row, runs `decide` on the row-backed state, and writes only the changed rows in `extension_rows`/`extension_places`, the indexes and the outbox. */
  private async decideIn<T>(client: PoolClient, key: string, commandId: string | undefined, decide: Decide<T>, indexed = true): Promise<T> {
    await lockScope(client, key);
    const loaded = await loadCollaborationRows(client, key, commandId);
    const state = loaded.state;
    const before = encodeCollaborationRows(state);
    const published = new Map<string, Json>();
    const { value, outbox, now } = await decide(state, (id, body) => {
      if (published.has(id) && canonical(published.get(id)!) !== canonical(body)) throw new Error('Projection identity conflict');
      published.set(id, structuredClone(body));
    }, client);
    const after = encodeCollaborationRows(state);
    await writeCollaborationRowDiff(client, key, loaded.raw, loaded.commands, after);
    if (indexed) {
      await this.indexDeliveries(client, key, before.areas, after.areas, now);
      await this.indexCards(client, key, before.areas, after.areas, now);
      await this.indexHomes(client, key, before.areas, after.areas, now);
    }
    await this.writeOutbox(client, key, outbox, published);
    // The scope's due time is a projection of the state that this transaction commits (#793 S4).
    // A new due time is new work, so it clears the scheduler's backoff (#794 H1).
    await client.query('UPDATE scope SET due_at = $2, retry_at = NULL WHERE scope = $1 AND due_at IS DISTINCT FROM $2', [key, await this.dueAt(client, key, state)]);
    return value;
  }

  /** The stored state of a scope in the caller's transaction. A scope row of an unknown store version is refused. */
  private async snapshot(client: PoolClient, key: string): Promise<CollaborationState> {
    const head = await client.query<{ state_version: number }>('SELECT state_version FROM scope WHERE scope = $1', [key]);
    if (head.rows[0] && head.rows[0].state_version !== STORE_VERSION) throw new HostedStoreVersionError(head.rows[0].state_version);
    if (head.rows[0]) await refuseOldWouldDo(client, key, { fullScan: true });
    return (await loadCollaborationRows(client, key, undefined)).state;
  }

  /**
   * The earliest time that the K8 rule `collaborationDue` gives for `state`, or null for none. A held Turn (#956) that the
   * next sync would no longer hold is due at once (0): its Bot's device now has an active binding (after `bindDevice`), or
   * its Bot is archived, suspended or gone (for example after a `team_snapshot` without it), so the sync ends it. A held Turn on a
   * refused device adds no time, so it never makes the scope spin.
   */
  private async dueAt(client: PoolClient, key: string, state: CollaborationState): Promise<number | null> {
    const bots = state.team.bots;
    const held = Object.values(state.turns).filter(turn => turn.held && !turn.conclusion)
      .map(turn => Object.hasOwn(bots, turn.botId) && !inactive(bots[turn.botId]) ? bots[turn.botId]!.execution.deviceId : undefined);
    const pendingReportBots = Object.values(state.mailbox?.reports ?? {}).filter(report => report.consumedBy === undefined && report.suppressed === undefined)
      .map(report => report.botId);
    const reportDevices = pendingReportBots.flatMap(botId => Object.hasOwn(bots, botId) && !inactive(bots[botId]) ? [bots[botId]!.execution.deviceId] : []);
    const checkDevices = [...new Set([...held.filter((device): device is string => device !== undefined), ...reportDevices])];
    const refused = checkDevices.length ? await deviceRefusals(client, key, checkDevices) : new Map();
    const canDispatch = (botId: string) => Object.hasOwn(bots, botId) && !inactive(bots[botId]) && !refused.has(bots[botId]!.execution.deviceId);
    const due = collaborationDue(state, undefined, canDispatch);
    const dreams = Object.entries(state.dreams?.open ?? {});
    if (dreams.some(([, dream]) => dream.template === undefined)) due.push(0);
    else if (dreams.length && (await client.query(`SELECT 1 FROM intent WHERE scope = $1 AND key = ANY($2::text[])
      AND conclusion IS NOT NULL LIMIT 1`, [key, dreams.map(([occurrence]) => storedKey(occurrenceIntentKey(occurrence)))])).rowCount) due.push(0);
    if (held.length && held.some(device => device === undefined || !refused.has(device))) due.push(0);
    return due.length ? Math.min(...due) : null;
  }

  /**
   * The delivery outbox index (#793 D2b-out-2). It is the only writer of a delivery's outbox row: the K8 delivery entity is
   * the authority, and this projects it. For each delivery entity that is new, or whose `state` or `nextAttemptAt` changed in
   * this transaction, it inserts the row, sets `settled_at` once the entity is `accepted`, `rejected` or replaced, and sets `next_at`
   * for a `pending` entity. It does not touch `next_at` of a `sending` or `unknown` entity: the sender owns that value.
   * So every queued, refused, revoked, resent, echoed or sent delivery gets its row, also the push fallback that
   * `refuseRoute` inserts with no outbox intent. A `staged` entity gets its row only when its outcome promotes it, and a
   * staged entity that K8 withholds never gets one (#1762).
   */
  private async indexDeliveries(
    client: PoolClient,
    scopeKey: string,
    before: ReadonlyMap<string, readonly ApplicationRowEntry[]>,
    after: ReadonlyMap<string, readonly ApplicationRowEntry[]>,
    now: number | undefined,
  ): Promise<void> {
    const old = new Map((before.get('k8.delivery') ?? []).map(entry => [storedKey(entry.key), entry.body]));
    const next = (after.get('k8.delivery') ?? []).map(entry => [storedKey(entry.key), entry.body] as const);
    const inserted: Record<string, Delivery> = {};
    for (const [key, body] of next) {
      const prior = old.get(key);
      if (prior === body) continue;
      const row = JSON.parse(body) as Delivery, was = prior === undefined ? undefined : JSON.parse(prior) as Delivery;
      if (!was) inserted[row.id] = row;
      const promoted = was?.state === 'staged';
      if (row.state === 'staged' || promoted && row.state === 'rejected') continue;
      if (!was || promoted) {
        await client.query(`INSERT INTO outbox (scope, key, ordinal, kind) SELECT $1, $2, coalesce(max(ordinal) + 1, 0), 'delivery'
          FROM outbox WHERE scope = $1`, [scopeKey, key]);
      } else if (was.state === row.state && was.nextAttemptAt === row.nextAttemptAt) continue;
      if (row.state === 'accepted' || row.state === 'rejected') {
        if (now === undefined) throw new Error('A settled delivery needs the clock of its writer');
        await client.query('UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND settled_at IS NULL', [scopeKey, key, now]);
      } else if (row.state === 'pending') {
        await client.query('UPDATE outbox SET next_at = $3 WHERE scope = $1 AND key = $2', [scopeKey, key, row.nextAttemptAt ?? 0]);
      }
    }
    const superseded = supersededDeliveryIds(inserted);
    if (superseded.size) {
      if (now === undefined) throw new Error('A settled delivery needs the clock of its writer');
      await client.query("UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND kind = 'delivery' AND key = ANY($2::text[]) AND settled_at IS NULL",
        [scopeKey, [...superseded].map(storedKey), now]);
    }
  }

  /**
   * The card index of the outbox (ADR-058 D4), from the card entities that this transaction changed, beside the delivery
   * index: a card that K8 `cardCallDue` starts to select gets a `card` row, due at once; a card that leaves it (its run is
   * claimed, or it has an outcome) settles its row. The card is the authority.
   */
  private async indexCards(
    client: PoolClient,
    scopeKey: string,
    before: ReadonlyMap<string, readonly ApplicationRowEntry[]>,
    after: ReadonlyMap<string, readonly ApplicationRowEntry[]>,
    now: number | undefined,
  ): Promise<void> {
    const old = new Map((before.get('k8.card') ?? []).map(entry => [storedKey(entry.key), entry.body]));
    const next = (after.get('k8.card') ?? []).map(entry => [storedKey(entry.key), entry.body] as const);
    for (const [key, body] of next) {
      const prior = old.get(key);
      if (prior === body) continue;
      const due = cardCallDue(JSON.parse(body) as Card), was = prior !== undefined && cardCallDue(JSON.parse(prior) as Card);
      if (due && !was) {
        await client.query(`INSERT INTO outbox (scope, key, ordinal, kind) SELECT $1, $2, coalesce(max(ordinal) + 1, 0), 'card'
          FROM outbox WHERE scope = $1`, [scopeKey, cardRowKey(idOf(key))]);
      } else if (was && !due) {
        if (now === undefined) throw new Error('A settled card row needs the clock of its writer');
        await client.query(`UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'card' AND settled_at IS NULL`,
          [scopeKey, cardRowKey(idOf(key)), now]);
      }
    }
  }

  /**
   * The Agent home index of the outbox (#793 S13), from the home operations that this transaction changed, beside the
   * delivery index: a new pending operation gets a `home` row due at its `retryAt` (0 when unset); a pending operation whose
   * `retryAt` changed moves its row's `next_at` there; an operation that is `applied` or `failed` settles its row. The
   * operation is the authority and the fence.
   */
  private async indexHomes(
    client: PoolClient,
    scopeKey: string,
    before: ReadonlyMap<string, readonly ApplicationRowEntry[]>,
    after: ReadonlyMap<string, readonly ApplicationRowEntry[]>,
    now: number | undefined,
  ): Promise<void> {
    const parse = (areas: ReadonlyMap<string, readonly ApplicationRowEntry[]>) =>
      new Map((areas.get('k8.home_op') ?? []).map(entry => {
        const op = JSON.parse(entry.body) as HomeOperation;
        return [op.sequence, op] as const;
      }));
    const old = parse(before);
    for (const [sequence, op] of parse(after)) {
      const was = old.get(sequence);
      if (was && canonical(was as unknown as Json) === canonical(op as unknown as Json)) continue;
      const row = homeRowKey(sequence);
      if (op.status !== 'pending') {
        if (was?.status !== 'pending') continue;
        if (now === undefined) throw new Error('A settled home operation needs the clock of its writer');
        await client.query(`UPDATE outbox SET settled_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'home' AND settled_at IS NULL`, [scopeKey, row, now]);
      } else if (!was) {
        await client.query(`INSERT INTO outbox (scope, key, ordinal, kind, next_at) SELECT $1, $2, coalesce(max(ordinal) + 1, 0), 'home', $3
          FROM outbox WHERE scope = $1`, [scopeKey, row, op.retryAt ?? 0]);
      } else if (was.retryAt !== op.retryAt) {
        await setHomeDue(client, scopeKey, row, op.retryAt ?? 0);
      }
    }
  }

  /**
   * Saves each outbox intent of the commit. An existing projection with the same id must hold the same value;
   * otherwise the commit throws and rolls back.
   */
  private async writeOutbox(client: PoolClient, scopeKey: string, outbox: OutboxIntent[], published: Map<string, Json>): Promise<void> {
    for (const intent of outbox) {
      const body = intent.kind === 'projection' ? published.get(intent.id) : undefined;
      if (intent.kind === 'projection' && body === undefined) throw new Error('A projection intent has no published value');
      const key = storedKey(intent.id);
      const prior = await client.query<{ kind: string; body: string | null }>('SELECT kind, body::text FROM outbox WHERE scope = $1 AND key = $2', [scopeKey, key]);
      // The delivery index writes every delivery row from the entity (indexDeliveries), so an intent must find its row.
      if (intent.kind === 'delivery' && !prior.rows[0]) throw new Error('A delivery intent has no delivery entity');
      if (prior.rows[0]) {
        const row = prior.rows[0];
        if (row.kind !== intent.kind || (body !== undefined && canonical(JSON.parse(row.body!) as Json) !== canonical(body))) {
          throw new Error(intent.kind === 'projection' ? 'Projection identity conflict' : 'Delivery identity conflict');
        }
        continue;
      }
      await client.query(`INSERT INTO outbox (scope, key, ordinal, kind, body)
        SELECT $1, $2, coalesce(max(ordinal) + 1, 0), $3, $4::json FROM outbox WHERE scope = $1`,
      [scopeKey, key, intent.kind, body === undefined ? null : JSON.stringify(body)]);
    }
  }

  private transaction<T>(work: (client: PoolClient) => Promise<T>, readOnly: boolean): Promise<T> {
    return inSchema(this.pool, this.schema, work, readOnly);
  }

  /**
   * Host API (#1320): cancels a Host intent with L's `cancelHostIntent` answers (K8 `hostIntentCancelAnswer`), in one
   * transaction under the scope lock. A settled intent returns `already_settled` and writes nothing. An untried intent
   * concludes `cancelled` (`cancelIntent`): no handler runs, and its FIFO moves on. A tried intent keeps the cancel reason
   * and returns `cancel_pending`: the reconciler sends the SDK cancel and settles it at its terminal. Refuses with
   * `HostIntentError`: `not_host_intent` for a Bot Turn key, `unknown_intent` for a key with no Host intent row.
   */
  cancelHostIntent(scope: string, key: string, clock: () => number): Promise<IntentCancelResult<Conclusion>> {
    const scopeKey = storedKey(scope), stored = storedKey(key);
    return this.change(scope, undefined, async (state, _publish, client) => {
      const read = async () => (await client.query<{ handler: string | null; conclusion: Conclusion | null }>(
        'SELECT handler, conclusion FROM intent WHERE scope = $1 AND key = $2', [scopeKey, stored])).rows[0];
      const row = await read(), now = clock();
      const settled = hostIntentCancelAnswer(key, turnForIntent(state.turns, key) !== undefined,
        row && row.handler !== null ? (row.conclusion ? { conclusion: row.conclusion } : {}) : undefined);
      if (settled) return { value: { key, ...settled }, outbox: [], now };
      if (!await cancelIntent(client, scope, key, now)) return { value: { key, result: 'cancel_pending' }, outbox: [], now };
      await switchDueVersions(client, scopeKey, now);
      return { value: { key, result: 'cancelled', conclusion: (await read())!.conclusion! }, outbox: [], now };
    });
  }
}

/** Moves the `next_at` of an unsettled home row: the home index, a flush that keeps its lease, and the end of that lease. */
async function setHomeDue(client: PoolClient, scopeKey: string, row: string, at: number): Promise<void> {
  await client.query(`UPDATE outbox SET next_at = $3 WHERE scope = $1 AND key = $2 AND kind = 'home' AND settled_at IS NULL`, [scopeKey, row, at]);
}

/** Takes the scope lock as a switch step (#975) and reads the scope's export mark and import record. */
async function switchRecords(client: PoolClient, key: string): Promise<{ exported?: SwitchExportMark; imported?: SwitchImportMark }> {
  await lockScope(client, key, 'switch');
  const row = (await client.query<{ exported: unknown; imported: unknown }>(
    'SELECT switch_export AS exported, switch_import AS imported FROM scope WHERE scope = $1', [key])).rows[0]!;
  return { ...(row.exported == null ? {} : { exported: exportMarkOf(row.exported) }),
    ...(row.imported == null ? {} : { imported: importMarkOf(row.imported) }) };
}
