import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { type AgentEvent, type BlobRef, type Envelope, createEnvelope } from '@byok-sdk/wire';
import * as protocol from '@byok-sdk/protocol';
import * as client from '@byok-sdk/client';
import {
  DEFAULT_MAX_INLINE_EVENT_BYTES,
  MCP_OBSERVATION_INDEX_MAX_BYTES,
  MCP_OBSERVATION_INDEX_MAX_ENTRIES,
  MCP_OBSERVATION_MAX_STRUCTURED_BYTES,
} from '@byok-sdk/wire';
import { ApprovalRegistry } from '../daemon/approvals';
import type { BlobResolver } from '../daemon/blob-client';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { AgentEgressController } from '../daemon/agent-egress-controller';
import { McpToolsetRegistry } from '../daemon/toolset-registry';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

/**
 * `DaemonConfig.maxInlineEventBytes` end to end through `TaskRunner.pump`:
 * an oversized `tool_result` reaching the wire as a preview plus a `spill`
 * descriptor, the omitted bytes landing in the blob plane verbatim, and the
 * whole-task `maxTaskOutputBytes` accounting counting the POST-spill size —
 * a task that spills is not a task that flooded. See
 * `event-spill.test.ts` for the policy's own unit-level invariants.
 */

interface RecordedUpload {
  content: string;
  contentType: string;
  idempotencyKey?: string;
}

function fakeBlobClient(options: { fail?: Error } = {}) {
  const uploads: RecordedUpload[] = [];
  const client: BlobResolver = {
    resolveInstruction: async () => {
      throw new Error('not used in this test');
    },
    uploadArtifact: async (content, contentType, uploadOptions) => {
      const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
      uploads.push({
        content: new TextDecoder().decode(bytes),
        contentType,
        ...(uploadOptions?.idempotencyKey === undefined ? {} : { idempotencyKey: uploadOptions.idempotencyKey }),
      });
      if (options.fail) throw options.fail;
      const ref: BlobRef = {
        blobId: `blob_${uploads.length}`,
        contentHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        size: bytes.length,
        contentType,
      };
      return ref;
    },
  };
  return { client, uploads };
}

async function makeRunner(
  adapter: StubRuntimeAdapter,
  sent: Envelope[],
  blobClient: BlobResolver,
  overrides: Partial<Pick<TaskRunnerDeps, 'maxInlineEventBytes' | 'maxTaskOutputBytes' | 'getIngressBudget' | 'getMcpToolsetSnapshot'>> = {},
): Promise<TaskRunner> {
  const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }), scratchRoot: testScratchOwner(),
    adapters: [adapter],
    ...testAgentHomeDeps(),
    deviceId: 'device-1',
    send: (envelope) => {
      sent.push(envelope);
    },
    blobClient,
    approvalRegistry: new ApprovalRegistry(),
    storeDir: 'unused-store-dir',
    productId: 'unused-product-id',
    ...overrides,
  };
  return new TaskRunner(deps);
}

function progressEvents(sent: Envelope[], taskId: string): AgentEvent[] {
  return sent
    .filter((envelope) => envelope.type === 'task.progress' && envelope.task_id === taskId)
    .flatMap((envelope) => (envelope.payload as { events: AgentEvent[] }).events);
}

const OUTPUT_300_KIB = { stdout: 'S'.repeat(300 * 1024), exitCode: 0 };

it('exports the inline and observation limits through the public SDK entry points', () => {
  const limits = {
    DEFAULT_MAX_INLINE_EVENT_BYTES: 64 * 1024,
    MCP_OBSERVATION_MAX_STRUCTURED_BYTES: 512 * 1024,
    MCP_OBSERVATION_INDEX_MAX_ENTRIES: 1000,
    MCP_OBSERVATION_INDEX_MAX_BYTES: 4 * 1024 * 1024,
  };
  expect({
    DEFAULT_MAX_INLINE_EVENT_BYTES,
    MCP_OBSERVATION_MAX_STRUCTURED_BYTES,
    MCP_OBSERVATION_INDEX_MAX_ENTRIES,
    MCP_OBSERVATION_INDEX_MAX_BYTES,
  }).toEqual(limits);
  expect(protocol).toMatchObject(limits);
  expect(client).toMatchObject(limits);
});

describe('TaskRunner: MCP observation limits', () => {
  const taskId = 'indexed-task';
  const mcp = { server: 'connector', tool: 'read' };
  const toolsets = new McpToolsetRegistry({ local: { mcpServers: { connector: { command: process.execPath } } } });

  async function openIndexedTask(
    blobClient: BlobResolver,
    signal: AbortSignal,
    overrides: Partial<Pick<TaskRunnerDeps, 'getIngressBudget' | 'maxInlineEventBytes'>> = {},
  ) {
    const adapter = new StubRuntimeAdapter('pi', undefined, undefined, false);
    const sent: Envelope[] = [];
    const runner = await makeRunner(adapter, sent, blobClient, {
      getMcpToolsetSnapshot: () => toolsets.snapshot(),
      maxInlineEventBytes: 128 * 1024,
      getIngressBudget: () => ({ ...testIngressBudget(), activityMaxBytes: 256 * 1024 }),
      ...overrides,
    });
    await runner.handleEnvelope(createEnvelope('task.offer', {
      target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'read', requiredToolsets: ['local'],
    }, { taskId, seq: 1 }));
    return {
      runner, sent, session: adapter.sessions[0]!,
      read: () => runner.readTaskMcpObservations(taskId),
      wait: (revision: number) => runner.waitForTaskMcpObservations(taskId, revision, signal),
    };
  }

  it('omits payloads at 64 KiB or the current ingress limit, before spill completes and when JSON encoding throws', async ({ signal }) => {
    const { client, uploads } = fakeBlobClient();
    const upload = client.uploadArtifact.bind(client);
    const entered = vi.fn();
    const releaseUpload = Promise.withResolvers<void>();
    client.uploadArtifact = async (...args) => {
      entered();
      await releaseUpload.promise;
      return upload(...args);
    };
    let activityMaxBytes = 256 * 1024;
    const { runner, session, read, wait } = await openIndexedTask(client, signal, {
      getIngressBudget: () => ({ ...testIngressBudget(), activityMaxBytes }),
    });
    const emit = (toolCallId: string, output: unknown) => session.emit({ type: 'tool_result', tool: 'read', toolCallId, mcp, output });
    try {
      emit('small', { value: 1 });
      await wait(0);
      emit('above-index-cap', 'é'.repeat(33 * 1024));
      await wait(1);
      expect(uploads).toHaveLength(0);

      // A later attempt by the existing egress path can encode this payload.
      const toJSON = vi.fn(() => 1).mockImplementationOnce(() => { throw new Error('cannot encode'); });
      emit('unserializable', { toJSON });
      await wait(2);

      activityMaxBytes = 32 * 1024;
      const observed = wait(3);
      emit('spilling', 'x'.repeat(48 * 1024));
      await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
      await observed;
      expect(uploads).toHaveLength(0);
      expect(read()).toMatchObject({ status: 'active', revision: 4, entries: [
        { type: 'tool_result', toolCallId: 'small', mcp, output: { value: 1 } },
        { type: 'tool_result', toolCallId: 'above-index-cap', mcp, payloadOmitted: true },
        { type: 'tool_result', toolCallId: 'unserializable', mcp, payloadOmitted: true },
        { type: 'tool_result', toolCallId: 'spilling', mcp, payloadOmitted: true },
      ] });
      const snapshot = read();
      if (snapshot.status !== 'active') throw new Error('index unexpectedly closed');
      expect(snapshot.entries.slice(1).every(entry => !Object.hasOwn(entry, 'output'))).toBe(true);
    } finally {
      releaseUpload.resolve();
      await runner.shutdownActiveTasks('test cleanup');
    }
  });

  it('retains only structured content in the index while the full result spills on the wire', async ({ signal }) => {
    const { client, uploads } = fakeBlobClient();
    const { runner, sent, session, read, wait } = await openIndexedTask(client, signal, {
      maxInlineEventBytes: DEFAULT_MAX_INLINE_EVENT_BYTES,
    });
    const structuredContent = { snapshot: 'é'.repeat(16 * 1024) };
    const output = { content: [{ type: 'text', text: 'x'.repeat(32 * 1024) }], structuredContent };
    const event = { type: 'tool_result', tool: 'read', mcp, isError: false, output } as const;
    expect(Buffer.byteLength(JSON.stringify(output), 'utf8')).toBeGreaterThan(DEFAULT_MAX_INLINE_EVENT_BYTES);
    try {
      session.emit(event);
      await wait(0);
      const snapshot = read();
      if (snapshot.status !== 'active') throw new Error('index unexpectedly closed');
      expect(snapshot.entries).toStrictEqual([{ type: 'tool_result', mcp, isError: false, output: { content: [], structuredContent } }]);

      session.emit({ type: 'turn_end' });
      await vi.waitFor(() => expect(sent.some(e => e.type === 'task.complete' && e.task_id === taskId)).toBe(true));
      const [wireEvent] = progressEvents(sent, taskId).filter(e => e.type === 'tool_result');
      expect(wireEvent).toMatchObject({ spill: { field: 'output', blob: { blobId: 'blob_1' } }, output: { preview: expect.any(Object) } });
      expect(wireEvent?.output).not.toHaveProperty('structuredContent');
      expect(Buffer.byteLength(JSON.stringify(wireEvent), 'utf8')).toBeLessThanOrEqual(DEFAULT_MAX_INLINE_EVENT_BYTES);
      expect(uploads.map(upload => upload.content)).toEqual([JSON.stringify(output)]);
    } finally {
      await runner.shutdownActiveTasks('test cleanup');
    }
  });

  const longText = 'x'.repeat(DEFAULT_MAX_INLINE_EVENT_BYTES);
  const canonicalOutput = { content: [{ type: 'text', text: longText }], structuredContent: { value: 1 } };
  const tooLargeStructuredContent = { value: 'é'.repeat(MCP_OBSERVATION_MAX_STRUCTURED_BYTES / 2) };
  const preSpilled = {
    field: 'output', totalBytes: 2, omittedBytes: 1, contentType: 'application/json', unstoredReason: 'already spilled',
  } as const;
  type ResultPayload = Pick<Extract<AgentEvent, { type: 'tool_result' }>, 'isError' | 'output' | 'spill'>;
  const refusedResults: Array<{ reason: string; fields: ResultPayload }> = [
    { reason: 'structured envelope over the byte limit', fields: { isError: false, output: { content: [], structuredContent: tooLargeStructuredContent } } },
    { reason: 'explicit error', fields: { isError: true, output: canonicalOutput } },
    { reason: 'omitted success flag', fields: { output: canonicalOutput } },
    { reason: 'missing structured content', fields: { isError: false, output: { content: canonicalOutput.content } } },
    { reason: 'non-array content', fields: { isError: false, output: { ...canonicalOutput, content: longText } } },
    { reason: 'raw string', fields: { isError: false, output: longText } },
    { reason: 'pre-spilled', fields: { isError: false, output: { ...canonicalOutput, content: [] }, spill: preSpilled } },
  ];

  it('omits an oversized tool input and results ineligible for structured retention', async ({ signal }) => {
    const { runner, session, read, wait } = await openIndexedTask(fakeBlobClient().client, signal);
    try {
      session.emit({ type: 'tool_use', tool: 'read', mcp, input: { text: longText } });
      await wait(0);
      for (const [i, { reason, fields }] of refusedResults.entries()) {
        session.emit({ type: 'tool_result', tool: 'read', mcp, toolCallId: reason, ...fields });
        await wait(i + 1);
      }
      const snapshot = read();
      if (snapshot.status !== 'active') throw new Error('index unexpectedly closed');
      expect(snapshot.entries).toEqual([
        { type: 'tool_use', mcp, payloadOmitted: true },
        ...refusedResults.map(({ reason, fields: { isError } }) => ({
          type: 'tool_result', mcp, toolCallId: reason, payloadOmitted: true,
          ...(isError === undefined ? {} : { isError }),
        })),
      ]);
    } finally {
      await runner.shutdownActiveTasks('test cleanup');
    }
  });

  const byteBoundOutput = { content: [], structuredContent: { value: 'é'.repeat(48 * 1024) } };
  const entryBytes = Buffer.byteLength(JSON.stringify({ type: 'tool_result', mcp, isError: false, output: byteBoundOutput }), 'utf8');
  it.for([
    { limit: '1,000 entries', output: 1, fits: MCP_OBSERVATION_INDEX_MAX_ENTRIES },
    {
      limit: '4 MiB',
      output: { ...byteBoundOutput, content: [{ type: 'text', text: 'x'.repeat(16 * 1024) }] },
      fits: Math.floor(MCP_OBSERVATION_INDEX_MAX_BYTES / entryBytes),
    },
  ])('latches incomplete at $limit, wakes waiters, and becomes unavailable on cancel', async ({ output, fits }, { signal }) => {
    const { runner, session, read, wait } = await openIndexedTask(fakeBlobClient().client, signal);
    const event = { type: 'tool_result', tool: 'read', mcp, isError: false, output } as const;
    try {
      for (let i = 0; i < fits; i++) {
        const next = wait(i);
        session.emit(event);
        await next;
      }
      expect(read()).toMatchObject({ status: 'active', revision: fits });
      const overflow = Promise.all([wait(fits), wait(fits)]);
      session.emit(event);
      await overflow;
      expect(read()).toEqual({ status: 'incomplete' });
      await expect(wait(fits)).resolves.toBeUndefined();
      session.emit(event);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(read()).toEqual({ status: 'incomplete' });
      await runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId, seq: 2 }));
      expect(read()).toEqual({ status: 'unavailable' });
    } finally {
      await runner.shutdownActiveTasks('test cleanup');
    }
  });
});

describe('TaskRunner: maxInlineEventBytes spill to the blob plane', () => {
  it('sends a preview + spill.blob, uploads the original serialization, and counts only the post-spill bytes against maxTaskOutputBytes', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { client, uploads } = fakeBlobClient();
    // 300 KiB of tool output against a 128 KiB whole-task cap: this MUST NOT
    // trip the cap, because the event is bounded to 64 KiB before it is
    // counted. Without the spill hook this task fails.
    const runner = await makeRunner(adapter, sent, client, {
      maxInlineEventBytes: 64 * 1024,
      maxTaskOutputBytes: 128 * 1024,
    });

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-spill', seq: 1 }),
    );
    const session = adapter.sessions[0];
    expect(session).toBeDefined();

    session!.emit({ type: 'tool_result', tool: 'bash', toolCallId: 'call-1', output: OUTPUT_300_KIB });
    session!.emit({ type: 'turn_end' });

    await vi.waitFor(() => {
      expect(sent.some((e) => e.type === 'task.complete' && e.task_id === 'task-spill')).toBe(true);
    });
    expect(sent.some((e) => e.type === 'task.fail')).toBe(false);

    const events = progressEvents(sent, 'task-spill');
    const toolResult = events.find((event) => event.type === 'tool_result');
    expect(toolResult).toBeDefined();

    const serialized = JSON.stringify(OUTPUT_300_KIB);
    const spill = (toolResult as { spill?: Record<string, unknown> }).spill;
    expect(spill).toBeDefined();
    expect(spill).toMatchObject({
      field: 'output',
      contentType: 'application/json',
      totalBytes: Buffer.byteLength(serialized, 'utf8'),
    });
    expect(spill?.['unstoredReason']).toBeUndefined();
    const blob = spill?.['blob'] as BlobRef;
    expect(blob.contentHash).toBe(`sha256:${createHash('sha256').update(serialized, 'utf8').digest('hex')}`);

    const preview = (toolResult as { output: { preview: { head: string; tail: string } } }).output.preview;
    expect(serialized.startsWith(preview.head)).toBe(true);
    expect(serialized.endsWith(preview.tail)).toBe(true);

    // The envelope that actually crossed the wire is bounded.
    const envelope = sent.find(
      (e) => e.type === 'task.progress' && JSON.stringify(e).includes('"spill"'),
    );
    expect(Buffer.byteLength(JSON.stringify(envelope!.payload), 'utf8')).toBeLessThanOrEqual(70 * 1024);

    // The blob holds the omitted bytes verbatim.
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.content).toBe(serialized);
    expect(uploads[0]?.contentType).toBe('application/json');
    expect(uploads[0]?.idempotencyKey).toBe(
      `spill_task-spill_${createHash('sha256').update(serialized, 'utf8').digest('hex')}`,
    );
  });

  it('carries unstoredReason and still completes the task when the blob upload rejects', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { client, uploads } = fakeBlobClient({ fail: new Error('blob store unavailable: HTTP 503') });
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runner = await makeRunner(adapter, sent, client, {
      maxInlineEventBytes: 64 * 1024,
      maxTaskOutputBytes: 128 * 1024,
    });

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-unstored', seq: 1 }),
    );
    const session = adapter.sessions[0];
    session!.emit({ type: 'tool_use', tool: 'write_file', input: OUTPUT_300_KIB });
    session!.emit({ type: 'turn_end' });

    await vi.waitFor(() => {
      expect(sent.some((e) => e.type === 'task.complete' && e.task_id === 'task-unstored')).toBe(true);
    });
    expect(sent.some((e) => e.type === 'task.fail')).toBe(false);

    const toolUse = progressEvents(sent, 'task-unstored').find((event) => event.type === 'tool_use');
    const spill = (toolUse as { spill?: Record<string, unknown> }).spill;
    expect(spill?.['blob']).toBeUndefined();
    expect(spill?.['field']).toBe('input');
    expect(spill?.['unstoredReason']).toContain('HTTP 503');
    expect(uploads).toHaveLength(1);
    // Never silent: the daemon logged the lost content exactly once.
    expect(diagnostic.mock.calls.filter((call) => String(call[0]).includes('could not be stored'))).toHaveLength(1);
    diagnostic.mockRestore();
  });

  /**
   * `BlobRefSchema.blobId` has no length bound, so a blob store can answer a
   * successful upload with a locator that does not fit `maxInlineEventBytes`.
   * The spill policy used to throw on that, and the throw escaped
   * `TaskRunner.pump` into the runtime-boundary catch — failing a task that
   * actually succeeded, and blaming the adapter. It must degrade to
   * `unstoredReason` instead.
   */
  it('completes the task when the blob store returns a locator too large to inline', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const uploads: RecordedUpload[] = [];
    const hugeBlobId = `blob_${'L'.repeat(3995)}`;
    const client: BlobResolver = {
      resolveInstruction: async () => {
        throw new Error('not used in this test');
      },
      uploadArtifact: async (content, contentType) => {
        const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
        uploads.push({ content: new TextDecoder().decode(bytes), contentType });
        const ref: BlobRef = {
          blobId: hugeBlobId,
          contentHash: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
          size: bytes.length,
          contentType,
        };
        return ref;
      },
    };
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A 4 KiB cap: the 4000-character locator alone overruns it.
    const runner = await makeRunner(adapter, sent, client, {
      maxInlineEventBytes: 4096,
      maxTaskOutputBytes: 128 * 1024,
    });

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-locator', seq: 1 }),
    );
    const session = adapter.sessions[0];
    session!.emit({ type: 'tool_result', tool: 'bash', toolCallId: 'call-locator', output: OUTPUT_300_KIB });
    session!.emit({ type: 'turn_end' });

    await vi.waitFor(() => {
      expect(sent.some((e) => e.type === 'task.complete' && e.task_id === 'task-locator')).toBe(true);
    });
    // The regression: this used to be a task.fail carrying "event spill failed to bound".
    expect(sent.some((e) => e.type === 'task.fail')).toBe(false);

    const toolResult = progressEvents(sent, 'task-locator').find((event) => event.type === 'tool_result');
    const spill = (toolResult as { spill?: Record<string, unknown> }).spill;
    expect(spill?.['blob']).toBeUndefined();
    expect(spill?.['unstoredReason']).toBe('spill locator too large for maxInlineBytes: blobId 4000 chars');
    expect(JSON.stringify(toolResult)).not.toContain(hugeBlobId);
    expect(Buffer.byteLength(JSON.stringify(toolResult), 'utf8')).toBeLessThanOrEqual(4096);
    // The bytes are still in the blob plane; only the inline locator was dropped.
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.content).toBe(JSON.stringify(OUTPUT_300_KIB));
    diagnostic.mockRestore();
  });

  it('leaves an under-cap tool_result byte-identical on the wire', async () => {
    const adapter = new StubRuntimeAdapter();
    const sent: Envelope[] = [];
    const { client, uploads } = fakeBlobClient();
    const runner = await makeRunner(adapter, sent, client, { maxInlineEventBytes: 64 * 1024 });

    await runner.handleEnvelope(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x' }, { taskId: 'task-small', seq: 1 }),
    );
    const session = adapter.sessions[0];
    const event: AgentEvent = { type: 'tool_result', tool: 'bash', toolCallId: 'c1', output: { stdout: 'ok' } };
    session!.emit(event);
    session!.emit({ type: 'turn_end' });

    await vi.waitFor(() => {
      expect(sent.some((e) => e.type === 'task.complete' && e.task_id === 'task-small')).toBe(true);
    });
    expect(progressEvents(sent, 'task-small')).toContainEqual(event);
    expect(uploads).toHaveLength(0);
  });
});
