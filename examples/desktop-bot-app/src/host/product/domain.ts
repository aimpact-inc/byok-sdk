/**
 * The product domain (#3290, ADR-0091 D2): `product.call` runs a method a fork declared in `productMethods`. A remote
 * web client reaches only methods declared `remote: true`; the phone bridge never lists `product.call`.
 */
import type { JsonValue } from '@byok-sdk/core';
import type { ProductMethods } from '../../bridge/domains/product.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { isRemoteBridgeCaller, RemoteMethodForbiddenError } from '../connect/caller-origin.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import type { ProductMethod } from './types.ts';

function callParams(params: unknown): { extensionId: string; method: string; params: JsonValue | undefined } {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw new BridgeError('invalid_params', 'product.call needs { extensionId, method, params? }');
  }
  const value = params as Record<string, unknown>;
  if (typeof value.extensionId !== 'string' || typeof value.method !== 'string') {
    throw new BridgeError('invalid_params', 'product.call needs { extensionId, method, params? }');
  }
  return { extensionId: value.extensionId, method: value.method, params: value.params as JsonValue | undefined };
}

export async function createProductDomain(context: HostContext): Promise<HostDomain<ProductMethods>> {
  const methods = new Map<string, ProductMethod>();
  for (const extension of context.productMethods ?? []) {
    for (const [name, method] of Object.entries(extension.methods)) methods.set(`${extension.extensionId}\u0000${name}`, method);
  }
  const signal = context.shutdownSignal ?? new AbortController().signal;
  return {
    handlers: {
      'product.call': async params => {
        const call = callParams(params);
        const method = methods.get(`${call.extensionId}\u0000${call.method}`);
        if (method === undefined) throw new BridgeError('invalid_params', `Unknown product method ${call.extensionId}.${call.method}`);
        const remote = isRemoteBridgeCaller();
        if (remote && method.remote !== true) throw new RemoteMethodForbiddenError('desktop');
        // A throw answers `method_failed` with its message (`bridgeCallFailure`).
        return await method.handler(call.params, {
          caller: remote ? 'web' : 'desktop',
          signal,
          prepareConversation: input => context.conversationPrepare.call(input),
        }) ?? null;
      },
    },
  };
}
