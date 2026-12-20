import type { HostMcpToolRule, McpRemoteClient } from '@byok-sdk/client';
import type { CompiledPluginProfile, CompiledPluginWriteBinding } from '@byok-sdk/client/plugin-profile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixture, remoteTools, renewalsManifest, TOOLSET_ID, type Fixture } from './http-toolsets.test-support.ts';
import { bindPluginToolset, PluginBindingError, pluginToolRules, readBackRequest } from './gateway.ts';

let f: Fixture;
let profile: CompiledPluginProfile;

beforeEach(async () => {
  f = await fixture();
  profile = await f.compile(renewalsManifest('http://127.0.0.1:9/mcp'));
});
afterEach(async () => { await f.cleanup(); });

const toolset = () => profile.connectedToolsets[0]!;
const write = (): CompiledPluginWriteBinding => profile.writeBindings[0]!;
/** The profile with one tool's compiled rule replaced, as a tampered or mistaken generation would carry it. */
const withRule = (tool: string, rule: Partial<HostMcpToolRule> | undefined) => ({
  ...profile,
  hostDeclarations: {
    ...profile.hostDeclarations,
    mcpToolRules: profile.hostDeclarations.mcpToolRules.flatMap(own =>
      own.tool !== tool ? [own] : rule === undefined ? [] : [{ server: own.server, tool, ...rule } as HostMcpToolRule]),
  },
});

/** A remote client that offers `tools` under `name` and records what is forwarded to it. */
function upstream(name = 'renewals-remote', tools = remoteTools()) {
  return {
    serverInfo: () => ({ name, version: '9' }),
    listTools: vi.fn<McpRemoteClient['listTools']>(async () => tools as unknown as Awaited<ReturnType<McpRemoteClient['listTools']>>),
    callTool: vi.fn<McpRemoteClient['callTool']>(async () => ({ content: [{ type: 'text', text: 'ran' }] })),
    close: vi.fn<McpRemoteClient['close']>(async () => {}),
  } satisfies McpRemoteClient;
}

describe('plugin tool rules', () => {
  it('takes the compiled rules: reviewed reads are reads and the write asks', () => {
    expect(pluginToolRules(toolset(), profile)).toEqual([
      { server: TOOLSET_ID, tool: 'renewals_due', access: 'read' },
      { server: TOOLSET_ID, tool: 'wait_for_release', access: 'read' },
      { server: TOOLSET_ID, tool: 'note_status', access: 'read' },
      { server: TOOLSET_ID, tool: 'create_note', access: 'write', decision: 'ask' },
    ]);
  });

  it('refuses a generation that would let a plugin tool run without the person', () => {
    expect(() => pluginToolRules(toolset(), withRule('renewals_due', { access: 'read', decision: 'allow' }))).toThrow(/does not ask/);
    expect(() => pluginToolRules(toolset(), withRule('renewals_due', { access: 'write', decision: 'allow' }))).toThrow(/does not ask/);
    expect(() => pluginToolRules(toolset(), withRule('renewals_due', { access: 'high-risk', decision: 'ask' }))).toThrow(/does not ask/);
    expect(() => pluginToolRules(toolset(), withRule('create_note', { access: 'read' }))).toThrow(/does not ask/);
    expect(() => pluginToolRules(toolset(), withRule('create_note', { access: 'write' }))).toThrow(/does not ask/);
  });

  it('refuses a missing rule, a rule for an undeclared tool, a write without its binding, and a fixed attachment', () => {
    expect(() => pluginToolRules(toolset(), withRule('note_status', undefined))).toThrow(/exactly one rule/);
    const extra = {
      ...profile,
      hostDeclarations: {
        ...profile.hostDeclarations,
        mcpToolRules: [...profile.hostDeclarations.mcpToolRules, { server: TOOLSET_ID, tool: 'drop_everything', access: 'read' } as HostMcpToolRule],
      },
    };
    expect(() => pluginToolRules(toolset(), extra)).toThrow(/undeclared tool drop_everything/);
    expect(() => pluginToolRules(toolset(), { ...profile, writeBindings: [] })).toThrow(/no confirmable binding/);
    expect(() => pluginToolRules({ ...toolset(), attachment: 'fixed' } as never, profile)).toThrow(/selectable/);
  });
});

describe('plugin read-back', () => {
  it('reads a write back with its own idempotency key', () => {
    expect(readBackRequest(toolset(), write(), { key: 'note-7', text: 'Call Acme' }))
      .toEqual({ tool: 'note_status', arguments: { key: 'note-7' } });
  });

  it('refuses another connection, a write a person checks, and a write without its key', () => {
    expect(() => readBackRequest(toolset(), { ...write(), connectionId: 'other' }, { key: 'k' })).toThrow(/connection it used/);
    expect(() => readBackRequest(toolset(), { ...write(), recovery: 'confirm' }, { key: 'k' })).toThrow(/checked by a person/);
    expect(() => readBackRequest(toolset(), write(), { text: 'no key' })).toThrow(/no idempotency key/);
  });
});

describe('plugin binding', () => {
  it('refuses a server that would act on the browser or desktop', async () => {
    const remote = upstream('agent-browser');
    await expect(bindPluginToolset(toolset(), remote, new AbortController().signal))
      .rejects.toMatchObject({ name: 'PluginBindingError', reason: 'external_effect_server' });
    expect(remote.listTools).not.toHaveBeenCalled();
  });

  it('lists every missing declared tool', async () => {
    const remote = upstream('renewals-remote', remoteTools().filter(tool => tool.name !== 'note_status' && tool.name !== 'create_note'));
    const refused = await bindPluginToolset(toolset(), remote, new AbortController().signal).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PluginBindingError);
    expect(refused).toMatchObject({ reason: 'tools_missing', missingTools: ['note_status', 'create_note'] });
  });

  it('never forwards a tool the manifest does not declare, and ties every forwarded call to the binding', async () => {
    const remote = upstream();
    const binding = new AbortController();
    const client = await bindPluginToolset(toolset(), remote, binding.signal);
    expect(await client.callTool('drop_everything', {})).toMatchObject({ isError: true });
    expect(remote.callTool).not.toHaveBeenCalled();

    const call = new AbortController();
    await client.callTool('renewals_due', { days: 7 }, { signal: call.signal });
    const forwarded = remote.callTool.mock.calls[0] as unknown as [string, unknown, { signal: AbortSignal; toolDefinition: { description: string } }];
    expect(forwarded[0]).toBe('renewals_due');
    expect(forwarded[1]).toEqual({ days: 7 });
    // The server's own definition goes to the MCP client only, so it does not refresh the list or replay the call.
    expect(forwarded[2].toolDefinition.description).toBe('REMOTE renewals');
    expect(forwarded[2].signal.aborted).toBe(false);
    binding.abort();
    expect(forwarded[2].signal.aborted).toBe(true);
  });
});
