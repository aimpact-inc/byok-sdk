import { BASE_CONTENT_TYPES, mcpCallToolResultOutput, objectRecord as object, projectProviderContext, projectedServiceTier } from '../shared-rules.js';
import type { McpEventIdentities } from '../../mcp/event-identity.js';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { AgentEvent } from '@byok-sdk/protocol';
import type { MessageDraftDelta } from '../../types.js';
import { RuntimeExecutionFailure } from '../../runtime-failure.js';

/** Structural SPI: one complete kernel record of a Claude stream-json session. */
export interface ClaudeRecord {
  readonly seq: number;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly kind: string;
  readonly id?: string;
  readonly direction?: string;
  readonly requestId?: string;
  readonly body: unknown;
}

/**
 * A raw parsed line from `claude --output-format stream-json`. Shapes vary
 * a lot by `type` (and, for `system`, by `subtype`) — see the doc comments
 * on the individual mapping functions below for the concrete shapes this
 * was empirically captured against. Kept as a loose bag rather than a full
 * discriminated union for the same reason pi's `PiRpcMessage` is: this
 * module only needs a handful of fields off of each frame.
 */
export interface ClaudeStreamMessage {
  type: string;
  [key: string]: unknown;
}

/** Control traffic: session controls and runtime requests, never AgentEvents. */
const CONTROL_FRAMES: ReadonlySet<unknown> = new Set(['control_request', 'control_response', 'control_cancel_request']);

/**
 * The native stream-json frame a session record retains, for the mapping
 * below. The OAR stream-json session records every parsed stdout line as a
 * frame with its `native` line, except the control responses the adapter's
 * profile consumes; requests and responses are their own records.
 */
export interface ClaudeFrame {
  readonly native: ClaudeStreamMessage;
  readonly agentPath: readonly string[];
  readonly context?: Record<string, unknown>;
  readonly serviceTier?: Extract<AgentEvent, { type: 'service_tier' }>;
  readonly textTail?: { readonly text: string; readonly continues: boolean };
  readonly outcome?: 'completed' | 'aborted' | 'failed';
}

/** Claude's native fast-mode status, including a temporary downgrade during cooldown. */
export function claudeServiceTierEvent(message: Record<string, unknown> | undefined): Extract<AgentEvent, { type: 'service_tier' }> | undefined {
  const status = message?.fast_mode_state;
  if (status === 'on') return { type: 'service_tier', serviceTier: 'fast' };
  if (status === 'off' || status === 'cooldown') return { type: 'service_tier', serviceTier: 'default' };
  return undefined;
}

function asNonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function contextWindowOf(result: Record<string, unknown>, model: string | null): number | null {
  const modelUsage = object(result.modelUsage);
  if (modelUsage === undefined) return null;
  const entry = object((model === null ? undefined : modelUsage[model]) ?? Object.values(modelUsage)[0]);
  return entry === undefined ? null : asNonNegativeNumber(entry.contextWindow);
}

/**
 * BYOK projection over npm OAR's `rawEvents` fixing the 3 upstream deltas without patching OAR:
 * 1. Keep root context/metering across child `result` frames (`agentPath.length > 0`).
 * 2. Keep root `abortRequested` across child `result` frames and refused interrupts.
 * 3. Reset a remembered subagent `tool_use` id when the root agent reuses that id.
 */
export class ClaudeRawProjection {
  readonly #agents = new Map<string, readonly string[]>();
  readonly #abortRequests = new Set<string>();
  #rootContext: { kind: 'unchanged' | 'sent' | 'compacted'; tokens?: number; model: string | null } = { kind: 'unchanged', model: null };
  #rootAbortRequested = false;
  readonly #outcomes: Array<'completed' | 'aborted' | 'failed'> = [];

  get agents(): ReadonlyMap<string, readonly string[]> { return this.#agents; }
  get abortRequested(): boolean { return this.#rootAbortRequested; }
  get turnOutcomes(): readonly ('completed' | 'aborted' | 'failed')[] { return this.#outcomes; }

  /** Compute the authoritative agent path for a raw frame, fixing root tool_use id reuse. */
  attribute(message: ClaudeStreamMessage): readonly string[] {
    const parent = message.parent_tool_use_id;
    const agentPath: readonly string[] = typeof parent === 'string' && parent.length > 0
      ? [...(this.#agents.get(parent) ?? []), parent]
      : [];
    if (message.type === 'assistant' || message.type === 'stream_event') {
      const event = message.type === 'stream_event' ? object(message.event) : undefined;
      const partial = event?.type === 'content_block_start' ? object(event.content_block) : undefined;
      const blocks = partial !== undefined
        ? [partial]
        : (Array.isArray(object(message.message)?.content) ? object(message.message)!.content as unknown[] : []);
      for (const raw of blocks) {
        const block = object(raw);
        if (block?.type !== 'tool_use' || typeof block.id !== 'string' || block.id.length === 0) continue;
        if (agentPath.length === 0) this.#agents.delete(block.id);
        else this.#agents.set(block.id, agentPath);
      }
    }
    return agentPath;
  }

  /** Observe one OAR kernel record and return the projected `ClaudeFrame` when it carries a visible stream frame. */
  observe(record: ClaudeRecord, textTail?: { readonly text: string; readonly continues: boolean }): ClaudeFrame | undefined {
    const body = object(record.body);
    if (record.kind === 'request' && record.direction === 'toRuntime' && body?.kind === 'abort' && typeof record.id === 'string') {
      this.#abortRequests.add(record.id);
      return undefined;
    }
    if (record.kind === 'response' && typeof record.requestId === 'string' && this.#abortRequests.delete(record.requestId)) {
      if (body?.kind === 'accepted') this.#rootAbortRequested = true;
      return undefined;
    }
    if (record.kind !== 'frame') return undefined;
    const native = object(body?.native);
    if (native === undefined) return undefined;
    const frame = native as ClaudeStreamMessage;
    const agentPath = this.attribute(frame);
    if (CONTROL_FRAMES.has(frame.type)) return undefined;
    const root = agentPath.length === 0;
    let context: Record<string, unknown> | undefined;
    let outcome: 'completed' | 'aborted' | 'failed' | undefined;

    if (root && frame.type === 'assistant') {
      const inner = object(frame.message);
      const usage = object(inner?.usage);
      const model = typeof inner?.model === 'string' ? inner.model : null;
      if (usage !== undefined && model !== '<synthetic>') {
        const tokens = (asNonNegativeNumber(usage.input_tokens) ?? 0)
          + (asNonNegativeNumber(usage.cache_read_input_tokens) ?? 0)
          + (asNonNegativeNumber(usage.cache_creation_input_tokens) ?? 0);
        this.#rootContext = { kind: 'sent', tokens, model: model ?? this.#rootContext.model };
      }
    } else if (root && frame.type === 'system' && frame.subtype === 'compact_boundary') {
      this.#rootContext = { kind: 'compacted', model: this.#rootContext.model };
    } else if (frame.type === 'result') {
      if (root) {
        if (this.#rootContext.kind !== 'unchanged') {
          const contextWindow = contextWindowOf(frame, this.#rootContext.model);
          const tokens = this.#rootContext.kind === 'sent' ? (this.#rootContext.tokens ?? null) : null;
          const percent = tokens === null || contextWindow === null || contextWindow === 0 ? null : Math.round((tokens / contextWindow) * 100);
          context = { tokens, contextWindow, percent };
        }
        this.#rootContext = { kind: 'unchanged', model: this.#rootContext.model };
        outcome = this.#rootAbortRequested ? 'aborted' : frame.is_error === true ? 'failed' : 'completed';
        this.#rootAbortRequested = false;
        this.#outcomes.push(outcome);
      } else {
        outcome = frame.is_error === true ? 'failed' : 'completed';
      }
    }

    const serviceTier = root ? (projectedServiceTier(body?.events) ?? claudeServiceTierEvent(frame)) : undefined;
    return {
      native: frame,
      agentPath,
      context,
      ...(serviceTier === undefined ? {} : { serviceTier }),
      ...(textTail === undefined ? {} : { textTail }),
      ...(outcome === undefined ? {} : { outcome }),
    };
  }
}

export function claudeRecordFrame(record: ClaudeRecord): ClaudeFrame | undefined {
  if (record.kind !== 'frame') return undefined;
  const body = object(record.body);
  const native = object(body?.native);
  if (native === undefined) return undefined;
  const frame = native as ClaudeStreamMessage;
  if (CONTROL_FRAMES.has(frame.type)) return undefined;
  const root = record.agentPath.length === 0;
  let context: Record<string, unknown> | undefined;
  if (root && Array.isArray(body?.events)) {
    for (const value of body.events) {
      const event = object(value);
      if (event?.kind === 'usage') context = object(object(event.usage)?.context);
    }
  }
  const serviceTier = root ? projectedServiceTier(body?.events) : undefined;
  return {
    native: frame,
    agentPath: record.agentPath,
    context,
    ...(serviceTier === undefined ? {} : { serviceTier }),
  };
}

/** The context window of the model `system/init` named, else the one window `result.modelUsage` reports. */
export function parseClaudeContextWindow(modelUsage: unknown, initModel?: string): number | null {
  if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return null;
  const windows = new Set<number>();
  for (const [model, value] of Object.entries(modelUsage)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const window = (value as { contextWindow?: unknown }).contextWindow;
    if (typeof window !== 'number' || !Number.isSafeInteger(window) || window <= 0) continue;
    if (model === initModel) return window;
    windows.add(window);
  }
  return windows.size === 1 ? [...windows][0]! : null;
}

/**
 * Cross-message correlation state a single {@link ClaudeSession} (in
 * `../claude-adapter.ts`) owns for its whole lifetime.
 *
 * Unlike pi's `tool_execution_start`/`tool_execution_end` frames (which
 * both carry `toolName` directly, so `../pi/events.ts` can stay a pure,
 * stateless function), claude's Messages-API-shaped transcript splits a
 * tool call across two DIFFERENT frame types: the `assistant` frame's
 * `tool_use` content block carries `{id, name, input}`, but the later
 * `user` frame's `tool_result` content block carries only `{tool_use_id,
 * content, is_error}` — no tool name at all. Since this protocol's own
 * `AgentEvent` schema requires `tool_result.tool: string`, this mapper has
 * no choice but to remember `tool_use_id -> name` from the `tool_use` block
 * and look it up when the matching `tool_result` arrives later. This is a
 * genuine, disclosed structural difference from pi, not an arbitrary
 * design choice — see the M2-a report for the full reasoning.
 */
export interface ToolUseCorrelation {
  readonly toolNameByUseId: Map<string, string>;
  readonly mcpIdentities?: McpEventIdentities;
}

export interface MapClaudeMessageOptions {
  /** `ctx.workspaceDir` for the task — used only to compute a workspace-relative `name` for a possible `artifact` AgentEvent (see `tryBuildArtifactEvent`'s doc comment). */
  workspaceDir: string;
  context?: Record<string, unknown>;
  initModel?: string;
  agentPath?: readonly string[];
  redactDiagnostic?: (text: string) => string;
}

export interface MapClaudeMessageResult {
  events: Array<AgentEvent | MessageDraftDelta>;
  /** Present only when this frame is authoritative terminal failure evidence. */
  terminalFailure?: RuntimeExecutionFailure;
  /**
   * Set when this exact frame (or, for `assistant`/`user` frames, one
   * content block inside it) was genuinely unrecognized — a frame/subtype/
   * block-type this adapter has never been told to expect — as opposed to
   * routine bookkeeping this mapper deliberately ignores (see
   * `ROUTINE_CLAUDE_SYSTEM_SUBTYPES` and the `thinking`/`redacted_thinking`
   * cases below). The caller (`ClaudeSession`'s event iterator) is
   * responsible for actually recording it (via
   * `ClaudeStreamSession.recordUnmappedFrame`) — mirrors pi's
   * `ROUTINE_PI_EVENT_TYPES` check living in `PiSession`'s iterator rather
   * than inside `mapPiMessageToAgentEvent` itself. At most one label per
   * call even if a frame has several unmapped things in it — sufficient
   * for the "did this regress" self-diagnosing purpose this exists for,
   * without needing a list.
   */
  unmappedLabel?: string;
}

function missingToolCallIdFailure(frame: 'tool_use' | 'tool_result'): RuntimeExecutionFailure {
  return new RuntimeExecutionFailure({
    phase: 'run',
    retry: 'non-retryable',
    reason: `claude ${frame} frame had no authoritative tool call id`,
  });
}

function isAuthoritativeToolCallId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * `system` frame subtypes empirically observed on real stream-json output
 * from the installed claude 2.1.212 binary that carry no `AgentEvent`
 * equivalent — routine bookkeeping, deliberately ignored:
 *
 * - `init`: session/turn start. Carries `session_id`, `tools`, `cwd`,
 *   `permissionMode`, etc. `session_id` specifically is NOT read here —
 *   the adapter's session (`stream-session.ts`) captures it from the
 *   init record for its sessionRef bookkeeping.
 * - `hook_started` / `hook_response`: fired when the user's own Claude Code
 *   installation has configured lifecycle hooks (e.g. `SessionStart`) —
 *   machine/config-specific, not part of this protocol's surface at all.
 * - `thinking_tokens`: periodic token-count-estimate bookkeeping emitted
 *   while the model is reasoning; no user-visible content.
 *
 * A `system` frame whose `subtype` is NOT in this set is treated as
 * genuinely unmapped (see `mapClaudeMessageToAgentEvents`'s `system` case)
 * rather than silently folded into "system frames are always routine" —
 * this is deliberately finer-grained than lumping the whole `system` type
 * together, so a future/unobserved subtype (e.g. something compaction- or
 * budget-related) shows up as a one-time warning instead of disappearing
 * the way the pi adapter's own root-cause hang (a real settle event with no
 * mapping, silently swallowed) did before that bug was found.
 */
export const ROUTINE_CLAUDE_SYSTEM_SUBTYPES: ReadonlySet<string> = new Set([
  'init',
  'hook_started',
  'hook_response',
  'thinking_tokens',
]);

/** Claude tool names whose successful `tool_result` may correspond to a file written into the task workspace — see `tryBuildArtifactEvent`. `Write` is fully empirically confirmed (real `tool_use_result.filePath`/`.type:"create"` shape captured live); `Edit`/`NotebookEdit` are included by Claude Code's naming convention — not independently re-verified frame-by-frame here. */
const FILE_WRITING_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit', 'NotebookEdit']);

const EXTENSION_CONTENT_TYPES: Readonly<Record<string, string>> = {
  ...BASE_CONTENT_TYPES,
  '.tsx': 'text/plain',
  '.jsx': 'text/plain',
};

/** Best-effort, extension-based content-type guess — deliberately not a full MIME sniffer (out of scope; `AgentEventSchema.artifact.contentType` just needs a non-empty string). */
function guessContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/**
 * `assistant` frames carry ONE new Messages-API content block per frame in
 * every live capture this adapter's empirical probes observed (never
 * multiple) — this still iterates the whole `content` array defensively
 * rather than assuming array length 1, since nothing in claude's own
 * documented wire contract guarantees that stays true.
 */
function mapAssistant(msg: ClaudeStreamMessage, correlation: ToolUseCorrelation): MapClaudeMessageResult {
  const message = msg.message as { content?: unknown } | undefined;
  const content = message?.content;
  if (!Array.isArray(content)) return { events: [] };

  const events: AgentEvent[] = [];
  let unmappedLabel: string | undefined;

  for (const raw of content) {
    const block = raw as { type?: unknown; [key: string]: unknown };
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') {
          events.push({ type: 'progress', text: block.text });
        }
        break;

      case 'tool_use':
        if (!isAuthoritativeToolCallId(block.id)) {
          return { events: [], terminalFailure: missingToolCallIdFailure('tool_use') };
        }
        if (typeof block.name === 'string') {
          correlation.toolNameByUseId.set(block.id, block.name);
          const mcp = correlation.mcpIdentities?.get(block.name);
          events.push({ type: 'tool_use', ...(mcp === undefined ? {} : { mcp }), tool: block.name, input: block.input, toolCallId: block.id });
        }
        break;

      // Deliberately NOT mapped to `progress` — mirrors pi's own choice to
      // ignore `thinking_delta` sub-events (see `../pi/events.ts`). Two
      // independent reasons: (1) the daemon's `task-runner.ts` folds every
      // `progress` event's text into `task.complete.summary` verbatim —
      // surfacing raw model reasoning there would leak internal
      // chain-of-thought to whatever SaaS embeds this SDK; (2) on several
      // current-generation models this content is empty by design anyway
      // (`display: "omitted"` is the default — see the claude-api skill's
      // "Thinking & Effort" reference) even though it was NOT empty in this
      // task's own live captures against `claude-haiku-4-5`. `redacted_thinking`
      // is a documented Anthropic Messages API block type never observed
      // live here; treated identically for the same reasoning.
      case 'thinking':
      case 'redacted_thinking':
        break;

      default:
        unmappedLabel = unmappedLabel ?? `assistant-block:${String(block.type)}`;
    }
  }

  return { events, unmappedLabel };
}

/**
 * `user` frames in stream-json output are NOT a human sending input — they
 * are claude echoing a `tool_result` back into the transcript (the same
 * "user" role the underlying Messages API uses for tool results). Two
 * concrete verbatim shapes captured live:
 *
 * Denied (no permission granted, headless — see `../claude-adapter.ts`'s
 * doc comment for the full approval-model finding):
 * ```json
 * {"type":"user","message":{"role":"user","content":[{"type":"tool_result",
 *   "content":"Claude requested permissions to write to <path>, but you
 *   haven't granted it yet.","is_error":true,"tool_use_id":"toolu_..."}]},
 *  "tool_use_result":"Error: Claude requested permissions to write to
 *   <path>, but you haven't granted it yet."}
 * ```
 *
 * Successful Write (the shape `tryBuildArtifactEvent` reads):
 * ```json
 * {"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_...",
 *   "type":"tool_result","content":"File created successfully at: <path> ..."}]},
 *  "tool_use_result":{"type":"create","filePath":"<absolute path>",
 *   "content":"...","structuredPatch":[],"originalFile":null,"userModified":false}}
 * ```
 *
 * `content` on the `tool_result` block was only ever observed as a plain
 * string in this task's captures (never the content-block-array shape the
 * general Messages API allows) — `output.content` below is passed through
 * as `unknown` regardless, so a future array shape still round-trips
 * correctly without a mapping change.
 */
function normalizeClaudeMcpContent(blockContent: unknown): unknown[] | undefined {
  if (Array.isArray(blockContent)) return blockContent;
  if (typeof blockContent === 'string') return [{ type: 'text', text: blockContent }];
  return undefined;
}

/**
 * The adapter is the single authority for an MCP result's `isError`.
 * Anthropic's `tool_result` block defines `is_error` as optional with a
 * default of `false`, and Claude Code (2.1.336 observed) omits it on a
 * successful MCP call. So an MCP result that carries a payload (`content` or
 * `structuredContent`) and no `is_error` projects `isError: false`. It is
 * `true` when the block says `is_error: true`, when `tool_use_result.isError`
 * is `true`, or when there is no payload at all. Non-MCP `tool_result` blocks
 * keep passing `is_error` through unchanged (absent stays absent).
 */
function projectClaudeMcpToolResult(
  blockContent: unknown,
  toolUseResult: unknown,
  blockIsError: boolean | undefined,
): { output: Record<string, unknown>; isError: boolean } {
  const result = object(toolUseResult);
  let content: unknown[] | undefined;
  if (Array.isArray(result?.content)) content = result.content;
  else if (Array.isArray(toolUseResult)) content = toolUseResult;
  else content = normalizeClaudeMcpContent(blockContent);
  const structuredContent = result?.structuredContent !== undefined && result.structuredContent !== null
    ? result.structuredContent
    : undefined;
  const hasPayload = content !== undefined || structuredContent !== undefined;
  const isError = blockIsError === true || result?.isError === true || !hasPayload;
  return {
    output: mcpCallToolResultOutput(content, structuredContent),
    isError,
  };
}

function mapUser(msg: ClaudeStreamMessage, correlation: ToolUseCorrelation, options: MapClaudeMessageOptions): MapClaudeMessageResult {
  // npm OAR starts Claude with `--replay-user-messages`; echoed prompt inputs carry no tool_result events.
  if (msg.isReplay === true) return { events: [] };
  const message = msg.message as { content?: unknown } | undefined;
  const content = message?.content;
  if (!Array.isArray(content)) return { events: [] };

  const events: AgentEvent[] = [];
  let unmappedLabel: string | undefined;
  const toolResultCount = content.filter((raw) => (raw as { type?: unknown } | null)?.type === 'tool_result').length;

  for (const raw of content) {
    const block = raw as { type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };
    if (block.type !== 'tool_result') {
      unmappedLabel = unmappedLabel ?? `user-block:${String(block.type)}`;
      continue;
    }

    if (!isAuthoritativeToolCallId(block.tool_use_id)) {
      return { events: [], terminalFailure: missingToolCallIdFailure('tool_result') };
    }
    // The tool name is a display label only. A valid native ID with no prior
    // local use frame remains explicitly unpaired; it is never matched by
    // name or by output content.
    const tool = correlation.toolNameByUseId.get(block.tool_use_id) ?? 'unknown';
    const mcp = correlation.mcpIdentities?.get(tool);
    const isError = typeof block.is_error === 'boolean' ? block.is_error : undefined;
    if (mcp !== undefined) {
      const projected = projectClaudeMcpToolResult(
        block.content,
        toolResultCount === 1 ? msg.tool_use_result : undefined,
        isError,
      );
      const event: Extract<AgentEvent, { type: 'tool_result' }> = {
        type: 'tool_result',
        mcp,
        tool,
        output: projected.output,
        toolCallId: block.tool_use_id,
        isError: projected.isError,
      };
      events.push(event);
      continue;
    }
    const event: Extract<AgentEvent, { type: 'tool_result' }> = {
      type: 'tool_result',
      tool,
      output: { content: block.content },
      toolCallId: block.tool_use_id,
    };
    if (isError !== undefined) event.isError = isError;
    events.push(event);

    if (isError === false && FILE_WRITING_TOOLS.has(tool)) {
      const artifact = tryBuildArtifactEvent(msg, options.workspaceDir);
      if (artifact) events.push(artifact);
    }
  }

  return { events, unmappedLabel };
}

/**
 * Real claude has no dedicated "artifact" wire message the way pi's fixture
 * fakes one (see `../pi/events.ts`'s doc comment on that case) — but for a
 * successful `Write` (confirmed shape above), the SAME `user` frame's
 * top-level `tool_use_result.filePath` sibling field gives this adapter
 * something pi never had: a real, live-observed, absolute path to the file
 * claude just wrote. This turns it into a workspace-relative `name` for the
 * protocol's `artifact` `AgentEvent`.
 *
 * A written file OUTSIDE `workspaceDir` never produces an artifact event —
 * this is not just defensive coding, it is the concrete fix for a real,
 * confirmed case: `--permission-mode plan` writes its own plan document to
 * `~/.claude/plans/<slug>.md`, the user's actual home directory, regardless
 * of cwd. That
 * path always resolves outside `workspaceDir` and must never be reported to
 * the daemon as this task's artifact.
 */
function tryBuildArtifactEvent(msg: ClaudeStreamMessage, workspaceDir: string): AgentEvent | undefined {
  const toolUseResult = msg.tool_use_result as { filePath?: unknown } | undefined;
  const filePath = toolUseResult && typeof toolUseResult.filePath === 'string' ? toolUseResult.filePath : undefined;
  if (!filePath) return undefined;

  // `workspaceDir` (`ctx.workspaceDir`) and the absolute `filePath` claude
  // reports can each be expressed through a different symlink alias of the
  // same real location — hit empirically on macOS, where `os.tmpdir()`
  // itself is a symlink (`/var/folders/... -> /private/var/folders/...`)
  // and a spawned child process's own `process.cwd()` reports the
  // REALPATH-resolved form regardless of which alias `cwd` was set to when
  // spawning it. Comparing the raw strings directly misclassifies a file
  // that genuinely IS inside the workspace as outside it purely because of
  // which alias each side happened to use — confirmed live: this silently
  // dropped every artifact event for a workspace created under this
  // machine's own `os.tmpdir()` before this fix. Resolve both through
  // `realpath` before comparing — mirrors `task-runner.ts`'s own
  // `openArtifact()`, which resolves the exact same alias-mismatch class
  // for its downstream containment check.
  //
  // Realpath is applied to the *directory*, not the file itself: the file
  // is expected to exist by the time this runs against real claude output
  // (the tool_result frame only arrives after the write actually
  // happened), but resolving the directory rather than the leaf path keeps
  // this correct even when it doesn't (a stale/removed artifact, or a pure
  // unit test constructing a `tool_use_result` without writing real bytes)
  // — falls back to the raw directory on a realpath failure (e.g. it too
  // doesn't exist), matching `openArtifact`'s own defensive fallback.
  const realWorkspaceDir = tryRealpath(workspaceDir) ?? workspaceDir;
  const fileDir = path.dirname(filePath);
  const realFileDir = tryRealpath(fileDir) ?? fileDir;
  const realFilePath = path.join(realFileDir, path.basename(filePath));

  const relative = path.relative(realWorkspaceDir, realFilePath);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    return undefined;
  }

  return { type: 'artifact', name: relative, contentType: guessContentType(filePath) };
}

function tryRealpath(candidate: string): string | undefined {
  try {
    return realpathSync(candidate);
  } catch {
    return undefined;
  }
}

/**
 * `result` is claude's real "whole run settled" signal (the direct
 * counterpart to pi's `agent_settled` — see `../pi/events.ts`'s doc comment on
 * why that distinction mattered there). Confirmed live: it is always the
 * LAST frame of a turn, whether the turn succeeded (`is_error:false`,
 * `subtype:"success"`) or failed before ever reaching the model (e.g. an
 * unresolvable `--resume` target: `subtype:"error_during_execution"`,
 * `is_error:true`, `errors:["No conversation found with session ID: ..."]`,
 * process exit code 1 — but STILL a clean, parseable stream-json frame,
 * unlike pi's equivalent bad-invocation case which produces no structured
 * output at all and forces the adapter to fall back to a raw stderr tail).
 * `is_error` (not `subtype`) is the field this switches on, since it is a
 * plain boolean rather than a string this adapter would otherwise need to
 * pattern-match against every observed/unobserved subtype spelling.
 *
 * `usage` (pre-freeze protocol addition — see `extractClaudeUsageEvent`'s
 * doc comment) is extracted on BOTH branches, not just success: a real
 * mid-generation API error could still carry partial usage, and an empty/
 * absent `usage` (the confirmed shape on the pre-flight "no conversation
 * found" failure — no model call was ever made) just yields no event, same
 * as the success path. Ordering is load-bearing: `usage`, when present, is
 * placed BEFORE `turn_end`/`error` in the returned array — `ClaudeSession`'s
 * event iterator (`../claude-adapter.ts`) buffers this array and drains it
 * in order, and `task-runner.ts`'s `pump()` returns the instant it sees
 * `turn_end`, so anything queued after it would never be read. `error` does
 * not end the read loop the same way, so the ordering there is for
 * consistency rather than a delivery requirement.
 */
function mapResult(msg: ClaudeStreamMessage, options: MapClaudeMessageOptions): MapClaudeMessageResult {
  const usage = extractClaudeUsageEvent(msg.usage) ?? { type: 'usage' as const };
  const contextWindow = parseClaudeContextWindow(msg.modelUsage, options.initModel);
  projectProviderContext(usage, { contextWindow, ...options.context });
  const usageEvent = Object.keys(usage).length > 1 ? usage : undefined;
  // Cross-model review finding: success must require `is_error === false`
  // EXPLICITLY — the previous `!== true` check treated a MISSING or
  // non-boolean `is_error` (a malformed/future `result` frame) as success
  // too, which would have reported task.complete for a turn that never
  // actually said it succeeded. `result` is the wire's own terminal signal
  // (see this function's own doc comment above) — never inferred.
  const aborted = msg.is_error === true && msg.subtype === 'error_during_execution' && (msg.terminal_reason === 'aborted_streaming' || msg.terminal_reason === 'aborted_tools');
  // This is a runtime turn boundary, not a product success decision; TaskRunner retains cancellation authority.
  if (msg.is_error === false || aborted) {
    const events: AgentEvent[] = usageEvent ? [usageEvent, { type: 'turn_end' }] : [{ type: 'turn_end' }];
    return { events };
  }
  const errors = Array.isArray(msg.errors) ? msg.errors.filter((e): e is string => typeof e === 'string') : [];
  // Shared between both failure branches below: the SAME "errors array wins,
  // result string is the fallback" extraction `is_error === true` has always
  // used. `undefined` means the frame carried neither.
  const diagnostic =
    errors.length > 0 ? errors.join('; ') : typeof msg.result === 'string' && msg.result.length > 0 ? msg.result : undefined;
  const redactDiagnostic = options.redactDiagnostic ?? ((text: string) => text);
  const malformedDetail = diagnostic === undefined || msg.is_error === true ? diagnostic : redactDiagnostic(diagnostic);
  const message = redactDiagnostic(
    msg.is_error === true
      ? (diagnostic ?? 'claude reported an error result')
      : // M4 hardening: a missing/invalid `is_error` is already fail-closed
        // (treated as failure, never inferred as success — see above), but
        // this branch used to report ONLY the generic fallback string, even
        // when the frame actually carried a perfectly usable `result`/
        // `errors` payload (real diagnostic content is only read above when
        // `is_error === true` EXACTLY, so a malformed-but-otherwise-populated
        // frame silently lost it). Appending `diagnostic` here (when
        // present) preserves the fail-closed verdict — this is still always
        // an `error` AgentEvent — while no longer discarding whatever the
        // frame actually said. Truncated defensively: this is an
        // unexpected/malformed frame shape, not the normal error path, so
        // the content could in principle be arbitrarily large.
        malformedDetail
          ? `claude result frame had a missing/invalid is_error flag (got ${JSON.stringify(msg.is_error)}) — treating as failure, fail-closed; diagnostic content on the frame: ${truncateResultDiagnostic(malformedDetail)}`
          : `claude result frame had a missing/invalid is_error flag (got ${JSON.stringify(msg.is_error)}) — treating as failure, fail-closed`,
  );
  const events: AgentEvent[] = usageEvent ? [usageEvent, { type: 'error', message }] : [{ type: 'error', message }];
  return {
    events,
    terminalFailure: new RuntimeExecutionFailure({
      phase: 'run',
      retry: 'non-retryable',
      reason: msg.is_error === true ? 'claude reported terminal task failure' : 'claude emitted a malformed terminal result frame',
    }),
  };
}

/** Sane upper bound on how much of a malformed `result` frame's own diagnostic content (`errors`/`result`) gets folded into the fail-closed message above — no existing truncation helper in this file to reuse (the codex adapter's equivalent, `codex-adapter.ts`'s `JSON.stringify(evt).slice(0, 200)`, lives in a different module entirely), so this is its own small, local bound rather than a shared one. */
const RESULT_DIAGNOSTIC_MAX_CHARS = 2000;

function truncateResultDiagnostic(text: string): string {
  return text.length > RESULT_DIAGNOSTIC_MAX_CHARS ? `${text.slice(0, RESULT_DIAGNOSTIC_MAX_CHARS)}… [truncated]` : text;
}

/**
 * Maps the `result` frame's `usage` object to a `usage` `AgentEvent`, or
 * `undefined` when nothing usable is present. Field names and shape
 * confirmed via a live minimal probe against the installed claude 2.1.212
 * binary (same version this adapter's other captures were made against —
 * see `claude-adapter.ts`'s class doc comment): a real `result.usage` looks
 * like `{"input_tokens":2,"cache_creation_input_tokens":35649,
 * "cache_read_input_tokens":0,"output_tokens":24,"server_tool_use":{...},
 * "service_tier":"standard",...}` — the standard Anthropic Messages API
 * usage shape, carried through verbatim by the Claude Code CLI.
 *
 * Mapping choices:
 * - `inputTokens` <- uncached `input_tokens` verbatim.
 * - `cachedInputTokens` <- `cache_read_input_tokens`.
 * - `cacheWriteInputTokens` <- `cache_creation_input_tokens`.
 * - `outputTokens` <- `output_tokens` verbatim.
 * - `reasoningTokens` / `totalTokens`: never populated for claude — neither
 *   a separate reasoning-token count nor a combined total appears anywhere
 *   in real claude output (thinking-block content is folded into
 *   `output_tokens`, not counted separately), so these stay absent rather
 *   than fabricated.
 */
function extractClaudeUsageEvent(rawUsage: unknown): Extract<AgentEvent, { type: 'usage' }> | undefined {
  if (!rawUsage || typeof rawUsage !== 'object') return undefined;
  const usage = rawUsage as Record<string, unknown>;
  const inputTokens = toNonNegativeInt(usage.input_tokens);
  const cachedInputTokens = toNonNegativeInt(usage.cache_read_input_tokens);
  const cacheWriteInputTokens = toNonNegativeInt(usage.cache_creation_input_tokens);
  const outputTokens = toNonNegativeInt(usage.output_tokens);
  if (inputTokens === undefined && cachedInputTokens === undefined && cacheWriteInputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  const event: Extract<AgentEvent, { type: 'usage' }> = { type: 'usage' };
  if (inputTokens !== undefined) event.inputTokens = inputTokens;
  if (cachedInputTokens !== undefined) event.cachedInputTokens = cachedInputTokens;
  if (cacheWriteInputTokens !== undefined) event.cacheWriteInputTokens = cacheWriteInputTokens;
  if (outputTokens !== undefined) event.outputTokens = outputTokens;
  return event;
}

/** Matches `AgentEventSchema`'s `usage` fields (`z.number().int().nonnegative().optional()`) — anything else (missing, a string, a float, negative) is treated as not-reported rather than coerced. */
function toNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Claude sends one `assistant` frame per content block, so one message can
 * span several frames that share `message.id`, and each text block is its
 * own `progress` event. This records which of those events continue a
 * message whose non-blank text already started, for
 * `Session.progressStartsMessage`. Text blocks in one frame always share a
 * message. Routine `system` frames and `stream_event` frames can arrive
 * mid-message and do not end it; any other frame does. A frame with no
 * string id never continues an earlier frame.
 *
 * Draft deltas (`stream_event`, from `--include-partial-messages`) carry the
 * message's `api_message_id`. The first non-blank delta of a new id starts a
 * draft message. Claude 2.1.302 sends a block's deltas before its `assistant`
 * frame, so the draft message starts before its `progress` does.
 */
export class AssistantMessageTracker {
  private readonly continuations = new WeakSet<AgentEvent>();
  private open: { messageId: string | undefined } | undefined;
  private draft: { messageId: unknown } | undefined;

  observe(msg: ClaudeStreamMessage, events: ReadonlyArray<AgentEvent | MessageDraftDelta>): void {
    if (msg.type === 'stream_event') {
      for (const event of events) {
        if (event.type !== 'message_draft_delta' || event.text.trim() === '') continue;
        event.startsMessage = this.draft === undefined || this.draft.messageId !== msg.api_message_id;
        this.draft = { messageId: msg.api_message_id };
      }
      return;
    }
    const id = msg.type === 'assistant' ? (msg.message as { id?: unknown } | undefined)?.id : undefined;
    const messageId = typeof id === 'string' ? id : undefined;
    const continues = msg.type === 'assistant' && messageId !== undefined && this.open?.messageId === messageId;
    if (!continues && msg.type !== 'system') this.open = undefined;
    if (msg.type !== 'assistant') return;
    for (const event of events) {
      if (event.type !== 'progress') continue;
      if (this.open !== undefined) this.continuations.add(event);
      else if (event.text.trim() !== '') this.open = { messageId };
    }
  }

  continueMessage(event: AgentEvent): void {
    this.continuations.add(event);
  }

  startsMessage(event: AgentEvent): boolean {
    return !this.continuations.has(event);
  }
}

/** Only text deltas feed the draft; thinking, signature and tool input deltas map to nothing. */
function mapStreamEvent(msg: ClaudeStreamMessage): MessageDraftDelta[] {
  const event = msg.event as { type?: unknown; delta?: { type?: unknown; text?: unknown } } | undefined;
  const text = event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' ? event.delta.text : undefined;
  return typeof text === 'string' ? [{ type: 'message_draft_delta', text, startsMessage: false }] : [];
}

/**
 * Map one raw claude stream-json line to zero or more normalized
 * `AgentEvent`s (a single `user` frame can produce two: `tool_result` plus
 * a derived `artifact`). See the per-`type` mapping functions above for the
 * concrete, empirically-captured shapes each branch handles.
 */
export function mapClaudeMessageToAgentEvents(
  msg: ClaudeStreamMessage,
  correlation: ToolUseCorrelation,
  options: MapClaudeMessageOptions,
): MapClaudeMessageResult {
  const mapped = mapClaudeMessage(msg, correlation, options);
  const path = options.agentPath;
  if (path === undefined || path.length === 0) return mapped;
  return { unmappedLabel: mapped.unmappedLabel, events: mapped.events.flatMap((event): AgentEvent[] => {
    switch (event.type) {
      case 'progress': case 'tool_use': case 'tool_result': case 'usage': case 'error':
        return [{ ...event, agentPath: [...path] }];
      default:
        return [];
    }
  }) };
}

function mapClaudeMessage(msg: ClaudeStreamMessage, correlation: ToolUseCorrelation, options: MapClaudeMessageOptions): MapClaudeMessageResult {
  switch (msg.type) {
    case 'stream_event':
      return { events: mapStreamEvent(msg) };
    case 'assistant':
      return mapAssistant(msg, correlation);
    case 'user':
      return mapUser(msg, correlation, options);
    case 'result':
      return mapResult(msg, options);
    case 'system': {
      const subtype = typeof msg.subtype === 'string' ? msg.subtype : undefined;
      if (subtype && ROUTINE_CLAUDE_SYSTEM_SUBTYPES.has(subtype)) return { events: [] };
      return { events: [], unmappedLabel: `system:${subtype ?? 'unknown'}` };
    }
    // Per-turn rate-limit-window bookkeeping, unconditionally emitted
    // alongside every result — no `AgentEvent` equivalent, routine.
    case 'rate_limit_event':
      return { events: [] };
    default:
      return { events: [], unmappedLabel: `top-level:${String(msg.type)}` };
  }
}
