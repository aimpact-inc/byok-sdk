import { describe, expect, it } from 'vitest';
import { createEnvelope } from '../codec';
import { EnvelopeSchema, isServerToDaemonType } from '../envelope';
import { EnvelopeValidationError } from '../errors';
import { MESSAGE_TYPES, type MessageType, SERVER_TO_DAEMON_TYPES } from '../messages';

/**
 * M1 gap #1: envelope `task_id` is required for every `task.*` type (they
 * all route by task id) and stays optional for `conn.*`.
 *
 * M1 Part B: envelope `seq` (the per-device redelivery cursor) is required
 * for every type the server sends to the daemon, and stays optional for
 * daemon -> server types.
 *
 * Both rules are exercised here for *every* declared message type, so a
 * regression in either rule for any single type fails a test.
 */

const OFFER_PAYLOAD = {
  instruction: 'x',
  agentRef: { agentId: 'a', profileRevision: 'r' },
  session: { mode: 'resume', sessionRef: 's' },
  target: { lane: 'auto' },
} as const;

const OFFER_EGRESS_POLICY = {
  policyRevision: 'policy-r1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
  reliable: { maxPendingEventsPerAgent: 1, maxPendingBytesPerAgent: 1, maxPendingBytesPerTenant: 1 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
} as const;

/** The task.offer payload variants the four Agent offer types became: resume, fresh with egress, prepared. */
const OFFER_VARIANTS = {
  resume: {
    instruction: 'run with an explicit egress policy',
    agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
    session: { mode: 'resume', sessionRef: 'session-1' },
    target: { lane: 'auto' },
    egressPolicy: OFFER_EGRESS_POLICY,
  },
  fresh: {
    instruction: 'start with an explicit egress policy',
    agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
    session: { mode: 'fresh' },
    target: { lane: 'auto' },
    egressPolicy: OFFER_EGRESS_POLICY,
  },
  prepared: {
    agentMemory: 'none',
    egressPolicy: OFFER_EGRESS_POLICY,
    agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
    session: { mode: 'fresh' },
    target: { lane: 'auto' },
    preparation: { reference: 'prep-record-1', requestDigest: 'request-digest-1' },
  },
} as const;

const TASK_ROUTED_TYPES = MESSAGE_TYPES.filter((t) => t.startsWith('task.'));
const CONN_TYPES = MESSAGE_TYPES.filter((t) => t.startsWith('conn.'));
const DAEMON_TO_SERVER_TYPES = MESSAGE_TYPES.filter((t) => !isServerToDaemonType(t));

/** Minimal valid payload for each message type — just enough to satisfy its own payload schema. */
function minimalPayload(type: MessageType): unknown {
  switch (type) {
    case 'conn.hello':
      return { protocolVersions: [1], harnesses: [], capabilities: [], deviceId: 'device-1', productId: 'acme-agent' };
    case 'task.offer':
      return {
        instruction: 'run for agent',
        agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
        session: { mode: 'resume', sessionRef: 'session-1' },
        target: { lane: 'auto' },
      };
    case 'agent.egress.reliable':
      return {
        agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
        sessionRef: 'session-1',
        policyRevision: 'policy-r1',
        eventId: '00000000-0000-4000-8000-000000000021',
        cursor: 1,
        payload: { state: 'running' },
        contentHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        byteCount: 19,
      };
    case 'agent.egress.ack':
      return {
        agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
        sessionRef: 'session-1',
        policyRevision: 'policy-r1',
        eventId: '00000000-0000-4000-8000-000000000021',
        cursor: 1,
        receiptId: '00000000-0000-4000-8000-000000000022',
      };
    case 'agent.message.draft':
      return { agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' }, revision: 1, offset: 0, text: 'hello' };
    case 'agent.message.publish':
      return {
        agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
        sessionRef: 'session-1',
        contract: 'chat.v1',
        messageId: '00000000-0000-4000-8000-000000000025',
        cursor: 1,
        contentType: 'text/plain',
        body: 'hello',
        contentHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        byteCount: 5,
      };
    case 'agent.message.disposition':
      return {
        agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
        sessionRef: 'session-1',
        contract: 'chat.v1',
        messageId: '00000000-0000-4000-8000-000000000025',
        cursor: 1,
        contentHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        outcome: 'accepted',
        receiptId: '00000000-0000-4000-8000-000000000026',
      };
    case 'agent.content.read':
      return {
        requestId: '00000000-0000-4000-8000-000000000023',
        surface: 'workspace',
        actor: { kind: 'user', id: 'actor-1' },
        agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
        sessionRef: 'session-1',
        runtime: 'pi',
        cwd: '/agents/agent-1',
        policyRevision: 'policy-r1',
        target: 'notes/today.md',
        mimeType: 'text/plain',
        decodeAs: 'utf8',
        policy: { maxBytes: 64, allowedMimeTypes: ['text/plain'] },
      };
    case 'agent.content.receipt':
      return {
        requestId: '00000000-0000-4000-8000-000000000023',
        eventId: '00000000-0000-4000-8000-000000000023',
        cursor: 2,
        surface: 'workspace',
        actor: { kind: 'user', id: 'actor-1' },
        agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
        sessionRef: 'session-1',
        runtime: 'pi',
        cwd: '/agents/agent-1',
        policyRevision: 'policy-r1',
        target: 'notes/today.md',
        mimeType: 'text/plain',
        decodeAs: 'utf8',
        decision: 'denied',
        byteCount: 0,
        reason: 'policy-disabled',
      };
    case 'agent.home.projection':
      return {
        requestId: '00000000-0000-4000-8000-000000000024',
        agentRef: { agentId: 'agent-1', profileRevision: '1' },
        projectionHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        projection: { schemaVersion: 'opaque.v1' },
      };
    case 'agent.input.preparation':
      return {
        agentMemory: 'none',
        requestId: '00000000-0000-4000-8000-000000000025',
        agentRef: { agentId: 'agent-1', profileRevision: '1' },
        profileId: 'profile-1',
        policyRevision: 'limits-r1',
        source: { revision: 'src-r1', digest: 'sha256:src' },
        selection: {
          model: {
            id: 'model-1',
            name: 'Model One',
            api: 'openai-completions',
            provider: 'provider-1',
            baseUrl: 'https://provider.example/v1',
            reasoning: false,
            input: ['text'],
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 4096,
          },
          options: { cacheRetention: 'none', maxTokens: 1024 },
        },
        deadlineAt: '2026-01-01T00:00:30.000Z',
        context: { inline: '{"prompt":{},"messages":[]}' },
        requiredToolsets: ['team'],
      };
    case 'provider.provisioning.available':
      return { requestId: '00000000-0000-4000-8000-000000000026' };
    case 'agent.memory.intent.available':
      return { intentId: '00000000-0000-4000-8000-000000000027', agentRef: { agentId: 'agent-1', profileRevision: '7' } };
    case 'e2ee.key_package.available':
      return { scopeId: 'scope-1', epoch: 1 };
    case 'task.approve':
      return { approvalId: 'approval-1' };
    case 'task.reject':
      return { approvalId: 'approval-1' };
    case 'task.cancel':
      return {};
    case 'task.steer':
      return { text: 'hi' };
    case 'task.claim':
      return { deviceId: 'device-1', executor: { id: 'pi' } };
    case 'task.started':
      return {};
    case 'task.decline':
      return { reason: 'no compatible runtime' };
    case 'task.progress':
      return { seq: 1, events: [] };
    case 'task.artifact':
      return { name: 'a.txt', contentType: 'text/plain' };
    case 'task.await_approval':
      return { summary: 'about to do a thing', approvalId: 'approval-1' };
    case 'task.complete':
      return { executor: { id: 'pi' }, summary: 'done', sessionRef: 'sess-1' };
    case 'task.fail':
      return { reason: 'boom' };
    case 'task.cancelled':
      return {};
    case 'task.approval_resolved':
      return { approvalId: 'appr-1', decision: 'approve', resolvedBy: 'local', at: new Date().toISOString() };
    case 'task.steer_refused':
      return { steerMessageId: '00000000-0000-4000-8000-000000000028', reason: 'task_not_active' };
    default: {
      const exhaustive: never = type;
      throw new Error(`no minimal payload fixture for message type: ${exhaustive}`);
    }
  }
}

/** Build `createEnvelope` opts that satisfy every OTHER requirement for `type`, so a test can isolate one field at a time. */
function baseOpts(type: MessageType): { taskId?: string; seq?: number } {
  const opts: { taskId?: string; seq?: number } = {};
  if (type.startsWith('task.') || type.startsWith('agent.message.')) opts.taskId = 'task-1';
  if (isServerToDaemonType(type)) opts.seq = 1;
  return opts;
}

describe('envelope.task_id requiredness (M1 gap #1)', () => {
  it.each(TASK_ROUTED_TYPES)('requires envelope.task_id for %s', (type) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const envelope = createEnvelope(type, minimalPayload(type) as any, baseOpts(type));
    expect(EnvelopeSchema.safeParse(envelope).success).toBe(true);

    const { task_id: _taskId, ...withoutTaskId } = envelope as Record<string, unknown>;
    expect(EnvelopeSchema.safeParse(withoutTaskId).success).toBe(false);
  });

  it.each(CONN_TYPES)('leaves envelope.task_id optional for %s', (type) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const envelope = createEnvelope(type, minimalPayload(type) as any, baseOpts(type));
    expect('task_id' in envelope).toBe(false);
    expect(EnvelopeSchema.safeParse(envelope).success).toBe(true);
  });
});

describe('envelope.seq requiredness (M1 Part B redelivery cursor)', () => {
  it.each(SERVER_TO_DAEMON_TYPES as readonly MessageType[])(
    'requires envelope.seq for server->daemon type %s',
    (type) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const envelope = createEnvelope(type, minimalPayload(type) as any, baseOpts(type));
      expect(EnvelopeSchema.safeParse(envelope).success).toBe(true);

      const { seq: _seq, ...withoutSeq } = envelope as Record<string, unknown>;
      expect(EnvelopeSchema.safeParse(withoutSeq).success).toBe(false);
    },
  );

  it.each(DAEMON_TO_SERVER_TYPES)('leaves envelope.seq optional for daemon->server type %s', (type) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const envelope = createEnvelope(type, minimalPayload(type) as any, baseOpts(type));
    expect('seq' in envelope).toBe(false);
    expect(EnvelopeSchema.safeParse(envelope).success).toBe(true);
  });
});

describe('task.offer variants keep both envelope requirements', () => {
  it.each(Object.keys(OFFER_VARIANTS) as (keyof typeof OFFER_VARIANTS)[])('requires envelope.task_id and envelope.seq for the %s variant', (variant) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const envelope = createEnvelope('task.offer', OFFER_VARIANTS[variant] as any, { taskId: 'task-1', seq: 1 });
    expect(EnvelopeSchema.safeParse(envelope).success).toBe(true);

    const { task_id: _taskId, ...withoutTaskId } = envelope as Record<string, unknown>;
    expect(EnvelopeSchema.safeParse(withoutTaskId).success).toBe(false);
    const { seq: _seq, ...withoutSeq } = envelope as Record<string, unknown>;
    expect(EnvelopeSchema.safeParse(withoutSeq).success).toBe(false);
  });
});

describe('SERVER_TO_DAEMON_TYPES / isServerToDaemonType agree, and partition MESSAGE_TYPES', () => {
  it('every message type is either server->daemon or daemon->server, never both', () => {
    for (const type of MESSAGE_TYPES) {
      const serverToDaemon = (SERVER_TO_DAEMON_TYPES as readonly MessageType[]).includes(type);
      expect(isServerToDaemonType(type)).toBe(serverToDaemon);
    }
    expect(SERVER_TO_DAEMON_TYPES.length + DAEMON_TO_SERVER_TYPES.length).toBe(MESSAGE_TYPES.length);
  });
});

/**
 * Finding F1 (createEnvelope type-unsound): before this fix, `taskId`/`seq`
 * were uniformly optional on `createEnvelope`'s `opts` regardless of `type`
 * — a call site missing a required field (e.g. `createEnvelope('task.offer',
 * payload)` with no `taskId`/`seq` at all) type-checked cleanly and only
 * surfaced as a runtime `EnvelopeValidationError` wherever the malformed
 * envelope happened to get decoded, often on the *other* side of the wire.
 * Two independent nets now exist and are tested separately below: the type
 * system rejects an under-specified call at the call site itself (compile
 * time), and `createEnvelope` validates its own output against
 * `EnvelopeSchema` before returning (runtime) — a caller that bypasses the
 * type system (e.g. `as any`) still can't get a malformed envelope out.
 */
describe('createEnvelope: taskId/seq requiredness (finding F1)', () => {
  /**
   * Type-only assertions — this function is defined (so `tsc --noEmit`
   * checks its body) but deliberately never called (see the `it` below):
   * nothing in here should ever execute, only compile-check. Each
   * `@ts-expect-error` line asserts a genuine type error is produced right
   * there; if the call actually type-checked, the directive itself becomes
   * an "Unused '@ts-expect-error' directive" compile error, failing
   * `bun run typecheck` — i.e. this whole block IS the test, enforced by
   * the project's typecheck script rather than by anything vitest runs.
   */
  function typeOnlyRejectedShapes(): void {
    // @ts-expect-error task.offer requires both taskId and seq — opts omitted entirely
    createEnvelope('task.offer', OFFER_PAYLOAD);
    // @ts-expect-error task.offer requires taskId
    createEnvelope('task.offer', OFFER_PAYLOAD, { seq: 1 });
    // @ts-expect-error task.offer requires seq (server->daemon type)
    createEnvelope('task.offer', OFFER_PAYLOAD, { taskId: 'task-1' });
    // @ts-expect-error task.claim requires taskId — every task.* type routes by it, daemon->server or not
    createEnvelope('task.claim', { deviceId: 'device-1' });
    // @ts-expect-error task.approve requires seq (server->daemon type), even though taskId alone would be enough for most task.* types
    createEnvelope('task.approve', { approvalId: 'approval-1' }, { taskId: 'task-1' });
    // @ts-expect-error provider.provisioning.available requires seq (server->daemon type)
    createEnvelope('provider.provisioning.available', { requestId: '00000000-0000-4000-8000-000000000026' });
    // @ts-expect-error provider.provisioning.available's seq shape doesn't accept a plain seq-less object either
    createEnvelope('provider.provisioning.available', { requestId: '00000000-0000-4000-8000-000000000026' }, {});
  }

  it('rejects under-specified call sites at compile time (see the @ts-expect-error assertions above this test)', () => {
    // Never invoked (see the function's own doc comment) — referencing it
    // here is just to keep it from looking unused to a linter/reader.
    expect(typeof typeOnlyRejectedShapes).toBe('function');
  });

  it('still refuses to hand back a malformed envelope at runtime if a caller bypasses the type system (e.g. `as any`)', () => {
    expect(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      createEnvelope('task.offer', OFFER_PAYLOAD, {} as any),
    ).toThrow(EnvelopeValidationError);

    expect(() =>
      createEnvelope(
        'provider.provisioning.available',
        { requestId: '00000000-0000-4000-8000-000000000026' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        {} as any,
      ),
    ).toThrow(EnvelopeValidationError);
  });

  it('compiles and constructs cleanly for every message type using exactly the fields its own direction requires', () => {
    expect(() => {
      createEnvelope('conn.hello', { protocolVersions: [1], harnesses: [], capabilities: [], deviceId: 'd', productId: 'p' }); // no opts at all
      createEnvelope('provider.provisioning.available', { requestId: '00000000-0000-4000-8000-000000000026' }, { seq: 1 });
      createEnvelope('task.offer', OFFER_PAYLOAD, { taskId: 't', seq: 1 });
      createEnvelope('task.claim', { deviceId: 'd', executor: { id: 'pi' } }, { taskId: 't' }); // seq optional, may be omitted
      createEnvelope('task.claim', { deviceId: 'd', executor: { id: 'pi' } }, { taskId: 't', seq: 1 }); // seq optional, may also be supplied
    }).not.toThrow();
  });
});
