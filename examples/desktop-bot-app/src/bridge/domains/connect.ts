import type { BridgeDomain } from '../domain.ts';
import type { ConnectChange, ConnectView, InboundMcpCallLogEntry, InboundMcpKeyView, InboundMcpView,
  McpCallLogParams, McpTestResult, MobileRemoteActivePairingView, MobileRemotePairedPhoneView, MobileRemoteView,
  ProductAccountView } from '../../host/connect/view-types.ts';

export type {
  ConnectView, InboundMcpCallLogEntry, InboundMcpKeyView, InboundMcpView, McpTestResult,
  MobileRemoteActivePairingView, MobileRemotePairedPhoneView, MobileRemoteView, ProductAccountView,
};

export interface ConnectMethods {
  'connect.view': { params: undefined; result: ConnectView };
  'connect.accountStart': { params: undefined; result: ConnectChange<ProductAccountView> };
  'connect.accountCancel': { params: { sessionId: string }; result: ConnectChange<ProductAccountView> };
  'connect.accountRefresh': { params: undefined; result: ConnectChange<ProductAccountView> };
  'connect.accountUnpair': { params: undefined; result: ConnectChange<ProductAccountView> };
  'connect.mcpSetEnabled': { params: { enabled: boolean }; result: ConnectChange<InboundMcpView> };
  'connect.mcpCreateKey': { params: { name: string; scopes: readonly string[] }; result: { key: InboundMcpKeyView; secretOnce: string } };
  'connect.mcpRevokeKey': { params: { keyId: string }; result: ConnectChange<InboundMcpView> };
  'connect.mcpTest': { params: undefined; result: McpTestResult };
  'connect.mcpCallLog': { params: McpCallLogParams | undefined; result: readonly InboundMcpCallLogEntry[] };
  'connect.mobileView': { params: undefined; result: MobileRemoteView };
  'connect.mobileSetEnabled': { params: { enabled: boolean }; result: ConnectChange<MobileRemoteView> };
  'connect.mobileStartPairing': { params: { hostUrl: string }; result: ConnectChange<MobileRemoteView> };
  'connect.mobileCancelPairing': { params: undefined; result: ConnectChange<MobileRemoteView> };
  'connect.mobileRevokePhone': { params: { phoneId: string }; result: ConnectChange<MobileRemoteView> };
}

export const CONNECT_DOMAIN = {
  renderer: ['connect.view', 'connect.accountStart', 'connect.accountCancel', 'connect.accountRefresh', 'connect.accountUnpair',
    'connect.mcpSetEnabled', 'connect.mcpCreateKey', 'connect.mcpRevokeKey', 'connect.mcpTest', 'connect.mcpCallLog',
    'connect.mobileView', 'connect.mobileSetEnabled', 'connect.mobileStartPairing', 'connect.mobileCancelPairing', 'connect.mobileRevokePhone'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<ConnectMethods>;
