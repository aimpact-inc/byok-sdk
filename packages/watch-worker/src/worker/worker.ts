import {
  checkWatchCatalog,
  checkWatchConfig,
  nextWatchCheck,
  satisfiedOnce,
  type WatchCatalog,
  type WatchDryRunResult,
} from '../contract.js';
import { watchHubName } from '../env.js';
import type { WatchWorkerEnv } from './cf-types.js';
import { bearerMatches, exactRecord, json, readDeployment, readJsonBody, routeError } from './http.js';
import { createWatchHubClass, type WatchHubClass, type WatchRuntimeDeps } from './hub.js';
import { INGEST_PUSH_PATH, verifyWatchPush } from './push.js';
import { matchWatchRoute } from './routes.js';
import { readWatchSource, type WatchSourceBinding } from './source.js';

/** The Worker's default export: a module Worker with one `fetch` handler. Alarms run in `WatchHub`, never cron (ADR-059 D4). */
export interface WatchWorkerHandler {
  fetch(request: Request, env: WatchWorkerEnv, ctx?: unknown): Promise<Response>;
}

export interface WatchWorker {
  readonly worker: WatchWorkerHandler;
  readonly WatchHub: WatchHubClass;
}

/** Dry-run failure messages stay inside the `watch-inbox.v1` bound the Host parser enforces. */
const MESSAGE_MAX = 1000;
const failure = (code: Extract<WatchDryRunResult, { ok: false }>['code'], message: string): WatchDryRunResult =>
  ({ ok: false, code, message: message.slice(0, MESSAGE_MAX) });

/**
 * Builds the Worker and its `WatchHub` class from the template's sources with
 * an injected clock and network; `createWatchWorker` is this with `Date.now`
 * and the global `fetch`. Throws `WatchCatalogError` on a bad catalog,
 * duplicate source ids included.
 */
export function createWatchRuntime(sources: readonly WatchSourceBinding[], deps: WatchRuntimeDeps): WatchWorker {
  const catalog: WatchCatalog = checkWatchCatalog(sources.map(s => s.descriptor));
  for (const source of sources) {
    if (source.descriptor.channel.mode === 'do_alarm_pull' && source.pull && !source.push) {
      source.pull.validate?.(source.descriptor);
    } else if (source.descriptor.channel.mode === 'signed_vendor_push' && source.push && !source.pull) {
      const { auth } = source.descriptor.channel;
      if ('keyScope' in auth && auth.keyScope === 'global' &&
          (!source.push.publicKeys || Object.keys(source.push.publicKeys).length === 0 || typeof source.push.recipient !== 'function')) {
        throw new TypeError(`source ${source.descriptor.id}: global push keys require pinned public keys and a signed recipient extractor`);
      }
    } else {
      throw new TypeError(`source ${source.descriptor.id}: binding must match its declared channel`);
    }
  }
  const byId = new Map(sources.map(s => [s.descriptor.id, s] as const));
  const WatchHub = createWatchHubClass(byId, deps);

  /** `POST /v1/dry-run` (D9): one read and one evaluation in the Worker, nothing stored. Failures are a 200 body. */
  async function dryRun(request: Request, env: WatchWorkerEnv): Promise<Response> {
    const body = exactRecord(await readJsonBody(request), ['config']);
    if (!body) return routeError(400, 'bad_request', 'body must be { config }');
    const checked = checkWatchConfig(body.config, catalog);
    if (!checked.ok) return json(failure(checked.code, checked.message));
    const source = byId.get(checked.source.id)!;
    if (!source.pull) {
      return routeError(400, 'watch_dry_run_unsupported', 'signed push sources cannot be read on demand');
    }
    const { config } = checked;
    const now = deps.now();
    const next = nextWatchCheck(config, checked.source, now);
    if ('expired' in next) return json(failure('calendar_expired', `the holiday table of source ${config.source.id} has expired`));
    const outcome = await readWatchSource(source, config.source.params, env, deps.fetch, now);
    if (!outcome.ok) return json(failure(outcome.code, outcome.message));
    const result: WatchDryRunResult = {
      ok: true,
      value: outcome.reading.value,
      asOf: outcome.reading.asOf,
      checkedAt: now,
      satisfied: satisfiedOnce(config.condition, outcome.reading.value),
      nextCheckAt: 'at' in next ? next.at : null,
    };
    return json(result);
  }

  const worker: WatchWorkerHandler = {
    /** Authenticates at the edge before contacting the binding generation's WatchHub. */
    async fetch(request, env) {
      const deployment = readDeployment(env);
      if (!deployment) return routeError(503, 'not_configured', 'the Worker bindings, vars or secrets are missing');
      const match = matchWatchRoute(request.method, new URL(request.url).pathname);
      if ('miss' in match) return match.miss === 404 ? routeError(404, 'not_found', 'no such route') : routeError(405, 'method_not_allowed', 'method not allowed');
      let hubRequest = request;
      if (match.key === 'vendor_push') {
        const source = byId.get(match.sourceId);
        if (!source?.push) return routeError(404, 'not_found', 'no such push source');
        const event = await verifyWatchPush(request, source, env, deployment, () => deps.now());
        if (event instanceof Response) return event;
        hubRequest = new Request(new URL(INGEST_PUSH_PATH, request.url), { method: 'POST', body: JSON.stringify(event) });
      } else {
        const hash = match.key === 'inbox' ? deployment.inboxKeyHash : deployment.adminKeyHash;
        if (!(await bearerMatches(request, hash))) return routeError(401, 'unauthorized', `this route needs the ${match.key} key`);
        if (match.route === 'dryRun') return dryRun(request, env);
      }
      const hub = deployment.hub.get(deployment.hub.idFromName(watchHubName(deployment.bindingId, deployment.generation)));
      return hub.fetch(hubRequest);
    },
  };

  return { worker, WatchHub };
}
