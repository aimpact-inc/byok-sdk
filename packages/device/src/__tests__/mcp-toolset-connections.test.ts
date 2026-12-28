import { describe, expect, it, vi } from 'vitest';
import { resolvePreparedToolBinding } from '../daemon/prepared-tool-surface';
import { resolveMcpServers } from '../daemon/task-runner/mcp-contexts';
import { McpToolsetRegistry } from '../daemon/toolset-registry';
import type { McpToolsetConnectionResolver } from '@byok-sdk/runtime';

const config = (connectionId = 'binding-1') => ({ docs: { mcpServers: { search: { connectionId } } } });

function fixture() {
  const controller = new AbortController();
  const connect = vi.fn(async () => { throw new Error('must not open a client during admission'); });
  const binding = { signal: controller.signal, connect };
  const resolve = vi.fn<McpToolsetConnectionResolver>(({ toolsetId, serverName, connectionId }) =>
    toolsetId === 'docs' && serverName === 'search' && ['binding-1', 'binding-2'].includes(connectionId) ? binding : undefined);
  return { controller, binding, resolve };
}

describe('Host-managed MCP toolset connections', () => {
  it('validates the exact tuple, keeps the binding out of adapter projection, and rechecks on admission', () => {
    const { controller, binding, resolve } = fixture();
    const registry = new McpToolsetRegistry(config(), undefined, resolve);
    const snapshot = registry.snapshot();
    expect(snapshot.configuredToolsets).toEqual(['docs']);
    expect(JSON.stringify(registry.status())).not.toContain('binding-1');
    expect(Object.isFrozen(snapshot.toolsets.get('docs')!.mcpServers.search)).toBe(true);
    const result = resolveMcpServers(['docs'], snapshot);
    if (!result.ok) throw new Error(result.reason);
    expect(result.servers).toEqual({});
    expect(result.toolsetIdByServer.get('search')).toBe('docs');
    expect(result.connections.get('search')).toBe(binding);
    expect(resolve).toHaveBeenCalledTimes(2);
    controller.abort();
    expect(resolveMcpServers(['docs'], snapshot).ok).toBe(false);
    expect(binding.connect).not.toHaveBeenCalled();
  });

  it('refuses missing, mismatched or malformed bindings and masks resolver diagnostics', () => {
    const { resolve } = fixture();
    expect(() => new McpToolsetRegistry(config())).toThrow(/approved Host connection/);
    expect(() => new McpToolsetRegistry({ other: config().docs }, undefined, resolve)).toThrow(/approved Host connection/);
    expect(() => new McpToolsetRegistry({ docs: { mcpServers: { other: { connectionId: 'binding-1' } } } },
      undefined, resolve)).toThrow(/approved Host connection/);
    for (const id of ['', 'a/b', ' ', 'x'.repeat(129)]) {
      expect(() => new McpToolsetRegistry(config(id), undefined, resolve)).toThrow(/approved Host connection/);
    }
    const registry = new McpToolsetRegistry(config(), undefined, resolve);
    resolve.mockImplementation(() => { throw new Error('private service detail'); });
    const denied = resolveMcpServers(['docs'], registry.snapshot());
    expect(denied.ok).toBe(false);
    expect(JSON.stringify(denied)).not.toMatch(/binding-1|private service detail/);
  });

  it('validates reload atomically, updates digest on rebinding, and refuses search or mixed fields', () => {
    const { resolve } = fixture();
    const registry = new McpToolsetRegistry(config(), undefined, resolve);
    const original = registry.status();
    expect(registry.reload(config(), original.revision).changed).toBe(false);
    expect(() => registry.reload(config('unknown'), original.revision)).toThrow(/approved Host connection/);
    const mixed = { docs: { mcpServers: { search: { connectionId: 'binding-1', command: process.execPath } } } };
    expect(() => registry.reload(mixed, original.revision)).toThrow(/standalone/);
    expect(registry.status()).toEqual(original);
    const changed = registry.reload(config('binding-2'), original.revision);
    expect(changed.changed).toBe(true);
    expect(changed.toolsets[0]!.definitionRevision).not.toBe(original.toolsets[0]!.definitionRevision);
    expect(JSON.stringify(changed)).not.toContain('binding-2');
  });

  it('rejects prepared inputs without spawning a client', async () => {
    const { binding, resolve } = fixture();
    const toolsetRegistry = new McpToolsetRegistry(config(), undefined, resolve);
    await expect(resolvePreparedToolBinding({ toolsetRegistry }, { requiredToolsets: ['docs'], agentMemory: 'none' }))
      .resolves.toMatchObject({ ok: false, code: 'unsupported_input', detail: 'required_toolset_connection' });
    expect(binding.connect).not.toHaveBeenCalled();
  });
});
