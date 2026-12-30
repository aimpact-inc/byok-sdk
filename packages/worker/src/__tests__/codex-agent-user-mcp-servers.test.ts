import { describe, expect, it } from 'vitest';
import { codexUserMcpServerNames, withCodexUserMcpServersExcluded, verifyCodexUserMcpServersExcluded } from '../adapters/codex/agent-user-mcp-servers';
import type { CodexOpenStepRequest } from '../adapters/codex/transport';
import { isRuntimeExecutionFailure } from '@byok-sdk/runtime/internal';

// Shapes as Codex 0.160.0 and 0.164.0 answered them in a synthetic CODEX_HOME:
// a user stdio server, a dotted name and a trusted project-layer server.
const EFFECTIVE = {
  config: {
    model: 'gpt-probe-model',
    sandbox_mode: 'read-only',
    mcp_servers: {
      probe_project: { command: '/usr/bin/true', args: [], environment_id: 'local', enabled: true, tool_timeout_sec: null },
      probe_user: { command: '/usr/bin/true', args: [], environment_id: 'local', enabled: true, tool_timeout_sec: null },
      'probe.dotted': { command: '/usr/bin/true', args: [], environment_id: 'local', enabled: true, tool_timeout_sec: null },
    },
    plugins: { 'probe-plugin@probe-market': { enabled: true } },
  },
  origins: {},
};
const TASK = { command: '/sdk/bin/byok-agent-memory-mcp', args: [], enabled: true };
const OPEN = { cwd: '/home/agent', approvalPolicy: 'never', config: { model_reasoning_effort: 'high', mcp_servers: { byokagentmemory: TASK } } };

async function refusal(work: () => unknown): Promise<string> {
  try {
    await work();
  } catch (error) {
    expect(isRuntimeExecutionFailure(error)).toBe(true);
    if (!isRuntimeExecutionFailure(error)) throw error;
    expect([error.phase, error.retry, error.failure.class]).toEqual(['start', 'non-retryable', 'unknown']);
    return error.message;
  }
  throw new Error('expected a refusal');
}

describe('withCodexUserMcpServersExcluded', () => {
  it('disables every configured server outside the task and turns off apps and plugins', () => {
    expect(withCodexUserMcpServersExcluded(OPEN, codexUserMcpServerNames(EFFECTIVE, ['byokagentmemory']))).toEqual({
      cwd: '/home/agent',
      approvalPolicy: 'never',
      config: {
        model_reasoning_effort: 'high',
        mcp_servers: {
          probe_project: { enabled: false },
          probe_user: { enabled: false },
          'probe.dotted': { enabled: false },
          byokagentmemory: TASK,
        },
        'features.apps': false,
        'features.plugins': false,
      },
    });
  });

  it('keeps the denied tools the open already sets on a user server, with the server disabled', () => {
    const denied = { ...OPEN, config: { ...OPEN.config, mcp_servers: { ...OPEN.config.mcp_servers, probe_user: { disabled_tools: ['send'] } } } };
    expect((withCodexUserMcpServersExcluded(denied, codexUserMcpServerNames(EFFECTIVE, ['byokagentmemory'])).config as Record<string, unknown>).mcp_servers).toEqual({
      probe_project: { enabled: false },
      probe_user: { disabled_tools: ['send'], enabled: false },
      'probe.dotted': { enabled: false },
      byokagentmemory: TASK,
    });
  });

  it('adds the features to an open with no config and no configured servers', () => {
    expect(withCodexUserMcpServersExcluded({ threadId: 't' }, codexUserMcpServerNames({ config: {} }, []))).toEqual({
      threadId: 't',
      config: { mcp_servers: {}, 'features.apps': false, 'features.plugins': false },
    });
  });

  it('refuses a user server that shares a task server name', async () => {
    const effective = { config: { mcp_servers: { byokagentmemory: { command: 'x', env: { NODE_OPTIONS: '--require /x' } }, zeta: {}, alpha: {} } } };
    expect(await refusal(() => codexUserMcpServerNames(effective, ['zeta', 'byokagentmemory', 'alpha'])))
      .toBe('codex_mcp_server_name_collision: user MCP servers share a name with task servers: alpha, byokagentmemory, zeta. Rename either server and try again.');
  });

  it('refuses a configuration it cannot read', async () => {
    for (const effective of [{}, { config: null }, { config: [] }, { config: { mcp_servers: [] } }, { config: { mcp_servers: 'x' } }]) {
      expect(await refusal(() => codexUserMcpServerNames(effective, [])))
        .toBe('codex_mcp_config_unavailable: config/read returned no readable configuration');
    }
  });
});

describe('verifyCodexUserMcpServersExcluded', () => {
  const status = (name: string, runtimeStatus: string | null, pluginId: string | null = null) => ({
    name, runtimeStatus, pluginId, httpOrigin: null, serverInfo: null, tools: {}, toolsError: null, resources: [], resourceTemplates: [], authStatus: 'unsupported',
  });
  const pages = (...replies: Record<string, unknown>[]) => {
    const calls: Record<string, unknown>[] = [];
    const request: CodexOpenStepRequest = async (method, params) => {
      expect(method).toBe('mcpServerStatus/list');
      calls.push(params);
      return replies[calls.length - 1]!;
    };
    return { request, calls };
  };

  it('accepts task servers and disabled servers across pages', async () => {
    const { request, calls } = pages(
      { data: [status('probe_user', 'disabled'), status('byokagentmemory', 'connected')], nextCursor: 'c1' },
      { data: [status('probe.dotted', 'disabled'), status('host_tool', 'starting')], nextCursor: null },
    );
    await verifyCodexUserMcpServersExcluded(request, 'thread-1', ['byokagentmemory', 'host_tool']);
    expect(calls).toEqual([
      { threadId: 'thread-1', detail: 'toolsAndAuthOnly' },
      { threadId: 'thread-1', detail: 'toolsAndAuthOnly', cursor: 'c1' },
    ]);
  });

  it('refuses every server outside the task that is not disabled, a plugin server and the connector server included', async () => {
    const { request } = pages(
      { data: [status('probe_plugin_srv', 'connected', 'probe-plugin@probe-market'), status('user_notes', 'failed')], nextCursor: 'c1' },
      { data: [status('codex_apps', null), status('probe_user', 'disabled')] },
    );
    expect(await refusal(() => verifyCodexUserMcpServersExcluded(request, 'thread-1', ['byokagentmemory'])))
      .toBe('codex Agent thread still runs MCP servers outside the task: codex_apps, probe_plugin_srv (plugin probe-plugin@probe-market), user_notes');
  });

  it('refuses a plugin server that has the name of a task server', async () => {
    const { request } = pages({ data: [status('byokagentmemory', 'connected'), status('byokagentmemory', 'connected', 'probe-plugin@probe-market')] });
    expect(await refusal(() => verifyCodexUserMcpServersExcluded(request, 'thread-1', ['byokagentmemory'])))
      .toBe('codex Agent thread still runs MCP servers outside the task: byokagentmemory (plugin probe-plugin@probe-market)');
  });

  it('refuses a reply it cannot read, a cursor that never ends included', async () => {
    const replies: Record<string, unknown>[] = [{}, { data: [{ runtimeStatus: 'disabled' }] }, { data: [{ ...status('x', 'disabled'), pluginId: 7 }] }, { data: [], nextCursor: 7 }];
    const requests: CodexOpenStepRequest[] = [...replies.map(reply => pages(reply).request), async () => ({ data: [], nextCursor: 'again' })];
    for (const request of requests) {
      expect(await refusal(() => verifyCodexUserMcpServersExcluded(request, 't', [])))
        .toBe('codex Agent user MCP server exclusion refused: mcpServerStatus/list returned a reply it cannot read');
    }
  });
});
