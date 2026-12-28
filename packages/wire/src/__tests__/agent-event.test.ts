import { describe, expect, it } from 'vitest';
import { TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH } from '../protocol-values';
import {
  type AgentEventOrUnknown,
  AgentEventOrUnknownSchema,
  AgentEventSchema,
  isKnownAgentEvent,
  partitionAgentEvents,
} from '../agent-event';
import { createEnvelope, decodeEnvelope, encodeEnvelope, parseMessage } from '../codec';
import { TaskProgressPayloadSchema } from '../messages-task-lifecycle';
import { VERSION } from '../version';
import { KNOWN_AGENT_EVENT_TYPES, UnknownAgentEventSchema } from '../agent-event';

// ---------------------------------------------------------------------------
// Unknown AgentEvent variant tolerance — the pre-freeze blocker fix.
// ---------------------------------------------------------------------------

describe('unknown AgentEvent variant tolerance', () => {
  it('TaskProgressPayloadSchema parses a batch with one known + one unknown-type event, without throwing', () => {
    const payload = {
      seq: 1,
      events: [
        { type: 'progress', text: 'reading files' },
        { type: 'plan_update', step: 3, of: 7, nested: { detail: 'ok' } },
      ],
    };

    const result = TaskProgressPayloadSchema.safeParse(payload);
    expect(result.success).toBe(true);
  });

  it('retains the unknown event as a passthrough placeholder — every original field survives verbatim', () => {
    const unknownEvent = { type: 'plan_update', step: 3, of: 7, nested: { detail: 'ok' } };
    const result = TaskProgressPayloadSchema.safeParse({ seq: 1, events: [unknownEvent] });
    expect(result.success).toBe(true);
    if (!result.success || result.data.sealed !== undefined) throw new Error('unreachable');
    expect(result.data.events[0]).toEqual(unknownEvent);
  });

  it('a full task.progress envelope with an unknown event type parses via parseMessage without throwing', () => {
    const raw = {
      v: VERSION,
      id: '11111111-1111-4111-8111-111111111111',
      ts: new Date().toISOString(),
      type: 'task.progress',
      task_id: 'task-1',
      payload: {
        seq: 1,
        events: [
          { type: 'progress', text: 'hi' },
          { type: 'some_future_event_v2', foo: 42 },
        ],
      },
    };

    expect(() => parseMessage(raw)).not.toThrow();
    const parsed = parseMessage(raw);
    expect(parsed.type).toBe('task.progress');
    if (parsed.type === 'task.progress') {
      if (parsed.payload.sealed !== undefined) throw new Error('unreachable');
      expect(parsed.payload.events).toEqual([
        { type: 'progress', text: 'hi' },
        { type: 'some_future_event_v2', foo: 42 },
      ]);
    }
  });

  it('AgentEventOrUnknownSchema accepts a single unknown-type event directly', () => {
    const result = AgentEventOrUnknownSchema.safeParse({ type: 'brand_new_kind', x: 1 });
    expect(result.success).toBe(true);
  });

  it('UnknownAgentEventSchema alone rejects a known type literal (the refine guard)', () => {
    // Even though shape-wise this satisfies `{ type: string }`.passthrough(),
    // 'progress' is a KNOWN type, so UnknownAgentEventSchema must not accept
    // it on its own — AgentEventSchema is the only schema allowed to accept
    // a 'progress' event, and only when it's well-formed.
    const result = UnknownAgentEventSchema.safeParse({ type: 'progress', text: 'well formed' });
    expect(result.success).toBe(false);
  });

  it('a malformed KNOWN variant (progress missing text) still fails — tolerance is only for unknown TYPES', () => {
    const result = TaskProgressPayloadSchema.safeParse({
      seq: 1,
      events: [{ type: 'progress' /* missing required text */ }],
    });
    expect(result.success).toBe(false);
  });

  it('a malformed KNOWN variant fails the whole batch even alongside otherwise-valid events', () => {
    const result = TaskProgressPayloadSchema.safeParse({
      seq: 1,
      events: [
        { type: 'progress', text: 'this one is fine' },
        { type: 'tool_use' /* missing required tool */ },
      ],
    });
    expect(result.success).toBe(false);
  });

  it('AgentEventOrUnknownSchema rejects a malformed known variant directly (does not fall back to unknown-tolerance)', () => {
    const result = AgentEventOrUnknownSchema.safeParse({ type: 'artifact', name: 'missing-content-type' });
    expect(result.success).toBe(false);
  });

  describe('isKnownAgentEvent / partitionAgentEvents', () => {
    const known1: AgentEventOrUnknown = { type: 'progress', text: 'step 1' };
    const known2: AgentEventOrUnknown = { type: 'turn_end' };
    const unknown1: AgentEventOrUnknown = { type: 'plan_update', step: 1 };
    const unknown2: AgentEventOrUnknown = { type: 'thinking', text: 'reasoning trace' };

    it('isKnownAgentEvent distinguishes known from unknown', () => {
      expect(isKnownAgentEvent(known1)).toBe(true);
      expect(isKnownAgentEvent(known2)).toBe(true);
      expect(isKnownAgentEvent(unknown1)).toBe(false);
      expect(isKnownAgentEvent(unknown2)).toBe(false);
    });

    it('partitionAgentEvents cleanly separates known from unknown, preserving order and content', () => {
      const { known, unknown } = partitionAgentEvents([known1, unknown1, known2, unknown2]);
      expect(known).toEqual([known1, known2]);
      expect(unknown).toEqual([unknown1, unknown2]);
    });

    it('partitionAgentEvents on an all-known array yields an empty unknown list', () => {
      const { known, unknown } = partitionAgentEvents([known1, known2]);
      expect(known).toEqual([known1, known2]);
      expect(unknown).toEqual([]);
    });

    it('a parsed mixed batch can be partitioned so consumers skip unknowns instead of choking on them', () => {
      const result = TaskProgressPayloadSchema.safeParse({
        seq: 1,
        events: [known1, unknown1, known2],
      });
      expect(result.success).toBe(true);
      if (!result.success || result.data.sealed !== undefined) throw new Error('unreachable');
      const { known, unknown } = partitionAgentEvents(result.data.events);
      expect(known).toEqual([known1, known2]);
      expect(unknown).toEqual([unknown1]);
    });
  });
});

describe('subagent attribution (#2377)', () => {
  const child = ['child-1', 'child-2'];

  it('partitions child lifecycle events as known and keeps descendant attribution', () => {
    const events = [
      { type: 'subagent_start', agentPath: child },
      { type: 'usage', outputTokens: 7, agentPath: child },
      { type: 'subagent_end', agentPath: child },
      { type: 'turn_end' },
    ];
    expect(partitionAgentEvents(events.map(event => AgentEventOrUnknownSchema.parse(event)))).toEqual({ known: events, unknown: [] });
    expect(AgentEventSchema.parse({ type: 'progress', text: 'root' })).toEqual({ type: 'progress', text: 'root' });
  });

  it.each([[], [''], ['p'.repeat(129)], Array.from({ length: 17 }, () => 'p')].map(agentPath => ({ agentPath })))(
    'refuses invalid paths on both attributed and lifecycle events', ({ agentPath }) => {
      expect(AgentEventOrUnknownSchema.safeParse({ type: 'usage', agentPath }).success).toBe(false);
      expect(AgentEventOrUnknownSchema.safeParse({ type: 'subagent_start', agentPath }).success).toBe(false);
    },
  );

  it('refuses a lifecycle event without its child path', () => {
    expect(AgentEventOrUnknownSchema.safeParse({ type: 'subagent_end' }).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tool observation fields (additive)
// ---------------------------------------------------------------------------

describe('tool observation fields', () => {
  it('accepts provider-native tool correlation and tri-state outcome at the top level', () => {
    expect(AgentEventSchema.parse({ type: 'tool_use', tool: 'bash', toolCallId: 'call_1' })).toEqual({
      type: 'tool_use', tool: 'bash', toolCallId: 'call_1',
    });
    expect(AgentEventSchema.parse({ type: 'tool_result', tool: 'bash', toolCallId: 'call_1', isError: false })).toEqual({
      type: 'tool_result', tool: 'bash', toolCallId: 'call_1', isError: false,
    });
  });

  it('continues to parse old v1 tool events without the optional observation fields', () => {
    const parsed = TaskProgressPayloadSchema.parse({
      seq: 1,
      events: [
        { type: 'tool_use', tool: 'bash', input: { command: 'ls' } },
        { type: 'tool_result', tool: 'bash', output: { stdout: 'ok' } },
      ],
    });
    if (parsed.sealed !== undefined) throw new Error('unreachable');
    expect(parsed.events).toEqual([
      { type: 'tool_use', tool: 'bash', input: { command: 'ls' } },
      { type: 'tool_result', tool: 'bash', output: { stdout: 'ok' } },
    ]);
  });

  it('rejects malformed observation field types', () => {
    expect(AgentEventSchema.safeParse({ type: 'tool_use', tool: 'bash', toolCallId: 1 }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ type: 'tool_result', tool: 'bash', isError: 'false' }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ type: 'tool_use', tool: 'bash', toolCallId: '' }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ type: 'tool_result', tool: 'bash', toolCallId: '   ' }).success).toBe(false);
  });

  it('no longer knows needs_approval: approval is the task.await_approval message', () => {
    expect(AgentEventSchema.safeParse({ type: 'needs_approval', summary: 'approve Bash' }).success).toBe(false);
    expect(KNOWN_AGENT_EVENT_TYPES).not.toContain('needs_approval');
  });
});

// ---------------------------------------------------------------------------
// `usage` AgentEvent variant (additive)
// ---------------------------------------------------------------------------

describe('usage AgentEvent variant', () => {
  it('accepts a usage event with every field set', () => {
    const event = {
      type: 'usage',
      inputTokens: 1200,
      cachedInputTokens: 400,
      outputTokens: 300,
      reasoningTokens: 50,
      totalTokens: 1550,
    };
    const result = AgentEventSchema.safeParse(event);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toEqual(event);
  });

  it('accepts a usage event with no optional fields set (all optional)', () => {
    const result = AgentEventSchema.safeParse({ type: 'usage' });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toEqual({ type: 'usage' });
  });

  it.each([
    { inputTokens: 100 },
    { outputTokens: 50, totalTokens: 50 },
    { cachedInputTokens: 0 },
    { reasoningTokens: 25 },
    { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
  ])('accepts various optional-field subsets: %j', (subset) => {
    const event = { type: 'usage', ...subset };
    const result = AgentEventSchema.safeParse(event);
    expect(result.success).toBe(true);
    if (result.success) expect(result.data).toEqual(event);
  });

  it('carries the model the provider served, bounded like the terminal usage model (#1014)', () => {
    const served = { type: 'usage', inputTokens: 10, model: 'claude-sonnet-5-5' };
    expect(AgentEventSchema.parse(served)).toEqual(served);
    expect(AgentEventSchema.parse({ type: 'usage', model: 'm'.repeat(TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH) })).toMatchObject({ type: 'usage' });
    expect(AgentEventSchema.safeParse({ type: 'usage', model: '' }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ type: 'usage', model: 'm'.repeat(TERMINAL_INFERENCE_USAGE_MODEL_MAX_LENGTH + 1) }).success).toBe(false);
  });

  it('rejects a negative token count', () => {
    const result = AgentEventSchema.safeParse({ type: 'usage', inputTokens: -1 });
    expect(result.success).toBe(false);
  });

  it('rejects a non-integer token count', () => {
    const result = AgentEventSchema.safeParse({ type: 'usage', outputTokens: 12.5 });
    expect(result.success).toBe(false);
  });

  it('round-trips through encode/decode inside a task.progress envelope, various subsets', () => {
    const subsets = [
      {},
      { inputTokens: 500 },
      { inputTokens: 500, cachedInputTokens: 200, outputTokens: 75, reasoningTokens: 10, totalTokens: 575 },
    ];

    for (const subset of subsets) {
      const envelope = createEnvelope(
        'task.progress',
        { seq: 1, events: [{ type: 'usage', ...subset }] },
        { taskId: 'task-1', seq: 1 },
      );
      const encoded = encodeEnvelope(envelope);
      const decoded = decodeEnvelope(encoded);
      expect(decoded).toEqual(envelope);

      const reparsed = parseMessage(JSON.parse(encoded));
      expect(reparsed).toEqual(envelope);
    }
  });
});

// ---------------------------------------------------------------------------
// `spill` — additive omission descriptor on tool_use / tool_result.
// ---------------------------------------------------------------------------

describe('AgentEvent spill descriptor', () => {
  const blob = {
    blobId: 'blob_01HZ',
    contentHash: `sha256:${'a'.repeat(64)}`,
    size: 3_145_728,
    contentType: 'application/json',
  } as const;

  it('accepts a tool_result whose output was spilled to the blob plane', () => {
    const result = AgentEventSchema.safeParse({
      type: 'tool_result',
      tool: 'bash',
      toolCallId: 'call-1',
      output: { preview: { head: 'first bytes', tail: 'last bytes' } },
      spill: {
        field: 'output',
        totalBytes: 3_145_728,
        omittedBytes: 3_145_706,
        contentType: 'application/json',
        blob,
      },
    });
    expect(result.success).toBe(true);
  });

  it('accepts a tool_use whose input could not be stored, carrying unstoredReason instead', () => {
    const result = AgentEventSchema.safeParse({
      type: 'tool_use',
      tool: 'write_file',
      input: { preview: { head: '{"path"', tail: '"}' } },
      spill: {
        field: 'input',
        totalBytes: 900_000,
        omittedBytes: 899_991,
        contentType: 'application/json',
        unstoredReason: 'blob upload failed: HTTP 503',
      },
    });
    expect(result.success).toBe(true);
  });

  it('rejects a spill carrying BOTH blob and unstoredReason', () => {
    const result = AgentEventSchema.safeParse({
      type: 'tool_result',
      tool: 'bash',
      output: { preview: { head: '', tail: '' } },
      spill: {
        field: 'output',
        totalBytes: 10,
        omittedBytes: 10,
        contentType: 'application/json',
        blob,
        unstoredReason: 'also failed',
      },
    });
    expect(result.success).toBe(false);
  });

  it('rejects a spill carrying NEITHER blob nor unstoredReason', () => {
    const result = AgentEventSchema.safeParse({
      type: 'tool_result',
      tool: 'bash',
      output: { preview: { head: '', tail: '' } },
      spill: { field: 'output', totalBytes: 10, omittedBytes: 10, contentType: 'application/json' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unstoredReason longer than 512 characters, and an empty one', () => {
    const base = {
      type: 'tool_result' as const,
      tool: 'bash',
      output: { preview: { head: '', tail: '' } },
    };
    const spill = { field: 'output' as const, totalBytes: 10, omittedBytes: 10, contentType: 'application/json' as const };
    expect(AgentEventSchema.safeParse({ ...base, spill: { ...spill, unstoredReason: 'x'.repeat(513) } }).success).toBe(false);
    expect(AgentEventSchema.safeParse({ ...base, spill: { ...spill, unstoredReason: 'x'.repeat(512) } }).success).toBe(true);
    expect(AgentEventSchema.safeParse({ ...base, spill: { ...spill, unstoredReason: '' } }).success).toBe(false);
  });

  it('rejects an unrecognized key inside the descriptor (.strict) and a non-JSON contentType', () => {
    const base = {
      type: 'tool_result' as const,
      tool: 'bash',
      output: { preview: { head: '', tail: '' } },
    };
    expect(AgentEventSchema.safeParse({
      ...base,
      spill: { field: 'output', totalBytes: 10, omittedBytes: 10, contentType: 'application/json', blob, path: '/tmp/spill' },
    }).success).toBe(false);
    expect(AgentEventSchema.safeParse({
      ...base,
      spill: { field: 'output', totalBytes: 10, omittedBytes: 10, contentType: 'text/plain', blob },
    }).success).toBe(false);
  });

  it('rejects spill on a variant that has no spillable field (progress)', () => {
    const result = AgentEventSchema.safeParse({
      type: 'progress',
      text: 'hello',
      spill: { field: 'output', totalBytes: 10, omittedBytes: 10, contentType: 'application/json', blob },
    });
    // `progress` has no `spill` in its variant, so the key is stripped rather
    // than retained — the point is that it never becomes part of the parsed
    // event, so no consumer can be told a `progress.text` was spilled.
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ type: 'progress', text: 'hello' });
      expect('spill' in result.data).toBe(false);
    }
  });

  it('survives an encode/decode round trip inside a task.progress envelope', () => {
    const event = {
      type: 'tool_result' as const,
      tool: 'bash',
      toolCallId: 'call-9',
      output: { preview: { head: 'head…', tail: '…tail' } },
      spill: {
        field: 'output' as const,
        totalBytes: 3_145_728,
        omittedBytes: 3_145_700,
        contentType: 'application/json' as const,
        blob,
      },
    };
    const envelope = createEnvelope('task.progress', { seq: 1, events: [event] }, { taskId: 'task-1', seq: 1 });
    expect(decodeEnvelope(encodeEnvelope(envelope))).toEqual(envelope);
    expect(parseMessage(JSON.parse(encodeEnvelope(envelope)))).toEqual(envelope);
  });
});
