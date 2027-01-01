import { describe, expect, it } from 'vitest';
import { isReservedMcpServerName } from '../sdk-reserved-mcp';

// A Host checks each Codex `event.mcp.server` against its task toolsets and
// these names (#935), so the package entry must keep exporting the predicate.
describe('isReservedMcpServerName from the package entry', () => {
  it('accepts exactly the SDK-owned server names', () => {
    for (const name of ['byokagentmessage', 'byokagentmemory', 'byokagentresult']) {
      expect(isReservedMcpServerName(name)).toBe(true);
    }
    for (const name of ['', 'byokagent', 'BYOKAGENTMEMORY', 'user-notes', 'byokagentmemory ', 'byokagentteam']) {
      expect(isReservedMcpServerName(name)).toBe(false);
    }
  });
});
