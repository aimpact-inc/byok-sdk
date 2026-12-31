import { describe, expect, it, vi } from 'vitest';
import { RUNTIME_PROBE_TIMEOUT_MS, probeRuntimes } from '../diagnostics/runtime-probe';
import { createRuntimes } from '@byok-sdk/worker';
import { OpenError } from '@byok-sdk/runtime';
import type { DeviceEngineOptions } from '@byok-sdk/device';
import { stubRuntime, runtimeFromAdapter } from './fixtures/test-device';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';

/** The required `DeviceEngineOptions` fields; none of them reaches runtime construction. */
const BASE_CONFIG: DeviceEngineOptions = { localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product', serverUrl: 'ws://127.0.0.1:1' };

describe('adapters/runtime-adapters: createRuntimes', () => {
  it('with no allowlist, returns the default runtimes in canonical order', () => {
    const runtimes = createRuntimes(BASE_CONFIG);
    expect(runtimes.map((a) => a.descriptor().id)).toEqual(['pi', 'claude', 'codex', 'agy']);
  });

  it('with an allowlist, returns exactly (and only) those runtimes', () => {
    const runtimes = createRuntimes({ ...BASE_CONFIG, runtimeAllowlist: ['claude', 'codex'] });
    expect(runtimes.map((a) => a.descriptor().id).sort()).toEqual(['claude', 'codex']);
  });

  it('silently ignores an unknown id in the allowlist', () => {
    const runtimes = createRuntimes({ ...BASE_CONFIG, runtimeAllowlist: ['pi', 'not-a-real-runtime'] });
    expect(runtimes.map((a) => a.descriptor().id)).toEqual(['pi']);
  });

  it('an empty allowlist yields no runtimes at all', () => {
    expect(createRuntimes({ ...BASE_CONFIG, runtimeAllowlist: [] })).toEqual([]);
  });

  it('builds the claude runtime with the configured runtimes.claude.versionPolicy, as openCliDevice does', () => {
    const versionPolicy = { minimumVersion: '2.1.336', block: [{ kind: 'exact', version: '2.1.340' }] } as const;
    const [claude] = createRuntimes({ ...BASE_CONFIG, runtimeAllowlist: ['claude'], runtimes: { claude: { versionPolicy } } });
    expect(claude?.descriptor()).toMatchObject({ id: 'claude' });
  });
});

describe('diagnostics/runtime-probe: probeRuntimes', () => {
  it('maps a present adapter\'s detect()+capabilities() into a flattened ProbedRuntime', async () => {
    const adapter = new StubRuntimeAdapter('pi', { kind: 'available', version: '1.2.3', authPresent: true });
    const [probed] = await probeRuntimes([runtimeFromAdapter(adapter)]);
    expect(probed).toEqual({
      id: 'pi',
      present: true,
      outcome: 'available',
      version: '1.2.3',
      authPresent: true,
      steer: true,
      resume: true,
      // M5 batch-3: StubRuntimeAdapter's default capabilities are
      // deliberately maximally permissive (all four modes) — see
      // fixtures/stub-adapter.ts's `DEFAULT_STUB_CAPABILITIES` doc comment —
      // not modeled on the real pi adapter's own narrower declared set
      // (pi-adapter.test.ts pins that real set separately).
    });
  });

  it('maps an absent adapter without version/authPresent', async () => {
    const runtime = stubRuntime('claude', { probe: async () => { throw OpenError.unavailable('not_installed', 'not found'); } });
    const [probed] = await probeRuntimes([runtime]);
    expect(probed).toEqual({
      id: 'claude',
      present: false,
      outcome: 'not-found',
      version: undefined,
      authPresent: undefined,
      steer: true,
      resume: true,
    });
  });

  it('carries a version verdict into the probe', async () => {
    const [probed] = await probeRuntimes([
      runtimeFromAdapter(new StubRuntimeAdapter('codex', { kind: 'available', version: 'codex-cli 0.175.1', versionVerdict: { state: 'block', minimumVersion: '0.175.0', matched: '0.175.1' } })),
    ]);
    expect(probed).toMatchObject({ present: true, version: 'codex-cli 0.175.1', versionVerdict: { state: 'block', minimumVersion: '0.175.0', matched: '0.175.1' } });
  });

  it('probes multiple adapters in parallel, preserving input order', async () => {
    const pi = stubRuntime('pi', { probe: async () => ({ executable: '/stub/pi' }) });
    const claude = stubRuntime('claude', { probe: async () => { throw OpenError.unavailable('not_installed', 'not found'); } });
    const codex = stubRuntime('codex', { probe: async () => ({ executable: '/stub/codex', version: '9.9.9' }) });
    const probed = await probeRuntimes([pi, claude, codex]);
    expect(probed.map((r) => r.id)).toEqual(['pi', 'claude', 'codex']);
    expect(probed.map((r) => r.present)).toEqual([true, false, true]);
  });

  it('reports a throwing detect() as probe-failed without rejecting other probes', async () => {
    const broken = stubRuntime('broken', { probe: () => Promise.reject(new Error('boom')) });
    const [probed] = await probeRuntimes([broken]);
    expect(probed?.present).toBe(false);
    expect(probed?.outcome).toBe('probe-failed');
    expect(probed?.id).toBe('broken');
  });

  it('a wrapper deadline stays timeout after a late typed refusal, without claiming cancellation', async () => {
    vi.useFakeTimers();
    try {
      let settle!: (value: { executable: string; version: string }) => void;
      const probe = vi.fn(() => new Promise<{ executable: string; version: string }>(resolve => { settle = resolve; }));
      const runtime = stubRuntime('codex', { probe });
      const pending = probeRuntimes([runtime], { timeoutMs: 25 });
      await vi.advanceTimersByTimeAsync(25);
      const result = await pending;
      expect(result[0]).toMatchObject({ outcome: 'timeout', present: false });
      settle({ executable: '/stub/codex', version: '1.0.0' });
      await Promise.resolve();
      expect(result[0]).not.toHaveProperty('reason');
      expect(probe).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('#2468: the default deadline is 35 s (Claude\'s 10 s version + 25 s auth budgets) and aborts the signal detect() received', async () => {
    expect(RUNTIME_PROBE_TIMEOUT_MS).toBe(35_000);
    let received: AbortSignal | undefined;
    const runtime = stubRuntime('claude', {
      probe: (launch) => { received = launch.signal; return new Promise<never>(() => {}); },
    });
    const [result] = await probeRuntimes([runtime], { timeoutMs: 25 });
    expect(result).toMatchObject({ outcome: 'timeout', present: false });
    expect(received?.aborted).toBe(true);
  });

  it('does not parse a custom error message into a trusted reason or expose it', async () => {
    const runtime = stubRuntime('codex', {
      probe: async () => { throw new Error('app_server_unavailable /private/PRIVATE_SENTINEL credential=PRIVATE_SENTINEL'); },
    });
    const [result] = await probeRuntimes([runtime]);
    expect(result).toMatchObject({ outcome: 'probe-failed', present: false });
    expect(result).not.toHaveProperty('reason');
    expect(JSON.stringify(result)).not.toContain('PRIVATE_SENTINEL');
  });
});
