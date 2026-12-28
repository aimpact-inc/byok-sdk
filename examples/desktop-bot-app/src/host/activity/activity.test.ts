import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { mcpToolApprovalSummary } from '@byok-sdk/device';
import { type Envelope, VERSION, createEnvelope } from '@byok-sdk/wire';
import { tenantId } from '@byok-sdk/kernel';
import type { TaskEventEntry } from '@byok-sdk/host';
import { type ByokServer, createByokServer } from '@byok-sdk/host/node';
import type { TaskApprovalRecord } from '@byok-sdk/store';
import type { HostContext } from '../domains.ts';
import { TaskLinks } from '../task-links.ts';
import { createActivityDomain } from './domain.ts';

const NO_CONNECTED_SERVERS = { connectedServers: () => [] };
const NO_PRODUCT_TOOLSETS = { rows: [], mcpToolRules: [] };

type Tasks = ByokServer['tasks'];
const NOW = '2026-11-12T00:00:00.000Z';

/** A server event feed that yields `task.created` for each id, then waits until `return()`. */
function createdEvents(taskIds: readonly string[]): ByokServer['events'] {
  return {
    subscribe: () => ({
      [Symbol.asyncIterator]: () => {
        const pending = taskIds.map(taskId => ({ kind: 'task.created' as const, taskId, at: NOW }));
        let release: () => void = () => {};
        const released = new Promise<void>(resolve => { release = resolve; });
        return {
          next: async () => {
            const value = pending.shift();
            if (value) return { value, done: false as const };
            await released;
            return { value: undefined, done: true as const };
          },
          return: async () => { release(); return { value: undefined, done: true as const }; },
        };
      },
    }),
  };
}

/** Yields the given live entries (plus a state entry), then waits until aborted or fails with `failure`. */
const feed = (failure?: Error, entriesByTask: Record<string, readonly TaskEventEntry[]> = {}): Tasks['events'] => async function* (taskId, options) {
  if (failure) throw failure;
  yield { cursor: 'c1', event: { kind: 'state', state: 'Running', at: NOW } };
  for (const entry of entriesByTask[taskId] ?? []) yield entry;
  await new Promise(resolve => options?.signal?.addEventListener('abort', resolve));
};

const task1LiveEntries: readonly TaskEventEntry[] = [
  { cursor: 'e1', event: { kind: 'agent', event: { type: 'tool_use', tool: 'read', toolCallId: 'a', input: {} } } },
  { cursor: 'e2', event: { kind: 'agent', event: { type: 'tool_result', tool: 'read', toolCallId: 'a', output: 'boom', isError: true } } },
  { cursor: 'e3', event: { kind: 'agent', event: { type: 'tool_use', tool: 'write', toolCallId: 'b', input: {} } } },
];

type ApprovalItemSpec = { approvalId: string; summary: string; status: 'pending' | 'approved' };
/** A durable ADR-0019 head approval record for one task (at most one waiting head plus settled verdicts). */
const approvalRecord = (taskId: string, items: readonly ApprovalItemSpec[]): TaskApprovalRecord => {
  const waiting = items.find(item => item.status === 'pending');
  const verdicts = items
    .filter(item => item.status === 'approved')
    .map((item, index) => ({
      approvalId: item.approvalId,
      verdict: { decision: 'approve' as const },
      sourceEnvelopeId: `${taskId}-verdict-${index}`,
      decidedAt: NOW,
      summary: item.summary,
    }));
  const head = waiting !== undefined
    ? { state: 'waiting' as const, approvalId: waiting.approvalId }
    : verdicts.length > 0
      ? { state: 'decided' as const, approvalId: verdicts.at(-1)!.approvalId, verdict: verdicts.at(-1)!.verdict }
      : { state: 'idle' as const };
  return {
    tenantId: tenantId('activity-test'),
    taskId,
    revision: items.length,
    head,
    ...(waiting === undefined
      ? {}
      : { request: { approvalId: waiting.approvalId, sourceEnvelopeId: `${taskId}-req`, askedAt: NOW, summary: waiting.summary } }),
    verdicts,
  };
};
const approvals = approvalRecord('task-1', [{ approvalId: 'ap-1', summary: 'Write?', status: 'pending' }]);
/** The server's task records: task-1 has ended, task-2 still runs, and the server no longer holds the others. */
const records: Record<string, { createdAt: string; updatedAt: string; terminalAt?: string; result?: unknown }> = {
  'task-1': { createdAt: NOW, terminalAt: '2026-11-12T00:02:30.000Z', updatedAt: '2026-11-12T00:09:00.000Z', result: { status: 'succeeded' } },
  'task-2': { createdAt: NOW, updatedAt: '2026-11-12T00:01:00.000Z' },
};

function domain(events: Tasks['events'], options: { taskIds?: readonly string[]; approvalsByTask?: Record<string, TaskApprovalRecord>; links?: TaskLinks } = {}) {
  const changed = vi.fn();
  const approve = vi.fn<Tasks['approve']>(async () => {});
  const approvalsByTask = options.approvalsByTask ?? { 'task-1': approvals };
  const tasks = {
    events, approve, reject: vi.fn(),
    approval: vi.fn(async (taskId: string) => approvalsByTask[taskId]),
    get: async (taskId: string) => records[taskId],
  };
  const server = { events: createdEvents(options.taskIds ?? ['task-0', 'task-1']), tasks } as unknown as ByokServer;
  const links = options.links ?? new TaskLinks();
  return { changed, approve, links, tasks, created: createActivityDomain({ server, changed, tasks: links, productToolsets: NO_PRODUCT_TOOLSETS, mcpToolsets: NO_CONNECTED_SERVERS } as unknown as HostContext) };
}

describe('activity domain', () => {
  it('folds each created task into a card, hints on feed entries and approves the named approval', async () => {
    const { changed, approve, created } = domain(feed(undefined, { 'task-1': task1LiveEntries }));
    const { handlers, close } = await created;
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(7));

    const cards = await handlers['activity.cards'](undefined);
    expect(cards.map(card => card.taskId)).toEqual(['task-1', 'task-0']);
    expect(cards[0]!.summary).toEqual({ tools: 2, activeTool: 'write', failures: 1, pendingApprovals: 1 });
    // #2704: the server record dates the task; its last update is its end once it has a result.
    expect([cards[0]!.startedAt, cards[0]!.endedAt]).toEqual([Date.parse(NOW), Date.parse('2026-11-12T00:02:30.000Z')]);
    expect(cards[0]!.approvals!.items[0]).toMatchObject({ approvalId: 'ap-1', status: 'pending' });
    expect(cards[1]).toEqual({ taskId: 'task-0', timeline: null, approvals: null, summary: { tools: 0, failures: 0, pendingApprovals: 0 } });

    await expect(handlers['activity.approve']({ taskId: 'task-1' })).rejects.toMatchObject({ code: 'invalid_params' });
    await handlers['activity.approve']({ taskId: 'task-1', approvalId: 'ap-1' });
    expect(approve).toHaveBeenCalledWith('task-1', { approvalId: 'ap-1' });
    await close!();
  });

  it.each(['approve', 'reject'] as const)('acknowledges %s even when its projection fails and retries only the record', async action => {
    const { created, links, tasks } = domain(feed(), { taskIds: [] });
    const note = vi.spyOn(links, 'noteApprovalResolved');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (action === 'approve') tasks.approval.mockRejectedValueOnce(new Error('read failed'));
    else note.mockImplementationOnce(() => { throw new Error('store busy'); });
    const { handlers, close } = await created;
    const params = { taskId: 'task-1', approvalId: 'ap-1' };
    try {
      const result = action === 'approve' ? handlers['activity.approve'](params) : handlers['activity.reject'](params);
      await expect(result).resolves.toBeNull();
      await vi.waitFor(() => expect(warning).toHaveBeenCalledWith('Tool decision committed, topic record pending', params));
    } finally {
      warning.mockRestore();
      await close!(); // Wake the delayed retry without waiting for a timer.
    }
    expect(tasks.approve).toHaveBeenCalledTimes(action === 'approve' ? 1 : 0);
    expect(tasks.reject).toHaveBeenCalledTimes(action === 'reject' ? 1 : 0);
    expect(tasks.approval).toHaveBeenCalledTimes(action === 'approve' ? 2 : 1);
    expect(note).toHaveBeenCalledTimes(action === 'approve' ? 1 : 2);
    expect(note).toHaveBeenLastCalledWith({
      ...params, kind: action === 'approve' ? 'approve' : 'decline', question: 'Write?', at: expect.any(Number),
    });
  });

  it('leaves a failed server decision as an error and never queues its record', async () => {
    const { created, tasks } = domain(feed(), { taskIds: [] });
    tasks.approve.mockRejectedValueOnce(new Error('decision failed'));
    const { handlers, close } = await created;
    try {
      await expect(handlers['activity.approve']({ taskId: 'task-1', approvalId: 'ap-1' })).rejects.toThrow('decision failed');
      expect(tasks.approval).not.toHaveBeenCalled();
    } finally {
      await close!();
    }
  });

  it('writes the existing per-tool allow rule on activity.approve({ always: true }) and fails closed for non-MCP approvals (ADR-0084)', async () => {
    const productToolsets = {
      rows: [{
        id: 'prod-calendar', label: 'Calendar', source: 'product' as const, locked: true as const, readOnly: true as const,
        attachment: 'all_bots' as const,
        servers: [{ name: 'calendar', transport: 'http' as const, approveTools: ['create_event'] }],
      }],
      mcpToolRules: [{ server: 'calendar', tool: 'create_event', access: 'write' as const, decision: 'ask' as const }],
    };
    const allowTool = vi.fn(async () => ({ ok: true as const, view: { revision: 1, productToolsets: productToolsets.rows, tools: [] } }));
    const approve = vi.fn(async () => {});
    const changed = vi.fn();
    const links = new TaskLinks();
    links.bindOwners(() => new Map([
      ['task-mcp', { botId: 'writer', turnId: 'turn-1' }],
      ['task-other', { botId: 'writer', turnId: 'turn-2' }],
      ['task-plugin', { botId: 'writer', turnId: 'turn-3' }],
    ]));
    const byTask: Record<string, TaskApprovalRecord> = {
      'task-mcp': approvalRecord('task-mcp', [{ approvalId: 'ap-mcp', summary: mcpToolApprovalSummary('calendar', 'create_event'), status: 'pending' }]),
      'task-other': approvalRecord('task-other', [{ approvalId: 'ap-other', summary: 'Run rm -rf?', status: 'pending' }]),
      'task-plugin': approvalRecord('task-plugin', [{ approvalId: 'ap-plugin', summary: mcpToolApprovalSummary('docs', 'search'), status: 'pending' }]),
    };
    const server = {
      events: createdEvents(['task-mcp', 'task-other', 'task-plugin']),
      tasks: {
        events: feed(),
        approve,
        reject: vi.fn(),
        approval: async (taskId: string) => byTask[taskId],
        get: async () => undefined,
      },
    } as unknown as ByokServer;
    const { handlers, close } = await createActivityDomain({
      server, changed, tasks: links, productToolsets, permissionsController: { allowTool },
      mcpToolsets: { connectedServers: () => [{ toolsetId: 'docs', server: 'docs', definitionRevision: 'd', tools: ['search'] }] },
    } as unknown as HostContext);
    try {
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(6));
      const pending = await links.approvals();
      expect(pending.byTask.get('task-mcp')).toEqual([
        { approvalId: 'ap-mcp', summary: mcpToolApprovalSummary('calendar', 'create_event'), undoability: 'unknown', tool: { server: 'calendar', tool: 'create_event' } },
      ]);
      expect(pending.byTask.get('task-other')).toEqual([
        { approvalId: 'ap-other', summary: 'Run rm -rf?', undoability: 'unknown' },
      ]);
      expect(pending.byTask.get('task-plugin')).toEqual([
        { approvalId: 'ap-plugin', summary: mcpToolApprovalSummary('docs', 'search'), undoability: 'unknown', tool: { server: 'docs', tool: 'search' } },
      ]);
      // Non-MCP / high-risk approval fails closed BEFORE calling server.tasks.approve.
      await expect(handlers['activity.approve']({ taskId: 'task-other', approvalId: 'ap-other', always: true }))
        .rejects.toMatchObject({ code: 'invalid_params' });
      expect(approve).not.toHaveBeenCalled();
      expect(allowTool).not.toHaveBeenCalled();

      await handlers['activity.approve']({ taskId: 'task-mcp', approvalId: 'ap-mcp', always: true });
      expect(approve).toHaveBeenCalledWith('task-mcp', { approvalId: 'ap-mcp' });
      expect(allowTool).toHaveBeenCalledWith('calendar', 'create_event');
    } finally {
      await close!();
    }
  });

  it('links each card to its Bot and Turn and counts a Bot\'s pending approvals as the sum over its cards (#2698 D2)', async () => {
    const links = new TaskLinks();
    links.bindOwners(() => new Map([
      ['task-1', { botId: 'writer', turnId: 'turn-1', turnOrdinal: 22 }], ['task-2', { botId: 'writer', turnId: 'turn-2', turnOrdinal: 23 }],
      ['task-3', { botId: 'reviewer', turnId: 'turn-3' }], ['task-4', { botId: 'reviewer' }],
    ]));
    const { changed, created } = domain(feed(), {
      links, taskIds: ['task-0', 'task-1', 'task-2', 'task-3', 'task-4'],
      approvalsByTask: {
        // An unowned task's approval counts on its card and for no Bot.
        'task-0': approvalRecord('task-0', [{ approvalId: 'ap-0', summary: 'Deploy?', status: 'pending' }]),
        'task-1': approvals,
        'task-2': approvalRecord('task-2', [
          { approvalId: 'ap-2', summary: 'Run git push?', status: 'pending' },
          { approvalId: 'ap-3', summary: 'Read?', status: 'approved' },
        ]),
        'task-3': approvalRecord('task-3', [{ approvalId: 'ap-4', summary: 'Edit?', status: 'approved' }]),
      },
    });
    const { handlers, close } = await created;
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(10));

    const cards = await handlers['activity.cards'](undefined);
    expect(cards.map(card => [card.taskId, card.botId, card.turnId, card.turnOrdinal, card.summary.pendingApprovals])).toEqual([
      ['task-4', 'reviewer', undefined, undefined, 0], ['task-3', 'reviewer', 'turn-3', undefined, 0], ['task-2', 'writer', 'turn-2', 23, 1],
      ['task-1', 'writer', 'turn-1', 22, 1], ['task-0', undefined, undefined, undefined, 1],
    ]);
    expect(await handlers['activity.card']({ taskId: 'task-2' })).toMatchObject({ botId: 'writer', turnId: 'turn-2', turnOrdinal: 23, startedAt: Date.parse(NOW) });
    expect((await handlers['activity.card']({ taskId: 'task-2' })).endedAt).toBeUndefined();

    const pending = await links.approvals();
    const sums = new Map<string, number>();
    for (const card of cards) if (card.botId !== undefined) sums.set(card.botId, (sums.get(card.botId) ?? 0) + card.summary.pendingApprovals);
    for (const botId of sums.keys()) expect(pending.byBot.get(botId) ?? 0).toBe(sums.get(botId));
    expect([...pending.byBot]).toEqual([['writer', 2]]);
    expect(new Map(pending.byTask)).toEqual(new Map([
      ['task-1', [{ approvalId: 'ap-1', summary: 'Write?', undoability: 'unknown' }]],
      ['task-2', [{ approvalId: 'ap-2', summary: 'Run git push?', undoability: 'unknown' }]],
    ]));
    await close!();
  });

  it('refuses the card list once a task feed failed', async () => {
    const { changed, created } = domain(feed(new Error('feed broke')));
    const { handlers, close } = await created;
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    await vi.waitFor(() => expect(handlers['activity.cards'](undefined)).rejects.toThrow('feed broke'));
    await close!();
  });

  it('projects real server.tasks.timeline/approvals into ActivityCard and clears pending approvals once settled', async () => {
    const productId = 'activity-domain-live';
    const server = createByokServer({ productId, storage: { kind: 'sqlite', path: ':memory:' }, longPollHoldMs: 50 });
    const changed = vi.fn();
    const links = new TaskLinks();
    const resolvedApprovals: unknown[] = [];
    links.bindApprovalResolved(decision => resolvedApprovals.push(decision));
    links.bindOwners(() => new Map([
      ['task-empty', { botId: 'writer', turnId: 'turn-0', turnOrdinal: 1 }],
      ['task-live', { botId: 'writer', turnId: 'turn-1', turnOrdinal: 2 }],
    ]));
    const { handlers, close } = await createActivityDomain({ server, changed, tasks: links, productToolsets: NO_PRODUCT_TOOLSETS, mcpToolsets: NO_CONNECTED_SERVERS } as unknown as HostContext);
    try {
      const { publicKey } = generateKeyPairSync('ed25519');
      const { code: pairingCode } = await server.pairing.createPairingCode({ productId });
      const pairing = await server.hono.request('/byok/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairingCode, deviceName: 'desktop-test', devicePublicKey: publicKey.export({ format: 'jwk' }).x, expectedDeviceDigest: null }),
      });
      expect(pairing.status).toBe(200);
      const { deviceId, accessToken } = await pairing.json() as { deviceId: string; accessToken: string };
      const send = async (envelope: Envelope) => {
        const res = await server.hono.request('/byok/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
          body: JSON.stringify({ messages: [envelope] }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ accepted: 1 });
      };
      const agentRef = { agentId: 'writer', profileRevision: 'rev-1' };
      await send(createEnvelope('conn.hello', {
        deviceId, productId, protocolVersions: [VERSION],
        capabilities: ['agent-home-contract', 'agent-egress-policy', 'agent-egress-reliable-ack', 'agent-egress-fresh-session', 'terminal-projection-selection'],
        harnesses: [{ id: 'pi', capabilities: { steer: true, resume: true, approvalInteractive: false, selectionModes: ['device-default'], effort: false } }],
      }));
      const egressPolicy = {
        policyRevision: '1',
        activity: { delivery: 'latest-value' as const, maxCoalesceMs: 250, maxEventBytes: 262144 },
        reliable: { maxPendingEventsPerAgent: 8, maxPendingBytesPerAgent: 4096, maxPendingBytesPerTenant: 8192 },
        transfers: { workspace: 'disabled' as const, transcript: 'disabled' as const, artifact: 'disabled' as const },
      };
      const payload = {
        instruction: 'check activity card',
        target: { lane: 'harness' as const, harnessId: 'pi' as const, selection: { mode: 'device-default' as const } },
        session: { mode: 'fresh' as const },
        agentRef,
        egressPolicy,
        terminalProjection: { mode: 'none' as const },
      };

      await server.executions.submit({ taskId: 'task-empty', deviceId, payload });
      await server.executions.submit({ taskId: 'task-live', deviceId, payload });
      await send(createEnvelope('task.claim', { deviceId, agentRef, executor: { id: 'pi' } }, { taskId: 'task-live' }));
      await send(createEnvelope('task.started', {}, { taskId: 'task-live' }));
      await send(createEnvelope('task.progress', {
        seq: 1,
        events: [
          {
            type: 'tool_use',
            tool: 'read',
            toolCallId: 'c1',
            input: { file: 'a.ts' },
            spill: { field: 'input', totalBytes: 1024, omittedBytes: 900, contentType: 'application/json', unstoredReason: 'too_large' },
          },
          {
            type: 'tool_result',
            tool: 'read',
            toolCallId: 'c1',
            output: 'ok',
            isError: false,
            spill: { field: 'output', totalBytes: 2048, omittedBytes: 1900, contentType: 'application/json', unstoredReason: 'too_large' },
          },
          { type: 'tool_use', tool: 'edit', toolCallId: 'c2', input: { file: 'b.ts' } },
          { type: 'tool_result', tool: 'edit', toolCallId: 'c2', output: 'denied', isError: true },
          { type: 'tool_use', tool: 'search', toolCallId: 'c3', input: { query: 'todo' } },
        ],
      }, { taskId: 'task-live' }));
      await send(createEnvelope('task.await_approval', { summary: 'Run deploy?', approvalId: 'ap-live' }, { taskId: 'task-live' }));

      await vi.waitFor(async () => {
        const cards = await handlers['activity.cards'](undefined);
        expect(cards.map((c) => c.taskId)).toEqual(['task-live', 'task-empty']);
      });

      const emptyCard = await handlers['activity.card']({ taskId: 'task-empty' });
      expect(emptyCard).toMatchObject({ taskId: 'task-empty', timeline: null, approvals: null, summary: { tools: 0, failures: 0, pendingApprovals: 0 } });

      const pendingCard = await handlers['activity.card']({ taskId: 'task-live' });
      expect(pendingCard.summary).toEqual({ tools: 3, activeTool: 'search', failures: 1, pendingApprovals: 1 });
      expect(pendingCard.timeline?.items[0]).toMatchObject({
        kind: 'tool',
        tool: 'read',
        inputSpill: { field: 'input', totalBytes: 1024, omittedBytes: 900, contentType: 'application/json', unstoredReason: 'too_large' },
        outputSpill: { field: 'output', totalBytes: 2048, omittedBytes: 1900, contentType: 'application/json', unstoredReason: 'too_large' },
      });
      const beforeSettle = await links.approvals();
      expect([...beforeSettle.byBot]).toEqual([['writer', 1]]);
      expect(beforeSettle.byTask.get('task-live')).toEqual([{ approvalId: 'ap-live', summary: 'Run deploy?', undoability: 'unknown' }]);

      // Pending -> settled: desktop card and per-Bot counts must no longer show pending approvals.
      await handlers['activity.approve']({ taskId: 'task-live', approvalId: 'ap-live' });
      const settledCard = await handlers['activity.card']({ taskId: 'task-live' });
      expect(settledCard.summary).toEqual({ tools: 3, activeTool: 'search', failures: 1, pendingApprovals: 0 });
      expect(settledCard.approvals?.items[0]).toMatchObject({ approvalId: 'ap-live', status: 'approved', correlation: 'paired' });
      await vi.waitFor(() => expect(resolvedApprovals).toHaveLength(1));
      expect(resolvedApprovals).toEqual([{
        taskId: 'task-live',
        approvalId: 'ap-live',
        kind: 'approve',
        question: 'Run deploy?',
        at: Date.parse(settledCard.approvals!.items[0]!.resolvedAt!),
      }]);
      // Second approval rejected via `activity.reject` reports `kind: 'decline'`.
      await send(createEnvelope('task.await_approval', { summary: 'Delete prod db?', approvalId: 'ap-reject' }, { taskId: 'task-live' }));
      await vi.waitFor(async () => {
        const pending = await links.approvals();
        expect(pending.byTask.get('task-live')).toHaveLength(1);
      });
      await handlers['activity.reject']({ taskId: 'task-live', approvalId: 'ap-reject', reason: 'Too risky' });
      const afterRejectCard = await handlers['activity.card']({ taskId: 'task-live' });
      const rejectedItem = afterRejectCard.approvals!.items.find(item => item.approvalId === 'ap-reject')!;
      await vi.waitFor(() => expect(resolvedApprovals).toHaveLength(2));
      expect(resolvedApprovals[1]).toEqual({
        taskId: 'task-live',
        approvalId: 'ap-reject',
        kind: 'decline',
        question: 'Delete prod db?',
        at: Date.parse(rejectedItem.resolvedAt!),
      });
      const afterSettle = await links.approvals();
      expect([...afterSettle.byBot]).toEqual([]);
      expect([...afterSettle.byTask]).toEqual([]);
    } finally {
      await close!();
      await server.close();
    }
  });
});
