export interface McpServerToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly title?: string;
  readonly annotations?: Readonly<{ title?: string; readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** Caller-supplied, passed through verbatim. The core never authors, validates against, or rewrites it. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Caller-owned MCP metadata, passed through verbatim with the tool definition. */
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface McpServerToolCall {
  readonly name: string;
  /**
   * The peer's `params.arguments` when the key was present; it is always a plain
   * object because any present non-object (null, array, scalar) is refused at the
   * protocol layer with -32602 before dispatch. `undefined` means the key was absent.
   */
  readonly arguments: Readonly<Record<string, unknown>> | undefined;
  /** Aborted when the peer sends `notifications/cancelled` for this request id. */
  readonly signal: AbortSignal;
  /** Report increasing finite progress. No-op without a token or after cancellation/completion. */
  readonly progress: (progress: number, total?: number, message?: string) => void;
}

/**
 * The handler's return value is written as the JSON-RPC `result` VERBATIM, and
 * a thrown {@link McpServerToolError} as the `error`. Mapping a domain failure
 * onto either is the SERVER'S decision, not this core's: a handler that returns
 * normally always produces a `result`.
 */
export type McpServerToolHandler = (call: McpServerToolCall) => Promise<Record<string, unknown>>;
