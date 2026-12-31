import { describe, expect, it } from 'vitest';
import { AgyAdapter } from '../adapters/antigravity/agy-adapter';
import { PiAdapter } from '../adapters/pi/pi-adapter';
import { ClaudeAdapter } from '../adapters/claude/claude-adapter';
import { CodexAdapter } from '../adapters/codex/codex-adapter';
import { GrokAdapter } from '../adapters/grok/grok-adapter';
import { toRuntimeInfoCapabilities } from '../../../device/src/daemon/runtime-capabilities.js';
import type { RuntimeCapabilities } from '@byok-sdk/runtime';
import type { DriverHost } from '../adapters/runtime-session.js';

/**
 * #1103: the capability matrix is only true on the wire if the hello/presence
 * projection carries every field the adapter descriptor declares, and if an
 * undeclared field stays absent instead of becoming an invented `false`.
 * This is the projection half of the generated docs table; the docs half is
 * scripts/docs/capability-matrix.test.mjs.
 */

const MATRIX_FIELDS = [
  'steer',
  'images',
  'resume',
  'approvalInteractive',
  'mcpToolsets',
  'skills',
  'messageDraft',
  'toolAuthorizationAuto',
  'durableLane',
  'preparedLane',
  'isolation',
] as const;

const adapters = (): ReadonlyArray<readonly [string, DriverHost]> => [
  ['pi', new PiAdapter()],
  ['pi (durableLane)', new PiAdapter({ durableLane: true })],
  ['claude', new ClaudeAdapter()],
  ['codex', new CodexAdapter()],
  ['grok', new GrokAdapter()],
  ['agy', new AgyAdapter()],
];

describe('runtime capability matrix projection to conn.hello / presence', () => {
  it.each([
    ['claude', (mode: 'inherit' | 'excluded') => new ClaudeAdapter({ agentUserContext: mode }), [true, true, true, false, false]],
    ['codex', (mode: 'inherit' | 'excluded') => new CodexAdapter({ agentUserContext: mode }), [true, false, true, false, false]],
    ['pi', (mode: 'inherit' | 'excluded') => new PiAdapter({ agentUserContext: mode }), [true, true, true, true, true]],
  ] as const)('%s reports user context according to its options', (name, make, excluded) => {
    const fields = ['userInstructions', 'userOutputStyle', 'userMemory', 'userSkills', 'userHookContext'] as const;
    for (const mode of ['inherit', 'excluded'] as const) {
      const caps = make(mode).driverDescriptor.capabilities;
      expect(fields.map(field => caps.isolation?.[field])).toEqual(mode === 'excluded' ? excluded : name === 'pi' ? [false, true, true, false, false] : fields.map(() => false));
      expect(toRuntimeInfoCapabilities(caps).isolation).toEqual(caps.isolation);
    }
  });
  it.each([undefined, 'inherit', 'excluded'] as const)('projects Claude context %s and independent session policy', context => {
    for (const persistence of [undefined, 'enabled', 'disabled'] as const) {
      const isolation = new ClaudeAdapter({ agentUserContext: context, agentSessionPersistence: persistence }).driverDescriptor.capabilities.isolation;
      expect([isolation?.userMcpServers, isolation?.sessionPersistence]).toEqual([context === 'excluded', persistence === 'disabled']);
    }
  });
  it.each([undefined, 'inherit', 'excluded'] as const)('projects Codex MCP %s independently of context', mcp => {
    for (const context of [undefined, 'inherit', 'excluded'] as const) {
      const isolation = new CodexAdapter({ agentUserContext: context, agentUserMcpServers: mcp }).driverDescriptor.capabilities.isolation;
      expect([isolation?.userInstructions, isolation?.userMcpServers]).toEqual([context === 'excluded', mcp === 'excluded']);
    }
  });
  it.each([undefined, 'inherit', 'excluded'] as const)('projects Grok MCP %s', mcp => {
    const caps = new GrokAdapter({ agentUserMcpServers: mcp }).driverDescriptor.capabilities;
    expect(caps.isolation?.userMcpServers).toBe(mcp === 'excluded');
    expect(toRuntimeInfoCapabilities(caps).isolation).toEqual(caps.isolation);
  });
  it.each(adapters())('%s carries every declared field with its descriptor value', (_name, adapter) => {
    const capabilities = adapter.driverDescriptor.capabilities;
    const wire = toRuntimeInfoCapabilities(capabilities);
    for (const field of MATRIX_FIELDS) {
      if (field === 'isolation') {
        expect(wire.isolation, field).toEqual(capabilities.isolation);
        if (capabilities.isolation === undefined) expect('isolation' in wire, field).toBe(false);
        continue;
      }
      expect(wire[field], field).toBe(capabilities[field]);
      if (capabilities[field] === undefined) expect(field in wire, field).toBe(false);
    }
    // Native interactions are local runtime control, not a matrix capability:
    // they are never projected onto the wire.
    expect('nativeInteractions' in wire).toBe(false);
  });

  it('omits every field the adapter does not declare instead of inventing false', () => {
    const wire = toRuntimeInfoCapabilities({ steer: false, resume: true, approvalInteractive: false });
    expect(wire).toEqual({ steer: false, resume: true, approvalInteractive: false });
    for (const field of ['images', 'mcpToolsets', 'skills', 'messageDraft', 'toolAuthorizationAuto', 'durableLane', 'preparedLane', 'isolation'] as const) {
      expect(field in wire, field).toBe(false);
    }
  });

  it('drops an unknown capability instead of passing it through as a claim', () => {
    const wire = toRuntimeInfoCapabilities({
      ...new PiAdapter().driverDescriptor.capabilities,
      futureCapability: true,
    } as unknown as RuntimeCapabilities);
    expect('futureCapability' in wire).toBe(false);
  });

  it('every capability field a bundled descriptor declares has a matrix projection', () => {
    const known = new Set<string>([...MATRIX_FIELDS, 'nativeInteractions']);
    for (const [name, adapter] of adapters()) {
      expect(Object.keys(adapter.driverDescriptor.capabilities).filter((field) => !known.has(field)), name).toEqual([]);
    }
  });
});
