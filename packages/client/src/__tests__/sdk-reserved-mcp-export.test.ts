import { describe, expect, it } from 'vitest';
import { GRANTABLE_MCP_SERVER_NAME, GRANTABLE_TOOL_NAME, isReservedMcpServerName } from '../index';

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

  it('exports GRANTABLE_MCP_SERVER_NAME and GRANTABLE_TOOL_NAME from the package entry', () => {
    expect(GRANTABLE_MCP_SERVER_NAME.test('valid_server-1')).toBe(true);
    expect(GRANTABLE_MCP_SERVER_NAME.test('quotes.get')).toBe(false);
    expect(GRANTABLE_TOOL_NAME.test('valid_tool-1')).toBe(true);
    expect(GRANTABLE_TOOL_NAME.test('quotes.get')).toBe(false);
  });
});
