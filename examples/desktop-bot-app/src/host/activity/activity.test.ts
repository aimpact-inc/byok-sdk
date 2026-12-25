import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { mcpToolApprovalSummary } from '@byok-sdk/client';
import { createEnvelope, PROTOCOL_VERSION, type Envelope } from '@byok-sdk/protocol';
import { createByokServer, type ByokServer, type TaskApprovalSnapshot, type TaskTimelineSnapshot } from '@byok-sdk/server';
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

/** One state entry, then the feed stays open until its signal aborts, or fails with `failure`. */
const feed = (failure?: Error): Tasks['events'] => async function* (_taskId, options) {
  if (failure) throw failure;
  yield { cursor: 'c1', event: { kind: 'state' } } as never;
  await new Promise(resolve => options?.signal?.addEventListener('abort', resolve));
};

const timelineSnapshot: TaskTimelineSnapshot = {
  taskId: 'task-1',
  dropped: 0,
  gaps: [],
  items: [
    {
      kind: 'tool',
      tool: 'read',
      toolCallId: 'a',
      state: 'output-error',
      input: {},
      output: 'boom',
      eventKeys: [
        { sourceEnvelopeId: 'env-1', eventIndex: 0 },
        { sourceEnvelopeId: 'env-1', eventIndex: 1 },
      ],
      orderKey: { taskId: 'task-1', revision: 1, offset: 0 },
    },
    {
      kind: 'tool',
      tool: 'write',
      toolCallId: 'b',
      state: 'input-available',
      input: {},
      eventKeys: [{ sourceEnvelopeId: 'env-1', eventIndex: 2 }],
      orderKey: { taskId: 'task-1', revision: 1, offset: 2 },
    },
  ],
};
type ApprovalItemSpec = { approvalId: string; summary: string; status: 'pending' | 'approved' };
/** A folded approval snapshot of one task with these items, in order. */
const approvalSnapshot = (taskId: string, items: readonly ApprovalItemSpec[]): TaskApprovalSnapshot => ({
  taskId,
  dropped: 0,
  cursor: items.length,
  items: items.map((item, index) => ({
    kind: 'approval',
    approvalId: item.approvalId,
    lifecycle: item.status === 'pending' ? 'approval-requested' : 'approval-responded',
    status: item.status,
    correlation: item.status === 'pending' ? 'unpaired-request' : 'paired',
    firstRevision: index + 1,
    sourceRevisions: [index + 1],
    sourceEnvelopeIds: [`${taskId}-approval-${index}`],
    summary: item.summary,
    ...(item.status === 'approved' ? { decision: 'approve' as const, resolvedBy: 'local' as const, resolvedAt: NOW } : {}),
  })),
});
const approvals = approvalSnapshot('task-1', [{ approvalId: 'ap-1', summary: 'Write?', status: 'pending' }]);
/** The server's task records: task-1 has ended, task-2 still runs, and the server no longer holds the others. */
const records: Record<string, { createdAt: string; updatedAt: string; terminalAt?: string; result?: unknown }> = {
  'task-1': { createdAt: NOW, terminalAt: '2026-11-12T00:02:30.000Z', updatedAt: '2026-11-12T00:09:00.000Z', result: { status: 'succeeded' } },
  'task-2': { createdAt: NOW, updatedAt: '2026-11-12T00:01:00.000Z' },
};

function domain(events: Tasks['events'], options: { taskIds?: readonly string[]; approvalsByTask?: Record<string, TaskApprovalSnapshot>; links?: TaskLinks } = {}) {
  const changed = vi.fn();
  const approve = vi.fn<Tasks['approve']>(async () => {});
  const approvalsByTask = options.approvalsByTask ?? { 'task-1': approvals };
  const tasks = {
    events, approve, reject: vi.fn(),
    timeline: async (taskId: string) => taskId === 'task-1' ? timelineSnapshot : undefined,
    approvals: vi.fn(async (taskId: string) => approvalsByTask[taskId]),
    get: async (taskId: string) => records[taskId],
  };
  const server = { events: createdEvents(options.taskIds ?? ['task-0', 'task-1']), tasks } as unknown as ByokServer;
  const links = options.links ?? new TaskLinks();
  return { changed, approve, links, tasks, created: createActivityDomain({ server, changed, tasks: links, productToolsets: NO_PRODUCT_TOOLSETS, mcpToolsets: NO_CONNECTED_SERVERS } as unknown as HostContext) };
}

describe('activity domain', () => {
  it('folds each created task into a card, hints on feed entries and approves the named approval', async () => {
    const { changed, approve, created } = domain(feed());
    const { handlers, close } = await created;
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(4));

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
    if (action === 'approve') tasks.approvals.mockRejectedValueOnce(new Error('read failed'));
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
    expect(tasks.approvals).toHaveBeenCalledTimes(action === 'approve' ? 2 : 1);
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
      expect(tasks.approvals).not.toHaveBeenCalled();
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
    links.bindOwners(() => new Map([['task-1', { botId: 'writer', turnId: 'turn-1' }]]));
    const server = {
      events: createdEvents(['task-1']),
      tasks: {
        events: feed(),
        approve,
        reject: vi.fn(),
        timeline: async () => undefined,
        approvals: async () => approvalSnapshot('task-1', [
          { approvalId: 'ap-mcp', summary: mcpToolApprovalSummary('calendar', 'create_event'), status: 'pending' },
          { approvalId: 'ap-other', summary: 'Run rm -rf?', status: 'pending' },
          { approvalId: 'ap-plugin', summary: mcpToolApprovalSummary('docs', 'search'), status: 'pending' },
        ]),
        get: async () => undefined,
      },
    } as unknown as ByokServer;
    const { handlers, close } = await createActivityDomain({
      server, changed, tasks: links, productToolsets, permissionsController: { allowTool },
      mcpToolsets: { connectedServers: () => [{ toolsetId: 'docs', server: 'docs', definitionRevision: 'd', tools: ['search'] }] },
    } as unknown as HostContext);
    try {
      await vi.waitFor(() => expect(changed).toHaveBeenCalled());
      const pending = await links.approvals();
      expect(pending.byTask.get('task-1')).toEqual([
        { approvalId: 'ap-mcp', summary: mcpToolApprovalSummary('calendar', 'create_event'), undoability: 'unknown', tool: { server: 'calendar', tool: 'create_event' } },
        { approvalId: 'ap-other', summary: 'Run rm -rf?', undoability: 'unknown' },
        { approvalId: 'ap-plugin', summary: mcpToolApprovalSummary('docs', 'search'), undoability: 'unknown', tool: { server: 'docs', tool: 'search' } },
      ]);
      // Non-MCP / high-risk approval fails closed BEFORE calling server.tasks.approve.
      await expect(handlers['activity.approve']({ taskId: 'task-1', approvalId: 'ap-other', always: true }))
        .rejects.toMatchObject({ code: 'invalid_params' });
      expect(approve).not.toHaveBeenCalled();
      expect(allowTool).not.toHaveBeenCalled();

      await handlers['activity.approve']({ taskId: 'task-1', approvalId: 'ap-mcp', always: true });
      expect(approve).toHaveBeenCalledWith('task-1', { approvalId: 'ap-mcp' });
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
        'task-0': approvalSnapshot('task-0', [{ approvalId: 'ap-0', summary: 'Deploy?', status: 'pending' }]),
        'task-1': approvals,
        'task-2': approvalSnapshot('task-2', [
          { approvalId: 'ap-2', summary: 'Run git push?', status: 'pending' },
          { approvalId: 'ap-5', summary: 'Tag v1?', status: 'pending' },
          { approvalId: 'ap-3', summary: 'Read?', status: 'approved' },
        ]),
        'task-3': approvalSnapshot('task-3', [{ approvalId: 'ap-4', summary: 'Edit?', status: 'approved' }]),
      },
    });
    const { handlers, close } = await created;
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(10));

    const cards = await handlers['activity.cards'](undefined);
    expect(cards.map(card => [card.taskId, card.botId, card.turnId, card.turnOrdinal, card.summary.pendingApprovals])).toEqual([
      ['task-4', 'reviewer', undefined, undefined, 0], ['task-3', 'reviewer', 'turn-3', undefined, 0], ['task-2', 'writer', 'turn-2', 23, 2],
      ['task-1', 'writer', 'turn-1', 22, 1], ['task-0', undefined, undefined, undefined, 1],
    ]);
    expect(await handlers['activity.card']({ taskId: 'task-2' })).toMatchObject({ botId: 'writer', turnId: 'turn-2', turnOrdinal: 23, startedAt: Date.parse(NOW) });
    expect((await handlers['activity.card']({ taskId: 'task-2' })).endedAt).toBeUndefined();

    const pending = await links.approvals();
    const sums = new Map<string, number>();
    for (const card of cards) if (card.botId !== undefined) sums.set(card.botId, (sums.get(card.botId) ?? 0) + card.summary.pendingApprovals);
    for (const botId of sums.keys()) expect(pending.byBot.get(botId) ?? 0).toBe(sums.get(botId));
    expect([...pending.byBot]).toEqual([['writer', 3]]);
    expect(new Map(pending.byTask)).toEqual(new Map([
      ['task-1', [{ approvalId: 'ap-1', summary: 'Write?', undoability: 'unknown' }]],
      ['task-2', [{ approvalId: 'ap-2', summary: 'Run git push?', undoability: 'unknown' }, { approvalId: 'ap-5', summary: 'Tag v1?', undoability: 'unknown' }]],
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
        deviceId, productId, protocolVersions: [PROTOCOL_VERSION],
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
          { type: 'tool_use', tool: 'read', toolCallId: 'c1', input: { file: 'a.ts' } },
          { type: 'tool_result', tool: 'read', toolCallId: 'c1', output: 'ok', isError: false },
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
