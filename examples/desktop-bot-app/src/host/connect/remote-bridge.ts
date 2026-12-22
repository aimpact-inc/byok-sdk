import type { MethodHandlers } from '../../bridge/domain.ts';
import { BRIDGE_VERSION, bridgeCallFailure, type BridgeErrorCode, type BridgeMethods, type HostMethods, type HostState, type RendererMethod } from '../../bridge/protocol.ts';
import type { PhoneCallResult } from './phone-contract.ts';
import type { DraftUpdate } from '../conversation/view.ts';
import { RemoteMethodForbiddenError, runWithBridgeCallerOrigin } from './caller-origin.ts';
import { PHONE_RESULT_PROJECTORS, sanitizePhoneBridgeEvent, sanitizePhoneCallResult } from './phone-sanitize.ts';

export { PHONE_RESULT_PROJECTORS, sanitizePhoneBridgeEvent, sanitizePhoneCallResult };

export const REMOTE_BRIDGE_METHODS = Object.freeze([
  'status', 'board.view',
  'bot.save', 'bot.archive', 'bot.memory', 'bot.library', 'bot.autonomy', 'bot.setAutonomy', 'bot.connectors',
  'thread.send', 'thread.clear', 'thread.open', 'thread.rename', 'thread.close', 'thread.reopen', 'thread.review',
  'thread.markViewed', 'thread.forward', 'thread.cancel', 'thread.decideCard', 'thread.cancelCard',
  'thread.act', 'thread.report', 'thread.retryReportBlock',
  'routine.list', 'routine.setLifecycle',
  'group.list', 'group.view', 'group.save', 'group.archive', 'group.topic', 'group.post', 'group.pinTopic', 'group.archiveTopic', 'group.similar',
  'topic.setBudget',
  'activity.cards', 'activity.card', 'activity.approve', 'activity.reject',
  'watch.view', 'watch.setState', 'usage.view',
  'product.call',
] as const satisfies readonly (keyof HostMethods & RendererMethod)[]);
export type RemoteBridgeMethod = (typeof REMOTE_BRIDGE_METHODS)[number];

export const PHONE_REMOTE_METHODS = Object.freeze([
  'status', 'board.view',
  'thread.report', 'thread.markViewed',
  'activity.cards', 'activity.card',
  'thread.open', 'thread.send', 'thread.cancel',
  'thread.decideCard', 'activity.approve', 'activity.reject',
  'thread.act',
] as const satisfies readonly RemoteBridgeMethod[]);
export type PhoneRemoteMethod = (typeof PHONE_REMOTE_METHODS)[number];

type DeniedMethod = Exclude<keyof BridgeMethods, RemoteBridgeMethod>;
const LOCAL_SETUP_HINTS = {
  hello: 'desktop', shutdown: 'desktop',
  'keys.submit': 'settings.accounts', 'keys.list': 'settings.accounts', 'keys.sources': 'settings.accounts', 'keys.magpie': 'settings.accounts', 'keys.profilesChanged': 'settings.accounts',
  'agents.view': 'settings.accounts', 'agents.signInStart': 'settings.accounts', 'agents.signInCancel': 'settings.accounts',
  'agents.signInSubmitCode': 'settings.accounts', 'agents.rename': 'settings.accounts', 'agents.setPaused': 'settings.accounts',
  'agents.remove': 'settings.accounts',
  'bot.resources': 'bot.resources', 'bot.linkFolder': 'bot.resources', 'bot.addFile': 'bot.resources',
  'bot.removeResource': 'bot.resources', 'bot.setFolderAccess': 'bot.resources', 'bot.memoryFile': 'bot.memory', 'bot.pageFile': 'desktop',
  'bot.setConnector': 'settings.connectors',
  'feishu.view': 'settings.connectors', 'feishu.connect': 'settings.connectors', 'feishu.cancel': 'settings.connectors',
  'feishu.disconnect': 'settings.connectors', 'feishu.save': 'settings.connectors', 'feishu.saved': 'settings.connectors', 'feishu.sendToSelf': 'settings.connectors',
  'dingtalk.view': 'settings.connectors', 'dingtalk.connect': 'settings.connectors', 'dingtalk.cancel': 'settings.connectors',
  'dingtalk.disconnect': 'settings.connectors', 'dingtalk.save': 'settings.connectors', 'dingtalk.saved': 'settings.connectors',
  'notion.view': 'settings.connectors', 'notion.connect': 'settings.connectors', 'notion.cancel': 'settings.connectors',
  'notion.disconnect': 'settings.connectors', 'notion.save': 'settings.connectors', 'notion.saved': 'settings.connectors',
  'wechat.view': 'settings.connectors', 'wechat.connect': 'settings.connectors', 'wechat.cancel': 'settings.connectors',
  'wechat.disconnect': 'settings.connectors', 'wechat.sendToSelf': 'settings.connectors',
  'dingtalkRobot.view': 'settings.connectors', 'dingtalkRobot.connect': 'settings.connectors', 'dingtalkRobot.probe': 'settings.connectors',
  'dingtalkRobot.cancel': 'settings.connectors', 'dingtalkRobot.disconnect': 'settings.connectors', 'dingtalkRobot.sendToSelf': 'settings.connectors',
  'wecomRobot.view': 'settings.connectors', 'wecomRobot.connect': 'settings.connectors', 'wecomRobot.probe': 'settings.connectors',
  'wecomRobot.cancel': 'settings.connectors', 'wecomRobot.disconnect': 'settings.connectors', 'wecomRobot.sendToSelf': 'settings.connectors',
  'imPush.view': 'settings.connectors', 'imPush.enable': 'settings.connectors', 'imPush.revoke': 'settings.connectors', 'imPush.resend': 'settings.connectors',
  'connect.view': 'settings.connectors', 'connect.accountStart': 'settings.connectors', 'connect.accountCancel': 'settings.connectors',
  'connect.accountRefresh': 'settings.connectors', 'connect.accountUnpair': 'settings.connectors',
  'connect.mcpSetEnabled': 'settings.connectors', 'connect.mcpCreateKey': 'settings.connectors', 'connect.mcpRevokeKey': 'settings.connectors',
  'connect.mcpTest': 'settings.connectors', 'connect.mcpCallLog': 'settings.connectors',
  'connect.mobileView': 'settings.connectors', 'connect.mobileSetEnabled': 'settings.connectors',
  'connect.mobileStartPairing': 'settings.connectors', 'connect.mobileCancelPairing': 'settings.connectors',
  'connect.mobileRevokePhone': 'settings.connectors',
  'connect.mobileSetupView': 'settings.connectors', 'connect.mobileSetupRefresh': 'settings.connectors',
  'connect.mobileSetupSetEnabled': 'settings.connectors', 'connect.mobileSetupSelectProvider': 'settings.connectors',
  'connect.mobileSetupContinue': 'settings.connectors', 'connect.mobileSetupCancelSignIn': 'settings.connectors',
  'connect.mobileSetupProbe': 'settings.connectors', 'connect.mobileSetupStartPairing': 'settings.connectors',
  'effects.settings': 'settings.effects', 'effects.setEnabled': 'settings.effects', 'effects.retryInstall': 'settings.effects',
  'effects.closeSession': 'settings.effects', 'effects.shot': 'settings.effects',
  'extension.dryRun': 'settings.permissions',
  'routine.dryRun': 'settings.permissions', 'routine.grants': 'settings.permissions', 'routine.setGrant': 'settings.permissions',
  'permissions.view': 'settings.permissions', 'permissions.setToolDecision': 'settings.permissions',
  'rules.list': 'settings.permissions', 'rules.add': 'settings.permissions', 'rules.remove': 'settings.permissions',
  'settings.device': 'settings.device', 'settings.get': 'settings', 'settings.setDreaming': 'settings', 'settings.setNextPrompt': 'settings',
  'settings.exportDiagnostics': 'settings.device', 'settings.loginItem': 'settings', 'settings.setLoginItem': 'settings',
  'settings.toolsets': 'settings.tools', 'settings.removeToolset': 'settings.tools',
  'settings.reloadToolsets': 'settings.tools', 'settings.skills': 'settings.tools', 'settings.addSkillFolder': 'settings.tools',
  'settings.locateSkill': 'settings.tools', 'settings.removeSkill': 'settings.tools', 'settings.reloadSkills': 'settings.tools',
  'settings.providers': 'settings.accounts', 'settings.setProviders': 'settings.accounts', 'settings.clearProviderExhaustion': 'settings.accounts',
  'shell.state': 'desktop', 'shell.restore': 'settings.recovery', 'shell.startFresh': 'settings.recovery',
  'shell.pickFile': 'desktop', 'shell.pickFolder': 'desktop', 'shell.openMemory': 'bot.memory', 'shell.saveFile': 'desktop',
  'shell.print': 'desktop', 'shell.openPage': 'desktop', 'shell.savePage': 'desktop', 'shell.computerAccess': 'settings.effects', 'shell.requestComputerAccess': 'settings.effects',
  'browser.view': 'desktop', 'browser.open': 'desktop', 'browser.navigate': 'desktop', 'browser.close': 'desktop',
  'browser.setControl': 'desktop', 'browser.importSources': 'desktop', 'browser.importSites': 'desktop', 'browser.import': 'desktop',
  'browser.dismissImport': 'desktop', 'browser.clearData': 'desktop',
  'shell.openVoiceSettings': 'desktop',
  'tools.scan': 'settings.tools', 'tools.import': 'settings.tools', 'tools.prepareAddress': 'settings.tools', 'tools.connect': 'settings.tools', 'tools.cancelConnect': 'settings.tools', 'tools.catalog': 'settings.tools', 'tools.add': 'settings.tools',
  'tools.install': 'settings.tools', 'tools.installCancel': 'settings.tools', 'tools.installed': 'settings.tools', 'tools.uninstall': 'settings.tools',
  'plugins.list': 'settings.plugins', 'plugins.install': 'settings.plugins', 'plugins.inspect': 'settings.plugins',
  'plugins.approve': 'settings.plugins', 'plugins.upgrade': 'settings.plugins', 'plugins.revoke': 'settings.plugins',
  'plugins.uninstall': 'settings.plugins', 'plugins.checkKeys': 'settings.plugins', 'plugins.removeKey': 'settings.plugins',
  'plugins.checkAgain': 'settings.plugins', 'plugins.dismissWrite': 'settings.plugins',
  'plugins.metrics': 'settings.plugins',
  'google.view': 'settings.connectors', 'google.connect': 'settings.connectors', 'google.cancel': 'settings.connectors',
  'google.disconnect': 'settings.connectors',
  'drive.view': 'settings.connectors', 'drive.save': 'settings.connectors', 'drive.saved': 'settings.connectors',
  'microsoft.view': 'settings.connectors', 'microsoft.connect': 'settings.connectors', 'microsoft.cancel': 'settings.connectors',
  'microsoft.disconnect': 'settings.connectors',
  'onedrive.view': 'settings.connectors', 'onedrive.save': 'settings.connectors', 'onedrive.saved': 'settings.connectors',
  'onedrive.pending': 'settings.connectors',
  'drive.pending': 'settings.connectors',
  'usage.refresh': 'settings.usage',
  'watch.refresh': 'settings.connectors', 'watch.login': 'settings.connectors', 'watch.cancelLogin': 'settings.connectors',
  'watch.logout': 'settings.connectors', 'watch.connect': 'settings.connectors', 'watch.putSecret': 'settings.connectors',
  'watch.deleteSecret': 'settings.connectors', 'watch.rotateInboxKey': 'settings.connectors', 'watch.upgradeTemplate': 'settings.connectors',
  'watch.restoreWatches': 'settings.connectors', 'watch.disconnect': 'settings.connectors',
  'thread.shareOffer': 'desktop', 'thread.share': 'desktop', 'thread.prepare': 'desktop',
} as const satisfies Record<DeniedMethod, string>;

type PhoneDeniedMethod = Exclude<RemoteBridgeMethod, PhoneRemoteMethod>;
const PHONE_EXCLUDED_SETUP_HINTS = {
  'bot.save': 'desktop',
  'bot.archive': 'desktop',
  'bot.memory': 'bot.memory',
  'bot.library': 'desktop',
  'bot.autonomy': 'desktop',
  'bot.setAutonomy': 'desktop',
  'bot.connectors': 'settings.connectors',
  'thread.clear': 'desktop',
  'thread.rename': 'desktop',
  'thread.close': 'desktop',
  'thread.reopen': 'desktop',
  'thread.review': 'desktop',
  'thread.forward': 'desktop',
  'thread.cancelCard': 'desktop',
  'thread.retryReportBlock': 'desktop',
  'routine.list': 'desktop',
  'routine.setLifecycle': 'desktop',
  'group.list': 'desktop',
  'group.view': 'desktop',
  'group.save': 'desktop',
  'group.archive': 'desktop',
  'group.topic': 'desktop',
  'group.post': 'desktop',
  'group.pinTopic': 'desktop',
  'group.archiveTopic': 'desktop',
  'topic.setBudget': 'desktop',
  'group.similar': 'desktop',
  'watch.view': 'settings.connectors',
  'watch.setState': 'settings.connectors',
  'usage.view': 'settings.usage',
  'product.call': 'desktop',
} as const satisfies Record<PhoneDeniedMethod, string>;

export type RemoteSetupHint = (typeof LOCAL_SETUP_HINTS)[DeniedMethod] | (typeof PHONE_EXCLUDED_SETUP_HINTS)[PhoneDeniedMethod];
const remoteMethods: ReadonlySet<string> = new Set(REMOTE_BRIDGE_METHODS);
const phoneMethods: ReadonlySet<string> = new Set(PHONE_REMOTE_METHODS);
const isRemoteMethod = (method: string): method is RemoteBridgeMethod => remoteMethods.has(method);
const isPhoneRemoteMethod = (method: string): method is PhoneRemoteMethod => phoneMethods.has(method);

export interface RemoteCallOptions {
  readonly signal?: AbortSignal;
}

export type RemoteCallResult<M extends RemoteBridgeMethod = RemoteBridgeMethod> =
  | { readonly ok: true; readonly result: BridgeMethods[M]['result'] }
  | { readonly ok: false; readonly code: 'remote_method_forbidden'; readonly message: string; readonly setupHint: RemoteSetupHint }
  | { readonly ok: false; readonly code: BridgeErrorCode; readonly message: string };

export type RemoteBridgeEvent =
  | { readonly kind: 'state'; readonly state: HostState }
  | { readonly kind: 'changed'; readonly seq: number }
  | ({ readonly kind: 'draft' } & DraftUpdate);

export interface RemoteBridgeHost {
  readonly bridgeVersion: number;
  readonly allowedMethods: readonly RemoteBridgeMethod[];
  /** One call from an authenticated owner client, with the owner's rights. `method` is the name read off the product's wire. */
  call<M extends RemoteBridgeMethod>(method: M, params: BridgeMethods[M]['params'], options?: RemoteCallOptions): Promise<RemoteCallResult<M>>;
  call(method: string, params: unknown, options?: RemoteCallOptions): Promise<RemoteCallResult>;
  /** Sends the current state immediately, then live events until unsubscribed or the Host closes. */
  subscribe(listener: (event: RemoteBridgeEvent) => void): () => void;
}

export interface PhoneRemoteBridgeHost {
  readonly bridgeVersion: number;
  readonly allowedMethods: readonly PhoneRemoteMethod[];
  call<M extends PhoneRemoteMethod>(method: M, params: BridgeMethods[M]['params'], options?: RemoteCallOptions): Promise<PhoneCallResult<M>>;
  call(method: string, params: unknown, options?: RemoteCallOptions): Promise<PhoneCallResult>;
  subscribe(listener: (event: RemoteBridgeEvent) => void): () => void;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('Aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function createRemoteBridge(
  handlers: MethodHandlers<HostMethods>, status: () => HostState, signal: AbortSignal,
) {
  const listeners = new Set<(event: RemoteBridgeEvent) => void>();
  const inflight = new Set<Promise<unknown>>();
  let seq = 0;
  signal.addEventListener('abort', () => listeners.clear(), { once: true });

  // A subscriber is the product's transport: its failure drops that subscriber and never reaches the Host operation that emitted.
  const emit = (event: RemoteBridgeEvent) => {
    for (const listener of [...listeners]) {
      try { listener(event); } catch (error) {
        listeners.delete(listener);
        console.error('Remote bridge subscriber failed', error);
      }
    }
  };
  const call = async (method: string, params: unknown, options?: RemoteCallOptions): Promise<RemoteCallResult> => {
    if (!isRemoteMethod(method)) {
      if (!Object.hasOwn(LOCAL_SETUP_HINTS, method)) return { ok: false, code: 'unknown_method', message: `Unknown method ${method}` };
      return { ok: false, code: 'remote_method_forbidden', message: 'Use the desktop app for this action.',
        setupHint: LOCAL_SETUP_HINTS[method as DeniedMethod] };
    }
    const callerSignal = options?.signal;
    const callSignal = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal;
    if (callSignal.aborted) {
      const failure = bridgeCallFailure(callSignal.reason ?? new Error('Aborted'));
      return { ok: false, code: failure.code, message: failure.message };
    }
    const execution = runWithBridgeCallerOrigin('web', () => {
      try {
        return Promise.resolve(handlers[method](params));
      } catch (error) {
        return Promise.reject(error);
      }
    });
    inflight.add(execution);
    execution.then(() => inflight.delete(execution), () => inflight.delete(execution));
    try {
      return { ok: true, result: await raceAbort(execution, callSignal) };
    } catch (error) {
      if (error instanceof RemoteMethodForbiddenError) {
        return { ok: false, code: 'remote_method_forbidden', message: 'Use the desktop app for this action.', setupHint: error.setupHint };
      }
      const failure = bridgeCallFailure(error);
      return { ok: false, code: failure.code, message: failure.message };
    }
  };
  const host: RemoteBridgeHost = {
    bridgeVersion: BRIDGE_VERSION,
    allowedMethods: REMOTE_BRIDGE_METHODS,
    call: call as RemoteBridgeHost['call'],
    subscribe(listener) {
      if (signal.aborted) return () => {};
      listeners.add(listener);
      try {
        listener({ kind: 'state', state: status() });
      } catch (error) {
        listeners.delete(listener);
        throw error;
      }
      return () => { listeners.delete(listener); };
    },
  };
  return { host, emit, changed: () => emit({ kind: 'changed', seq: ++seq }), drain: () => Promise.allSettled(inflight) };
}

export interface ScopeRemoteBridgeOptions {
  readonly isAllowed?: () => boolean;
  readonly deniedMessage?: string;
}

/**
 * Isolates one consumer attachment (`ProductAccountAdapter`, remote listener session) on a shared
 * `RemoteBridgeHost`: aborting `signal` cancels only calls made through this handle and removes
 * only listeners registered through it, without affecting sibling consumers. When `options.isAllowed`
 * is provided, calls fail closed before dispatch and before returning in-flight results, and pushed
 * events are suppressed whenever the gate returns `false` or throws.
 */
export function scopeRemoteBridgeHost(
  host: RemoteBridgeHost,
  signal: AbortSignal,
  options?: ScopeRemoteBridgeOptions,
): RemoteBridgeHost {
  const isAllowed = options?.isAllowed;
  const deniedMessage = options?.deniedMessage ?? 'Product account connection is not active.';
  const checkAllowed = (): boolean => {
    if (isAllowed === undefined) return true;
    try {
      return isAllowed() === true;
    } catch {
      return false;
    }
  };
  return {
    bridgeVersion: host.bridgeVersion,
    allowedMethods: host.allowedMethods,
    call: (async (method: string, params: unknown, callOptions?: RemoteCallOptions) => {
      const callSignal = callOptions?.signal ? AbortSignal.any([signal, callOptions.signal]) : signal;
      if (callSignal.aborted) {
        return host.call(method, params, { ...callOptions, signal: callSignal });
      }
      if (!checkAllowed()) {
        return { ok: false, code: 'method_failed', message: deniedMessage };
      }
      const result = await host.call(method, params, { ...callOptions, signal: callSignal });
      if (!callSignal.aborted && !checkAllowed()) {
        return { ok: false, code: 'method_failed', message: deniedMessage };
      }
      return result;
    }) as RemoteBridgeHost['call'],
    subscribe(listener) {
      if (signal.aborted) return () => {};
      const scopedListener = (event: RemoteBridgeEvent) => {
        if (!checkAllowed()) return;
        listener(event);
      };
      const unsubscribe = host.subscribe(scopedListener);
      const onAbort = () => unsubscribe();
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        signal.removeEventListener('abort', onAbort);
        unsubscribe();
        return () => {};
      }
      return () => {
        signal.removeEventListener('abort', onAbort);
        unsubscribe();
      };
    },
  };
}

function checkPhoneThreadAct(params: unknown): RemoteCallResult<'thread.act'> | null {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return { ok: false, code: 'invalid_params', message: 'thread.act needs botId, itemKey, action, actionKey and values' };
  }
  const value = params as Record<string, unknown>;
  if (typeof value.itemKey !== 'string') {
    return { ok: false, code: 'invalid_params', message: 'thread.act needs botId, itemKey, action, actionKey and values' };
  }
  if (!value.itemKey.startsWith('q') || value.action !== 'answer') {
    return { ok: false, code: 'remote_method_forbidden', message: 'Use the desktop app for this action.', setupHint: 'desktop' };
  }
  return null;
}

/**
 * Pure Host-side phone dispatch wrapper over `RemoteBridgeHost`: enforces `PHONE_REMOTE_METHODS`,
 * restricts `thread.act` to Ask answers (refusing widget actions with `remote_method_forbidden`),
 * and applies the closed outbound auth-material sanitizer to replies and pushed events.
 */
export function createPhoneRemoteBridge(host: RemoteBridgeHost, signal?: AbortSignal): PhoneRemoteBridgeHost {
  const scoped = signal ? scopeRemoteBridgeHost(host, signal) : host;
  const call = async (method: string, params: unknown, options?: RemoteCallOptions): Promise<PhoneCallResult> => {
    if (!isPhoneRemoteMethod(method)) {
      if (Object.hasOwn(PHONE_EXCLUDED_SETUP_HINTS, method)) {
        return {
          ok: false,
          code: 'remote_method_forbidden',
          message: 'Use the desktop app for this action.',
          setupHint: PHONE_EXCLUDED_SETUP_HINTS[method as PhoneDeniedMethod],
        };
      }
      if (Object.hasOwn(LOCAL_SETUP_HINTS, method)) {
        return {
          ok: false,
          code: 'remote_method_forbidden',
          message: 'Use the desktop app for this action.',
          setupHint: LOCAL_SETUP_HINTS[method as DeniedMethod],
        };
      }
      return { ok: false, code: 'unknown_method', message: `Unknown method ${method}` };
    }
    if (method === 'thread.act') {
      const refusal = checkPhoneThreadAct(params);
      if (refusal !== null) return refusal;
    }
    const result = await runWithBridgeCallerOrigin('phone', () => scoped.call(method, params, options));
    return sanitizePhoneCallResult(method, result as RemoteCallResult<PhoneRemoteMethod>);
  };
  return {
    bridgeVersion: scoped.bridgeVersion,
    allowedMethods: PHONE_REMOTE_METHODS,
    call: call as PhoneRemoteBridgeHost['call'],
    subscribe(listener) {
      return scoped.subscribe(event => {
        const sanitized = sanitizePhoneBridgeEvent(event);
        if (sanitized !== null) listener(sanitized);
      });
    },
  };
}
