/** The Host side of the watch bridge domain (`src/bridge/domains/watch.ts`). */
import type { WatchMethods } from '../../bridge/domains/watch.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostDomain } from '../domains.ts';
import { isRecord } from '../settings/mcp-store.ts';
import type { WatchService } from './service.ts';

const invalid = (message: string) => new BridgeError('invalid_params', message);
const none = (method: string, params: unknown) => { if (params != null) throw invalid(`${method} takes no params`); };
/** A refusal crosses the bridge as `invalid_params` whose message leads with the refusal code, as thread refusals do. */
async function coded(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && !(error instanceof BridgeError)) throw invalid(`${code}: ${(error as Error).message}`);
    throw error;
  }
}
function only(params: unknown, keys: readonly string[], method: string): Record<string, unknown> {
  if (!isRecord(params) || Object.keys(params).length !== keys.length || !keys.every(key => typeof params[key] === 'string')) {
    throw invalid(`${method} needs { ${keys.map(key => `${key}: string`).join(', ')} }`);
  }
  return params;
}

function loginMode(params: unknown): 'device-code' | 'browser' {
  if (params === undefined || params === null) return 'device-code';
  if (!isRecord(params) || Object.keys(params).some(key => key !== 'mode')) {
    throw invalid('watch.login takes optional { mode?: "device-code" | "browser" }');
  }
  if (params.mode === undefined) return 'device-code';
  if (params.mode !== 'device-code' && params.mode !== 'browser') {
    throw invalid('watch.login mode must be "device-code" or "browser"');
  }
  return params.mode;
}

export async function createWatchDomain(watches?: WatchService | { readonly watches?: WatchService }): Promise<HostDomain<WatchMethods>> {
  const resolved: WatchService | undefined = watches && 'view' in watches ? watches : watches?.watches;
  const service = (): WatchService => {
    if (!resolved) throw invalid('watch_unavailable: this build ships no watch Worker template');
    return resolved;
  };
  const act = async (run: (w: WatchService) => Promise<void>) => {
    const w = service();
    await coded(() => run(w));
    return w.view();
  };
  return {
    handlers: {
      'watch.view': params => { none('watch.view', params); return resolved?.view() ?? null; },
      'watch.refresh': params => { none('watch.refresh', params); return act(w => w.refresh()); },
      'watch.login': params => act(w => w.login(loginMode(params))),
      'watch.cancelLogin': params => { none('watch.cancelLogin', params); return act(w => w.cancelLogin()); },
      'watch.logout': params => { none('watch.logout', params); return act(w => w.logout()); },
      'watch.connect': params => act(w => w.connect(only(params, ['accountId'], 'watch.connect').accountId as string)),
      'watch.putSecret': params => act(w => w.putSecret(only(params, ['name'], 'watch.putSecret').name as string)),
      'watch.deleteSecret': params => act(w => w.deleteSecret(only(params, ['name'], 'watch.deleteSecret').name as string)),
      'watch.rotateInboxKey': params => { none('watch.rotateInboxKey', params); return act(w => w.rotateInboxKey()); },
      'watch.upgradeTemplate': params => { none('watch.upgradeTemplate', params); return act(w => w.upgradeTemplate()); },
      'watch.restoreWatches': params => { none('watch.restoreWatches', params); return act(w => w.restoreWatches()); },
      'watch.disconnect': params => { none('watch.disconnect', params); return act(w => w.disconnect()); },
      'watch.setState': params => {
        const { watchId, state } = only(params, ['watchId', 'state'], 'watch.setState');
        if (state !== 'active' && state !== 'paused' && state !== 'removed') throw invalid('watch.setState state is active, paused or removed');
        return act(w => w.setWatchState(watchId as string, state));
      },
    },
  };
}
