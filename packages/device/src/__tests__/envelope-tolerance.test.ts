import { testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { describe, expect, it } from 'vitest';
import { type Envelope, createEnvelope, decodeEnvelope, encodeEnvelope } from '@byok-sdk/wire';
import { partitionAgentEvents } from '@byok-sdk/wire/internal';
import { isKnownAgentEvent } from '../../../wire/src/agent-event.js';
import { ApprovalRegistry } from '../daemon/approvals';
import type { BlobResolver } from '../daemon/blob-client';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';

const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => {
    throw new Error('not used in this test');
  },
  uploadArtifact: async () => {
    throw new Error('not used in this test');
  },
};

/**
 * Client-side counterpart to the pre-freeze `AgentEventOrUnknownSchema`
 * tolerance added in `packages/protocol/src/agent-event.ts` (commit
 * 498616c). Investigation finding (Wave A2-client): the client is almost
 * entirely a PRODUCER of `task.progress`/AgentEvents, never a consumer —
 * `task.progress` is a `DAEMON_TO_SERVER_TYPES`-only message (see
 * `messages.ts`), and `TaskRunner.handleEnvelope`'s switch has no
 * `case 'task.progress'` at all, falling to `default: return;` (a complete
 * no-op) for it. So there is genuinely no client code path that inspects or
 * interprets AgentEvent contents from an INBOUND envelope.
 *
 * What this file proves instead, end to end, is that the client's inbound
 * pipeline never THROWS on such an envelope, even though it does nothing
 * with it — both layers a real inbound frame would pass through:
 *
 * 1. Decode: `decodeEnvelope` (re-exported from `@byok-sdk/protocol`, the same
 *    function `long-poll-transport.ts` uses) —
 *    already unknown-tolerant for free, purely by virtue of the client
 *    depending on the frozen protocol package rather than a hand-rolled
 *    duplicate schema.
 * 2. Dispatch: `TaskRunner.handleEnvelope` — proven to resolve cleanly
 *    (no-op) for a `task.progress` envelope regardless of whether it
 *    decoded with known or unknown events inside it.
 *
 * The transport is not separately exercised here; these two direct checks
 * cover its decode and dispatch inputs without reimplementing the poll loop.
 */
describe('unknown AgentEvent tolerance on the client inbound path (pre-freeze protocol addition)', () => {
  it('decodeEnvelope parses a task.progress envelope containing a mix of known and unknown-type events without throwing', () => {
    const unknownEvent = { type: 'future_event_type_v2', someField: 'x', nested: { a: 1 } };
    const envelope = createEnvelope(
      'task.progress',
      {
        seq: 1,
        events: [{ type: 'progress', text: 'hi' }, unknownEvent, { type: 'turn_end' }],
      },
      { taskId: 'task-1' },
    );

    // Round-trip through the exact wire encoding a real WS/long-poll frame
    // uses (encode -> decode), not just re-validating the in-memory object.
    const wireLine = encodeEnvelope(envelope);
    let decoded: Envelope;
    expect(() => {
      decoded = decodeEnvelope(wireLine);
    }).not.toThrow();
    decoded = decodeEnvelope(wireLine);

    expect(decoded.type).toBe('task.progress');
    if (decoded.type !== 'task.progress' || decoded.payload.sealed !== undefined) throw new Error('unreachable');

    const { known, unknown } = partitionAgentEvents(decoded.payload.events);
    expect(known).toEqual([{ type: 'progress', text: 'hi' }, { type: 'turn_end' }]);
    expect(unknown).toEqual([unknownEvent]);
    expect(decoded.payload.events.some((e) => !isKnownAgentEvent(e))).toBe(true);
  });

  it('TaskRunner.handleEnvelope processes an inbound task.progress carrying an unknown-type event as a no-op, never throwing', async () => {
    const sent: Envelope[] = [];
    const deps: TaskRunnerDeps = { advertisedHarnesses() { return testHarnesses(this.adapters); }, getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, advertisedCapabilities: advertiseEveryDeviceFlag, scratchRoot: testScratchOwner(),
      adapters: [], // never consulted — task.progress touches no adapter/session machinery
      ...testAgentHomeDeps(),
      deviceId: 'device-1',
      send: (envelope) => {
        sent.push(envelope);
      },
      blobClient: unusedBlobClient,
      approvalRegistry: new ApprovalRegistry(),
      storeDir: 'unused-store-dir',
      productId: 'unused-product-id',
    };
    const runner = new TaskRunner(deps);

    const envelope = createEnvelope(
      'task.progress',
      {
        seq: 1,
        events: [{ type: 'progress', text: 'hi' }, { type: 'a_type_this_client_has_never_heard_of', payload: 42 }],
      },
      { taskId: 'task-1' },
    );

    await expect(runner.handleEnvelope(envelope)).resolves.toBeUndefined();
    // Genuinely a no-op: task.progress is daemon->server only (see
    // `DAEMON_TO_SERVER_TYPES`, messages.ts) and TaskRunner never produces
    // any outbound envelope in response to receiving one inbound.
    expect(sent).toEqual([]);
    expect(runner.activeTaskCount).toBe(0);
  });
});
