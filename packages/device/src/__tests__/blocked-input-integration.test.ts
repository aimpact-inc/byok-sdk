// SDK half of #195 acceptance item 3: when the input cannot be honored, the SDK
// fails explicitly. It never truncates, guesses, mutates the original run's
// input, or switches model.
//
// Host-side blocking (missing history, budget, redaction) is Host-owned and is
// NOT simulated here. It is evidenced in Acme
// `apps/api/src/private-agent-chat-context-pack.test.ts` at 4b1944c9:
// "unknown budget, fixture-in-production, and wrong model/version fail closed";
// "source limits and execution cap return exact blocking codes with no truncation";
// "wrong epoch source and missing source member reject, never null";
// "coverage hole fingerprint rejects even with a valid older candidate".
// Here the Host is only a caller of public APIs against a real embedded Host
// and a real daemon over HTTP.
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { EmbeddedHost } from '@byok-sdk/host/node';
import type { AgentEgressPolicy } from '@byok-sdk/wire';
import { createTestDaemonWithAdapters } from './fixtures/test-device';
import { InMemoryDeviceCredentialBackend } from './fixtures/device-credentials';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { agentWork, firstAttempt, now, waitForTerminal } from './fixtures/agent-run';
import { OPEN_LIFECYCLE } from './fixtures/lifecycle-barrier';
import { startRealServer } from './fixtures/real-server';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const PRODUCT_ID = 'blocked-input-integration';
const AGENT_REF = { agentId: 'blocked-input-agent', profileRevision: 'profile-v1' };

async function withHarness(
  daemonPolicy: AgentEgressPolicy,
  body: (h: {
    sdk: EmbeddedHost;
    adapter: StubRuntimeAdapter;
    deviceId: string;
    accepted: string[];
  }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-blocked-input-'));
  const accepted: string[] = [];
  const real = await startRealServer({
    productId: PRODUCT_ID,
    longPollHoldMs: 50,
    agentMessage: { consume: async ({ taskId }: { taskId: string }) => { accepted.push(taskId); return { outcome: 'accepted' as const }; } },
  });
  const adapter = new StubRuntimeAdapter('pi');
  const daemon = createTestDaemonWithAdapters({
    storage: { scratchRoot: testScratchRoot() },
    localAgentRelease: { version: '0.0.0-blocked-input-test' }, productName: 'blocked input test', productId: PRODUCT_ID,
    serverUrl: real.url, storeDir: path.join(root, 'store'),
    agentHome: { hostStorageRoot: path.join(root, 'home') }, agentEgress: { policy: daemonPolicy },
  }, [adapter], { deviceCredentials: new InMemoryDeviceCredentialBackend() });
  try {
    const pairing = await real.createPairingCode();
    const { deviceId } = await daemon.pair(pairing.code);
    await daemon.start();
    await vi.waitFor(() => expect(daemon.status().lifecycle).toEqual(OPEN_LIFECYCLE));
    await body({ sdk: real.host, adapter, deviceId, accepted });
  } finally {
    await daemon.stop(); await real.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

function offeredInstruction(offer: Awaited<ReturnType<EmbeddedHost['runs']['offer']>>): unknown {
  if (!offer || !('instruction' in offer)) throw new Error('offer has no instruction');
  return offer.instruction;
}

// Three UTF-8 shapes; the comparison is on bytes, not on a normalized string.
const INSTRUCTION_A = 'Frozen input A: 中文 🐝 café';
const INSTRUCTION_B = 'Frozen input B: 中文 🐝 café, extended';

const CONVERSATION_TURN = {
  offer: { messageEgress: { mode: 'required', contract: 'conversation-turn/v1', contentType: 'text/markdown', maxBytes: 1024 } },
  messageContext: { destinationBinding: 'conversation', freshnessCursor: 'turn-0' },
} as const;

it.each([
  { shape: 'with message egress', withMessageEgress: true, expectedAccepted: 1 },
  { shape: 'without message egress', withMessageEgress: false, expectedAccepted: 0 },
] as const)(
  'rejects a second submission ($shape) with different instruction bytes for the same run and leaves the first offer untouched',
  async ({ withMessageEgress, expectedAccepted }) => {
  await withHarness(DEFAULT_AGENT_EGRESS_POLICY, async ({ sdk, adapter, deviceId, accepted }) => {
    const run = `same-id-${withMessageEgress ? 'message-egress' : 'result-document'}`;
    const work = (instruction: string) => agentWork({ deviceId, run, instruction, agentRef: AGENT_REF, ...(withMessageEgress ? CONVERSATION_TURN : {}) });
    const attempt = firstAttempt(work(INSTRUCTION_A).run);

    await sdk.runs.submit(sdk.tenant, work(INSTRUCTION_A), now());
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1), { timeout: 10000 });
    expect(adapter.startCalls).toHaveLength(1);
    expect(adapter.startCalls[0]?.task.instruction).toContain(INSTRUCTION_A);
    const offerBefore = await sdk.runs.offer(sdk.tenant, attempt);
    expect(Buffer.from(offeredInstruction(offerBefore) as string)).toEqual(Buffer.from(INSTRUCTION_A));

    await expect(sdk.runs.submit(sdk.tenant, work(INSTRUCTION_B), now())).rejects.toMatchObject({ code: 'run_id_reused' });

    const offerAfter = await sdk.runs.offer(sdk.tenant, attempt);
    expect(offerAfter).toEqual(offerBefore);
    expect(Buffer.from(offeredInstruction(offerAfter) as string)).toEqual(Buffer.from(INSTRUCTION_A));
    expect(await sdk.runs.attempt(sdk.tenant, attempt)).toMatchObject({ run, installation: deviceId });

    // Let the first execution finish; a leaked second offer would have started by now.
    adapter.sessions[0]!.emit({ type: 'progress', text: 'A reply' });
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await waitForTerminal(sdk, attempt, 'task.complete', 10_000);
    expect(adapter.startCalls).toHaveLength(1);
    expect(adapter.sessions).toHaveLength(1);
    expect(adapter.startCalls[0]?.task.instruction).not.toContain(INSTRUCTION_B);
    expect(accepted.length).toBe(expectedAccepted);
  });
  },
  30000,
);

it('declines a fresh Agent egress offer whose policy is not exactly the daemon policy, non-retryably and without a runtime start', async () => {
  const daemonPolicy: AgentEgressPolicy = { ...DEFAULT_AGENT_EGRESS_POLICY, policyRevision: 'daemon-v2' };
  await withHarness(daemonPolicy, async ({ sdk, adapter, deviceId }) => {
    const work = agentWork({ deviceId, instruction: INSTRUCTION_A, agentRef: AGENT_REF });
    const attempt = firstAttempt(work.run);
    await sdk.runs.submit(sdk.tenant, work, now());
    expect(await waitForTerminal(sdk, attempt, 'task.decline', 10_000)).toMatchObject({
      reason: 'Agent egress offer policy is not exactly enabled by this daemon', retryable: false,
    });
    expect(adapter.startCalls).toHaveLength(0);
    expect(adapter.sessions).toHaveLength(0);
    // The offer is neither rewritten to the daemon's policy nor re-targeted.
    const offer = await sdk.runs.offer(sdk.tenant, attempt);
    expect(offer).toMatchObject({ session: { mode: 'fresh' }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentRef: AGENT_REF });
    expect(Buffer.from(offeredInstruction(offer) as string)).toEqual(Buffer.from(INSTRUCTION_A));
  });
}, 30000);

it('fails a fresh Agent egress offer whose instruction BlobRef cannot be resolved, retryably, without a runtime start or rewriting the offer', async () => {
  await withHarness(DEFAULT_AGENT_EGRESS_POLICY, async ({ sdk, adapter, deviceId }) => {
    // The Host has these bytes, else it refuses the run, but under another blob id. The daemon ignores
    // BlobRef.url and asks for a download URL by blobId, so the url here is deliberately inert.
    const { blob } = await sdk.uploadInputImage({ bytes: PNG, contentType: 'image/png' });
    const blobRef = { ...blob, blobId: 'blob_does_not_exist', url: 'http://127.0.0.1:1/never-listening' };
    const work = agentWork({ deviceId, instruction: { blobRef }, agentRef: AGENT_REF, ...CONVERSATION_TURN });
    const attempt = firstAttempt(work.run);
    await sdk.runs.submit(sdk.tenant, work, now());
    const failure = await waitForTerminal(sdk, attempt, 'task.fail', 10_000);
    expect(failure.retryable).toBe(true);
    expect(failure.reason.startsWith('failed to resolve instruction blob:')).toBe(true);
    expect(adapter.startCalls).toHaveLength(0);
    expect(adapter.sessions).toHaveLength(0);
    // The offer still carries the same BlobRef: nothing was inlined, substituted or truncated.
    expect(offeredInstruction(await sdk.runs.offer(sdk.tenant, attempt))).toEqual({ blobRef });
  });
}, 30000);
