import { type HostMcpToolRule, type ToolAuthorizationVerdict } from '@byok-sdk/runtime';
import { classifyToolCall, describeHighRiskToolCall } from '@byok-sdk/runtime/internal';
import { qualifiedMcpToolName } from '@byok-sdk/runtime/internal';

/** Approval summary emitted by the Host MCP gateway for a normal-risk tool call; single source of truth shared with Hosts. */
export function mcpToolApprovalSummary(server: string, tool: string): string {
  return `Authorize MCP tool ${server}/${tool}?`;
}

export function createHostMcpPermissions(
  rules: readonly HostMcpToolRule[],
  readOnly: boolean,
  request: (summary: string, signal: AbortSignal) => Promise<{ approved: boolean; reason?: string }>,
  readerDefaultContextServers: ReadonlySet<string>,
) {
  const byServer = new Map<string, Map<string, HostMcpToolRule>>();
  if (!Array.isArray(rules)) throw new TypeError('MCP tool rules must be an array');
  for (const rule of rules) {
    if (!rule || typeof rule.server !== 'string' || !rule.server || typeof rule.tool !== 'string' || !rule.tool
      || (rule.access !== undefined && !['read', 'write', 'high-risk'].includes(rule.access))
      || (rule.decision !== undefined && !['allow', 'ask', 'deny'].includes(rule.decision))) {
      throw new TypeError('Invalid Host MCP tool rule');
    }
    let tools = byServer.get(rule.server);
    if (tools === undefined) byServer.set(rule.server, tools = new Map());
    if (tools.has(rule.tool)) throw new TypeError('Duplicate Host MCP tool rule');
    tools.set(rule.tool, Object.freeze({ ...rule }));
  }
  const lookup = (server: string, tool: string) => byServer.get(server)?.get(tool);
  const deny = (reason: string, code: 'tool_authorization_denied' | 'tool_authorization_unavailable' = 'tool_authorization_denied') =>
    ({ decision: 'deny', code, reason }) as const;
  const runLiveCheck = async (
    liveCheck: (() => Promise<ToolAuthorizationVerdict | undefined>) | undefined,
    signal: AbortSignal,
  ): Promise<Extract<ToolAuthorizationVerdict, { decision: 'deny' }> | undefined> => {
    if (liveCheck === undefined) return undefined;
    if (signal.aborted) return deny('Tool call was cancelled', 'tool_authorization_unavailable');
    let verdict: ToolAuthorizationVerdict | undefined;
    try {
      verdict = await liveCheck();
    } catch {
      return deny('Host live MCP tool authorization failed', 'tool_authorization_unavailable');
    }
    if (signal.aborted) return deny('Tool call was cancelled', 'tool_authorization_unavailable');
    if (verdict === undefined) return undefined;
    if (typeof verdict !== 'object' || verdict === null || Array.isArray(verdict)) {
      return deny('Host live MCP tool authorization returned an invalid verdict', 'tool_authorization_unavailable');
    }
    if (verdict.decision === 'allow') return undefined;
    if (verdict.decision === 'deny'
      && (verdict.code === 'tool_authorization_denied' || verdict.code === 'tool_authorization_unavailable')
      && typeof verdict.reason === 'string' && verdict.reason.trim().length > 0) {
      return { decision: 'deny', code: verdict.code, reason: verdict.reason };
    }
    return deny('Host live MCP tool authorization returned an invalid verdict', 'tool_authorization_unavailable');
  };
  return {
    expose(server: string, tool: string): boolean {
      const rule = lookup(server, tool);
      return !readOnly || rule?.access === 'read';
    },
    async authorize(
      server: string, tool: string, args: Record<string, unknown>, cwd: string, signal: AbortSignal,
      liveCheck?: () => Promise<ToolAuthorizationVerdict | undefined>,
    ): Promise<ToolAuthorizationVerdict> {
      if (signal.aborted) return deny('Tool call was cancelled');
      const liveDenial = await runLiveCheck(liveCheck, signal);
      if (liveDenial !== undefined) return liveDenial;
      const rule = lookup(server, tool);
      if (rule?.decision === 'deny') return deny(`Host policy denied ${server}/${tool}`);
      // A controlled reader-default server validates and authorizes its own arguments. An explicit allow admits
      // the call to that server without applying the generic command and path classifier to its arguments.
      if (!readOnly && readerDefaultContextServers.has(server) && byServer.has(server)) {
        if (rule === undefined) return deny(`Host policy has no rule for ${server}/${tool}`);
        if (rule.decision === 'allow' && rule.access !== 'high-risk') return { decision: 'allow' };
      }
      const call = { toolName: qualifiedMcpToolName(server, tool), input: args, cwd, mcp: { server, tool } };
      const risk = classifyToolCall(call, cwd);
      if (readOnly && (rule?.access !== 'read' || risk.level === 'high')) {
        return deny('This offer permits read-only MCP calls');
      }
      if (risk.level === 'normal' && rule?.access !== 'high-risk'
        && (rule?.decision === 'allow' || (rule?.decision !== 'ask' && rule?.access === 'read'))) {
        return { decision: 'allow' };
      }
      const summary = risk.level === 'high'
        ? describeHighRiskToolCall(call, risk.reasons, risk.authorization)
        : mcpToolApprovalSummary(server, tool);
      const result = await request(summary, signal);
      if (!result.approved || signal.aborted) return deny(result.reason ?? 'Tool authorization was declined');
      // Re-verify live Host policy after interactive approval so revocation during the wait fails closed.
      const postApprovalDenial = await runLiveCheck(liveCheck, signal);
      return postApprovalDenial ?? { decision: 'allow' };
    },
  };
}
