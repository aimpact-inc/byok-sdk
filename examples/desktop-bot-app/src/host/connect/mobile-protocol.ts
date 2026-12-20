/**
 * Node-free wire constants and encrypted application-frame message types shared between
 * the Desktop Host remote listener (`src/host/connect/mobile-remote.ts`) and mobile
 * clients (`@byok-sdk/example-desktop-bot-app/phone-contract`).
 */
import type { BridgeMethods } from '../../bridge/protocol.ts';
import type { BoardView } from '../conversation/types.ts';
import type { ConversationItem, ThreadView } from '../conversation/view.ts';
import type { ReportSurfaceRead, WidgetViewItem } from '../genui/wire.ts';
import type { PhoneRemoteMethod, RemoteBridgeEvent, RemoteCallResult } from './remote-bridge.ts';

export const MOBILE_REMOTE_PAIR_PATH = '/remote/v1/pair' as const;
export const MOBILE_REMOTE_WS_PATH = '/remote/v1/ws' as const;

export type PhoneReportRead = Pick<ReportSurfaceRead, 'rev' | 'summary' | 'items'>;

type PhoneWidget = Pick<WidgetViewItem, 'kind' | 'key' | 'rev' | 'component' | 'folded' | 'acceptedActions'>;
type PhoneWorking = Omit<Extract<ConversationItem, { kind: 'working' }>, 'gathered'>;
type PhoneReport = Omit<Extract<ConversationItem, { kind: 'report' }>, 'gathering'>;
export type PhoneConversationItem =
  | Exclude<ConversationItem, { kind: 'page' | 'widget' | 'brief' | 'update' | 'working' | 'report' | 'toolview' }>
  | PhoneWidget
  | PhoneWorking
  | PhoneReport;
export type PhoneThreadView = Omit<ThreadView, 'items' | 'artifacts'> & {
  readonly items: readonly PhoneConversationItem[];
  readonly artifacts: readonly Extract<PhoneConversationItem, { kind: 'widget' | 'report' }>['key'][];
};
export type PhoneBoardView = Omit<BoardView, 'thread'> & { readonly thread?: PhoneThreadView };

type PhoneResults = {
  'thread.report': PhoneReportRead;
  'board.view': PhoneBoardView;
};
export type PhoneBridgeMethods = {
  readonly [M in PhoneRemoteMethod]: {
    readonly params: BridgeMethods[M]['params'];
    readonly result: M extends keyof PhoneResults ? PhoneResults[M] : BridgeMethods[M]['result'];
  };
};
export type PhoneMethodParams<M extends PhoneRemoteMethod> = PhoneBridgeMethods[M]['params'];
export type PhoneMethodResult<M extends PhoneRemoteMethod> = PhoneBridgeMethods[M]['result'];
export type PhoneCallResult<M extends PhoneRemoteMethod = PhoneRemoteMethod> =
  | { readonly ok: true; readonly result: PhoneMethodResult<M> }
  | Extract<RemoteCallResult, { ok: false }>;

export interface MobileRpcRequestFrame {
  readonly kind: 'rpc';
  readonly id: string | number;
  readonly method: string;
  readonly params?: unknown;
}

export interface MobileRpcReplyFrame<M extends PhoneRemoteMethod = PhoneRemoteMethod> {
  readonly kind: 'rpc_result';
  readonly id: string | number;
  readonly method: string;
  readonly result: PhoneCallResult<M>;
}

export interface MobileEventPushFrame {
  readonly kind: 'event';
  readonly event: RemoteBridgeEvent;
}

export type MobileHostOutboundFrame = MobileRpcReplyFrame | MobileEventPushFrame;
