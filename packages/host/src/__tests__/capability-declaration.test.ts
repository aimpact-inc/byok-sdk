import { describe, expect, it } from 'vitest';
import { CLOUD_CAPABILITIES, capabilityDeclarationForPorts } from '../capabilities.js';
import { createByokServer } from '../server';

// #1096: the embedded server passes only the ports it serves, and its
// declaration is derived from them, so declaration and routes cannot drift.
describe('createByokServer capability declaration', () => {
  it('serves the declaration its ports back, with no E2EE surface', async () => {
    const server = createByokServer({ productId: 'capability-test', storage: { kind: 'sqlite', path: ':memory:' } });
    try {
      const response = await server.hono.request('/byok/capabilities');
      expect(response.status).toBe(200);
      const declared = await response.json() as { capabilities: string[] };
      expect(declared).toEqual(JSON.parse(JSON.stringify(capabilityDeclarationForPorts({ blobContentProxy: {} as never }))));
      expect(declared.capabilities).toContain(CLOUD_CAPABILITIES.blobsContentProxy);
      for (const capability of [CLOUD_CAPABILITIES.e2eeMember, CLOUD_CAPABILITIES.e2eeMemberKemEpoch, CLOUD_CAPABILITIES.truthRecords,
        CLOUD_CAPABILITIES.hostMcpTaskContext]) {
        expect(declared.capabilities).not.toContain(capability);
      }
      expect((await server.hono.request('/byok/e2ee/chain')).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('declares host-mcp-task-context when hostMcpTaskContext is enabled', async () => {
    const server = createByokServer({
      productId: 'capability-test',
      hostMcpTaskContext: { enabled: true },
      storage: { kind: 'sqlite', path: ':memory:' },
    });
    try {
      const response = await server.hono.request('/byok/capabilities');
      expect(response.status).toBe(200);
      const declared = await response.json() as { capabilities: string[] };
      expect(declared).toEqual(
        JSON.parse(JSON.stringify(capabilityDeclarationForPorts({ blobContentProxy: {} as never }, 1, { includeHostMcpTaskContext: true }))),
      );
      expect(declared.capabilities).toContain(CLOUD_CAPABILITIES.hostMcpTaskContext);
    } finally {
      await server.close();
    }
  });
});
