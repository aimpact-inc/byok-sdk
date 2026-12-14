import { z } from 'zod';
import brand from '../../../brand.config.ts';
import type { ConnectMethods } from '../../bridge/domains/connect.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import { parseHostExternalUrl } from '../external-url.ts';
import { InboundMcpService, inboundKeyId } from './inbound-mcp.ts';
import { MobileRemoteService, type MobileRemoteOptions } from './mobile-remote.ts';
import { MOBILE_REMOTE_PROVIDERS } from './remote-onboarding-guidance.ts';
import { RemoteOnboardingService, type RemoteOnboardingOptions } from './remote-onboarding.ts';
import { INBOUND_MCP_STDIO, type ConnectChange, type InboundMcpProvider, type ProductAccountAdapter, type ProductAccountView } from './types.ts';

export interface ConnectOptions {
  readonly productAccount?: ProductAccountAdapter;
  readonly inboundMcp?: InboundMcpProvider;
  readonly mobileRemote?: MobileRemoteOptions;
  readonly remoteOnboarding?: RemoteOnboardingOptions;
}

const timestamp = z.string().refine(value => {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
});
const accountLabel = z.string().min(1).max(64);
const sessionId = z.string().min(1).max(128);
const error = z.object({ code: z.string(), message: z.string(), at: z.number().int().nonnegative() });
const accountState = z.discriminatedUnion('state', [
  z.object({ state: z.literal('disconnected'), lastError: error.optional() }),
  z.object({ state: z.literal('authorizing'), sessionId, userCode: z.string().regex(/^[\x21-\x7e ]{1,32}$/),
    verificationUrl: z.string(), expiresAt: timestamp }),
  z.object({ state: z.literal('connected'), accountLabel: accountLabel.optional(), deviceLabel: accountLabel.optional(),
    pairedAt: timestamp, relayState: z.enum(['connected', 'reconnecting', 'offline']), lastError: error.optional() }),
  z.object({ state: z.literal('reauth_required'), accountLabel: accountLabel.optional(), reasonCode: z.string(), message: z.string() }),
]);
const createKeyParams = z.strictObject({
  name: z.string().trim().refine(value => [...value].length >= 1 && [...value].length <= 64),
  scopes: z.array(z.string()).min(1),
});
const keyId = z.string().regex(inboundKeyId);
const phoneId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const selectProviderParams = z.strictObject({
  provider: z.enum(MOBILE_REMOTE_PROVIDERS),
  hostname: z.string().min(1).max(253).optional(),
});
const logParams = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(), beforeId: z.number().int().positive().optional(), keyId: keyId.optional(),
});

function params<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new BridgeError('invalid_params', 'Invalid Connect parameters');
  return result.data;
}

export async function createConnectDomain(context: HostContext): Promise<HostDomain<ConnectMethods>> {
  const adapter = context.connect?.productAccount;
  const provider = context.connect?.inboundMcp;
  const helper = context.sdkHelperHost;
  const mcp = provider && new InboundMcpService({
    productId: context.daemonConfig.productId, hostStorageRoot: context.hostStorageRoot, provider, store: context.store,
    command: { command: helper?.executable ?? process.execPath, args: [...(helper?.entry ? [helper.entry] : []), INBOUND_MCP_STDIO] },
    changed: context.changed, shutdownSignal: context.shutdownSignal,
  });
  const mobile = new MobileRemoteService({
    productId: context.daemonConfig.productId,
    productName: context.daemonConfig.productName,
    releaseVersion: context.daemonConfig.localAgentRelease?.version ?? '0.0.0',
    hostStorageRoot: context.hostStorageRoot,
    store: context.store,
    secrets: context.secrets,
    changed: context.changed,
    ...(context.shutdownSignal === undefined ? {} : { shutdownSignal: context.shutdownSignal }),
    ...(context.connect?.mobileRemote === undefined ? {} : { options: context.connect.mobileRemote }),
  });
  const onboarding = new RemoteOnboardingService({
    productId: context.daemonConfig.productId,
    hostStorageRoot: context.hostStorageRoot,
    mobile,
    secrets: context.connect?.mobileRemote?.secrets ?? context.secrets,
    changed: context.changed,
    ...(context.shutdownSignal === undefined ? {} : { shutdownSignal: context.shutdownSignal }),
    ...(context.loopbackPort === undefined ? {} : { loopbackPort: context.loopbackPort }),
    ...(context.connect?.remoteOnboarding === undefined ? {} : { options: context.connect.remoteOnboarding }),
  });
  context.bindRemoteOnboarding?.(onboarding);
  context.bindMobileRemoteStarter?.(async bridge => {
    await mobile.start(bridge);
    await onboarding.reconcileAndView();
  });
  const requireMcp = () => {
    if (!mcp) throw new BridgeError('invalid_params', 'Inbound MCP is not enabled in this build');
    return mcp;
  };
  const requireAccount = () => {
    if (!adapter) throw new BridgeError('invalid_params', 'Product account connection is not enabled in this build');
    return adapter;
  };
  const project = (account: ProductAccountAdapter): ProductAccountView => {
    try {
      const label = accountLabel.parse(account.label);
      const status = accountState.parse(account.status());
      if (status.state !== 'authorizing') return { label, status };
      const verificationUrl = parseHostExternalUrl(status.verificationUrl, brand.externalOrigins);
      if (verificationUrl !== null) return { label, status: { ...status, verificationUrl } };
    } catch { /* Provider errors and rejected fields stay inside the adapter boundary. */ }
    throw new BridgeError('method_failed', 'Product account adapter returned invalid status');
  };
  const invalidState = () => ({ ok: false, code: 'invalid_account_state',
    message: 'The product account returned an invalid connection state or verification link' } as const);
  let working = false;
  const mutate = async (apply: (account: ProductAccountAdapter, signal: AbortSignal) => Promise<ConnectChange<ProductAccountView> | void>):
    Promise<ConnectChange<ProductAccountView>> => {
    const account = requireAccount();
    if (working) return { ok: false, code: 'auth_in_progress', message: 'A product account request is in progress' };
    working = true;
    const signal = context.shutdownSignal ?? new AbortController().signal;
    try {
      signal.throwIfAborted();
      const result = await apply(account, signal);
      if (result) return result;
      try { return project(account); }
      catch { return invalidState(); }
    } catch {
      return { ok: false, code: 'account_unavailable', message: 'The product account request could not be completed' };
    } finally {
      working = false;
      context.changed();
    }
  };

  await mcp?.start();
  let unsubscribe: (() => void) | undefined;
  try {
    unsubscribe = adapter?.subscribe(context.changed);
  } catch {
    await Promise.allSettled([mcp?.close(), onboarding.close(), mobile.close()]);
    throw new Error('Could not observe product account status');
  }
  return {
    handlers: {
      'connect.view': () => ({ account: adapter ? project(adapter) : null, inboundMcp: mcp?.view() ?? null }),
      'connect.accountStart': () => mutate(async (account, signal) => {
        const active = account.status();
        if (active.state !== 'authorizing' || Date.parse(active.expiresAt) <= Date.now()) {
          await account.startAuth(signal);
        }
        const status = account.status();
        if (status.state === 'authorizing' && parseHostExternalUrl(status.verificationUrl, brand.externalOrigins) === null) {
          await account.cancelAuth(status.sessionId, signal);
          return invalidState();
        }
      }),
      'connect.accountCancel': raw => {
        const { sessionId: id } = params(z.strictObject({ sessionId }), raw);
        return mutate(async (account, signal) => {
          const current = account.status();
          if (current.state !== 'authorizing' || current.sessionId !== id) {
            return { ok: false, code: 'invalid_account_state', message: 'No matching product account session is active' };
          }
          await account.cancelAuth(id, signal);
        });
      },
      'connect.accountRefresh': () => mutate((account, signal) => account.refresh(signal)),
      'connect.accountUnpair': () => mutate((account, signal) => account.unpair(signal)),
      'connect.mcpSetEnabled': raw => requireMcp().setEnabled(params(z.strictObject({ enabled: z.boolean() }), raw).enabled),
      'connect.mcpCreateKey': raw => {
        const { name, scopes } = params(createKeyParams, raw);
        return requireMcp().createKey(name, scopes);
      },
      'connect.mcpRevokeKey': raw => requireMcp().revoke(params(z.strictObject({ keyId }), raw).keyId),
      'connect.mcpTest': () => requireMcp().test(),
      'connect.mcpCallLog': raw => {
        requireMcp();
        return context.store.inboundMcpCalls(params(logParams.optional(), raw ?? undefined) ?? {});
      },
      'connect.mobileView': () => mobile.view(),
      'connect.mobileSetEnabled': async raw => {
        const enabled = params(z.strictObject({ enabled: z.boolean() }), raw).enabled;
        if (!enabled) await onboarding.teardownBeforeMobileDisable(mobile.view().port);
        return mobile.setEnabled(enabled);
      },
      'connect.mobileStartPairing': raw => mobile.startPairing(params(z.strictObject({ hostUrl: z.string() }), raw).hostUrl),
      'connect.mobileCancelPairing': () => mobile.cancelPairing(),
      'connect.mobileRevokePhone': raw => mobile.revokePhone(params(z.strictObject({ phoneId }), raw).phoneId),
      'connect.mobileSetupView': () => onboarding.reconcileAndView(),
      'connect.mobileSetupRefresh': () => onboarding.reconcileAndView(),
      'connect.mobileSetupSetEnabled': raw => onboarding.setEnabled(params(z.strictObject({ enabled: z.boolean() }), raw).enabled),
      'connect.mobileSetupSelectProvider': raw => {
        const { provider, hostname } = params(selectProviderParams, raw);
        return onboarding.selectProvider(provider, hostname);
      },
      'connect.mobileSetupContinue': () => onboarding.continueSetup(),
      'connect.mobileSetupCancelSignIn': () => onboarding.cancelSignIn(),
      'connect.mobileSetupProbe': () => onboarding.probeReachability(),
      'connect.mobileSetupStartPairing': () => onboarding.startVerifiedPairing(),
    },
    close: async () => {
      try { unsubscribe?.(); }
      finally { await Promise.allSettled([mcp?.close(), onboarding.close(), mobile.close()]); }
    },
  };
}
