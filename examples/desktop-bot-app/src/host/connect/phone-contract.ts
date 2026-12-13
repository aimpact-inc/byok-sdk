/**
 * Node-free phone remote bridge contract for mobile clients (e.g. `examples/mobile-remote-app/`).
 * Re-exports the single-source `PHONE_REMOTE_METHODS` table and phone-subset protocol types
 * without pulling Node Host code into hardened QuickJS bundles.
 */
export { BRIDGE_VERSION, type BridgeErrorCode, type HostState } from '../../bridge/protocol.ts';
export type { Draft, DraftUpdate } from '../conversation/view.ts';
export {
  PHONE_REMOTE_METHODS,
  type PhoneRemoteBridgeHost,
  type PhoneRemoteMethod,
  type RemoteBridgeEvent,
  type RemoteCallOptions,
  type RemoteSetupHint,
} from './remote-bridge.ts';
export {
  MOBILE_REMOTE_PAIR_PATH,
  MOBILE_REMOTE_WS_PATH,
  type MobileEventPushFrame,
  type MobileHostOutboundFrame,
  type MobileRpcReplyFrame,
  type MobileRpcRequestFrame,
  type PhoneBoardView,
  type PhoneBridgeMethods,
  type PhoneCallResult,
  type PhoneConversationItem,
  type PhoneMethodParams,
  type PhoneMethodResult,
  type PhoneReportRead,
  type PhoneThreadView,
} from './mobile-protocol.ts';
