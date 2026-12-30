// BYOK SDK example: a hono server embedding `@byok-sdk/host`, plus a plain
// HTML/JS demo UI (no frontend build step: the page is served as a static file
// with an inline <script>).
//
// Copy this file, with task-events-route.ts, as is. It passes no `longPollHoldMs` or other transport
// override, so it runs with the SDK defaults, and `quickstart-smoke.test.ts`
// starts it unmodified to prove the README loop works with those defaults.
// Do not shorten the hold to hide a readiness problem.
//
// This example has no login: anyone who reaches the port can use every `/api/*`
// route. Put the login of your product before them.
//
// The loop: pair -> list machines -> submit a task -> stream what happens ->
// show the result -> approve/cancel. See README.md for how to run it.
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { type Context, Hono } from 'hono';
import { openEmbeddedHost } from '@byok-sdk/host/node';
import { type RunId, attemptId, installationId, runConclusion, runId } from '@byok-sdk/kernel';
import { NEWEST_FIRST } from '@byok-sdk/store';
import type { HostOfferPlainPayload } from '@byok-sdk/wire';
import { taskEventsRoute, taskState } from './task-events-route';

const exampleDir = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? 8787);
// One product = one daemon process = one Host. This must match the `productId`
// that the paired `byok-agent` config uses.
const PRODUCT_ID = process.env.BYOK_EXAMPLE_PRODUCT_ID ?? 'byok-example-basic';

const DAY_MS = 24n * 60n * 60n * 1000n;
/** How long the SDK keeps the content of a finished task. The row of this example keeps the instruction. */
const KEEP_MS = 30n * DAY_MS;
/** A task that no device took by then expires. A task that a device took has no limit here. */
const WAIT_MS = DAY_MS;

// The runtimes that a caller may request, as a local list so that this example
// does not import a schema for it. It only checks the request. Which runtimes a
// machine can run is what the machine reports in `GET /api/machines`, and the
// page builds its runtime list from that report.
const KNOWN_RUNTIMES = new Set(['pi', 'claude', 'codex']);
type Runtime = Extract<HostOfferPlainPayload['target'], { lane: 'harness' }>['harnessId'];

// Every task runs as one Agent in the Agent home of the daemon. This demo has one
// Agent, so a device runs one of its tasks at a time, and the next one is queued.
const EXAMPLE_AGENT = { agentId: 'byok-example', profileRevision: '1' } as const;
// The daemon declines an offer whose egress policy differs from its own. This
// is `@byok-sdk/device`'s default, which a daemon configured with
// `"agentEgress": {}` uses.
const EGRESS_POLICY: HostOfferPlainPayload['egressPolicy'] = {
  policyRevision: 'default-v1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 256 * 1024 },
  reliable: { maxPendingEventsPerAgent: 256, maxPendingBytesPerAgent: 4 * 1024 * 1024, maxPendingBytesPerTenant: 16 * 1024 * 1024 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
};

const host = await openEmbeddedHost({
  productId: PRODUCT_ID,
  path: process.env.BYOK_SQLITE_PATH ?? path.join(exampleDir, 'data', 'byok.sqlite'),
  keepMs: KEEP_MS,
  onError: (error) => console.error(error),
});
const { tenant, app: sdk, runs } = host;

// A run of the SDK has no list and does not know this page. So the example keeps
// a row of its own for each task, in the same database. It is written in the same
// commit as the run, so there is never one without the other.
const TASKS = 'example-tasks';
const NEWEST = { index: 'newest', group: '' };
interface TaskRow { readonly instruction: string; readonly runtime?: Runtime }

/** The device works on an attempt of a run. A run without a retry has exactly this one. */
const onlyAttempt = (run: RunId) => attemptId(`${run}.1`);
const now = () => BigInt(Date.now());

/** One task as the page reads it, or `null` when there is none under this id. */
async function readTask(id: RunId) {
  const [run, row, terminal, waiting] = await Promise.all([
    runs.get(tenant, id),
    runs.store.loadRow(tenant, TASKS, id),
    runs.terminal(tenant, onlyAttempt(id)),
    runs.approval(tenant, onlyAttempt(id)),
  ]);
  if (run === null || row === null) return null;
  const state = taskState(run);
  const conclusion = runConclusion(run);
  return {
    taskId: id,
    deviceId: run.submission.installation,
    state,
    createdAt: new Date(Number(run.submitted)).toISOString(),
    ...(JSON.parse(row.value) as TaskRow),
    ...(waiting === null ? {} : { pendingApproval: waiting.request }),
    // What the device reported at the end, for example its summary or its reason.
    ...(conclusion === null ? {} : { result: { state, ...('reason' in conclusion ? { reason: conclusion.reason } : {}), ...terminal?.envelope.payload } }),
  };
}

const publicDir = path.join(exampleDir, 'public');
const indexHtml = await readFile(path.join(publicDir, 'index.html'), 'utf8');

// The routes of the product come first. Everything else goes to the SDK, which
// answers the devices (`POST /byok/pair` and the other `/byok/*` routes).
const app = new Hono();

app.get('/', (c) => c.html(indexHtml));

app.post('/api/pair', async (c) => c.json(await host.createPairingCode()));

app.get('/api/machines', async (c) => c.json(await sdk.listMachines(tenant)));

// Ends the open tasks of the device and its access. The device hears of it with
// its next request, which gets a 401, and then has to pair again.
app.post('/api/machines/:deviceId/revoke', async (c) => {
  await sdk.revokeDevice(tenant, c.req.param('deviceId'));
  return c.json({ ok: true });
});

// The latest tasks. `places` takes `after` for the next page.
app.get('/api/tasks', async (c) => {
  const page = await runs.store.places(tenant, TASKS, NEWEST.index, NEWEST.group, { limit: 50 });
  return c.json({ tasks: await Promise.all(page.map(({ key }) => readTask(runId(key)))) });
});

app.get('/api/tasks/:taskId', async (c) => {
  const task = await readTask(runId(c.req.param('taskId')));
  return task === null ? c.json({ error: 'unknown taskId' }, 404) : c.json(task);
});

app.post('/api/tasks', async (c) => {
  let body: { deviceId?: unknown; instruction?: unknown; runtime?: unknown; sessionRef?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'invalid JSON body' }, 400);
  }
  if (typeof body.instruction !== 'string' || body.instruction.trim().length === 0) {
    return c.json({ error: 'instruction is required' }, 400);
  }
  if (typeof body.deviceId !== 'string' || body.deviceId.length === 0) {
    return c.json({ error: 'deviceId is required' }, 400);
  }
  if (body.runtime !== undefined && !KNOWN_RUNTIMES.has(body.runtime as string)) {
    return c.json({ error: `unknown runtime "${String(body.runtime)}"` }, 400);
  }
  if (body.sessionRef !== undefined && typeof body.sessionRef !== 'string') {
    return c.json({ error: 'sessionRef must be a string' }, 400);
  }
  const { instruction, deviceId, sessionRef } = body as { instruction: string; deviceId: string; sessionRef?: string };
  const runtime = body.runtime as Runtime | undefined;
  const id = runId(randomUUID());
  const at = now();
  const row: TaskRow = { instruction, ...(runtime === undefined ? {} : { runtime }) };

  return act(c, async () => {
    await runs.apply(tenant, {
      kind: 'submit',
      work: {
        run: id,
        installation: installationId(deviceId),
        offer: {
          instruction,
          target: runtime === undefined ? { lane: 'auto' } : { lane: 'harness', harnessId: runtime, selection: { mode: 'device-default' } },
          // A follow-up continues the session that an earlier task reported in its result.
          session: sessionRef === undefined ? { mode: 'fresh' } : { mode: 'resume', sessionRef },
          agentRef: EXAMPLE_AGENT,
          egressPolicy: EGRESS_POLICY,
          terminalProjection: { mode: 'none' },
        },
        home: { access: 'writer' },
        wait: WAIT_MS,
        // The user sees a refusal and sends the task again. The SDK can also repeat it after some delays.
        retry: { delays: [], failures: false },
      },
    }, at, () => ({
      rows: [{ area: TASKS, key: id, expected: null, body: JSON.stringify(row), places: [{ ...NEWEST, at: NEWEST_FIRST - at }] }],
    }));
    return { taskId: id };
  });
});

// An artifact over 64KB arrives as a `blobRef`. The page has no access token of a
// device, so this server makes the download address for it. The SDK checks only
// that the blob belongs to this product: a product with several users also checks
// here that the user may see the task.
app.get('/api/blobs/:blobId/url', async (c) => {
  const downloadUrl = await sdk.blobUrl(tenant, c.req.param('blobId'));
  return downloadUrl === null
    ? c.json({ error: 'blob not found' }, 404)
    : c.json({ downloadUrl });
});

// State, progress, artifacts and approval requests. See task-events-route.ts.
app.get('/api/tasks/:taskId/events', taskEventsRoute(host));

// Approve and reject are routes of the product and need its login.
// The routes of the SDK know only devices, and a device must not decide for the user.
//
// With an `approvalId` in the body, the decision is for that request only, and an
// answer to an older one is refused. Without it, it is for the one that waits now.
app.post('/api/tasks/:taskId/approve', (c) => decide(c, () => ({ decision: 'approve' })));
app.post('/api/tasks/:taskId/reject', (c) => decide(c, ({ reason }) => ({ decision: 'reject', ...(reason === undefined ? {} : { reason }) })));

app.post('/api/tasks/:taskId/cancel', async (c) => {
  const { reason } = await optionalBody(c);
  return act(c, async () => {
    await runs.cancel(tenant, runId(c.req.param('taskId')), reason ?? 'cancelled by the user', now());
    return { ok: true };
  });
});

interface Decision { readonly reason?: string; readonly approvalId?: string }

async function decide(c: Context, verdict: (body: Decision) => Parameters<typeof runs.decideApproval>[3]): Promise<Response> {
  const body = await optionalBody(c);
  const attempt = onlyAttempt(runId(c.req.param('taskId')!));
  return act(c, async () => {
    const approvalId = body.approvalId ?? (await runs.approval(tenant, attempt))?.request.approvalId;
    if (approvalId === undefined) throw new Error('this task does not wait for an approval');
    await runs.decideApproval(tenant, attempt, approvalId, verdict(body), now());
    return { ok: true };
  });
}

async function optionalBody(c: Context): Promise<Decision> {
  return await c.req.json<Decision | null>().catch(() => null) ?? {};
}

/** Answers with what `work` returns, or with 409 and the reason why the SDK refused it. */
async function act(c: Context, work: () => Promise<object>): Promise<Response> {
  try {
    return c.json(await work());
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
  }
}

app.all('*', (c) => host.fetch(c.req.raw));

const server = serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(
    `byok example server listening on http://localhost:${info.port} ` +
      `(productId=${PRODUCT_ID})`,
  );
});

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  server.close();
  await host.close();
}

process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
