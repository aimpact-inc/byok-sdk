import { describe, expect, it, vi } from 'vitest';
import { registerCatalog } from '@aimpact-inc/gen-ui-host';
import {
  validateDesktopHostExtensions,
  validateHostCompositionExtensions,
  type HostCompositionExtensions,
} from '@byok-sdk/client';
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

describe('0.54 P0-0 frozen contract samples (test fixtures only)', () => {
  it('verifies pure-data tool, report catalog, confirmable approval, per-routine grant, and tenant-isolation samples', () => {
    // 1. Tool + report + confirmable action pure-data declarations (positive + negative).
    const sampleExtensions: HostCompositionExtensions = {
      readOperations: [{
        extensionId: 'example-renewals',
        operationId: 'renewals_due',
        server: 'example-renewals',
        tool: 'renewals_due',
        effect: 'read',
        label: 'Renewals due',
        scopeSummary: 'Read-only CRM renewals within 1..90 days',
      }],
      reportDeclarations: [{
        extensionId: 'example-renewals',
        kind: 'crm_renewals_table',
        catalogId: 'aimpact-inc/byok/data/v1',
        component: 'DataTable',
        label: 'Renewals table',
      }],
      confirmableActions: [{
        extensionId: 'example-renewals',
        id: 'save_local_report',
        action: 'example-renewals/save_local_report',
        title: 'Save renewal report locally',
        risk: 'medium',
        effect: 'write',
        recovery: 'read-back',
      }],
    };
    expect(() => validateHostCompositionExtensions(sampleExtensions)).not.toThrow();
    expect(() => validateDesktopHostExtensions({
      createExtensions: () => sampleExtensions,
      readOperations: sampleExtensions.readOperations,
    })).toThrow(/createExtensions/);
    expect(() => validateHostCompositionExtensions({
      confirmableActions: [{
        ...sampleExtensions.confirmableActions![0]!,
        extensionId: 'byok',
        action: 'byok/save_local_report',
      }],
    })).toThrow(/HostConfirmableActionDeclaration/);

    // 2. Per-routine grant separation & tenant isolation via shared extension-preview inspector.
    const { mcpToolset: [renewalsRead] } = declareReadToolset({ id: 'example-renewals', mcpToolset: ['renewals_due'] });
    const { needs: _n, recovery: _r, ...renewalsBinding } = renewalsRead;
    expect(inspectOperation(renewalsRead, {
      ...renewalsBinding, source: 'product', available: true, enabled: true, environment: ['runtime'],
      grants: { person: false, bot: false, routine: true },
    }).entries).toEqual({
      person: { visible: false, ready: false },
      bot: { visible: false, ready: false },
      routine: { visible: true, ready: true },
    });
    expect(inspectOperation(renewalsRead, {
      ...renewalsBinding, source: 'product', available: true, enabled: true, environment: ['runtime'],
      grants: { person: true, bot: true, routine: false },
    }).entries.routine).toEqual({ visible: false, ready: false });
    expect(inspectOperation(renewalsRead, {
      ...renewalsBinding, source: 'tenant', available: true, enabled: true, environment: ['runtime'],
      grants: { person: true, bot: false, routine: false },
    }).entries.person).toEqual({ visible: true, ready: true });
    expect(inspectOperation(renewalsRead, {
      ...renewalsBinding, source: 'tenant', available: true, enabled: true, environment: ['runtime'],
      grants: { person: false, bot: false, routine: false },
    }).entries.person).toEqual({ visible: false, ready: false });

    // 3. Built-in Host-bound generic table catalog sample registers cleanly under @aimpact-inc/gen-ui-host.
    const dataCatalog = registerCatalog({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'https://aimpact.inc/byok/data/v1/catalog.json',
      protocolVersion: '1.0',
      title: 'BYOK Generic Data',
      description: 'Host-bound generic tabular data catalog.',
      catalogId: 'aimpact-inc/byok/data/v1',
      components: {
        DataTable: {
          type: 'object',
          description: 'Host-bound tabular data block.',
          metadata: {
            extensions: {
              com_aimpact_genui: {
                hostBound: true,
                dataProp: 'snapshot',
                evidence: [],
                citable: true,
                asOf: '/asOf',
              },
            },
          },
          properties: {
            component: { const: 'DataTable' },
            snapshot: { $ref: 'common_types.json#/$defs/DataBinding' },
            columns: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 16 },
            title: { type: 'string', minLength: 1 },
            layout: { type: 'string', enum: ['compact', 'full'] },
          },
          required: ['component', 'snapshot', 'columns'],
          additionalProperties: false,
        },
      },
      functions: {},
      $defs: {},
    }, { profileEnabled: true });
    expect(dataCatalog.ok).toBe(true);
    if (dataCatalog.ok) {
      expect(dataCatalog.catalog.catalogId).toBe('aimpact-inc/byok/data/v1');
      expect(dataCatalog.catalog.components.has('DataTable')).toBe(true);
    }
  });
});
