/**
 * Node-free phone remote bridge contract for mobile clients (e.g. `examples/mobile-remote-app/`).
 * Re-exports the single-source `PHONE_REMOTE_METHODS` table and phone-subset protocol types
 * without pulling Node Host code into hardened QuickJS bundles.
 */
import type { BridgeMethods } from '../../bridge/protocol.ts';
import type { BoardView } from '../conversation/types.ts';
import type { ConversationItem, ThreadView } from '../conversation/view.ts';
import type { ReportSurfaceRead, WidgetViewItem } from '../genui/wire.ts';
import type { PhoneRemoteMethod, RemoteCallResult } from './remote-bridge.ts';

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

// A report's title and subjects are on its board item. The phone checks freshness and coverage
// without the renderer surface, which carries the pinned block data.
export type PhoneReportRead = Pick<ReportSurfaceRead, 'rev' | 'summary' | 'items'>;

type PhoneWidget = Pick<WidgetViewItem, 'kind' | 'key' | 'rev' | 'component' | 'folded' | 'acceptedActions'>;
export type PhoneConversationItem = Exclude<ConversationItem, { kind: 'page' | 'widget' }> | PhoneWidget;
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
