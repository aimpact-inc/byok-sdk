import { afterEach, expect, it } from 'vitest';
import { CLOUD_CAPABILITIES, capabilityDeclarationForPorts } from '../capabilities.js';
import { closeHosts, openHost, request } from './embedded-support';

afterEach(closeHosts);

it('an embedded Host declares what its ports can do, and no E2EE surface', async () => {
  const host = await openHost();
  const response = await request(host, '/byok/capabilities');
  expect(response.status).toBe(200);
  const declared = await response.json() as { capabilities: string[] };
  expect(declared).toEqual(JSON.parse(JSON.stringify(capabilityDeclarationForPorts({ blobContentProxy: {} as never }))));
  expect(declared.capabilities).toContain(CLOUD_CAPABILITIES.blobsContentProxy);
  for (const capability of [CLOUD_CAPABILITIES.e2eeMember, CLOUD_CAPABILITIES.e2eeMemberKemEpoch, CLOUD_CAPABILITIES.truthRecords,
    CLOUD_CAPABILITIES.hostMcpTaskContext]) {
    expect(declared.capabilities).not.toContain(capability);
  }
  expect((await request(host, '/byok/e2ee/chain')).status).toBe(404);
});
