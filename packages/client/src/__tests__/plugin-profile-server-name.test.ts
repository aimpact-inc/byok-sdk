import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { compilePluginProfile } from '../plugin-profile/index.js';
import { copyBundle, grantFor, issuesOf, policyFor, snapshotOf, tempRoot, type TempRoot } from './plugin-profile-support.js';

// A daemon whose MCP server-name rule refuses hyphens. Compile reads the daemon's own rule, so it refuses the derived
// key here rather than emit one the daemon would refuse when the generation is published.
vi.mock('../mcp/observation.js', async importOriginal => ({
  ...await importOriginal<typeof import('../mcp/observation.js')>(),
  GRANTABLE_MCP_SERVER_NAME: /^[A-Za-z0-9_]{1,64}$/u,
}));

let tmp: TempRoot;
beforeEach(() => {
  tmp = tempRoot();
});
afterEach(() => {
  tmp.cleanup();
});

it('refuses a toolset key the daemon cannot grant as an MCP server name', async () => {
  const snapshot = await snapshotOf(copyBundle('contract-renewals', tmp.root), 'local-creator');
  const result = compilePluginProfile([{ snapshot, approvalGrant: grantFor(snapshot), priority: 0 }], policyFor(tmp.root));
  expect(result).toMatchObject({ ok: false, status: 'invalid', failedPluginId: 'local.creator.contract-renewals' });
  expect(issuesOf(result)).toEqual([{ code: 'manifest_invalid_derived_id', pointer: '/toolsets/0' }]);
});
