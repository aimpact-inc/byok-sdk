import { describe, expect, it } from 'vitest';
import {
  SDK_HOST_COMPOSITION_EXTENSION_KEYS,
  validateDesktopHostExtensions,
  validateHostCompositionExtensions,
  type DesktopHostExtensions,
  type HostCompositionExtensions,
} from '../host-extensions';

describe('host-extensions pure-data declarations and validation (0.54 P0-0)', () => {
  const validComposition: HostCompositionExtensions = {
    readOperations: [{
      extensionId: 'example-renewals',
      operationId: 'renewals_due',
      server: 'example-renewals',
      tool: 'renewals_due',
      effect: 'read',
      label: 'List expiring contracts',
      scopeSummary: 'Read-only CRM renewals query (1-90 days)',
    }],
    reportDeclarations: [{
      extensionId: 'example-renewals',
      kind: 'crm_renewals_table',
      catalogId: 'aimpact-inc/byok/data/v1',
      component: 'DataTable',
      label: 'Renewal contracts table',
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

  it('accepts valid static and factory DesktopHostExtensions declarations', () => {
    expect(SDK_HOST_COMPOSITION_EXTENSION_KEYS).toEqual([
      'productToolsets',
      'snapshotSources',
      'mcpToolRules',
      'readOperations',
      'reportDeclarations',
      'confirmableActions',
    ]);
    expect(() => validateHostCompositionExtensions(validComposition)).not.toThrow();
    expect(() => validateDesktopHostExtensions(validComposition)).not.toThrow();
    const factory: DesktopHostExtensions = {
      createExtensions: () => validComposition,
    };
    expect(() => validateDesktopHostExtensions(factory, ['connect', 'reportExtensions'])).not.toThrow();
  });

  it('refuses combining createExtensions with static SDK or Host-specific composition fields', () => {
    expect(() => validateDesktopHostExtensions({
      createExtensions: () => validComposition,
      readOperations: validComposition.readOperations,
    })).toThrow(/createExtensions/);

    expect(() => validateDesktopHostExtensions({
      createExtensions: () => ({}),
      reportExtensions: () => ({}),
    } as unknown as DesktopHostExtensions, ['reportExtensions'])).toThrow(/createExtensions/);
  });

  it('refuses invalid or duplicate readOperations, reportDeclarations, and confirmableActions', () => {
    // Non-read effect in readOperations.
    expect(() => validateHostCompositionExtensions({
      readOperations: [{ ...validComposition.readOperations![0]!, effect: 'write' as never }],
    })).toThrow(/HostReadOperationDeclaration/);

    // Duplicate operation key or duplicate MCP server/tool binding.
    expect(() => validateHostCompositionExtensions({
      readOperations: [
        validComposition.readOperations![0]!,
        { ...validComposition.readOperations![0]!, server: 'other', tool: 'other_tool' },
      ],
    })).toThrow(/Duplicate read operation declaration/);
    expect(() => validateHostCompositionExtensions({
      readOperations: [
        validComposition.readOperations![0]!,
        { ...validComposition.readOperations![0]!, operationId: 'renewals_other' },
      ],
    })).toThrow(/Duplicate read operation tool binding/);

    // Duplicate report kind.
    expect(() => validateHostCompositionExtensions({
      reportDeclarations: [
        validComposition.reportDeclarations![0]!,
        validComposition.reportDeclarations![0]!,
      ],
    })).toThrow(/Duplicate report declaration kind/);

    // Reserved prefixes, mismatched action namespace, non-write effect, or duplicate confirmable action.
    for (const badPrefix of ['byok', 'byok-crm', 'host', 'system', 'watch', 'watch.custom', 'k8', 'rule', 'bot', 'remote']) {
      expect(() => validateHostCompositionExtensions({
        confirmableActions: [{
          ...validComposition.confirmableActions![0]!,
          extensionId: badPrefix,
          action: `${badPrefix}/save_local_report`,
        }],
      }), badPrefix).toThrow(/HostConfirmableActionDeclaration/);
    }
    expect(() => validateHostCompositionExtensions({
      confirmableActions: [{
        ...validComposition.confirmableActions![0]!,
        action: 'other-ext/save_local_report',
      }],
    })).toThrow(/HostConfirmableActionDeclaration/);
    expect(() => validateHostCompositionExtensions({
      confirmableActions: [{
        ...validComposition.confirmableActions![0]!,
        effect: 'read' as never,
      }],
    })).toThrow(/HostConfirmableActionDeclaration/);
    expect(() => validateHostCompositionExtensions({
      confirmableActions: [
        validComposition.confirmableActions![0]!,
        validComposition.confirmableActions![0]!,
      ],
    })).toThrow(/Duplicate confirmable action declaration/);

    // Extra keys (credentials, execution hooks) and accessor getters are rejected without invoking getters.
    let getterCalled = false;
    const withGetter = Object.defineProperty(
      { ...validComposition.readOperations![0]! },
      'label',
      { enumerable: true, get() { getterCalled = true; return 'secret'; } },
    );
    expect(() => validateHostCompositionExtensions({
      readOperations: [withGetter as never],
    })).toThrow(/HostReadOperationDeclaration/);
    expect(getterCalled).toBe(false);
    expect(() => validateHostCompositionExtensions({
      confirmableActions: [{
        ...validComposition.confirmableActions![0]!,
        apiKey: 'secret',
        execute: () => undefined,
      } as never],
    })).toThrow(/HostConfirmableActionDeclaration/);
  });
});
