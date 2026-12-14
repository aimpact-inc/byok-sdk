/**
 * Authoritative caller-origin tracking for desktop Host bridge handlers (#3217).
 * Node-free so `phone-contract.ts` -> `remote-bridge.ts` stays portable to neutral/QuickJS bundles.
 * Local desktop calls run outside any remote origin (`desktop`); remote Web relay calls push `'web'` and paired phone
 * calls push `'phone'` synchronously before entering the target handler's synchronous validation prelude.
 */
import { BridgeError } from '../../bridge/protocol.ts';
import type { RemoteSetupHint } from './remote-bridge.ts';

export type BridgeCallerOrigin = 'desktop' | 'web' | 'phone';

const originStack: Array<'web' | 'phone'> = [];

/** Returns the authoritative origin of the current bridge handler invocation. */
export function currentBridgeCallerOrigin(): BridgeCallerOrigin {
  return originStack.length === 0 ? 'desktop' : originStack[originStack.length - 1]!;
}

/** True when the current bridge handler was invoked through remote Web relay or a paired phone. */
export function isRemoteBridgeCaller(): boolean {
  return originStack.length > 0;
}

/**
 * Marks the synchronous entry into a remote bridge call as originating from `'web'` or `'phone'`.
 * Preserves `'phone'` when a paired phone bridge call traverses the inner `createRemoteBridge` (`'web'`).
 */
export function runWithBridgeCallerOrigin<T>(origin: 'web' | 'phone', fn: () => T): T {
  const existing = originStack.length === 0 ? undefined : originStack[originStack.length - 1];
  const effective = existing === 'phone' ? 'phone' : origin;
  originStack.push(effective);
  try {
    return fn();
  } finally {
    originStack.pop();
  }
}

/**
 * Thrown by a bridge handler when a remote client (`web` or `phone`) attempts a desktop-owner-only action
 * (e.g. deciding an extension confirmation card on `thread.decideCard`).
 */
export class RemoteMethodForbiddenError extends BridgeError {
  readonly setupHint: RemoteSetupHint;

  constructor(setupHint: RemoteSetupHint = 'desktop', message = 'Use the desktop app for this action.') {
    super('invalid_params', message);
    this.name = 'RemoteMethodForbiddenError';
    this.setupHint = setupHint;
  }
}
