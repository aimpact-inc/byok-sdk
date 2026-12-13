import { describe, expect, it } from 'vitest';
import {
  CONFIGURED_TOOLSETS_MAX_ITEMS,
  ConfiguredToolsetsSchema,
  MESSAGE_PAYLOAD_SCHEMAS,
  ToolsetIdSchema,
  collidingMcpToolsetServerName,
  createEnvelope,
} from '../index';
import {
  declareReadToolset,
  inspectOperation,
  logicalId,
  readOperation,
  type HostEvidence,
  type Operation,
} from '../extension-preview';
import { ConnHelloPayloadSchema } from '../messages-conn';

const AGENT_REF = { agentId: 'agent-1', profileRevision: 'rev-1' };
const RESUME_SESSION = { mode: 'resume', sessionRef: 'session-1' } as const;

describe('requiredToolsets on an Agent offer', () => {
  it('carries only logical ids on the server-to-daemon offer', () => {
    const envelope = createEnvelope(
      'task.offer',
      {
        instruction: 'find qualified leads',
        agentRef: AGENT_REF,
        session: RESUME_SESSION,
        target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
        requiredToolsets: ['salesko', 'crm.readonly'],
      },
      { taskId: 'task-toolsets-1', seq: 1 },
    );

    expect(envelope.type).toBe('task.offer');
    expect(envelope.payload.requiredToolsets).toEqual(['salesko', 'crm.readonly']);
    expect(JSON.stringify(envelope)).not.toMatch(/command|args|env|header|secret/i);
  });

  it('rejects duplicate, malformed, empty, and oversized logical id sets', () => {
    const schema = MESSAGE_PAYLOAD_SCHEMAS['task.offer'];
    const base = { instruction: 'x', agentRef: AGENT_REF, session: RESUME_SESSION };
    expect(schema.safeParse({ ...base, requiredToolsets: [] }).success).toBe(false);
    expect(schema.safeParse({ ...base, requiredToolsets: ['salesko', 'salesko'] }).success).toBe(false);
    expect(schema.safeParse({ ...base, requiredToolsets: ['Salesko'] }).success).toBe(false);
    expect(
      schema.safeParse({
        ...base,
        requiredToolsets: Array.from({ length: 18 }, (_, index) => `toolset-${index}`),
      }).success,
    ).toBe(false);
  });

  it('is strict control data and cannot carry a remote MCP executable definition', () => {
    const result = MESSAGE_PAYLOAD_SCHEMAS['task.offer'].safeParse({
      instruction: 'x',
      agentRef: AGENT_REF,
      session: RESUME_SESSION,
      requiredToolsets: ['salesko'],
      mcpServers: { salesko: { command: '/tmp/untrusted' } },
    });
    expect(result.success).toBe(false);
  });

  it('pins the bounded lowercase id vocabulary', () => {
    expect(ToolsetIdSchema.safeParse('salesko.linkedin-read').success).toBe(true);
    expect(ToolsetIdSchema.safeParse('../salesko').success).toBe(false);
    expect(ToolsetIdSchema.safeParse('salesko\nother').success).toBe(false);
  });

  it('bounds and validates the device configured-toolset inventory independently of a task request', () => {
    expect(ConfiguredToolsetsSchema.parse([])).toEqual([]);
    expect(ConfiguredToolsetsSchema.parse(['crm.readonly', 'salesko.connectors'])).toEqual([
      'crm.readonly',
      'salesko.connectors',
    ]);
    expect(ConfiguredToolsetsSchema.safeParse(['salesko', 'salesko']).success).toBe(false);
    expect(ConfiguredToolsetsSchema.safeParse(['Salesko']).success).toBe(false);
    expect(
      ConfiguredToolsetsSchema.safeParse(
        Array.from({ length: CONFIGURED_TOOLSETS_MAX_ITEMS + 1 }, (_, index) => `toolset-${index}`),
      ).success,
    ).toBe(false);
  });

  it('adds an optional logical-only inventory to conn.hello', () => {
    const parsed = ConnHelloPayloadSchema.parse({
      protocolVersions: [1],
      harnesses: [],
      capabilities: ['toolset-selection'],
      deviceId: 'device-1',
      productId: 'salesko',
      configuredToolsets: ['salesko.connectors'],
    });
    expect(parsed.configuredToolsets).toEqual(['salesko.connectors']);
    expect(JSON.stringify(parsed)).not.toMatch(/command|args|env|header|secret/i);
  });

  it('names the first server a second toolset declares and passes an unambiguous selection', () => {
    expect(collidingMcpToolsetServerName([])).toBeUndefined();
    expect(collidingMcpToolsetServerName([['docs'], ['mail']])).toBeUndefined();
    expect(collidingMcpToolsetServerName([['docs'], ['mail', 'docs']])).toBe('docs');
  });

  it('keeps extension-preview logicalId aligned with ToolsetIdSchema and validates read/write declarations fail-closed', () => {
    for (const candidate of ['salesko.linkedin-read', 'example-renewals', 'renewals_due', 'a'.repeat(128), 'a'.repeat(129), '', '../salesko', 'Salesko', 'salesko\nother', 'a/b']) {
      expect(logicalId(candidate), candidate).toBe(ToolsetIdSchema.safeParse(candidate).success);
    }
    const { mcpToolset: [declared] } = declareReadToolset({ id: 'example-renewals', mcpToolset: ['renewals_due'] });
    const frozen = readOperation({
      extensionId: 'feishu', id: 'save', location: 'device', protocol: 'cli',
      custody: 'device', effect: 'write', needs: ['renderer'], recovery: 'confirm',
    });
    expect(frozen.needs).toEqual(['renderer', 'cli']);
    expect(Object.isFrozen(frozen) && Object.isFrozen(frozen.needs)).toBe(true);
    const evidence: HostEvidence = {
      extensionId: declared.extensionId, id: declared.id, location: declared.location,
      protocol: declared.protocol, custody: declared.custody, effect: declared.effect,
      source: 'product', available: true, enabled: true, environment: ['runtime'],
      grants: { person: true },
    };
    expect(inspectOperation(declared, evidence)).toMatchObject({
      dryRun: true, blockers: [], entries: { person: { visible: true, ready: true }, bot: { visible: false, ready: false } },
    });
    expect(() => readOperation({ ...frozen, recovery: 'retry' } as Operation)).toThrow(/^Invalid operation preview$/);
  });
});
