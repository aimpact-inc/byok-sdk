/** A directory as the absolute gitignore pattern of a `Read` rule: `//` anchors it at the root, and Windows drives are written `//c/`. */
function readRule(dir: string): string {
  const pattern = dir.replace(/^([A-Za-z]):[\\/]/, (_, drive: string) => `/${drive.toLowerCase()}/`);
  const posix = pattern === dir ? dir : pattern.replaceAll('\\', '/');
  return `Read(/${posix.replace(/[\\*?[\]]/g, '\\$&')}/**)`;
}

/**
 * What the user already gave the agent on this device, as `permissions.allow`
 * rules. The user's own `deny` and `ask` rules win over them.
 *
 * A read-only turn runs without an approval mode of its own, so the tools that
 * it keeps are named here: it may read every file, open web pages and use
 * skills in both positions of the user's switch.
 */
export function claudeAllowRules(input: {
  readonly readOnlyTurn: boolean;
  readonly mcpServers: readonly string[];
  readonly readableDirectories: readonly string[];
}): string[] {
  return [
    // Claude writes every other character of a server name as `_` in its tool names.
    ...input.mcpServers.map(name => `mcp__${name.replace(/[^A-Za-z0-9_-]/g, '_')}__*`),
    'WebSearch', 'WebFetch',
    ...(input.readOnlyTurn ? ['Read', 'Skill'] : [...new Set(input.readableDirectories.map(readRule))]),
  ];
}
