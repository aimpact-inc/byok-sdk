// `GET /api/tasks/:taskId/events`: what happens in one task, as server-sent events.
// A stream starts with the stored state and the latest output, and ends with the
// task. A browser `EventSource` that reconnects just gets a new stream.
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { App, Seen } from '@byok-sdk/host';
import { type Run, type TenantId, runId } from '@byok-sdk/kernel';

const ENDS = { completed: 'Complete', failed: 'Failed', declined: 'Failed', cancelled: 'Cancelled', expired: 'Expired' } as const;
const PHASES = { queued: 'Queued', waiting: 'Waiting', offered: 'Offered', working: 'Running', stopping: 'Stopping' } as const;

/** What the page calls the state of a run. */
export function taskState({ phase }: Pick<Run, 'phase'>) {
  return phase.phase === 'ended' ? ENDS[phase.conclusion.kind] : PHASES[phase.phase];
}

/** What the page shows for one thing that a watch saw. */
function* pageEvents(seen: Seen): Generator<object> {
  if (seen.kind === 'run') {
    yield { kind: 'state', state: taskState(seen.run) };
  } else if (seen.kind === 'approval') {
    yield seen.approval === null ? { kind: 'approval_closed' } : { kind: 'await_approval', ...seen.approval.request };
  } else if (seen.kind === 'missed') {
    yield seen;
  } else if (seen.output.type === 'task.artifact') {
    yield { kind: 'artifact', artifact: seen.output.payload };
  } else if (seen.output.payload.sealed === undefined) {
    for (const event of seen.output.payload.events) yield { kind: 'agent', event };
  }
}

export function taskEventsRoute(host: { readonly tenant: TenantId; readonly app: Pick<App, 'watch'> }) {
  return async (c: Context) => {
    const left = new AbortController();
    const watch = await host.app.watch(host.tenant, runId(c.req.param('taskId')!), { signal: left.signal });
    if (watch === null) return c.json({ error: 'unknown taskId' }, 404);
    return streamSSE(c, async (stream) => {
      stream.onAbort(() => left.abort());
      for await (const seen of watch) {
        for (const event of pageEvents(seen)) await stream.writeSSE({ data: JSON.stringify(event) });
      }
    });
  };
}
