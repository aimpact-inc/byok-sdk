import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createEnvelope, decodeEnvelope, encodeEnvelope, parseMessage } from '../codec';
import type { Envelope } from '../envelope';
import { MESSAGE_TYPES, type MessageType } from '../messages';
import { SEALED_SPLIT_TABLE, isSealedPayload } from '../sealed-split-table';
import { VERSION } from '../version';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function roundTrip(type: MessageType, envelope: Envelope) {
  expect(envelope.type).toBe(type);

  const encoded = encodeEnvelope(envelope);
  expect(encoded.endsWith('\n')).toBe(true);
  expect(encoded.indexOf('\n')).toBe(encoded.length - 1); // exactly one line

  const decoded = decodeEnvelope(encoded);
  expect(decoded).toEqual(envelope);

  // parseMessage operates on an already-parsed JS value (e.g. a WS JSON frame).
  const reparsed = parseMessage(JSON.parse(encoded));
  expect(reparsed).toEqual(envelope);

  // Isomorphic requirement: decodeEnvelope must also accept raw bytes.
  const decodedFromBytes = decodeEnvelope(new TextEncoder().encode(encoded));
  expect(decodedFromBytes).toEqual(envelope);
}

const testedTypes: MessageType[] = [];

describe('envelope round-trip: every message type encodes/decodes losslessly', () => {
  it('conn.hello', () => {
    const type = 'conn.hello' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, {
        protocolVersions: [1],
        capabilities: ['steer', 'blob-upload', 'agent-home-contract'],
        deviceId: 'device-1',
        productId: 'acme-agent',
        harnesses: [
          {
            id: 'claude',
            authPresent: true,
            capabilities: {
              steer: true,
              resume: true,
              approvalInteractive: false,
              selectionModes: ['subscription'], effort: true,
            },
          },
          { id: 'pi', capabilities: { selectionModes: ['byok-profile'], effort: false } },
        ],
        cursor: 41,
      }),
    );
  });

  it('task.offer (resume, blobRef instruction)', () => {
    const type = 'task.offer' as const;
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
          session: { mode: 'resume', sessionRef: 'session-blob-1' },
          target: { lane: 'auto' },
          instruction: {
            blobRef: {
              blobId: 'blob-1',
              contentHash: `sha256:${'deadbeef'.repeat(8)}`, // finding F9: must be 64 lowercase hex chars
              size: 4096,
              contentType: 'text/markdown',
            },
          },
        },
        { taskId: 'task-2', seq: 2 },
      ),
    );
  });

  it('task.offer (resume)', () => {
    const type = 'task.offer' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          instruction: 'continue durable Agent work',
          target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
          agentRef: { agentId: 'agent-1', profileRevision: 'profile-r7' },
          session: { mode: 'resume', sessionRef: 'session-agent-1' },
        },
        { taskId: 'task-agent-1', seq: 4 },
      ),
    );
  });

  it('task.offer (resume with egress)', () => {
    const type = 'task.offer' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          instruction: 'continue typed egress Agent work',
          target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'subscription', modelId: 'opus' } },
          agentRef: { agentId: 'agent-egress', profileRevision: 'profile-egress-r1' },
          session: { mode: 'resume', sessionRef: 'session-egress-1' },
          egressPolicy: {
            policyRevision: 'egress-policy-r1',
            activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
            reliable: {
              maxPendingEventsPerAgent: 10,
              maxPendingBytesPerAgent: 4096,
              maxPendingBytesPerTenant: 8192,
            },
            transfers: {
              workspace: { maxBytes: 1024, allowedMimeTypes: ['text/plain'] },
              transcript: 'disabled',
              artifact: 'disabled',
            },
          },
        },
        { taskId: 'task-agent-egress-1', seq: 5 },
      ),
    );
  });

  it('task.offer (fresh with egress)', () => {
    const type = 'task.offer' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          instruction: 'start typed egress Agent work',
          target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'byok', providerId: 'openai', modelId: 'gpt-5.2' } },
          agentRef: { agentId: 'agent-egress', profileRevision: 'profile-egress-r1' },
          session: { mode: 'fresh' },
          egressPolicy: {
            policyRevision: 'egress-policy-r1',
            activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 },
            reliable: {
              maxPendingEventsPerAgent: 10,
              maxPendingBytesPerAgent: 4096,
              maxPendingBytesPerTenant: 8192,
            },
            transfers: {
              workspace: { maxBytes: 1024, allowedMimeTypes: ['text/plain'] },
              transcript: 'disabled',
              artifact: 'disabled',
            },
          },
        },
        { taskId: 'task-agent-egress-fresh-1', seq: 6 },
      ),
    );
  });

  it('task.offer (prepared)', () => {
    const type = 'task.offer' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          agentMemory: 'none',
          egressPolicy: { policyRevision: 'default-v1', activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 262144 }, reliable: { maxPendingEventsPerAgent: 256, maxPendingBytesPerAgent: 4194304, maxPendingBytesPerTenant: 16777216 }, transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' } },
          target: { lane: 'harness', harnessId: 'grok', selection: { mode: 'device-default' } },
          agentRef: { agentId: 'agent-prepared', profileRevision: 'profile-prepared-r1' },
          session: { mode: 'fresh' },
          requiredToolsets: ['team'],
          preparation: {
            reference: 'prep-record-1',
            requestDigest: 'request-digest-1',
            artifactDigest: 'envelope-digest-1',
          },
        },
        { taskId: 'task-agent-prepared-1', seq: 7 },
      ),
    );
  });

  it('agent.egress.reliable', () => {
    const type = 'agent.egress.reliable' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, {
        agentRef: { agentId: 'agent-egress', profileRevision: 'profile-egress-r1' },
        sessionRef: 'session-egress-1',
        policyRevision: 'egress-policy-r1',
        eventId: '10000000-0000-4000-8000-000000000060',
        cursor: 1,
        payload: { state: 'ready' },
        contentHash: `sha256:${'a'.repeat(64)}`,
        byteCount: 17,
      }),
    );
  });

  it('agent.egress.ack', () => {
    const type = 'agent.egress.ack' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          agentRef: { agentId: 'agent-egress', profileRevision: 'profile-egress-r1' },
          sessionRef: 'session-egress-1',
          policyRevision: 'egress-policy-r1',
          eventId: '10000000-0000-4000-8000-000000000060',
          cursor: 1,
          receiptId: '10000000-0000-4000-8000-000000000061',
        },
        { seq: 6 },
      ),
    );
  });

  it('agent.content.read', () => {
    const type = 'agent.content.read' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          requestId: '10000000-0000-4000-8000-000000000062',
          surface: 'workspace',
          actor: { kind: 'user', id: 'actor-1' },
          agentRef: { agentId: 'agent-egress', profileRevision: 'profile-egress-r1' },
          sessionRef: 'session-egress-1',
          runtime: 'codex',
          cwd: '/workspace',
          policyRevision: 'egress-policy-r1',
          target: 'README.md',
          mimeType: 'text/plain',
          decodeAs: 'utf8',
          policy: { maxBytes: 1024, allowedMimeTypes: ['text/plain'] },
        },
        { seq: 7 },
      ),
    );
  });

  it('agent.content.receipt', () => {
    const type = 'agent.content.receipt' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, {
        requestId: '10000000-0000-4000-8000-000000000062',
        eventId: '10000000-0000-4000-8000-000000000062',
        cursor: 2,
        surface: 'workspace',
        actor: { kind: 'user', id: 'actor-1' },
        agentRef: { agentId: 'agent-egress', profileRevision: 'profile-egress-r1' },
        sessionRef: 'session-egress-1',
        runtime: 'codex',
        cwd: '/workspace',
        policyRevision: 'egress-policy-r1',
        target: 'README.md',
        mimeType: 'text/plain',
        decodeAs: 'utf8',
        decision: 'allowed',
        byteCount: 17,
        contentHash: `sha256:${'a'.repeat(64)}`,
        blobRef: {
          blobId: 'blob-egress-1',
          contentHash: `sha256:${'a'.repeat(64)}`,
          size: 17,
          contentType: 'text/plain',
        },
      }),
    );
  });

  it('agent.home.projection', () => {
    const type = 'agent.home.projection' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          requestId: '10000000-0000-4000-8000-000000000062',
          agentRef: { agentId: 'agent-home-projection', profileRevision: '9007199254740992' },
          projectionHash: `sha256:${'a'.repeat(64)}`,
          projection: { schemaVersion: 'opaque.product.projection.v1', name: 'Research Agent' },
        },
        { seq: 8 },
      ),
    );
  });

  it('agent.input.preparation', () => {
    const type = 'agent.input.preparation' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          agentMemory: 'none',
          requestId: '10000000-0000-4000-8000-000000000063',
          agentRef: { agentId: 'agent-input-preparation', profileRevision: '7' },
          profileId: 'profile-1',
          policyRevision: 'limits-r1',
          source: { revision: 'source-r42', digest: `sha256:${'c'.repeat(64)}` },
          selection: {
            model: {
              id: 'golden-model',
              name: 'Golden Model',
              api: 'openai-completions',
              provider: 'golden-provider',
              baseUrl: 'https://provider.example/v1',
              reasoning: true,
              input: ['text'],
              cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              contextWindow: 200000,
              maxTokens: 8192,
            },
            options: { cacheRetention: 'short', maxTokens: 4096 },
          },
          deadlineAt: '2026-01-01T00:01:00.000Z',
          context: { inline: '{"prompt":{},"messages":[]}' },
          requiredToolsets: ['team'],
        },
        { seq: 9 },
      ),
    );
  });

  it('provider.provisioning.available', () => {
    const type = 'provider.provisioning.available' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, { requestId: '10000000-0000-4000-8000-000000000064' }, { seq: 10 }),
    );
  });

  it('agent.memory.intent.available', () => {
    const type = 'agent.memory.intent.available' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        { intentId: '10000000-0000-4000-8000-000000000065', agentRef: { agentId: 'agent-1', profileRevision: '7' } },
        { seq: 11 },
      ),
    );
  });

  it('e2ee.key_package.available', () => {
    const type = 'e2ee.key_package.available' as const;
    testedTypes.push(type);
    roundTrip(type, createEnvelope(type, { scopeId: 'scope-1', epoch: 1 }, { seq: 12 }));
  });

  it('task.approve', () => {
    const type = 'task.approve' as const;
    testedTypes.push(type);
    roundTrip(type, createEnvelope(type, { approvalId: 'approval-1' }, { taskId: 'task-1', seq: 1 }));
  });

  it('task.reject', () => {
    const type = 'task.reject' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, { reason: 'budget exceeded', approvalId: 'approval-1' }, { taskId: 'task-1', seq: 1 }),
    );
  });

  it('task.cancel', () => {
    const type = 'task.cancel' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, { reason: 'user cancelled' }, { taskId: 'task-1', seq: 1 }),
    );
  });

  it('task.steer', () => {
    const type = 'task.steer' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, { text: 'also update the README' }, { taskId: 'task-1', seq: 1 }),
    );
  });

  it('task.claim', () => {
    const type = 'task.claim' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, { deviceId: 'device-1', executor: { id: 'grok' } }, { taskId: 'task-1' }),
    );
  });

  it('task.started', () => {
    const type = 'task.started' as const;
    testedTypes.push(type);
    roundTrip(type, createEnvelope(type, {}, { taskId: 'task-1' }));
  });

  it('task.decline', () => {
    const type = 'task.decline' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        { reason: 'no compatible runtime available', retryable: true },
        { taskId: 'task-1' },
      ),
    );
  });

  it('task.progress', () => {
    const type = 'task.progress' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          seq: 1,
          events: [
            { type: 'progress', text: 'reading files' },
            { type: 'tool_use', tool: 'bash', input: { cmd: 'ls -la' } },
            { type: 'tool_result', tool: 'bash', output: { exitCode: 0 } },
            { type: 'turn_end' },
            { type: 'error', message: 'transient network error' },
            // Additive `usage` variant (partial subset — runtimes report
            // different subsets of these fields).
            { type: 'usage', inputTokens: 120, outputTokens: 45, totalTokens: 165 },
            // Pre-freeze tolerance: an unrecognized event type from a newer
            // peer must still round-trip losslessly as an opaque event,
            // not throw.
            { type: 'future_event_v2', someField: 'from a newer minor version' },
          ],
        },
        { taskId: 'task-1', seq: 1 },
      ),
    );
  });

  it('task.artifact (inline)', () => {
    const type = 'task.artifact' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        { name: 'output.txt', contentType: 'text/plain', inline: 'hello world' },
        { taskId: 'task-1' },
      ),
    );
  });

  it('task.artifact (blobRef)', () => {
    const type = 'task.artifact' as const;
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          name: 'build.zip',
          contentType: 'application/zip',
          blobRef: {
            blobId: 'blob-2',
            contentHash: `sha256:${'cafebabe'.repeat(8)}`, // finding F9: must be 64 lowercase hex chars
            size: 10_485_760,
            contentType: 'application/zip',
            url: 'https://blobs.example.com/blob-2',
          },
        },
        { taskId: 'task-1' },
      ),
    );
  });

  it('task.await_approval', () => {
    const type = 'task.await_approval' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, { summary: 'about to run rm -rf build/', approvalId: 'approval-1' }, { taskId: 'task-1' }),
    );
  });

  it('task.complete', () => {
    const type = 'task.complete' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        {
          executor: { id: 'codex' },
          summary: 'refactor complete, all tests passing',
          sessionRef: 'sess-1',
          artifactRefs: [
            {
              blobId: 'blob-3',
              contentHash: `sha256:${'0123'.repeat(16)}`, // finding F9: must be 64 lowercase hex chars
              size: 2048,
              contentType: 'text/plain',
            },
          ],
        },
        { taskId: 'task-1', sessionRef: 'sess-1' },
      ),
    );
  });

  it('task.fail', () => {
    const type = 'task.fail' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, { reason: 'runtime crashed', retryable: true }, { taskId: 'task-1' }),
    );
  });

  it('task.cancelled', () => {
    const type = 'task.cancelled' as const;
    testedTypes.push(type);
    roundTrip(type, createEnvelope(type, { reason: 'user cancelled' }, { taskId: 'task-1' }));
  });

  it('task.steer_refused', () => {
    const type = 'task.steer_refused' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(type, { steerMessageId: '11111111-1111-4111-8111-111111111111', reason: 'input_too_large' }, { taskId: 'task-1' }),
    );
  });

  it('task.approval_resolved', () => {
    const type = 'task.approval_resolved' as const;
    testedTypes.push(type);
    roundTrip(
      type,
      createEnvelope(
        type,
        { approvalId: 'appr-1', decision: 'approve', resolvedBy: 'local', at: '2026-01-01T00:00:00.000Z' },
        { taskId: 'task-1' },
      ),
    );
  });

  it('agent.message.draft', () => {
    const type = 'agent.message.draft' as const;
    testedTypes.push(type);
    roundTrip(type, createEnvelope(type, { agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' }, revision: 1, offset: 0, text: '草稿', overflow: true }, { taskId: 'task-1' }));
  });

  it('agent.message.publish', () => {
    const type = 'agent.message.publish' as const;
    testedTypes.push(type);
    roundTrip(type, createEnvelope(type, {
      agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
      sessionRef: 'session-1', contract: 'example.message.v1',
      messageId: '10000000-0000-4000-8000-000000000001', cursor: 1,
      contentType: 'text/markdown', body: 'hello',
      contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', byteCount: 5,
    }, { taskId: 'task-1' }));
  });

  it('agent.message.disposition', () => {
    const type = 'agent.message.disposition' as const;
    testedTypes.push(type);
    roundTrip(type, createEnvelope(type, {
      agentRef: { agentId: 'agent-1', profileRevision: 'rev-1' },
      sessionRef: 'session-1', contract: 'example.message.v1',
      messageId: '10000000-0000-4000-8000-000000000001', cursor: 1,
      contentHash: 'sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
      outcome: 'accepted', receiptId: '10000000-0000-4000-8000-000000000002',
    }, { taskId: 'task-1', seq: 1 }));
  });

  // #654: each sealable type round-trips its first sealed-branch golden line,
  // which carries real ciphertext under a fixed test scope key.
  const goldenLines = readFileSync(new URL('./golden/v9.envelopes.ndjson', import.meta.url), 'utf8')
    .trimEnd().split('\n').map((raw) => JSON.parse(raw) as Envelope);
  it.each(Object.keys(SEALED_SPLIT_TABLE) as Array<keyof typeof SEALED_SPLIT_TABLE>)('sealed branch of %s', (type) => {
    testedTypes.push(type);
    const line = goldenLines.find((envelope) => envelope.type === type && isSealedPayload(type, envelope.payload)
      && (envelope.payload as { sealed?: { v: number } }).sealed?.v !== 1);
    expect(line).toBeDefined();
    roundTrip(type, line!);
  });

  it('sealed task.decline with an offer selection code', () => {
    const line = goldenLines.find((envelope) => envelope.type === 'task.decline' && isSealedPayload('task.decline', envelope.payload)
      && (envelope.payload as { code?: string }).code === 'agent_memory_selection_invalid'
      && (envelope.payload as { sealed?: { v: number } }).sealed?.v !== 1);
    expect(line).toBeDefined();
    roundTrip('task.decline', createEnvelope('task.decline', line!.payload as never, { id: line!.id, ts: line!.ts, taskId: line!.task_id! }));
  });

  it('covers every declared message type', () => {
    expect([...new Set(testedTypes)].sort()).toEqual([...MESSAGE_TYPES].sort());
  });
});

describe('createEnvelope defaults', () => {
  it('fills v, id, ts when not supplied', () => {
    const envelope = createEnvelope('task.steer', { text: 'hi' }, { taskId: 'task-1', seq: 1 });
    expect(envelope.v).toBe(VERSION);
    expect(envelope.id).toMatch(UUID_RE);
    expect(() => new Date(envelope.ts).toISOString()).not.toThrow();
    expect(Number.isNaN(new Date(envelope.ts).getTime())).toBe(false);
  });

  it('honors explicit overrides', () => {
    const envelope = createEnvelope(
      'task.steer',
      { text: 'hi' },
      { v: VERSION, id: '11111111-1111-4111-8111-111111111111', ts: '2026-07-16T00:00:00.000Z', taskId: 'task-1', seq: 7 },
    );
    expect(envelope.id).toBe('11111111-1111-4111-8111-111111111111');
    expect(envelope.ts).toBe('2026-07-16T00:00:00.000Z');
    expect(envelope.seq).toBe(7);
    expect(envelope.task_id).toBe('task-1');
  });

  it('omits task_id/session_ref/seq entirely when not provided (no undefined leakage)', () => {
    const envelope = createEnvelope('conn.hello', {
      protocolVersions: [1],
      harnesses: [],
      capabilities: [],
      deviceId: 'device-1',
      productId: 'acme-agent',
    });
    expect('task_id' in envelope).toBe(false);
    expect('session_ref' in envelope).toBe(false);
    expect('seq' in envelope).toBe(false);
  });
});
