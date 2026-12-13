import { describe, expect, it, vi } from 'vitest';
import { declareReadToolset, inspectOperation, type HostEvidence, type Operation } from '@byok-sdk/protocol/extension-preview';

const write = {
  extensionId: 'feishu', id: 'save', location: 'device', protocol: 'cli', custody: 'device', effect: 'write',
  needs: ['renderer'], recovery: 'confirm',
} as const satisfies Operation;
const host = {
  extensionId: 'feishu', id: 'save', location: 'device', protocol: 'cli', custody: 'device', effect: 'write',
  source: 'user', available: true, enabled: true, environment: ['renderer', 'cli'],
  grants: { person: true, bot: false },
} as const satisfies HostEvidence;

describe('extension operation preview', () => {
  it('replays one operation for three independent grants without mutating the configuration', () => {
    const allowed = { visible: true, ready: true };
    const denied = { visible: false, ready: false };
    const result = inspectOperation(write, host);
    expect(result).toEqual({
      dryRun: true, operation: { ...write, needs: ['renderer', 'cli'] }, source: 'user', blockers: [],
      entries: { person: allowed, bot: denied, routine: denied },
    });
    expect(inspectOperation(write, { ...host, grants: { routine: true } }).entries)
      .toEqual({ person: denied, bot: denied, routine: allowed });
    expect(inspectOperation(write, { ...host, grants: { bot: true } }).entries)
      .toEqual({ person: denied, bot: allowed, routine: denied });
    expect(write.needs).toEqual(['renderer']);
  });

  it('reports both missing device dependencies while unrelated hosted reads remain ready', () => {
    const report = inspectOperation(write, { ...host, environment: [] });
    expect(report.entries.person).toEqual({ visible: true, ready: false });
    expect(report.blockers).toEqual([
      { reason: 'missing-renderer', resolver: 'owner' }, { reason: 'missing-cli', resolver: 'owner' },
    ]);
    const read = {
      extensionId: 'market-data', id: 'quote', location: 'host', protocol: 'mcp', custody: 'none', effect: 'read',
    } as const;
    expect(inspectOperation({ ...read, needs: [], recovery: 'retry' },
      { ...host, ...read, source: 'product', environment: [] }).entries.person.ready).toBe(true);
  });

  it('keeps enablement and connection availability separate from grants', () => {
    const report = inspectOperation(write, { ...host, source: 'tenant', enabled: false, available: false });
    expect(report.entries.person.ready).toBe(false);
    expect(report.blockers).toEqual([
      { reason: 'disabled', resolver: 'operator' }, { reason: 'unavailable', resolver: 'owner' },
    ]);
  });

  it.each([
    { extensionId: 'dingtalk' }, { id: 'send' }, { location: 'host' }, { protocol: 'http' }, { custody: 'service' }, { effect: 'read' },
  ] as const)('does not transfer a grant from a different binding %o', change => {
    const report = inspectOperation(write, { ...host, ...change });
    expect(report.entries.person).toEqual({ visible: false, ready: false });
    expect(report.blockers).toEqual([{ reason: 'binding-mismatch', resolver: 'operator' }]);
  });

  it('rejects unexpected inputs without executing code or exposing secrets through errors', () => {
    const execute = vi.fn();
    const invalid = [
      { id: 'feishu?token=SECRET' }, { id: 'a'.repeat(129) }, { protocol: 'SECRET' },
      { recovery: 'retry' }, { command: 'SECRET', args: ['SECRET'] }, { credentials: 'SECRET' }, { execute },
      { needs: ['SECRET'] }, { get recovery() { return execute(); } },
    ];
    for (const change of invalid) {
      const operation = Object.defineProperties({ ...write }, Object.getOwnPropertyDescriptors(change));
      expect(() => inspectOperation(operation, host)).toThrow(/^Invalid operation preview$/);
    }
    for (const change of [
      { enabled: 'yes' }, { environment: ['SECRET'] }, { grants: { token: 'SECRET' } },
      { source: 'SECRET' }, { grants: { bot: 'true' } }, { grants: Object.create({ bot: true }) },
    ]) {
      expect(() => inspectOperation(write, { ...host, ...change } as HostEvidence))
        .toThrow(/^Invalid operation preview$/);
    }
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('credential-free product reads', () => {
  it('copies only immutable operation facts, independently of any grants', () => {
    const names = ['quote'];
    const traits = declareReadToolset({ id: 'research', mcpToolset: names });
    names.push('late_entry');
    expect(traits.mcpToolset).toEqual([{
      extensionId: 'research', id: 'quote', location: 'device', protocol: 'mcp',
      effect: 'read', custody: 'none', needs: ['runtime'], recovery: 'retry',
    }]);
    expect(Object.isFrozen(traits.mcpToolset)).toBe(true);
    expect(Object.isFrozen(traits.mcpToolset[0]!.needs)).toBe(true);
  });

  it('rejects credentials, execution hooks and malformed declarations without reading getters or echoing input', () => {
    const execute = vi.fn(() => 'SECRET');
    const names = Object.defineProperty(['read'], 0, { get: execute });
    for (const selection of [
      { id: 'empty' }, { id: 'demo?token=SECRET', mcpToolset: ['read'] }, { id: 'demo', credential: 'SECRET', mcpToolset: ['read'] },
      { id: 'demo', mcpToolset: ['read'], execute }, { id: 'demo', get mcpToolset() { return execute(); } },
      { id: 'demo', mcpToolset: [] }, { id: 'demo', mcpToolset: ['read', 'read'] }, { id: 'demo', mcpToolset: names },
      { id: 'demo', mcpToolset: [execute] }, { id: 'demo', mcpToolset: ['read'], grants: { person: true } },
    ]) {
      expect(() => declareReadToolset(selection as Parameters<typeof declareReadToolset>[0])).toThrow(/^Invalid operation preview$/);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps product read declarations, user MCP bindings, and device connector writes separated across sources', () => {
    const { mcpToolset: [productRead] } = declareReadToolset({ id: 'market-data', mcpToolset: ['get_quote'] });
    const userBinding = {
      extensionId: 'user-notes', id: 'search', location: 'device', protocol: 'mcp',
      custody: 'none', effect: 'read',
    } as const;
    const userMcp: Operation = { ...userBinding, needs: ['runtime'], recovery: 'retry' };
    const userPreview = inspectOperation(userMcp, {
      ...userBinding, source: 'user', available: true, enabled: true, environment: ['runtime'], grants: { bot: true },
    });
    expect(userPreview).toMatchObject({ dryRun: true, source: 'user', blockers: [], entries: { bot: { visible: true, ready: true } } });
    expect(inspectOperation(productRead, {
      ...userBinding, source: 'user', available: true, enabled: true, environment: ['runtime'], grants: { bot: true },
    }).blockers).toEqual([{ reason: 'binding-mismatch', resolver: 'operator' }]);
    const { needs: _needs, recovery: _recovery, ...productBinding } = productRead;
    expect(inspectOperation(write, {
      ...productBinding, source: 'product', available: true, enabled: true, environment: ['runtime', 'renderer', 'cli'], grants: { person: true, bot: true },
    }).blockers).toEqual([{ reason: 'binding-mismatch', resolver: 'operator' }]);
  });
});
