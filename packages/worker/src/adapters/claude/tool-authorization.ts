import { record } from '../shared-rules.js';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  type ToolAuthorizationGate,
  type ToolAuthorizationVerdict,
} from '@byok-sdk/runtime';
import { formatToolAuthorizationDenial, type ToolAuthorizationCall } from '@byok-sdk/runtime/internal';
import type { ClaudeStreamMessage } from './projection.js';

function text(value: unknown): value is string { return typeof value === 'string' && value.length > 0; }

export function decodeClaudePreToolUse(value: unknown): ToolAuthorizationCall {
  if (!record(value) || value.hook_event_name !== 'PreToolUse' || !text(value.tool_name)
    || !text(value.tool_use_id) || !record(value.tool_input) || !text(value.cwd) || !isAbsolute(value.cwd)
    || (value.agent_id !== undefined && !text(value.agent_id))) {
    throw new Error('invalid Claude PreToolUse input');
  }
  return {
    toolCallId: value.tool_use_id, toolName: value.tool_name, input: value.tool_input, cwd: value.cwd,
    ...(value.agent_id === undefined ? {} : { nativeAgentId: value.agent_id }),
  };
}

export function encodeClaudePreToolUse(verdict: ToolAuthorizationVerdict): Record<string, unknown> {
  // An allow without a grant leaves the call to Claude's own rules. The user's deny and ask rules win over a grant too.
  if (verdict.decision === 'allow') {
    return verdict.granted === true ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } } : {};
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: formatToolAuthorizationDenial(verdict),
    },
  };
}

const DELIVERY_GRACE_MS = 2_000;
const NATIVE_MARGIN_MS = 5_000;

/**
 * An SDK callback hook registered at `initialize`. Unlike `can_use_tool` it
 * is not skipped by allow rules or bypass permissions, and `disableAllHooks`
 * does not remove it; it covers native subagents and MCP tools too.
 */
export class ClaudeToolAuthorizationBridge {
  private readonly callbackId = randomUUID();
  private ended = false;
  private readonly deliveryDeadlineMs: number;
  private readonly undelivered = new Set<ReturnType<typeof setTimeout>>();
  readonly hooks: Readonly<Record<string, unknown>>;

  constructor(private readonly gate: ToolAuthorizationGate, private readonly onFatal: (error: Error) => void,
    private readonly resolveMcpIdentity?: (name: string) => Promise<{ readonly server: string; readonly tool: string } | undefined>,
    /** Claude's tool-name matcher; absent, every tool call passes the gate. */
    matcher?: string) {
    // The gate settles within `timeoutMs` of receipt, queue wait included.
    // A hook timeout lets Claude continue the tool call, so a verdict not
    // delivered DELIVERY_GRACE_MS later disposes the process strictly before
    // the native timeout (at least NATIVE_MARGIN_MS after the gate) fires.
    this.deliveryDeadlineMs = gate.timeoutMs + DELIVERY_GRACE_MS;
    this.hooks = { PreToolUse: [{ ...(matcher === undefined ? {} : { matcher }), hookCallbackIds: [this.callbackId], timeout: Math.ceil((gate.timeoutMs + NATIVE_MARGIN_MS) / 1_000) }] };
  }

  close(): void {
    this.ended = true;
    for (const timer of this.undelivered) clearTimeout(timer);
    this.undelivered.clear();
  }

  /** True only for this bridge's hook callbacks; native question relay receives the rest. `respond` writes and records the reply. */
  receive(message: ClaudeStreamMessage, respond: (reply: Record<string, unknown>) => Promise<void>): boolean {
    if (message.type !== 'control_request' || !record(message.request) || message.request.subtype !== 'hook_callback') return false;
    if (this.ended) return true;
    if (!text(message.request_id) || message.request.callback_id !== this.callbackId) {
      this.onFatal(new Error('Claude sent an unregistered tool authorization callback'));
      return true;
    }
    const requestId = message.request_id;
    const backstop = setTimeout(() => {
      this.undelivered.delete(backstop);
      if (!this.ended) this.onFatal(new Error('Claude tool authorization verdict was not delivered before the native hook timeout'));
    }, this.deliveryDeadlineMs);
    this.undelivered.add(backstop);
    void this.respond(requestId, message.request.input, respond)
      .then(() => { clearTimeout(backstop); this.undelivered.delete(backstop); })
      .catch(error => this.onFatal(error instanceof Error ? error : new Error('Claude tool authorization response failed')));
    return true;
  }

  private async respond(requestId: string, payload: unknown, respond: (reply: Record<string, unknown>) => Promise<void>): Promise<void> {
    let verdict: ToolAuthorizationVerdict;
    try {
      const call = decodeClaudePreToolUse(payload);
      verdict = await this.gate.authorize(call, this.resolveMcpIdentity === undefined ? undefined : () => this.resolveMcpIdentity!(call.toolName));
    } catch {
      verdict = { decision: 'deny', code: 'tool_authorization_unavailable', reason: 'invalid Claude tool authorization request' };
    }
    if (this.ended) return;
    await respond({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: encodeClaudePreToolUse(verdict) } });
  }
}
