import type { McpServerToolDefinition } from '@byok-sdk/client/mcp-server';
import type { RemoteBridgeHost } from './remote-bridge.ts';
import type { RemoteOnboardingErrorCode } from './remote-onboarding-guidance.ts';

interface AccountError { readonly code: string; readonly message: string; readonly at: number }

export type ProductAccountState =
  | { readonly state: 'disconnected'; readonly lastError?: AccountError }
  | { readonly state: 'authorizing'; readonly sessionId: string; readonly userCode: string; readonly verificationUrl: string; readonly expiresAt: string }
  | { readonly state: 'connected'; readonly accountLabel?: string; readonly deviceLabel?: string; readonly pairedAt: string;
      readonly relayState: 'connected' | 'reconnecting' | 'offline'; readonly lastError?: AccountError }
  | { readonly state: 'reauth_required'; readonly accountLabel?: string; readonly reasonCode: string; readonly message: string };

export interface ProductAccountView {
  readonly label: string;
  readonly status: ProductAccountState;
}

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

export interface InboundMcpScopeSpec {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly defaultSelected?: boolean;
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

export interface InboundMcpKeyView {
  readonly keyId: string;
  readonly name: string;
  readonly scopes: readonly string[];
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
}

export const INBOUND_MCP_CALL_METHODS = ['initialize', 'tools/list', 'tools/call', 'other'] as const;
export const INBOUND_MCP_CALL_OUTCOMES = ['ok', 'unauthorized', 'forbidden', 'invalid_params',
  'tool_error', 'rate_limited', 'cancelled', 'unavailable'] as const;
export const INBOUND_MCP_TRANSPORTS = ['http', 'stdio'] as const;

export interface InboundMcpCallLogEntry {
  readonly id: number;
  readonly at: number;
  readonly keyId: string | null;
  readonly keyName: string | null;
  readonly transport: typeof INBOUND_MCP_TRANSPORTS[number];
  readonly method: typeof INBOUND_MCP_CALL_METHODS[number];
  readonly toolName: string | null;
  readonly scope: string | null;
  readonly outcome: typeof INBOUND_MCP_CALL_OUTCOMES[number];
  readonly httpStatus: number | null;
  readonly durationMs: number;
}

export const INBOUND_MCP_STDIO = 'byok-inbound-mcp-stdio';
export const INBOUND_MCP_KEY_ENV = 'BYOK_INBOUND_MCP_KEY';
export const INBOUND_MCP_PATH = '/mcp';
export const INBOUND_MCP_STDIO_PATH = '/mcp/stdio-proxy';

export interface InboundMcpView {
  readonly enabled: boolean;
  readonly endpointUrl: string | null;
  readonly stdio: { readonly command: string; readonly args: readonly string[]; readonly envVarName: typeof INBOUND_MCP_KEY_ENV };
  readonly scopes: readonly InboundMcpScopeSpec[];
  readonly keys: readonly InboundMcpKeyView[];
  readonly recentCallsCount: number;
}

export interface MobileRemoteActivePairingView {
  readonly pairingId: string;
  readonly hostUrl: string;
  readonly qrPayload: string;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface MobileRemotePairedPhoneView {
  readonly phoneId: string;
  readonly label: string;
  readonly pairedAt: number;
  readonly lastSeenAt: number | null;
  readonly connected: boolean;
}

export interface MobileRemoteView {
  readonly enabled: boolean;
  readonly listening: boolean;
  readonly port: number | null;
  readonly localUrl: string | null;
  readonly hostKeyId: string | null;
  readonly activePairing: MobileRemoteActivePairingView | null;
  readonly phones: readonly MobileRemotePairedPhoneView[];
  readonly damaged?: string;
}

export interface ConnectView {
  readonly account: ProductAccountView | null;
  readonly inboundMcp: InboundMcpView | null;
}
export interface McpCallLogParams { readonly limit?: number; readonly beforeId?: number; readonly keyId?: string }
export type McpTestResult =
  | { readonly ok: true; readonly endpointUrl: string; readonly protocolVersion: string; readonly toolCount: number; readonly latencyMs: number }
  | { readonly ok: false; readonly code: 'mcp_unavailable'; readonly message: string; readonly latencyMs: number };
export type ConnectChange<T> = T | { readonly ok: false; readonly code: 'auth_in_progress' | 'invalid_account_state' | 'account_unavailable'
  | 'mcp_unavailable' | 'mcp_key_not_found' | 'mobile_unavailable' | 'mobile_disabled' | 'mobile_phone_not_found' | 'mobile_revocation_damaged'
  | RemoteOnboardingErrorCode; readonly message: string };
