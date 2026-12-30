// The SSE route's own decisions: 404 before streaming, what the page gets for each
// thing that a watch sees, the end of the stream with the end of the watch, and
// the end of the watch when the browser leaves.
// The watch itself is covered by @byok-sdk/host's tests.
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { App, LiveOutput, Seen } from '@byok-sdk/host';
import { type Run, attemptId, digest, tenantId } from '@byok-sdk/kernel';
import { taskEventsRoute } from './task-events-route';

const tenant = tenantId('product:test');

function app(watch: App['watch']) {
  const hono = new Hono();
  hono.get('/api/tasks/:taskId/events', taskEventsRoute({ tenant, app: { watch } }));
  return hono;
}

/** The events of a stream, in order. */
async function events(response: Response): Promise<unknown[]> {
  const blocks = (await response.text()).split('\n\n').filter((block) => block !== '');
  return blocks.map((block) => {
    expect(block).toMatch(/^data: [^\n]*$/);
    return JSON.parse(block.slice('data: '.length)) as unknown;
  });
}

/** A watch that sees exactly this. */
function scripted(seen: Seen[]) {
  const asked: string[] = [];
  const watch: App['watch'] = async (_tenant, run) => {
    asked.push(run);
    return (async function* () { yield* seen; })();
  };
  return { asked, watch };
}

const run = (phase: Run['phase']): Seen => ({ kind: 'run', run: { phase } as Run });
const output = (type: LiveOutput['type'], payload: object): Seen => ({ kind: 'output', output: { type, payload } as LiveOutput });

describe('GET /api/tasks/:taskId/events', () => {
  it('answers 404 for an unknown task without opening a stream', async () => {
    const response = await app(async () => null).request('/api/tasks/nope/events');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'unknown taskId' });
  });

  it('starts at the current state, sends output in order and ends with the task', async () => {
    const { asked, watch } = scripted([
      run({ phase: 'working' }),
      { kind: 'missed', count: 3 },
      output('task.progress', { seq: 4, events: [{ type: 'progress', text: 'one' }, { type: 'progress', text: 'two' }] }),
      output('task.artifact', { name: 'a.txt', contentType: 'text/plain', inline: 'aGk=' }),
      run({ phase: 'ended', conclusion: { kind: 'completed', result: digest('sha256:a') } }),
    ]);
    const response = await app(watch).request('/api/tasks/task-1/events');
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(await events(response)).toEqual([
      { kind: 'state', state: 'Running' },
      { kind: 'missed', count: 3 },
      { kind: 'agent', event: { type: 'progress', text: 'one' } },
      { kind: 'agent', event: { type: 'progress', text: 'two' } },
      { kind: 'artifact', artifact: { name: 'a.txt', contentType: 'text/plain', inline: 'aGk=' } },
      { kind: 'state', state: 'Complete' },
    ]);
    expect(asked).toEqual(['task-1']);
  });

  it('sends the request of a waiting approval, and that it is decided', async () => {
    const { watch } = scripted([
      run({ phase: 'working' }),
      { kind: 'approval', approval: { attempt: attemptId('task-1.1'), request: { summary: 'ok to write?', approvalId: 'appr-7' }, askedAt: '2026-10-27T00:00:06.000Z' } },
      { kind: 'approval', approval: null },
    ]);
    expect(await events(await app(watch).request('/api/tasks/task-1/events'))).toEqual([
      { kind: 'state', state: 'Running' },
      { kind: 'await_approval', summary: 'ok to write?', approvalId: 'appr-7' },
      { kind: 'approval_closed' },
    ]);
  });

  it('ends the watch when the browser leaves', async () => {
    let signal: AbortSignal | undefined;
    const response = await app(async (_tenant, _run, options) => {
      signal = options?.signal;
      return (async function* () {
        yield run({ phase: 'working' });
        await new Promise<void>((resolve) => { signal!.addEventListener('abort', () => resolve()); });
      })();
    }).request('/api/tasks/task-1/events');
    const reader = response.body!.getReader();
    await reader.read();
    expect(signal!.aborted).toBe(false);
    await reader.cancel();
    await vi.waitFor(() => expect(signal!.aborted).toBe(true));
  });
});
