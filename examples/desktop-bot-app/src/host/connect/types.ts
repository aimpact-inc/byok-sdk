import type { McpServerToolDefinition } from '@byok-sdk/client/mcp-server';
import type { RemoteBridgeHost } from './remote-bridge.ts';
import type { InboundMcpScopeSpec, ProductAccountState } from './view-types.ts';

export * from './view-types.ts';

/** The adapter owns polling, transport and OS credential custody. Its status contains display data only. */
export interface ProductAccountAdapter {
  readonly label: string;
  status(): ProductAccountState;
  subscribe(changed: () => void): () => void;
  startAuth(signal: AbortSignal): Promise<void>;
  cancelAuth(sessionId: string, signal: AbortSignal): Promise<void>;
  refresh(signal: AbortSignal): Promise<void>;
  /** Stops the relay and clears custody, including when re-entered by Start fresh. */
  unpair(signal: AbortSignal): Promise<void>;
  /** Serve authenticated owner clients. Abort stops ingress; return a promise that settles after async cleanup. */
  attachRemoteBridge?(host: RemoteBridgeHost, signal: AbortSignal): void | Promise<void>;
}

export interface InboundMcpToolSpec {
  readonly definition: McpServerToolDefinition;
  readonly scope: string;
  call(context: { readonly keyId: string }, args: Readonly<Record<string, unknown>> | undefined,
    signal: AbortSignal): Promise<Record<string, unknown>>;
}

/** Register only Host-scoped tools. ADR-058 effects and OS credential custody are outside this interface. */
export interface InboundMcpProvider {
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly scopes: readonly InboundMcpScopeSpec[];
  readonly tools: readonly InboundMcpToolSpec[];
}
