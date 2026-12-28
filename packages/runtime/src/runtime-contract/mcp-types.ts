/**
 * MCP server specification types and observation bounds shared by runtime,
 * worker, and device (`runtime`).
 */

/**
 * Hard cap on the bytes one server may write to stdout across the whole
 * lifetime of an OBSERVATION client.
 */
export const MCP_OBSERVATION_MAX_STDOUT_BYTES = 1_048_576;

/** Default ceiling for one request/response round trip. */
export const MCP_DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** The exact stdio server this client drives. Command and args only, like the registry. */
export interface McpStdioServerSpec {
  readonly command: string;
  readonly args?: readonly string[];
  /**
   * Layered on top of `env` exactly as the runtime path layers it. Only
   * SDK-reserved servers ever carry one; host toolset configuration rejects
   * the field outright (`../daemon/toolset-registry.ts`).
   */
  readonly env?: Readonly<Record<string, string>>;
}

/** One Streamable HTTP MCP upstream server spec. */
export interface McpHttpServerSpec {
  readonly type?: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type McpServerSpec = McpStdioServerSpec | McpHttpServerSpec;
