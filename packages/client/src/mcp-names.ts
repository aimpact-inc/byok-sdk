/**
 * The name rules the daemon grants MCP tools and servers under. They live in a
 * leaf module so every layer reads one rule: the MCP observation and projection,
 * the daemon toolset registry, the hub, the Pi adapter and the plugin loader,
 * which must refuse a derived toolset key the daemon could not grant.
 */

/**
 * Tool names an adapter registers must be OBSERVED, never configured: the
 * daemon's own `mcpToolsets` config carries `command`/`args` only (see
 * `./daemon/toolset-registry.ts`), so the single authority for "which tools
 * does this server actually expose" is the server's own `tools/list` answer.
 *
 * A name that survives this filter becomes a runtime tool name — the
 * registered Pi tool name and the qualified `mcp__<server>__<tool>` name. A
 * comma, a dot, a quote, or whitespace in a tool name would forge a different
 * tool name out of one legitimate one.
 *
 * A server that reports ANY name outside this shape fails the whole
 * observation — it is rejected, and the task is declined permanently rather
 * than partially granted. Granting the well-formed subset and silently
 * dropping the rest would hand the model a toolset it can only half call, and
 * would let one bad name ride along with good ones. The shape is deliberately
 * narrower than MCP's own (unbounded) name rule.
 */
export const GRANTABLE_TOOL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u;

/**
 * The same rule for the SERVER half of the identifier. A projected server name
 * is interpolated into the runtime tool name `mcp__<server>__<tool>`
 * (`./mcp/projection.ts`): a quote, comma, or space would forge a second name out
 * of one.
 */
export const GRANTABLE_MCP_SERVER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u;
