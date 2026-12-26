/** The largest JSON-RPC frame that the SDK's MCP servers send, and the largest answer that its client passes on. */
export const MCP_MAX_FRAME_BYTES = 1_048_576;

/**
 * The largest frame that the SDK's MCP client reads. It is above
 * {@link MCP_MAX_FRAME_BYTES} so that an answer over that limit can still be
 * matched to its call and fails only that call. A frame over this limit ends
 * the connection, so a peer that never ends a frame cannot fill the memory.
 */
export const MCP_MAX_READ_BYTES = 8 * MCP_MAX_FRAME_BYTES;

/** What a caller gets in place of a tool result that is over the limit. The tool did run. */
export function oversizeToolResult(bytes: number, limitBytes: number): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return {
    content: [{ type: 'text', text: `The tool ran, but its result of ${bytes} bytes is over the ${limitBytes}-byte limit and was dropped. Ask for less data.` }],
    isError: true,
  };
}
