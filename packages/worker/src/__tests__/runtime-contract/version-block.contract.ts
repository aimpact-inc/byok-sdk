import { testRuntimeEnvironment } from '../../../../device/src/__tests__/fixtures/runtime-env';
import { freshTestAgentRef, testAgentHomeConfig } from '../../../../device/src/__tests__/fixtures/test-agent';
import { testScratchRoot } from '../../../../platform/src/__tests__/fixtures/execution-scratch';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import { type Daemon, type DaemonConfig, createDaemonWithAdapters } from '@byok-sdk/device/internal';
import {
  type RuntimeAdapterPrepareResult,
  type RuntimeVersionPolicy,
  freezeRuntimeAdapterDescriptor,
} from '@byok-sdk/runtime';
import type { RuntimeAdapter } from '../../../../runtime/src/types.js';
import { resolveRuntimeVersionPolicy, runtimeVersionDetectionFields } from '@byok-sdk/runtime/internal';
import { runtimeVersionVerdict } from '../../../../runtime/src/runtime-version-policy.js';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../../device/src/daemon/agent-egress-policy.js';
import { TestServer } from '../../../../device/src/__tests__/fixtures/test-server';
import { StubRuntimeAdapter } from '../fixtures/stub-adapter';
import { FRESH_OFFER } from '../../../../device/src/__tests__/fixtures/fresh-offer';

/**
 * #1103 C2: a synthetic Host-configured version block. Real CLIs are never
 * deliberately blocked, so this fixture is the only proof that `pickAdapter`
 * declines before claim and never reaches `prepare()`/`start()`. It needs no
 * installed runtime: the adapter's `detect()` evaluates the same policy the
 * adapter constructors use.
 */

const DESCRIPTOR_DEFAULT = Object.freeze({ minimumVersion: '1.4.0' });
const HOST_POLICY: RuntimeVersionPolicy = Object.freeze({
  minimumVersion: '1.4.0',
  block: Object.freeze([{ kind: 'prefix' as const, prefix: '1.5.' }]),
});

async function directory(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'byok-contract-block-'));
}

describe('runtime contract: synthetic Host version block (#1103)', () => {
  let server: TestServer | undefined;
  let daemon: Daemon | undefined;
  let storeDir: string | undefined;

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server?.close();
    server = undefined;
    if (storeDir !== undefined) await fs.rm(storeDir, { recursive: true, force: true }).catch(() => undefined);
    storeDir = undefined;
  });

  it('declines before claim, without prepare or start, for an installed blocked version', async () => {
    const policy = resolveRuntimeVersionPolicy(DESCRIPTOR_DEFAULT, HOST_POLICY);
    expect(policy).toEqual(HOST_POLICY);
    expect(runtimeVersionVerdict(policy, '1.5.2')).toEqual({
      state: 'block', minimumVersion: '1.4.0', matched: '1.5.',
    });

    const stub = new StubRuntimeAdapter('codex', {
      kind: 'available', version: '1.5.2', ...runtimeVersionDetectionFields(policy, '1.5.2'),
    });
    let prepareCalls = 0;
    const adapter: RuntimeAdapter = {
      descriptor: freezeRuntimeAdapterDescriptor({ ...stub.descriptor, versionPolicy: policy }),
      detect: () => stub.detect(),
      runtimeEnvironment: async () => testRuntimeEnvironment(),
      prepare: async (input): Promise<RuntimeAdapterPrepareResult> => {
        prepareCalls += 1;
        return stub.prepare(input);
      },
    };

    server = await TestServer.start();
    storeDir = await directory();
    const config: DaemonConfig = {
      storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Contract Block',
      productId: 'contract-version-block',
      serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      storeDir,
    };
    daemon = createDaemonWithAdapters(config, [adapter]);
    await daemon.pair('pairing-code');
    await daemon.start();

    // The block is discoverable locally before any task arrives.
    expect(daemon.status().runtimes).toMatchObject([{
      id: 'codex', present: true, outcome: 'available', version: '1.5.2',
      versionVerdict: { state: 'block', minimumVersion: '1.4.0', matched: '1.5.' },
    }]);

    const taskId = 'task-contract-version-block';
    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } } },
        { taskId, seq: server.nextSeq() },
      ),
    );

    const decline = await server.waitFor((envelope) => envelope.type === 'task.decline' && envelope.task_id === taskId);
    expect(decline.payload).toMatchObject({
      code: 'runtime_unavailable', retryable: false, runtimeUnavailable: { cause: 'version_blocked' },
    });
    expect((decline.payload as { reason?: string }).reason).toContain('blocked by the device version policy');
    expect(server.received.some((envelope) => envelope.type === 'task.claim' && envelope.task_id === taskId)).toBe(false);
    expect(prepareCalls).toBe(0);
    expect(stub.startCalls).toHaveLength(0);
    expect(stub.sessions).toHaveLength(0);
  });
});
