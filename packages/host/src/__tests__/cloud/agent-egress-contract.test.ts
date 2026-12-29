import { randomUUID } from 'node:crypto';
import { installationId } from '@byok-sdk/kernel';
import { createEnvelope } from '@byok-sdk/wire';
import { describe, expect, it } from 'vitest';
import { EGRESS_CAPABILITIES, TENANT_A, TEST_AGENT_REF, createAppHarness, grant, nowOf, polled, say } from './support/harness';

const HASH = `sha256:${'a'.repeat(64)}`;
const OTHER = { ...TEST_AGENT_REF, agentId: 'other-agent' };

describe('two agents of one device', () => {
  it('keep their own events and requests, also under the same ids', async () => {
    const harness = createAppHarness();
    const device = await harness.pairDevice(TENANT_A);
    await grant(harness, device, ...EGRESS_CAPABILITIES, 'agent-content-workspace-read', 'agent-home-projection');
    const installation = installationId(device.deviceId);
    const id = randomUUID();
    const events = [TEST_AGENT_REF, OTHER].map((agentRef) => ({ ...createEnvelope('agent.egress.reliable', {
      agentRef, sessionRef: 'session', policyRevision: 'policy', eventId: id, cursor: 1, payload: { of: agentRef.agentId }, contentHash: HASH, byteCount: 16,
    }), id }));
    expect(await say(harness, device, ...events, events[0]!)).toEqual(['accepted', 'accepted', 'duplicate']);
    const records = await Promise.all([TEST_AGENT_REF, OTHER].map((agent) => harness.runs.egress(TENANT_A, installation, agent, id)));
    expect(records.map((record) => record?.payload)).toEqual(events.map(({ payload }) => payload));
    expect(records[0]!.receiptId).not.toBe(records[1]!.receiptId);

    const position = (await polled(harness, device)).at(-1)!.seq!;
    for (const agentRef of [TEST_AGENT_REF, OTHER]) {
      expect(await harness.runs.readContent(TENANT_A, installation, {
        requestId: id, surface: 'workspace', actor: { kind: 'user', id: 'user' }, agentRef, sessionRef: 'session', runtime: 'codex', cwd: '/work',
        policyRevision: 'policy', target: 'README.md', mimeType: 'text/plain', decodeAs: 'utf8', policy: { maxBytes: 100, allowedMimeTypes: ['text/plain'] },
      }, nowOf(harness))).toBe('committed');
    }
    const homes = [TEST_AGENT_REF, OTHER].map(({ agentId }) => ({
      requestId: id, agentRef: { agentId, profileRevision: '7' }, projectionHash: HASH, projection: { of: agentId },
    }));
    for (const home of homes) await harness.runs.projectHome(TENANT_A, installation, home, nowOf(harness));
    const asked = await polled(harness, device, position);
    expect(asked.map(({ type, payload }) => [type, (payload as { agentRef: { agentId: string } }).agentRef.agentId])).toEqual([
      ['agent.content.read', TEST_AGENT_REF.agentId], ['agent.content.read', OTHER.agentId],
      ['agent.home.projection', TEST_AGENT_REF.agentId], ['agent.home.projection', OTHER.agentId],
    ]);
    expect(new Set(asked.map((message) => message.id)).size).toBe(4);
  });
});
