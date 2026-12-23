import type { TurnCancelResult } from '@byok-sdk/bot-collaboration/host-kit';
import type { AgentEventSpill } from '@byok-sdk/protocol';
import type { SurfaceSummaryEnvelope } from '@aimpact-inc/gen-ui-host';
import { logicalId } from '@byok-sdk/protocol/extension-preview';
import type { WatchCondition, WatchConfig, WatchHealth, WatchUsageProjection } from '@byok-sdk/protocol/watch';
import type {
  ApprovalProjectionItem,
  TaskApprovalSnapshot,
  TaskTimelineSnapshot,
  TimelineEventKey,
  TimelineGap,
  TimelineItem,
  TimelineOrderKey,
  TodoProgress,
  ToolTimelineState,
} from '@byok-sdk/server';
import type { BridgeErrorCode, BridgeMethods, HostState } from '../../bridge/protocol.ts';
import type { WidgetItemId } from '../../widgets/spec.ts';
import type { ActivityCard } from '../activity/cards.ts';
import type {
  CardLabelledId, CardSubject, ExtensionCardField, ExtensionCardReportRef, ExtensionCardRisk,
} from '../conversation/card-types.ts';
import {
  containsLocalFilesystemPath, EXTENSION_CARD_MAX_FIELD_LABEL, EXTENSION_CARD_MAX_FIELD_VALUE, EXTENSION_CARD_MAX_FIELDS,
  EXTENSION_CARD_MAX_RESULT_SUMMARY, EXTENSION_CARD_MAX_TARGET, EXTENSION_CARD_MAX_TITLE, EXTENSION_CARD_RISKS,
  REPORT_ID_PATTERN, sanitizeCardDisplayText,
} from '../conversation/card-sanitize.ts';
import type { ModelChoice, RolePreset } from '../conversation/catalog.ts';
import type { BoardView, ProviderLabel } from '../conversation/types.ts';
import type {
  BotPreview,
  BotView,
  ConversationItem,
  Draft,
  ForwardTarget,
  InlineApproval,
  PromptItem,
  Question,
} from '../conversation/view.ts';
import type { ReportSurfaceRead } from '../genui/wire.ts';
import type { BotActivity, ThreadApproval, ThreadGroup, ThreadReason, ThreadSummary } from '../threads/project.ts';
import type { PhoneBoardView, PhoneCallResult, PhoneConversationItem, PhoneMethodResult, PhoneReportRead, PhoneThreadView } from './phone-contract.ts';
import type { PhoneRemoteMethod, RemoteBridgeEvent, RemoteCallResult } from './remote-bridge.ts';

const BLOCKED = Symbol('blocked');

const ERROR_LABELS: Readonly<Record<BridgeErrorCode, string>> = {
  bridge_version_mismatch: 'Bridge version mismatch',
  hello_required: 'Handshake required',
  unknown_method: 'Unknown method',
  invalid_message: 'Invalid message',
  host_exited: 'Host stopped',
  invalid_params: 'Invalid request parameters',
  method_failed: 'Request failed',
  google_expired: 'Google connection expired',
  drive_not_connected: 'Google Drive is not connected',
  drive_failed: 'Google Drive request failed',
  microsoft_expired: 'Microsoft connection expired',
  onedrive_not_connected: 'OneDrive is not connected',
  onedrive_failed: 'OneDrive request failed',
  wechat_not_connected: 'WeChat is not connected',
  wechat_waiting_hello: 'Send one message to the WeChat bot first',
  dingtalk_robot_not_connected: 'DingTalk robot is not connected',
  dingtalk_robot_waiting_hello: 'Send one message to the DingTalk robot first',
  wecom_robot_not_connected: 'WeCom robot is not connected',
  wecom_robot_waiting_hello: 'Send one message to the WeCom robot first',
  wecom_robot_used_elsewhere: 'WeCom robot is connected on another device',
};

const DRAFT_STATES: ReadonlySet<Draft['state']> = new Set(['open', 'overflow', 'gap', 'failed']);
const CANCEL_OUTCOMES: ReadonlySet<TurnCancelResult['result']> = new Set(['cancelled', 'cancel_pending', 'already_settled']);
const BOT_STATES: ReadonlySet<BotView['state']> = new Set([
  'archived', 'runtime_unavailable', 'profile_updating', 'waiting', 'working', 'idle',
]);
const THREAD_ORIGINS: ReadonlySet<ThreadSummary['origin']> = new Set([
  'main', 'owner', 'bot', 'routine', 'watch',
]);
const THREAD_STATUSES: ReadonlySet<ThreadSummary['status']> = new Set([
  'needs_you', 'working', 'ready_for_review', 'waiting', 'idle', 'resolved',
]);
const SESSION_RESET_REASONS = new Set([
  'retarget', 'reopen', 'resume_failed', 'runtime_changed', 'account_changed', 'profile_changed',
]);
const PROVIDER_FALLBACK_REASONS = new Set([
  'reauth_required', 'unavailable', 'provider_exhausted',
]);
const UNDOABILITIES = new Set(['undoable', 'not-undoable', 'unknown']);
const CARD_PHASES = new Set([
  'pending', 'rejected', 'expired', 'starting', 'running', 'succeeded', 'failed', 'cancelled', 'unknown',
]);
const CARD_RUN_ENDS = new Set(['deadline', 'cancelled', 'restart', 'start_timeout']);
const TOOL_STATES: ReadonlySet<ToolTimelineState> = new Set([
  'input-available', 'output-available', 'output-error', 'output-unknown', 'unpaired-use', 'unpaired-result',
]);
const PROMPT_ORIGINS: ReadonlySet<PromptItem['origin']> = new Set([
  'thread_open', 'thread_message', 'thread_report', 'forward', 'routine', 'watch',
]);
const WATCH_ACTIONS = new Set(['watch_create', 'watch_update', 'watch_pause', 'watch_resume', 'watch_remove']);
const WATCH_HEALTHS: ReadonlySet<WatchHealth> = new Set(['ok', 'source_error', 'inbox_full', 'calendar_expired']);
const WATCH_COOLDOWNS = new Set(['15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '2d', '3d', '7d']);
const WATCH_EVERYS = new Set(['release', '1m', '2m', '5m', '10m', '15m', '30m', '1h', '2h', '4h', '12h', '1d']);

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const copyStringArray = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(item);
  }
  return out;
};

const copyNumberArray = (value: unknown): number[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: number[] = [];
  for (const item of value) {
    if (isFiniteNumber(item)) out.push(item);
  }
  return out;
};

function projectTodoProgress(raw: unknown): TodoProgress | undefined {
  if (!isPlainRecord(raw) || !isFiniteNumber(raw.done) || !isFiniteNumber(raw.total)) return undefined;
  return { done: raw.done, total: raw.total };
}

function projectDraft(raw: unknown): Draft | undefined {
  if (!isPlainRecord(raw) || typeof raw.text !== 'string' || typeof raw.state !== 'string') return undefined;
  if (!DRAFT_STATES.has(raw.state as Draft['state'])) return undefined;
  return {
    text: raw.text,
    state: raw.state as Draft['state'],
    ...(typeof raw.error === 'string' ? { error: 'Draft failed' } : {}),
  };
}

function projectHostState(raw: HostState): HostState | typeof BLOCKED {
  if (!isPlainRecord(raw) || !isFiniteNumber(raw.pid)) return BLOCKED;
  if (raw.state === 'starting') return { state: 'starting', pid: raw.pid };
  if (raw.state === 'running' && isFiniteNumber(raw.activeWork)) {
    return { state: 'running', pid: raw.pid, activeWork: raw.activeWork };
  }
  if (raw.state === 'stopped' && typeof raw.storeRefused === 'boolean') {
    return {
      state: 'stopped',
      pid: raw.pid,
      reason: raw.storeNotBound === true ? 'store_not_bound' : raw.storeRefused ? 'store_refused' : 'host_stopped',
      storeRefused: raw.storeRefused,
      ...(raw.storeNotBound === true ? { storeNotBound: true as const } : {}),
    };
  }
  return BLOCKED;
}

function projectNull(raw: null): null | typeof BLOCKED {
  return raw === null ? null : BLOCKED;
}

function projectThreadOpen(raw: { threadId: string }): { threadId: string } | typeof BLOCKED {
  if (!isPlainRecord(raw) || typeof raw.threadId !== 'string') return BLOCKED;
  return { threadId: raw.threadId };
}

function projectThreadSend(raw: { turnId: string }): { turnId: string } | typeof BLOCKED {
  if (!isPlainRecord(raw) || typeof raw.turnId !== 'string') return BLOCKED;
  return { turnId: raw.turnId };
}

function projectThreadAct(raw: { turnId: string } | null): { turnId: string } | null | typeof BLOCKED {
  if (raw === null) return null;
  if (!isPlainRecord(raw) || typeof raw.turnId !== 'string') return BLOCKED;
  return { turnId: raw.turnId };
}

function projectThreadCancel(raw: TurnCancelResult): TurnCancelResult | typeof BLOCKED {
  if (!isPlainRecord(raw) || typeof raw.turnId !== 'string' || typeof raw.result !== 'string') return BLOCKED;
  if (!CANCEL_OUTCOMES.has(raw.result as TurnCancelResult['result'])) return BLOCKED;
  return {
    turnId: raw.turnId,
    result: raw.result as TurnCancelResult['result'],
    ...(typeof raw.conclusion === 'string' ? { conclusion: raw.conclusion } : {}),
  };
}

/** Drops the report's surface: phones render no report surface, and its components carry the bound data. */
function projectReportRead(raw: ReportSurfaceRead): PhoneReportRead | typeof BLOCKED {
  if (!isPlainRecord(raw) || !isFiniteNumber(raw.rev) || !isPlainRecord(raw.summary) || !Array.isArray(raw.items)) return BLOCKED;
  const { blockCount, readyBlockCount, degradedBlockCount, asOf } = raw.summary;
  if (!isFiniteNumber(blockCount) || !isFiniteNumber(readyBlockCount) || !isFiniteNumber(degradedBlockCount)
    || (typeof asOf !== 'string' && asOf !== null)) return BLOCKED;
  const items: { readonly ref: string }[] = [];
  for (const entry of raw.items) {
    if (!isPlainRecord(entry) || typeof entry.ref !== 'string') return BLOCKED;
    items.push({ ref: entry.ref });
  }
  return { rev: raw.rev, summary: { blockCount, readyBlockCount, degradedBlockCount, asOf }, items };
}

function projectEventKey(raw: unknown): TimelineEventKey | undefined {
  if (!isPlainRecord(raw) || typeof raw.sourceEnvelopeId !== 'string' || !isFiniteNumber(raw.eventIndex)) return undefined;
  return { sourceEnvelopeId: raw.sourceEnvelopeId, eventIndex: raw.eventIndex };
}

function projectOrderKey(raw: unknown): TimelineOrderKey | undefined {
  if (!isPlainRecord(raw) || typeof raw.taskId !== 'string' || !isFiniteNumber(raw.revision) || !isFiniteNumber(raw.offset)) {
    return undefined;
  }
  return { taskId: raw.taskId, revision: raw.revision, offset: raw.offset };
}

function projectSpill(raw: unknown): AgentEventSpill | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if ((raw.field !== 'input' && raw.field !== 'output') || !isFiniteNumber(raw.totalBytes) || !isFiniteNumber(raw.omittedBytes)) {
    return undefined;
  }
  if (raw.contentType !== 'application/json') return undefined;
  const blob = isPlainRecord(raw.blob)
    && typeof raw.blob.blobId === 'string'
    && typeof raw.blob.contentHash === 'string'
    && isFiniteNumber(raw.blob.size)
    && typeof raw.blob.contentType === 'string'
    ? {
      blobId: raw.blob.blobId,
      contentHash: raw.blob.contentHash,
      size: raw.blob.size,
      contentType: raw.blob.contentType,
    }
    : undefined;
  if (blob !== undefined) {
    return {
      field: raw.field,
      totalBytes: raw.totalBytes,
      omittedBytes: raw.omittedBytes,
      contentType: 'application/json',
      blob,
    };
  }
  if (typeof raw.unstoredReason === 'string') {
    return {
      field: raw.field,
      totalBytes: raw.totalBytes,
      omittedBytes: raw.omittedBytes,
      contentType: 'application/json',
      unstoredReason: 'unstored',
    };
  }
  return undefined;
}

function projectTimelineItem(raw: unknown): TimelineItem | undefined {
  if (!isPlainRecord(raw) || !Array.isArray(raw.eventKeys)) return undefined;
  const orderKey = projectOrderKey(raw.orderKey);
  if (orderKey === undefined) return undefined;
  const eventKeys: TimelineEventKey[] = [];
  for (const key of raw.eventKeys) {
    const projected = projectEventKey(key);
    if (projected !== undefined) eventKeys.push(projected);
  }
  const base = { eventKeys, orderKey };
  switch (raw.kind) {
    case 'text-activity': {
      if (!Array.isArray(raw.fragments)) return undefined;
      const fragments: Array<{ readonly eventKey: TimelineEventKey; readonly text: string }> = [];
      for (const fragment of raw.fragments) {
        if (!isPlainRecord(fragment) || typeof fragment.text !== 'string') continue;
        const eventKey = projectEventKey(fragment.eventKey);
        if (eventKey !== undefined) fragments.push({ eventKey, text: fragment.text });
      }
      return { ...base, kind: 'text-activity', fragments };
    }
    case 'tool': {
      if (typeof raw.tool !== 'string' || typeof raw.state !== 'string' || !TOOL_STATES.has(raw.state as ToolTimelineState)) {
        return undefined;
      }
      const inputSpill = projectSpill(raw.inputSpill);
      const outputSpill = projectSpill(raw.outputSpill);
      // Drop ToolTimelineItem.input and ToolTimelineItem.output by default (untyped tool payloads).
      return {
        ...base,
        kind: 'tool',
        tool: raw.tool,
        ...(typeof raw.toolCallId === 'string' ? { toolCallId: raw.toolCallId } : {}),
        state: raw.state as ToolTimelineState,
        ...(inputSpill !== undefined ? { inputSpill } : {}),
        ...(outputSpill !== undefined ? { outputSpill } : {}),
      };
    }
    case 'artifact':
      if (typeof raw.name !== 'string' || typeof raw.contentType !== 'string') return undefined;
      return { ...base, kind: 'artifact', name: raw.name, contentType: raw.contentType };
    case 'usage':
      return {
        ...base,
        kind: 'usage',
        ...(isFiniteNumber(raw.inputTokens) ? { inputTokens: raw.inputTokens } : {}),
        ...(isFiniteNumber(raw.cachedInputTokens) ? { cachedInputTokens: raw.cachedInputTokens } : {}),
        ...(isFiniteNumber(raw.outputTokens) ? { outputTokens: raw.outputTokens } : {}),
        ...(isFiniteNumber(raw.reasoningTokens) ? { reasoningTokens: raw.reasoningTokens } : {}),
        ...(isFiniteNumber(raw.totalTokens) ? { totalTokens: raw.totalTokens } : {}),
      };
    case 'error':
      return { ...base, kind: 'error', message: 'Task error' };
    case 'boundary':
      return { ...base, kind: 'boundary' };
    case 'unknown':
      if (typeof raw.eventType !== 'string' || (raw.classification !== 'unknown-event' && raw.classification !== 'unsupported-known-event')) {
        return undefined;
      }
      return { ...base, kind: 'unknown', eventType: raw.eventType, classification: raw.classification };
    default:
      return undefined;
  }
}

function projectTimelineGap(raw: unknown): TimelineGap | undefined {
  if (!isPlainRecord(raw) || (raw.kind !== 'batch' && raw.kind !== 'event') || !isFiniteNumber(raw.missing)) return undefined;
  const after = projectOrderKey(raw.after);
  const before = projectOrderKey(raw.before);
  if (after === undefined || before === undefined) return undefined;
  return { kind: raw.kind, after, before, missing: raw.missing };
}

function projectTimelineSnapshot(raw: unknown): TaskTimelineSnapshot | undefined {
  if (!isPlainRecord(raw) || typeof raw.taskId !== 'string' || !Array.isArray(raw.items) || !Array.isArray(raw.gaps) || !isFiniteNumber(raw.dropped)) {
    return undefined;
  }
  const items: TimelineItem[] = [];
  for (const item of raw.items) {
    const projected = projectTimelineItem(item);
    if (projected !== undefined) items.push(projected);
  }
  const gaps: TimelineGap[] = [];
  for (const gap of raw.gaps) {
    const projected = projectTimelineGap(gap);
    if (projected !== undefined) gaps.push(projected);
  }
  const cursor = isPlainRecord(raw.cursor)
    && raw.cursor.version === 1
    && typeof raw.cursor.tenantId === 'string'
    && typeof raw.cursor.taskId === 'string'
    && typeof raw.cursor.generation === 'string'
    && isFiniteNumber(raw.cursor.revision)
    ? {
      version: 1 as const,
      tenantId: raw.cursor.tenantId as TaskTimelineSnapshot['cursor'] extends infer C ? C extends { tenantId: infer T } ? T : never : never,
      taskId: raw.cursor.taskId,
      generation: raw.cursor.generation,
      revision: raw.cursor.revision,
    }
    : undefined;
  return {
    taskId: raw.taskId,
    items,
    gaps,
    dropped: raw.dropped,
    ...(isFiniteNumber(raw.capacity) ? { capacity: raw.capacity } : {}),
    ...(typeof raw.expiresAt === 'string' ? { expiresAt: raw.expiresAt } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  };
}

function projectApprovalItem(raw: unknown): ApprovalProjectionItem | undefined {
  if (!isPlainRecord(raw) || raw.kind !== 'approval') return undefined;
  if (raw.lifecycle !== 'approval-requested' && raw.lifecycle !== 'approval-responded') return undefined;
  if (raw.status !== 'pending' && raw.status !== 'approved' && raw.status !== 'rejected') return undefined;
  if (raw.correlation !== 'paired' && raw.correlation !== 'unpaired-request' && raw.correlation !== 'unpaired-resolution') return undefined;
  if (!isFiniteNumber(raw.firstRevision)) return undefined;
  const sourceRevisions = copyNumberArray(raw.sourceRevisions);
  const sourceEnvelopeIds = copyStringArray(raw.sourceEnvelopeIds);
  if (sourceRevisions === undefined || sourceEnvelopeIds === undefined) return undefined;
  return {
    kind: 'approval',
    ...(typeof raw.approvalId === 'string' ? { approvalId: raw.approvalId } : {}),
    lifecycle: raw.lifecycle,
    status: raw.status,
    correlation: raw.correlation,
    firstRevision: raw.firstRevision,
    sourceRevisions,
    sourceEnvelopeIds,
    ...(typeof raw.summary === 'string' ? { summary: raw.summary } : {}),
    ...(raw.decision === 'approve' || raw.decision === 'reject' ? { decision: raw.decision } : {}),
    ...(raw.resolvedBy === 'local' || raw.resolvedBy === 'host' ? { resolvedBy: raw.resolvedBy } : {}),
    ...(typeof raw.resolvedAt === 'string' ? { resolvedAt: raw.resolvedAt } : {}),
  };
}

function projectApprovalSnapshot(raw: unknown): TaskApprovalSnapshot | undefined {
  if (!isPlainRecord(raw) || typeof raw.taskId !== 'string' || !Array.isArray(raw.items) || !isFiniteNumber(raw.dropped)) {
    return undefined;
  }
  const items: ApprovalProjectionItem[] = [];
  for (const item of raw.items) {
    const projected = projectApprovalItem(item);
    if (projected !== undefined) items.push(projected);
  }
  return {
    taskId: raw.taskId,
    items,
    dropped: raw.dropped,
    ...(isFiniteNumber(raw.capacity) ? { capacity: raw.capacity } : {}),
    ...(typeof raw.expiresAt === 'string' ? { expiresAt: raw.expiresAt } : {}),
    ...(isFiniteNumber(raw.cursor) ? { cursor: raw.cursor } : {}),
  };
}

function projectActivityCard(raw: ActivityCard): ActivityCard | typeof BLOCKED {
  if (!isPlainRecord(raw) || typeof raw.taskId !== 'string' || !isPlainRecord(raw.summary)) return BLOCKED;
  if (!isFiniteNumber(raw.summary.tools) || !isFiniteNumber(raw.summary.failures) || !isFiniteNumber(raw.summary.pendingApprovals)) {
    return BLOCKED;
  }
  const timeline = raw.timeline === null ? null : projectTimelineSnapshot(raw.timeline) ?? null;
  const approvals = raw.approvals === null ? null : projectApprovalSnapshot(raw.approvals) ?? null;
  return {
    taskId: raw.taskId,
    ...(typeof raw.botId === 'string' ? { botId: raw.botId } : {}),
    ...(typeof raw.turnId === 'string' ? { turnId: raw.turnId } : {}),
    ...(isFiniteNumber(raw.turnOrdinal) ? { turnOrdinal: raw.turnOrdinal } : {}),
    ...(isFiniteNumber(raw.startedAt) ? { startedAt: raw.startedAt } : {}),
    ...(isFiniteNumber(raw.endedAt) ? { endedAt: raw.endedAt } : {}),
    timeline,
    approvals,
    summary: {
      tools: raw.summary.tools,
      ...(typeof raw.summary.activeTool === 'string' ? { activeTool: raw.summary.activeTool } : {}),
      failures: raw.summary.failures,
      pendingApprovals: raw.summary.pendingApprovals,
    },
  };
}

function projectActivityCards(raw: ActivityCard[]): ActivityCard[] | typeof BLOCKED {
  if (!Array.isArray(raw)) return BLOCKED;
  const out: ActivityCard[] = [];
  for (const item of raw) {
    const projected = projectActivityCard(item);
    if (projected === BLOCKED) return BLOCKED;
    out.push(projected);
  }
  return out;
}

function projectInlineApproval(raw: unknown): InlineApproval | undefined {
  if (!isPlainRecord(raw) || typeof raw.approvalId !== 'string' || typeof raw.undoability !== 'string' || !UNDOABILITIES.has(raw.undoability)) {
    return undefined;
  }
  const tool = isPlainRecord(raw.tool) && typeof raw.tool.server === 'string' && typeof raw.tool.tool === 'string'
    ? { server: raw.tool.server, tool: raw.tool.tool }
    : undefined;
  return {
    approvalId: raw.approvalId,
    undoability: raw.undoability as InlineApproval['undoability'],
    ...(typeof raw.summary === 'string' ? { summary: raw.summary } : {}),
    ...(tool !== undefined ? { tool } : {}),
  };
}

function projectThreadApproval(raw: unknown): ThreadApproval | undefined {
  const base = projectInlineApproval(raw);
  if (base === undefined || !isPlainRecord(raw) || typeof raw.taskId !== 'string') return undefined;
  return { ...base, taskId: raw.taskId };
}

function projectWatchHealth(value: unknown): WatchHealth | undefined {
  return typeof value === 'string' && WATCH_HEALTHS.has(value as WatchHealth) ? (value as WatchHealth) : undefined;
}

function projectThreadReason(raw: unknown): ThreadReason | undefined {
  if (!isPlainRecord(raw) || typeof raw.kind !== 'string') return undefined;
  switch (raw.kind) {
    case 'question': {
      if (typeof raw.questionId !== 'string' || typeof raw.question !== 'string') return undefined;
      let choice: Extract<ThreadReason, { kind: 'question' }>['choice'];
      if (isPlainRecord(raw.choice) && Array.isArray(raw.choice.options) && typeof raw.choice.recommended === 'string' && typeof raw.choice.undoable === 'boolean') {
        const options: Array<{ readonly id: string; readonly label: string; readonly consequence?: string }> = [];
        for (const opt of raw.choice.options) {
          if (!isPlainRecord(opt) || typeof opt.id !== 'string' || typeof opt.label !== 'string') continue;
          options.push({
            id: opt.id,
            label: opt.label,
            ...(typeof opt.consequence === 'string' ? { consequence: opt.consequence } : {}),
          });
        }
        choice = {
          options,
          recommended: raw.choice.recommended,
          undoable: raw.choice.undoable,
          ...(isFiniteNumber(raw.choice.expiresAt) ? { expiresAt: raw.choice.expiresAt } : {}),
          ...(typeof raw.choice.default === 'string' ? { default: raw.choice.default } : {}),
        };
      }
      return {
        kind: 'question',
        questionId: raw.questionId,
        question: raw.question,
        ...(choice !== undefined ? { choice } : {}),
      };
    }
    case 'card':
      if (typeof raw.cardId !== 'string' || typeof raw.summary !== 'string' || typeof raw.undoability !== 'string' || !UNDOABILITIES.has(raw.undoability)) {
        return undefined;
      }
      return {
        kind: 'card',
        cardId: raw.cardId,
        summary: sanitizeCardDisplayText(raw.summary, 240) ?? '',
        undoability: raw.undoability as ThreadApproval['undoability'],
      };
    case 'action': {
      if (
        (raw.subject !== 'watch' && raw.subject !== 'bot' && raw.subject !== 'plugin_install'
          && raw.subject !== 'rule_proposal' && raw.subject !== 'remote_setup' && raw.subject !== 'secret'
          && raw.subject !== 'extension' && raw.subject !== 'unknown')
        || typeof raw.target !== 'string'
      ) {
        return undefined;
      }
      const target = raw.subject === 'extension' || raw.subject === 'unknown' || raw.subject === 'plugin_install'
        ? sanitizeCardDisplayText(raw.target, EXTENSION_CARD_MAX_TARGET)
        : (containsLocalFilesystemPath(raw.target) ? undefined : raw.target);
      if (target === undefined) return undefined;
      return { kind: 'action', subject: raw.subject, target };
    }
    case 'blocked':
      return { kind: 'blocked', code: 'blocked' };
    case 'failed':
      if (typeof raw.turnId !== 'string' || typeof raw.conclusion !== 'string') return undefined;
      return {
        kind: 'failed',
        turnId: raw.turnId,
        conclusion: raw.conclusion,
        ...(typeof raw.failureClass === 'string' ? { failureClass: raw.failureClass } : {}),
        ...(raw.reason !== undefined ? { reason: 'turn_failed' } : {}),
      };
    case 'tool_approval':
      if (typeof raw.taskId !== 'string' || typeof raw.approvalId !== 'string') return undefined;
      return { kind: 'tool_approval', taskId: raw.taskId, approvalId: raw.approvalId };
    case 'provider_exhausted':
      return {
        kind: 'provider_exhausted',
        ...(typeof raw.turnId === 'string' ? { turnId: raw.turnId } : {}),
        ...(typeof raw.provider === 'string' ? { provider: raw.provider } : {}),
        ...(typeof raw.resetsAt === 'string' ? { resetsAt: raw.resetsAt } : {}),
        ...(raw.scope === 'account' || raw.scope === 'model' || raw.scope === 'unknown' ? { scope: raw.scope } : {}),
      };
    case 'concurrency_full':
      if (typeof raw.turnId !== 'string') return undefined;
      return {
        kind: 'concurrency_full',
        turnId: raw.turnId,
        ...(raw.scope === 'bot' || raw.scope === 'device' ? { scope: raw.scope } : {}),
      };
    case 'queued': {
      if (!isFiniteNumber(raw.ahead)) return undefined;
      let after: Extract<ThreadReason, { kind: 'queued' }>['after'] = null;
      if (isPlainRecord(raw.after)) {
        if (raw.after.kind === 'dream') after = { kind: 'dream' };
        else if (raw.after.kind === 'thread' && typeof raw.after.threadId === 'string'
          && (typeof raw.after.title === 'string' || raw.after.title === null)) {
          after = { kind: 'thread', threadId: raw.after.threadId, title: raw.after.title };
        }
      }
      return { kind: 'queued', after, ahead: raw.ahead };
    }
    case 'batch':
      return { kind: 'batch' };
    case 'scheduled':
      if (!isFiniteNumber(raw.nextRunAt)) return undefined;
      return { kind: 'scheduled', nextRunAt: raw.nextRunAt };
    case 'watch': {
      if (raw.state !== 'active' && raw.state !== 'paused') return undefined;
      const health = projectWatchHealth(raw.health);
      return {
        kind: 'watch',
        state: raw.state,
        ...(health !== undefined ? { health } : {}),
        ...(isFiniteNumber(raw.lastCheckedAt) ? { lastCheckedAt: raw.lastCheckedAt } : {}),
        ...(isFiniteNumber(raw.nextCheckAt) ? { nextCheckAt: raw.nextCheckAt } : {}),
      };
    }
    default:
      return undefined;
  }
}

function projectThreadSummary(raw: unknown): ThreadSummary | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.id !== 'string' || typeof raw.botId !== 'string' || typeof raw.origin !== 'string' || !THREAD_ORIGINS.has(raw.origin as ThreadSummary['origin'])) {
    return undefined;
  }
  if (typeof raw.title !== 'string' && raw.title !== null) return undefined;
  if (raw.state !== 'open' && raw.state !== 'closed') return undefined;
  if (typeof raw.status !== 'string' || !THREAD_STATUSES.has(raw.status as ThreadSummary['status'])) return undefined;
  if (!isFiniteNumber(raw.at)) return undefined;

  const reason = projectThreadReason(raw.reason);
  const progress = projectTodoProgress(raw.progress);
  const approvals: ThreadApproval[] = [];
  if (Array.isArray(raw.approvals)) {
    for (const approval of raw.approvals) {
      const projected = projectThreadApproval(approval);
      if (projected !== undefined) approvals.push(projected);
    }
  }
  const memoryWarning = isPlainRecord(raw.memoryWarning) && typeof raw.memoryWarning.turnId === 'string'
    ? { turnId: raw.memoryWarning.turnId, paths: [] as string[] }
    : undefined;
  const sessionReset = isPlainRecord(raw.sessionReset)
    && typeof raw.sessionReset.reason === 'string'
    && SESSION_RESET_REASONS.has(raw.sessionReset.reason)
    ? {
      ...(typeof raw.sessionReset.turnId === 'string' ? { turnId: raw.sessionReset.turnId } : {}),
      reason: raw.sessionReset.reason as NonNullable<ThreadSummary['sessionReset']>['reason'],
    }
    : undefined;
  const providerFallback = isPlainRecord(raw.providerFallback)
    && typeof raw.providerFallback.picked === 'string'
    && typeof raw.providerFallback.reason === 'string'
    && PROVIDER_FALLBACK_REASONS.has(raw.providerFallback.reason)
    ? {
      picked: raw.providerFallback.picked,
      reason: raw.providerFallback.reason as NonNullable<ThreadSummary['providerFallback']>['reason'],
    }
    : undefined;
  const parent = isPlainRecord(raw.parent)
    && typeof raw.parent.threadId === 'string'
    && (typeof raw.parent.title === 'string' || raw.parent.title === null)
    ? { threadId: raw.parent.threadId, title: raw.parent.title }
    : undefined;

  return {
    id: raw.id,
    botId: raw.botId,
    origin: raw.origin as ThreadSummary['origin'],
    title: raw.title,
    state: raw.state,
    status: raw.status as ThreadSummary['status'],
    ...(reason !== undefined ? { reason } : {}),
    ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
    ...(typeof raw.provider === 'string' ? { provider: raw.provider } : {}),
    ...(typeof raw.providerReason === 'string' ? { providerReason: raw.providerReason } : {}),
    ...(providerFallback !== undefined ? { providerFallback } : {}),
    ...(raw.unread === true ? { unread: true as const } : {}),
    ...(memoryWarning !== undefined ? { memoryWarning } : {}),
    ...(sessionReset !== undefined ? { sessionReset } : {}),
    ...(typeof raw.desktopQueueReason === 'string' ? { desktopQueueReason: 'desktop_queued' } : {}),
    ...(parent !== undefined ? { parent } : {}),
    approvals,
    ...(progress !== undefined ? { progress } : {}),
    ...(isFiniteNumber(raw.reviewSeq) ? { reviewSeq: raw.reviewSeq } : {}),
    at: raw.at,
  };
}

function projectThreadGroup(raw: unknown): ThreadGroup | undefined {
  if (!isPlainRecord(raw) || typeof raw.status !== 'string' || !THREAD_STATUSES.has(raw.status as ThreadSummary['status'])) {
    return undefined;
  }
  if (!Array.isArray(raw.threads) || !isFiniteNumber(raw.total)) return undefined;
  const threads: ThreadSummary[] = [];
  for (const thread of raw.threads) {
    const projected = projectThreadSummary(thread);
    if (projected !== undefined) threads.push(projected);
  }
  return {
    status: raw.status as ThreadGroup['status'],
    threads,
    total: raw.total,
  };
}

function projectBotPreview(raw: unknown): BotPreview | undefined {
  if (!isPlainRecord(raw) || !isFiniteNumber(raw.at)) return undefined;
  if ((raw.kind === 'input' || raw.kind === 'reply') && typeof raw.text === 'string') {
    return { kind: raw.kind, text: raw.text, at: raw.at };
  }
  if (raw.kind === 'clear') return { kind: 'clear', at: raw.at };
  if (raw.kind === 'ended' && typeof raw.conclusion === 'string') {
    return { kind: 'ended', conclusion: raw.conclusion, at: raw.at };
  }
  return undefined;
}

function projectBotActivity(raw: unknown): BotActivity | undefined {
  if (!isPlainRecord(raw) || typeof raw.threadId !== 'string') return undefined;
  if (raw.status !== 'working' && raw.status !== 'needs_you' && raw.status !== 'waiting') return undefined;
  if (typeof raw.title !== 'string' && raw.title !== null) return undefined;
  const progress = projectTodoProgress(raw.progress);
  return {
    status: raw.status,
    threadId: raw.threadId,
    title: raw.title,
    ...(progress !== undefined ? { progress } : {}),
  };
}

function projectBotView(raw: unknown): BotView | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.role !== 'string'
    || typeof raw.persona !== 'string' || typeof raw.model !== 'string' || typeof raw.archived !== 'boolean') {
    return undefined;
  }
  if (typeof raw.state !== 'string' || !BOT_STATES.has(raw.state as BotView['state'])) return undefined;
  if (!isFiniteNumber(raw.pendingApprovals) || typeof raw.mainThreadId !== 'string') return undefined;

  const toolsets = copyStringArray(raw.toolsets);
  const skills = copyStringArray(raw.skills);
  const last = projectBotPreview(raw.last);
  const activity = projectBotActivity(raw.activity);

  return {
    id: raw.id,
    name: raw.name,
    role: raw.role,
    persona: raw.persona,
    model: raw.model,
    archived: raw.archived,
    ...(typeof raw.preset === 'string' ? { preset: raw.preset } : {}),
    ...(toolsets !== undefined ? { toolsets } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(raw.dreaming === false ? { dreaming: false as const } : {}),
    state: raw.state as BotView['state'],
    ...(typeof raw.reason === 'string' ? { reason: 'runtime_unavailable' } : {}),
    ...(last !== undefined ? { last } : {}),
    pendingApprovals: raw.pendingApprovals,
    mainThreadId: raw.mainThreadId,
    ...(activity !== undefined ? { activity } : {}),
  };
}

function projectRolePreset(raw: unknown): RolePreset | undefined {
  if (!isPlainRecord(raw) || typeof raw.id !== 'string') return undefined;
  return { id: raw.id };
}

function projectModelChoice(raw: unknown): ModelChoice | undefined {
  if (!isPlainRecord(raw) || typeof raw.id !== 'string' || typeof raw.label !== 'string' || typeof raw.runtime !== 'string') {
    return undefined;
  }
  if (typeof raw.mcpToolsets !== 'boolean' || typeof raw.skills !== 'boolean'
    || typeof raw.resources !== 'boolean' || typeof raw.keyProfile !== 'boolean') {
    return undefined;
  }
  return {
    id: raw.id,
    label: raw.label,
    runtime: raw.runtime,
    mcpToolsets: raw.mcpToolsets,
    skills: raw.skills,
    resources: raw.resources,
    ...(raw.coordinator === 'tools-off' || raw.coordinator === 'prompt-only' ? { coordinator: raw.coordinator } : {}),
    keyProfile: raw.keyProfile,
  };
}

function projectQuestion(raw: unknown): Question['value'] | undefined {
  if (!isPlainRecord(raw) || typeof raw.question !== 'string') return undefined;
  if (raw.answerKind === 'text') return { question: raw.question, answerKind: 'text' };
  if (raw.answerKind === 'single_choice' && Array.isArray(raw.options) && typeof raw.recommended === 'string' && typeof raw.undoable === 'boolean') {
    const options: Array<{ readonly id: string; readonly label: string; readonly consequence?: string }> = [];
    for (const option of raw.options) {
      if (!isPlainRecord(option) || typeof option.id !== 'string' || typeof option.label !== 'string') continue;
      options.push({
        id: option.id,
        label: option.label,
        ...(typeof option.consequence === 'string' ? { consequence: option.consequence } : {}),
      });
    }
    const expires = isPlainRecord(raw.expires) && isFiniteNumber(raw.expires.minutes) && typeof raw.expires.default === 'string'
      ? { minutes: raw.expires.minutes, default: raw.expires.default }
      : undefined;
    return {
      question: raw.question,
      answerKind: 'single_choice',
      options,
      recommended: raw.recommended,
      undoable: raw.undoable,
      ...(expires === undefined ? {} : { expires }),
    };
  }
  return undefined;
}

function projectSummaryEnvelope(raw: unknown): SurfaceSummaryEnvelope | undefined {
  if (!isPlainRecord(raw) || typeof raw.itemId !== 'string' || raw.presentation !== 'report' || !isFiniteNumber(raw.rev)
    || typeof raw.digest !== 'string' || !isFiniteNumber(raw.blockCount) || !isFiniteNumber(raw.readyBlockCount)
    || !isFiniteNumber(raw.degradedBlockCount) || (typeof raw.asOf !== 'string' && raw.asOf !== null)) {
    return undefined;
  }
  return {
    itemId: raw.itemId, presentation: 'report', rev: raw.rev, digest: raw.digest, blockCount: raw.blockCount,
    readyBlockCount: raw.readyBlockCount, degradedBlockCount: raw.degradedBlockCount, asOf: raw.asOf,
  };
}

function projectWatchCondition(raw: unknown): WatchCondition | undefined {
  if (!isPlainRecord(raw) || typeof raw.op !== 'string') return undefined;
  switch (raw.op) {
    case 'lt': case 'lte': case 'gt': case 'gte':
      return isFiniteNumber(raw.value) ? { op: raw.op, value: raw.value } : undefined;
    case 'crosses':
      return isFiniteNumber(raw.value) && (raw.direction === 'up' || raw.direction === 'down')
        ? { op: 'crosses', value: raw.value, direction: raw.direction }
        : undefined;
    case 'changes':
      return isFiniteNumber(raw.minDelta) ? { op: 'changes', minDelta: raw.minDelta } : undefined;
    case 'pctMove':
      return isFiniteNumber(raw.pct) && (raw.window === 'check' || raw.window === 'day')
        ? { op: 'pctMove', pct: raw.pct, window: raw.window }
        : undefined;
    default:
      return undefined;
  }
}

function projectWatchConfig(raw: unknown): WatchConfig | undefined {
  if (!isPlainRecord(raw) || typeof raw.title !== 'string' || !isPlainRecord(raw.source) || typeof raw.source.id !== 'string') {
    return undefined;
  }
  if (!isPlainRecord(raw.source.params) || !isFiniteNumber(raw.sustain)
    || typeof raw.cooldown !== 'string' || !WATCH_COOLDOWNS.has(raw.cooldown)) {
    return undefined;
  }
  const condition = projectWatchCondition(raw.condition);
  if (condition === undefined) return undefined;
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(raw.source.params)) {
    if (key === '__proto__') continue;
    if (typeof value === 'string' || isFiniteNumber(value)) params[key] = value;
  }
  const base = {
    title: raw.title,
    source: { id: raw.source.id, params },
    condition,
    sustain: raw.sustain,
    cooldown: raw.cooldown as WatchConfig['cooldown'],
  };
  if (typeof raw.every === 'string' && WATCH_EVERYS.has(raw.every)) {
    let window: 'source' | { readonly from: string; readonly to: string } = 'source';
    if (raw.window === 'source') window = 'source';
    else if (isPlainRecord(raw.window) && typeof raw.window.from === 'string' && typeof raw.window.to === 'string') {
      window = { from: raw.window.from, to: raw.window.to };
    } else return undefined;
    return { ...base, every: raw.every as Extract<WatchConfig, { every: unknown }>['every'], window };
  }
  return base;
}

function projectWatchUsage(raw: unknown): WatchUsageProjection | undefined {
  if (!isPlainRecord(raw) || !isFiniteNumber(raw.checksPerDay) || !isFiniteNumber(raw.pushWatchCount)
    || !isFiniteNumber(raw.hitsPerDayMax) || !isFiniteNumber(raw.alarmsPerDay)
    || !isFiniteNumber(raw.rowWritesPerDay) || !isFiniteNumber(raw.durableObjectRequestsPerDay)
    || !isPlainRecord(raw.share) || !isFiniteNumber(raw.share.durableObjectRowWrites)
    || !isFiniteNumber(raw.share.durableObjectRequests) || typeof raw.warn !== 'boolean') {
    return undefined;
  }
  return {
    checksPerDay: raw.checksPerDay,
    pushWatchCount: raw.pushWatchCount,
    hitsPerDayMax: raw.hitsPerDayMax,
    alarmsPerDay: raw.alarmsPerDay,
    rowWritesPerDay: raw.rowWritesPerDay,
    durableObjectRequestsPerDay: raw.durableObjectRequestsPerDay,
    share: {
      durableObjectRowWrites: raw.share.durableObjectRowWrites,
      durableObjectRequests: raw.share.durableObjectRequests,
    },
    warn: raw.warn,
  };
}

function projectLabelledId(raw: unknown): CardLabelledId | undefined {
  if (!isPlainRecord(raw) || typeof raw.id !== 'string' || typeof raw.label !== 'string') return undefined;
  return { id: raw.id, label: raw.label };
}

function projectCardSubject(raw: unknown): CardSubject | undefined {
  if (!isPlainRecord(raw) || typeof raw.kind !== 'string') return undefined;
  switch (raw.kind) {
    case 'secret':
      return typeof raw.name === 'string' ? { kind: 'secret', name: raw.name } : undefined;
    case 'rule_proposal':
      return typeof raw.botId === 'string' && typeof raw.action === 'string' && typeof raw.reason === 'string'
        ? { kind: 'rule_proposal', botId: raw.botId, action: raw.action, reason: raw.reason }
        : undefined;
    case 'remote_setup': {
      if (raw.operation !== 'enable' && raw.operation !== 'continue' && raw.operation !== 'probe' && raw.operation !== 'disable') {
        return undefined;
      }
      const provider = raw.provider === 'tailscale' || raw.provider === 'cloudflare' ? raw.provider : undefined;
      return {
        kind: 'remote_setup',
        operation: raw.operation,
        ...(provider === undefined ? {} : { provider }),
      };
    }
    case 'extension': {
      if (typeof raw.extensionId !== 'string' || !logicalId(raw.extensionId) || typeof raw.action !== 'string') {
        return undefined;
      }
      const parts = raw.action.split('/');
      if (raw.action.length > 128 || parts.length !== 2 || parts[0] !== raw.extensionId || !logicalId(parts[1])) {
        return undefined;
      }
      const title = sanitizeCardDisplayText(raw.title, EXTENSION_CARD_MAX_TITLE);
      const target = sanitizeCardDisplayText(raw.target, EXTENSION_CARD_MAX_TARGET);
      if (title === undefined || target === undefined) return undefined;
      if (typeof raw.risk !== 'string' || !EXTENSION_CARD_RISKS.has(raw.risk as ExtensionCardRisk)) return undefined;
      if (!Array.isArray(raw.fields)) return undefined;
      const fields: ExtensionCardField[] = [];
      for (const entry of raw.fields) {
        if (fields.length >= EXTENSION_CARD_MAX_FIELDS) break;
        if (!isPlainRecord(entry)) continue;
        const label = sanitizeCardDisplayText(entry.label, EXTENSION_CARD_MAX_FIELD_LABEL);
        const value = sanitizeCardDisplayText(entry.value, EXTENSION_CARD_MAX_FIELD_VALUE);
        if (label !== undefined && value !== undefined) fields.push({ label, value });
      }
      let report: ExtensionCardReportRef | undefined;
      if (
        isPlainRecord(raw.report)
        && typeof raw.report.reportId === 'string'
        && REPORT_ID_PATTERN.test(raw.report.reportId)
        && isFiniteNumber(raw.report.rev)
        && Number.isSafeInteger(raw.report.rev)
        && raw.report.rev >= 1
      ) {
        report = { reportId: raw.report.reportId, rev: raw.report.rev };
      }
      const resultSummary = sanitizeCardDisplayText(raw.resultSummary, EXTENSION_CARD_MAX_RESULT_SUMMARY);
      return {
        kind: 'extension',
        extensionId: raw.extensionId,
        action: raw.action,
        title,
        target,
        ...(report === undefined ? {} : { report }),
        fields,
        risk: raw.risk as ExtensionCardRisk,
        ...(resultSummary === undefined ? {} : { resultSummary }),
      };
    }
    case 'unknown': {
      const action = sanitizeCardDisplayText(raw.action, 128);
      return action === undefined ? undefined : { kind: 'unknown', action };
    }
    case 'plugin_install': {
      if (raw.gone === true) return { kind: 'plugin_install', gone: true };
      const name = sanitizeCardDisplayText(raw.name, 128);
      if (name === undefined || !Array.isArray(raw.skills) || !Array.isArray(raw.servers)) return undefined;
      const version = raw.version === undefined ? undefined : sanitizeCardDisplayText(raw.version, 64);
      if (raw.version !== undefined && version === undefined) return undefined;
      const skills = raw.skills.map(s => sanitizeCardDisplayText(s, 128)).filter((s): s is string => s !== undefined);
      const servers: { name: string; host: string }[] = [];
      for (const s of raw.servers) {
        if (!isPlainRecord(s)) continue;
        const sName = sanitizeCardDisplayText(s.name, 128);
        const host = sanitizeCardDisplayText(s.host, 255);
        if (sName !== undefined && host !== undefined) servers.push({ name: sName, host });
      }
      return { kind: 'plugin_install', name, ...(version === undefined ? {} : { version }), skills, servers };
    }
    case 'bot': {
      if (typeof raw.name !== 'string' || typeof raw.role !== 'string' || typeof raw.persona !== 'string') return undefined;
      if (raw.autonomy !== 'auto' && raw.autonomy !== 'observe') return undefined;
      const model = projectLabelledId(raw.model);
      if (model === undefined || !Array.isArray(raw.tools) || !Array.isArray(raw.skills)) return undefined;
      const tools: CardLabelledId[] = [];
      for (const tool of raw.tools) {
        const projected = projectLabelledId(tool);
        if (projected !== undefined) tools.push(projected);
      }
      const skills: CardLabelledId[] = [];
      for (const skill of raw.skills) {
        const projected = projectLabelledId(skill);
        if (projected !== undefined) skills.push(projected);
      }
      return { kind: 'bot', name: raw.name, role: raw.role, persona: raw.persona, model, tools, skills, autonomy: raw.autonomy };
    }
    case 'watch': {
      if (typeof raw.action !== 'string' || !WATCH_ACTIONS.has(raw.action) || typeof raw.watchId !== 'string') return undefined;
      const config = projectWatchConfig(raw.config);
      if (config === undefined) return undefined;
      const source = isPlainRecord(raw.source) && typeof raw.source.label === 'string' && typeof raw.source.unit === 'string'
        ? { label: raw.source.label, unit: raw.source.unit }
        : undefined;
      let preview: Extract<CardSubject, { kind: 'watch' }>['preview'];
      if (isPlainRecord(raw.preview)) {
        const usage = projectWatchUsage(raw.preview.usage);
        if (usage !== undefined) {
          if (typeof raw.preview.pushPath === 'string' && typeof raw.preview.vendor === 'string') {
            preview = { pushPath: raw.preview.pushPath, vendor: raw.preview.vendor, usage };
          } else if (isFiniteNumber(raw.preview.value) && isFiniteNumber(raw.preview.asOf)
            && isFiniteNumber(raw.preview.checkedAt) && typeof raw.preview.satisfied === 'boolean'
            && (isFiniteNumber(raw.preview.nextCheckAt) || raw.preview.nextCheckAt === null)) {
            preview = {
              value: raw.preview.value,
              asOf: raw.preview.asOf,
              checkedAt: raw.preview.checkedAt,
              satisfied: raw.preview.satisfied,
              nextCheckAt: raw.preview.nextCheckAt,
              usage,
            };
          }
        }
      }
      return {
        kind: 'watch',
        action: raw.action as Extract<CardSubject, { kind: 'watch' }>['action'],
        watchId: raw.watchId,
        config,
        ...(source !== undefined ? { source } : {}),
        ...(preview !== undefined ? { preview } : {}),
      };
    }
    default:
      return undefined;
  }
}

function projectConversationItem(raw: unknown): PhoneConversationItem | undefined {
  if (!isPlainRecord(raw) || typeof raw.kind !== 'string' || typeof raw.key !== 'string') return undefined;
  switch (raw.kind) {
    case 'input': {
      if (typeof raw.text !== 'string' || !isFiniteNumber(raw.at) || typeof raw.folded !== 'boolean'
        || typeof raw.forwardable !== 'boolean') {
        return undefined;
      }
      const reactions = copyStringArray(raw.reactions);
      if (reactions === undefined) return undefined;
      return {
        kind: 'input',
        key: raw.key,
        text: raw.text,
        at: raw.at,
        folded: raw.folded,
        forwardable: raw.forwardable,
        reactions,
        ...(typeof raw.refused === 'string' ? { refused: raw.refused } : {}),
      };
    }
    case 'reply':
      if (typeof raw.text !== 'string' || !isFiniteNumber(raw.at) || typeof raw.folded !== 'boolean'
        || typeof raw.forwardable !== 'boolean') {
        return undefined;
      }
      return {
        kind: 'reply',
        key: raw.key,
        text: raw.text,
        at: raw.at,
        folded: raw.folded,
        forwardable: raw.forwardable,
      };
    case 'prompt': {
      if (typeof raw.origin !== 'string' || !PROMPT_ORIGINS.has(raw.origin as PromptItem['origin'])
        || typeof raw.text !== 'string' || typeof raw.folded !== 'boolean') {
        return undefined;
      }
      let forward: PromptItem['forward'];
      if (isPlainRecord(raw.forward) && (raw.forward.author === 'owner' || raw.forward.author === 'bot')) {
        const from = isPlainRecord(raw.forward.from)
          && typeof raw.forward.from.botId === 'string'
          && typeof raw.forward.from.threadId === 'string'
          && (typeof raw.forward.from.title === 'string' || raw.forward.from.title === null)
          ? { botId: raw.forward.from.botId, threadId: raw.forward.from.threadId, title: raw.forward.from.title }
          : undefined;
        forward = {
          author: raw.forward.author,
          ...(from !== undefined ? { from } : {}),
          ...(typeof raw.forward.note === 'string' ? { note: raw.forward.note } : {}),
        };
      }
      let reports: PromptItem['reports'];
      if (Array.isArray(raw.reports)) {
        const list: NonNullable<PromptItem['reports']>[number][] = [];
        for (const part of raw.reports) {
          if (!isPlainRecord(part) || typeof part.threadId !== 'string' || typeof part.title !== 'string'
            || typeof part.status !== 'string' || !THREAD_STATUSES.has(part.status as ThreadSummary['status'])
            || typeof part.summary !== 'string') {
            continue;
          }
          list.push({
            threadId: part.threadId,
            title: part.title,
            status: part.status as ThreadSummary['status'],
            summary: part.summary,
          });
        }
        reports = list;
      }
      return {
        kind: 'prompt',
        key: raw.key,
        origin: raw.origin as PromptItem['origin'],
        text: raw.text,
        folded: raw.folded,
        ...(forward !== undefined ? { forward } : {}),
        ...(reports !== undefined ? { reports } : {}),
      };
    }
    case 'clear':
      if (!isFiniteNumber(raw.at)) return undefined;
      return { kind: 'clear', key: raw.key, at: raw.at };
    case 'working': {
      if (typeof raw.turnId !== 'string') return undefined;
      const draft = projectDraft(raw.draft);
      let approvals: InlineApproval[] | undefined;
      if (Array.isArray(raw.approvals)) {
        approvals = [];
        for (const approval of raw.approvals) {
          const projected = projectInlineApproval(approval);
          if (projected !== undefined) approvals.push(projected);
        }
      }
      return {
        kind: 'working',
        key: raw.key,
        turnId: raw.turnId,
        ...(draft !== undefined ? { draft } : {}),
        ...(typeof raw.blocked === 'string' ? { blocked: 'blocked' } : {}),
        ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId } : {}),
        ...(typeof raw.deviceId === 'string' ? { deviceId: raw.deviceId } : {}),
        ...(isFiniteNumber(raw.startedAt) ? { startedAt: raw.startedAt } : {}),
        ...(approvals !== undefined ? { approvals } : {}),
      };
    }
    case 'ended': {
      if (typeof raw.folded !== 'boolean' || !isPlainRecord(raw.end)
        || typeof raw.end.turnId !== 'string' || typeof raw.end.conclusion !== 'string') {
        return undefined;
      }
      const backgroundUnavailable = raw.end.backgroundUnavailable === true;
      return {
        kind: 'ended',
        key: raw.key,
        folded: raw.folded,
        end: {
          turnId: raw.end.turnId,
          conclusion: raw.end.conclusion,
          ...(typeof raw.end.reason === 'string'
            ? { reason: backgroundUnavailable ? 'pi_background_unavailable' : 'turn_ended' }
            : {}),
          ...(backgroundUnavailable ? { backgroundUnavailable: true as const } : {}),
        },
      };
    }
    case 'question': {
      if (typeof raw.id !== 'string') return undefined;
      const question = projectQuestion(raw.question);
      if (question === undefined) return undefined;
      return {
        kind: 'question',
        key: raw.key,
        id: raw.id,
        question,
        ...(isFiniteNumber(raw.expiresAt) ? { expiresAt: raw.expiresAt } : {}),
        ...(typeof raw.answer === 'string' ? { answer: raw.answer } : {}),
        ...(raw.answeredBy === 'owner' || raw.answeredBy === 'expiry' ? { answeredBy: raw.answeredBy } : {}),
        ...(isFiniteNumber(raw.answeredAt) ? { answeredAt: raw.answeredAt } : {}),
        ...(raw.closed === true ? { closed: true as const } : {}),
      };
    }
    case 'widget': {
      // Drop the surface and the action table: phones render no widget surfaces or actions.
      if (!/^w(?:0|[1-9]\d*)$/.test(raw.key) || !isFiniteNumber(raw.rev) || typeof raw.component !== 'string'
        || typeof raw.folded !== 'boolean') {
        return undefined;
      }
      const acceptedActions = copyStringArray(raw.acceptedActions);
      return {
        kind: 'widget',
        key: raw.key as WidgetItemId,
        rev: raw.rev,
        component: raw.component,
        folded: raw.folded,
        ...(acceptedActions !== undefined ? { acceptedActions } : {}),
      };
    }
    case 'threads': {
      if (typeof raw.folded !== 'boolean' || !Array.isArray(raw.threads)) return undefined;
      const threads: ThreadSummary[] = [];
      for (const thread of raw.threads) {
        const projected = projectThreadSummary(thread);
        if (projected !== undefined) threads.push(projected);
      }
      return { kind: 'threads', key: raw.key, folded: raw.folded, threads };
    }
    case 'report': {
      const subjects = copyStringArray(raw.subjects);
      if (!isFiniteNumber(raw.rev) || typeof raw.title !== 'string' || (raw.layout !== 'report' && raw.layout !== 'dashboard')
        || subjects === undefined || typeof raw.folded !== 'boolean') {
        return undefined;
      }
      return {
        kind: 'report',
        key: raw.key as Extract<ConversationItem, { kind: 'report' }>['key'],
        rev: raw.rev,
        title: raw.title,
        layout: raw.layout,
        subjects,
        envelope: raw.envelope === null ? null : projectSummaryEnvelope(raw.envelope) ?? null,
        folded: raw.folded,
      };
    }
    case 'card': {
      if (typeof raw.id !== 'string' || typeof raw.folded !== 'boolean' || typeof raw.undoability !== 'string'
        || !UNDOABILITIES.has(raw.undoability) || typeof raw.summary !== 'string'
        || typeof raw.phase !== 'string' || !CARD_PHASES.has(raw.phase) || !isFiniteNumber(raw.expiresAt)) {
        return undefined;
      }
      const subject = projectCardSubject(raw.subject);
      if (subject === undefined) return undefined;
      return {
        kind: 'card',
        key: raw.key,
        id: raw.id,
        folded: raw.folded,
        subject,
        undoability: raw.undoability as InlineApproval['undoability'],
        summary: sanitizeCardDisplayText(raw.summary, 240) ?? '',
        phase: raw.phase as Extract<ConversationItem, { kind: 'card' }>['phase'],
        expiresAt: raw.expiresAt,
        ...(isFiniteNumber(raw.decidedAt) ? { decidedAt: raw.decidedAt } : {}),
        ...(isFiniteNumber(raw.deadlineAt) ? { deadlineAt: raw.deadlineAt } : {}),
        ...(typeof raw.error === 'string' ? { error: 'Card action failed' } : {}),
        ...(typeof raw.runEnd === 'string' && CARD_RUN_ENDS.has(raw.runEnd)
          ? { runEnd: raw.runEnd as Extract<ConversationItem, { kind: 'card' }>['runEnd'] }
          : {}),
        ...(raw.confirmedBy === 'owner' || raw.confirmedBy === 'rule' ? { confirmedBy: raw.confirmedBy } : {}),
        ...(typeof raw.confirmedRuleId === 'string' ? { confirmedRuleId: raw.confirmedRuleId } : {}),
      };
    }
    default:
      return undefined;
  }
}

function projectThreadView(raw: unknown): PhoneThreadView | undefined {
  if (!isPlainRecord(raw) || typeof raw.botId !== 'string' || typeof raw.threadId !== 'string') return undefined;
  const thread = projectThreadSummary(raw.thread);
  if (thread === undefined || !Array.isArray(raw.items)) return undefined;
  const artifacts = copyStringArray(raw.artifacts);
  const cancellable = copyStringArray(raw.cancellable);
  if (artifacts === undefined || cancellable === undefined || !Array.isArray(raw.forwardTargets)) return undefined;

  const items: PhoneConversationItem[] = [];
  const visible = new Set<string>();
  for (const item of raw.items) {
    const projected = projectConversationItem(item);
    if (projected === undefined) continue;
    items.push(projected);
    if (projected.kind === 'widget' || projected.kind === 'report') visible.add(projected.key);
  }
  const forwardTargets: ForwardTarget[] = [];
  for (const target of raw.forwardTargets) {
    if (!isPlainRecord(target) || typeof target.botId !== 'string' || typeof target.threadId !== 'string') continue;
    if (typeof target.title !== 'string' && target.title !== null) continue;
    forwardTargets.push({ botId: target.botId, threadId: target.threadId, title: target.title });
  }
  return {
    botId: raw.botId,
    threadId: raw.threadId,
    thread,
    items,
    artifacts: artifacts.filter((key): key is PhoneThreadView['artifacts'][number] => visible.has(key)),
    cancellable,
    forwardTargets,
  };
}

/** A closed `{ key, label }` pair (`providerLabels`, `bot.threadProviders`, #3270); anything else is dropped. */
function projectProviderLabels(raw: unknown): ProviderLabel[] {
  if (!Array.isArray(raw)) return [];
  const labels: ProviderLabel[] = [];
  for (const entry of raw) {
    if (isPlainRecord(entry) && typeof entry.key === 'string' && typeof entry.label === 'string') {
      labels.push({ key: entry.key, label: entry.label });
    }
  }
  return labels;
}

function projectBoardView(raw: BoardView): PhoneBoardView | typeof BLOCKED {
  if (!isPlainRecord(raw) || !Array.isArray(raw.bots) || !Array.isArray(raw.roles)
    || !Array.isArray(raw.models) || !Array.isArray(raw.groups)
    || !isFiniteNumber(raw.needsYou) || typeof raw.busy !== 'boolean' || typeof raw.deviceName !== 'string') {
    return BLOCKED;
  }
  const bots: BotView[] = [];
  for (const bot of raw.bots) {
    const projected = projectBotView(bot);
    if (projected !== undefined) bots.push(projected);
  }
  const roles: RolePreset[] = [];
  for (const role of raw.roles) {
    const projected = projectRolePreset(role);
    if (projected !== undefined) roles.push(projected);
  }
  const models: ModelChoice[] = [];
  for (const model of raw.models) {
    const projected = projectModelChoice(model);
    if (projected !== undefined) models.push(projected);
  }
  const groups: ThreadGroup[] = [];
  for (const group of raw.groups) {
    const projected = projectThreadGroup(group);
    if (projected !== undefined) groups.push(projected);
  }
  let bot: BoardView['bot'];
  if (raw.bot !== undefined) {
    if (!isPlainRecord(raw.bot) || typeof raw.bot.botId !== 'string' || !Array.isArray(raw.bot.groups)) return BLOCKED;
    const botGroups: ThreadGroup[] = [];
    for (const group of raw.bot.groups) {
      const projected = projectThreadGroup(group);
      if (projected !== undefined) botGroups.push(projected);
    }
    bot = { botId: raw.bot.botId, groups: botGroups, threadProviders: projectProviderLabels(raw.bot.threadProviders) };
  }
  let thread: PhoneThreadView | undefined;
  if (raw.thread !== undefined) {
    thread = projectThreadView(raw.thread);
    if (thread === undefined) return BLOCKED;
  }
  return {
    bots,
    roles,
    models,
    providerLabels: projectProviderLabels(raw.providerLabels),
    groups,
    needsYou: raw.needsYou,
    topicNeedsYou: [],
    ...(bot !== undefined ? { bot } : {}),
    ...(thread !== undefined ? { thread } : {}),
    busy: raw.busy,
    deviceName: raw.deviceName,
  };
}

type PhoneProjectors = {
  readonly [M in PhoneRemoteMethod]: (raw: BridgeMethods[M]['result']) => PhoneMethodResult<M> | typeof BLOCKED;
};

/**
 * Exhaustive per-method allowlist projection table, typed against `PHONE_REMOTE_METHODS`
 * (`PhoneRemoteMethod`) so adding a phone method without an explicit projector fails to compile.
 */
export const PHONE_RESULT_PROJECTORS: PhoneProjectors = {
  status: projectHostState,
  'board.view': projectBoardView,
  'thread.report': projectReportRead,
  'thread.markViewed': projectNull,
  'activity.cards': projectActivityCards,
  'activity.card': projectActivityCard,
  'thread.open': projectThreadOpen,
  'thread.send': projectThreadSend,
  'thread.cancel': projectThreadCancel,
  'thread.decideCard': projectNull,
  'activity.approve': projectNull,
  'activity.reject': projectNull,
  'thread.act': projectThreadAct,
};

/**
 * Closed outbound sanitizer for pushed `RemoteBridgeEvent`s: accepts only the closed
 * `state` / `changed` / `draft` event shapes, drops unlisted fields and non-bridge events
 * (such as `watch.auth`), and maps Host/draft error strings to fixed codes/labels.
 */
export function sanitizePhoneBridgeEvent(event: unknown): RemoteBridgeEvent | null {
  if (!isPlainRecord(event) || 'event' in event) return null;
  if (event.kind === 'state') {
    const state = projectHostState(event.state as HostState);
    return state === BLOCKED ? null : { kind: 'state', state };
  }
  if (event.kind === 'changed' && isFiniteNumber(event.seq)) {
    return { kind: 'changed', seq: event.seq };
  }
  if (
    event.kind === 'draft'
    && typeof event.botId === 'string'
    && typeof event.threadId === 'string'
    && typeof event.turnId === 'string'
    && isFiniteNumber(event.revision)
  ) {
    const draft = projectDraft(event.draft);
    return draft === undefined
      ? null
      : { kind: 'draft', botId: event.botId, threadId: event.threadId, turnId: event.turnId, revision: event.revision, draft };
  }
  return null;
}

/**
 * Closed outbound allowlist projection for RPC replies sent to a phone client: projects only
 * named, known-safe fields per `PhoneRemoteMethod`, drops unknown-typed fields by default, and
 * maps Host error strings to fixed generic labels.
 */
export function sanitizePhoneCallResult<M extends PhoneRemoteMethod>(
  method: M,
  result: RemoteCallResult<M>,
): PhoneCallResult<M> {
  if (!result.ok) {
    if (result.code === 'remote_method_forbidden') {
      return {
        ok: false,
        code: 'remote_method_forbidden',
        message: 'Use the desktop app for this action.',
        setupHint: result.setupHint,
      };
    }
    if (Object.hasOwn(ERROR_LABELS, result.code)) {
      return { ok: false, code: result.code, message: ERROR_LABELS[result.code] };
    }
    return { ok: false, code: 'method_failed', message: ERROR_LABELS.method_failed };
  }
  if (!Object.hasOwn(PHONE_RESULT_PROJECTORS, method)) {
    return { ok: false, code: 'method_failed', message: ERROR_LABELS.method_failed };
  }
  const projected = PHONE_RESULT_PROJECTORS[method](result.result);
  if (projected === BLOCKED) {
    return { ok: false, code: 'method_failed', message: ERROR_LABELS.method_failed };
  }
  return { ok: true, result: projected };
}
