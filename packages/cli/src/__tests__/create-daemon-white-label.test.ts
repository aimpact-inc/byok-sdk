import { freshTestAgentRef, testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import { type Daemon } from '@byok-sdk/device/internal';
import { createTestEngine, createTestEngineWithAdapters } from './fixtures/test-device';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';

// A sessionless v3 Agent offer is a fresh one in v4, and a fresh offer carries the egress policy.
const FRESH_OFFER = { session: { mode: 'fresh' as const }, egressPolicy: DEFAULT_AGENT_EGRESS_POLICY };

const PI_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-pi.mjs', import.meta.url));
const CLAUDE_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-claude.mjs', import.meta.url));
const CODEX_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-codex.mjs', import.meta.url));
const AGY_FIXTURE = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-acp-agent.mjs', import.meta.url));

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

/**
 * M3-1 white-label config coverage:
 *  - `DaemonConfig.branding` is carried through to `status().branding` verbatim.
 *  - `createDaemon` builds its bundled adapter set FROM `runtimeAllowlist`
 *    (see `adapters/runtime-adapters.ts`'s `buildRuntimeAdapters`/`createDaemon` doc
 *    comments for the exact unset-vs-set contract this locks in) instead of
 *    the old hard-wired pi-only default.
 *  - `runtimeAllowlist`'s separate, pre-existing enforcement in
 *    `TaskRunner.pickAdapter` (task-runner.ts, untouched by M3-1) still
 *    fail-closed-declines a disallowed runtime.
 */
describe('DaemonConfig.branding', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  beforeEach(async () => {
    server = await TestServer.start();
  });

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server.close();
  });

  it('is carried through verbatim to status().branding', async () => {
    const storeDir = await tmpDir('byok-branding-store-');
    const branding = { displayName: 'Acme Coder', supportUrl: 'https://acme.example/support', accent: '#336699' };

    daemon = createTestEngineWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'acme-product', serverUrl: server.url, storeDir, branding },
      [new StubRuntimeAdapter('pi')],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    expect(daemon.status().branding).toEqual(branding);
  });

  it('is undefined when the config configures none (no over-eager default)', async () => {
    const storeDir = await tmpDir('byok-branding-store-');

    daemon = createTestEngineWithAdapters(
      {agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY }, storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' }, productName: 'Acme', productId: 'acme-product-nobrand', serverUrl: server.url, storeDir },
      [new StubRuntimeAdapter('pi')],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    expect(daemon.status().branding).toBeUndefined();
  });
});

describe('createDaemon — runtimeAllowlist-driven bundled adapter set', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;
  const ORIGINAL_PI_BIN = process.env.BYOK_PI_BIN;
  const ORIGINAL_CLAUDE_BIN = process.env.BYOK_CLAUDE_BIN;
  const ORIGINAL_CODEX_BIN = process.env.BYOK_CODEX_BIN;
  const ORIGINAL_AGY_BIN = process.env.BYOK_AGY_BIN;
  const ORIGINAL_ACP_VERSION = process.env.FAKE_ACP_VERSION;

  beforeEach(async () => {
    server = await TestServer.start();
    // createDaemon() constructs `new PiAdapter()`/`new ClaudeAdapter()`/`new
    // CodexAdapter()`/`new AgyAdapter()` with no options, so (unlike
    // createDaemonWithAdapters' own tests elsewhere, which hand-build adapters
    // with an explicit resolveBin override) the fixture binaries can only be
    // substituted out-of-process via these env vars — see each adapter's own
    // resolve-bin.ts doc comment for why this is the only seam available.
    process.env.BYOK_PI_BIN = PI_FIXTURE;
    process.env.BYOK_CLAUDE_BIN = CLAUDE_FIXTURE;
    process.env.BYOK_CODEX_BIN = CODEX_FIXTURE;
    process.env.BYOK_AGY_BIN = AGY_FIXTURE;
    process.env.FAKE_ACP_VERSION = '1.6.1';
  });

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server.close();
    if (ORIGINAL_PI_BIN === undefined) delete process.env.BYOK_PI_BIN;
    else process.env.BYOK_PI_BIN = ORIGINAL_PI_BIN;
    if (ORIGINAL_CLAUDE_BIN === undefined) delete process.env.BYOK_CLAUDE_BIN;
    else process.env.BYOK_CLAUDE_BIN = ORIGINAL_CLAUDE_BIN;
    if (ORIGINAL_CODEX_BIN === undefined) delete process.env.BYOK_CODEX_BIN;
    else process.env.BYOK_CODEX_BIN = ORIGINAL_CODEX_BIN;
    if (ORIGINAL_AGY_BIN === undefined) delete process.env.BYOK_AGY_BIN;
    else process.env.BYOK_AGY_BIN = ORIGINAL_AGY_BIN;
    if (ORIGINAL_ACP_VERSION === undefined) delete process.env.FAKE_ACP_VERSION;
    else process.env.FAKE_ACP_VERSION = ORIGINAL_ACP_VERSION;
  });

  it('runtimeAllowlist: ["claude", "codex"] advertises exactly those two runtimes, never pi', async () => {
    const storeDir = await tmpDir('byok-allowlist-store-');

    daemon = createTestEngine({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
      productId: 'test-product-claude-codex',
      serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      storeDir,
      runtimeAllowlist: ['claude', 'codex'],
    });
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((e) => e.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    const ids = (hello.payload.harnesses ?? []).map((r) => r.id).sort();
    expect(ids).toEqual(['claude', 'codex']);
  });

  it('advertises the usable default executors including native Pi without a launcher', async () => {
    const storeDir = await tmpDir('byok-allowlist-store-');

    daemon = createTestEngine({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
      productId: 'test-product-default',
      serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      storeDir,
    });
    await daemon.pair('pairing-code');
    await daemon.start();

    const hello = await server.waitFor((e) => e.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    const ids = (hello.payload.harnesses ?? []).map((r) => r.id).sort();
    // With `runWithoutAsking` off by default, agy stays in `harnesses` only on macOS (`coordinator: 'tools-off'`).
    expect(ids).toEqual(process.platform === 'darwin' ? ['agy', 'claude', 'codex', 'pi'] : ['claude', 'codex', 'pi']);
    expect(hello.payload.runtimeUnavailable).toEqual([{ id: 'agy', cause: 'needs_user_consent', retryable: false }]);
    if (process.platform === 'darwin') {
      expect(hello.payload.harnesses.find(harness => harness.id === 'agy')?.capabilities.selectionModes).toEqual(['device-default', 'subscription']);
    }
    expect(hello.payload.harnesses.find(harness => harness.id === 'pi')?.capabilities.selectionModes).toEqual(['device-default', 'adapter-model']);
  });
});

describe('runtimeAllowlist enforcement regression (TaskRunner.pickAdapter, unchanged by M3-1)', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;

  beforeEach(async () => {
    server = await TestServer.start();
  });

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server.close();
  });

  it('still fail-closed-declines (never claims) a task naming a runtime outside the allowlist', async () => {
    // `runtime` is constrained by the frozen protocol to 'pi'|'claude'|'codex'
    // (RuntimeIdSchema — mirrors daemon-task-loop.test.ts's identical
    // reasoning), so the stubs must claim real runtime ids to exercise a
    // genuine RuntimeTaskInput.
    const pi = new StubRuntimeAdapter('pi');
    const claude = new StubRuntimeAdapter('claude');
    const storeDir = await tmpDir('byok-allowlist-enforce-store-');

    daemon = createTestEngineWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
        productId: 'test-product-enforce',
        serverUrl: server.url,
        agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        storeDir,
        runtimeAllowlist: ['pi'],
      },
      [pi, claude],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    server.send(
      createEnvelope(
        'task.offer',
        { agentRef: freshTestAgentRef(), ...FRESH_OFFER, instruction: 'x', target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } } },
        { taskId: 'task-disallowed', seq: server.nextSeq() },
      ),
    );

    const decline = await server.waitFor((e) => e.type === 'task.decline');
    expect(decline.payload).toMatchObject({ retryable: false });
    expect((decline.payload as { reason: string }).reason).toMatch(/allowlist/i);
    expect(server.received.some((e) => e.type === 'task.claim' && e.task_id === 'task-disallowed')).toBe(false);
    expect(claude.startCalls).toHaveLength(0);
  });
});
