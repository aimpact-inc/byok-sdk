/**
 * The redaction probe Worker: `Runs.redact` and the maintenance of the Host
 * under local workerd, over Hyperdrive and S3.
 *
 * Node writes the runs and scans the result; this Worker only removes.
 */
import { runId, tenantId } from '@byok-sdk/kernel';
import { type HostEnv, clock, openPool, openWorkerHost } from '../worker-host.js';

const DAY_MS = 24 * 60 * 60 * 1_000;

async function redact(env: HostEnv, body: { readonly tenant: string; readonly run: string }): Promise<Response> {
  const pool = openPool(env);
  try {
    // No route here verifies a token; a fixed key is enough.
    const { app, runs } = await openWorkerHost(env, pool, new Uint8Array(32).fill(1));
    const tenant = tenantId(body.tenant);
    const redacted = await runs.redact(tenant, runId(body.run));
    // The bytes that the run let go of stay for a day.
    const { steps } = await app.runMaintenance({ tenant, now: new Date(clock.now().getTime() + DAY_MS + 1_000).toISOString() });
    const objects = steps.find(({ step }) => step === 'objects');
    return Response.json({ redacted, removedObjects: objects !== undefined && 'removed' in objects ? objects.removed : null });
  } finally {
    await pool.end();
  }
}

export default {
  async fetch(request: Request, env: HostEnv): Promise<Response> {
    if (new URL(request.url).pathname === '/redact' && request.method === 'POST') {
      try {
        return await redact(env, (await request.json()) as { tenant: string; run: string });
      } catch (error) {
        return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
      }
    }
    return new Response('routes: POST /redact {tenant, run}\n', { status: 404 });
  },
} satisfies { fetch(request: Request, env: HostEnv): Promise<Response> };
