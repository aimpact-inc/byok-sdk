import { WATCH_ROUTES, isWatchId } from '../contract.js';

/**
 * The route table of a bound Worker (ADR-059 D6), read by both the Worker's
 * key check and the Durable Object's dispatch, so the two never disagree on
 * which key reaches which route.
 *
 * - The inbox key reaches exactly the five `watch-inbox.v1`/Host routes: read,
 *   ack, status, dry run and doorbell.
 * - The admin key reaches exactly the watch writes and the generation handoff
 *   (seal, resume), which only the custody role runs.
 * - Vendor signatures authorize only the source's push route.
 */
export type WatchRouteName = 'inbox' | 'ack' | 'status' | 'dryRun' | 'doorbell' | 'putWatch' | 'deleteWatch' | 'seal' | 'resume';
export type WatchKeyClass = 'inbox' | 'admin' | 'vendor_push';

export type WatchRouteMatch =
  | { readonly route: WatchRouteName; readonly key: Exclude<WatchKeyClass, 'vendor_push'>; readonly watchId?: string }
  | { readonly route: 'push'; readonly key: 'vendor_push'; readonly sourceId: string }
  | { readonly miss: 404 | 405 };

const FIXED: Readonly<Record<string, { readonly method: string; readonly route: WatchRouteName; readonly key: Exclude<WatchKeyClass, 'vendor_push'> }>> = {
  [WATCH_ROUTES.inbox]: { method: 'GET', route: 'inbox', key: 'inbox' },
  [WATCH_ROUTES.ack]: { method: 'POST', route: 'ack', key: 'inbox' },
  [WATCH_ROUTES.status]: { method: 'GET', route: 'status', key: 'inbox' },
  [WATCH_ROUTES.dryRun]: { method: 'POST', route: 'dryRun', key: 'inbox' },
  [WATCH_ROUTES.doorbell]: { method: 'GET', route: 'doorbell', key: 'inbox' },
  [WATCH_ROUTES.seal]: { method: 'POST', route: 'seal', key: 'admin' },
  [WATCH_ROUTES.resume]: { method: 'POST', route: 'resume', key: 'admin' },
};

export function matchWatchRoute(method: string, pathname: string): WatchRouteMatch {
  const fixed = Object.hasOwn(FIXED, pathname) ? FIXED[pathname] : undefined;
  if (fixed) return method === fixed.method ? { route: fixed.route, key: fixed.key } : { miss: 405 };
  const pushPrefix = `${WATCH_ROUTES.push}/`;
  if (pathname.startsWith(pushPrefix)) {
    const sourceId = pathname.slice(pushPrefix.length);
    if (!isWatchId(sourceId)) return { miss: 404 };
    return method === 'POST' ? { route: 'push', key: 'vendor_push', sourceId } : { miss: 405 };
  }
  const prefix = `${WATCH_ROUTES.watches}/`;
  if (pathname.startsWith(prefix)) {
    const watchId = pathname.slice(prefix.length);
    if (!isWatchId(watchId)) return { miss: 404 };
    if (method === 'PUT') return { route: 'putWatch', key: 'admin', watchId };
    if (method === 'DELETE') return { route: 'deleteWatch', key: 'admin', watchId };
    return { miss: 405 };
  }
  return { miss: 404 };
}
