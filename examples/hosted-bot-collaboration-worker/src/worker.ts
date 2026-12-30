/**
 * The hosted Bot collaboration Host as one Cloudflare Worker over Postgres. Start with the README.
 *
 * - `routes.ts`: what comes in by HTTP.
 * - `clock.ts`: when the Host works. The alarm of a Durable Object, and a pass after a request.
 * - `host.ts`: the Host itself, and the work that is due.
 * - `product.ts`: what this product decides about its Bots.
 *
 * The runtime takes nothing but handlers and Durable Objects as exports of this file.
 */
import { type Seams, onHost, ringBy } from './clock';
import { type Env, type ExecutionContext, type ScheduledController, clockMs, logFailure } from './env';
import { serveDevice, serveProduct } from './routes';

export { HostClock } from './clock';

/** The cron of `wrangler.json` that cleans up. The other one keeps the clock going. */
const CLEAN_UP_CRON = '17 * * * *';
const ROUTES = 'routes: /byok/* (devices); POST /host/{input,cancel,decide,threads,turns} (owner); POST /host/{pairing-code,bots,passes} (operator)\n';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext, seams: Seams = {}): Promise<Response> {
    const path = new URL(request.url).pathname;
    try {
      if (path.startsWith('/byok/')) return await serveDevice({ request, env, ctx, seams });
      if (path.startsWith('/host/') && request.method === 'POST') return await serveProduct({ request, env, ctx, seams });
    } catch (error) {
      logFailure(`${request.method} ${path.split('/', 3).join('/')}`, error);
      return Response.json({ error: 'internal' }, { status: 500 });
    }
    return new Response(ROUTES, { status: 404 });
  },

  /** The clock keeps itself going. The cron starts it after a deployment, and again if its alarm is ever lost. */
  async scheduled({ cron }: ScheduledController, env: Env): Promise<void> {
    if (cron === CLEAN_UP_CRON) await onHost(env, {}, host => host.cleanUp());
    else console.log(`[clock] cron ${await ringBy(env, Date.now() + clockMs(env)) ? 'set' : 'found'} an alarm`);
  },
};
