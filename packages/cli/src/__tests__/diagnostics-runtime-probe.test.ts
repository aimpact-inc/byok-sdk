import { describe, expect, it, vi } from 'vitest';
import { BRAIN_PROBE_TIMEOUT_MS, probeBrains } from '../diagnostics/runtime-probe';
import { createBrains } from '@byok-sdk/worker';
import { OpenError } from '@byok-sdk/brain';
import type { DeviceEngineOptions } from '@byok-sdk/device';
import { stubBrain, brainFromAdapter } from './fixtures/test-device';
import { StubBrainAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';

/** The required `DeviceEngineOptions` fields; none of them reaches brain construction. */
const BASE_CONFIG: DeviceEngineOptions = { localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product', productId: 'test-product', serverUrl: 'ws://127.0.0.1:1' };

describe('adapters/brain-adapters: createBrains', () => {
  it('with no allowlist, returns the default brains in canonical order', () => {
    const brains = createBrains(BASE_CONFIG);
    expect(brains.map((a) => a.descriptor().id)).toEqual(['pi', 'claude', 'codex', 'agy']);
  });

  it('with an allowlist, returns exactly (and only) those brains', () => {
    const brains = createBrains({ ...BASE_CONFIG, brainAllowlist: ['claude', 'codex'] });
    expect(brains.map((a) => a.descriptor().id).sort()).toEqual(['claude', 'codex']);
  });

  it('silently ignores an unknown id in the allowlist', () => {
    const brains = createBrains({ ...BASE_CONFIG, brainAllowlist: ['pi', 'not-a-real-brain'] });
    expect(brains.map((a) => a.descriptor().id)).toEqual(['pi']);
  });

  it('an empty allowlist yields no brains at all', () => {
    expect(createBrains({ ...BASE_CONFIG, brainAllowlist: [] })).toEqual([]);
  });

  it('builds the claude brain with the configured brains.claude.versionPolicy, as openCliDevice does', () => {
    const versionPolicy = { minimumVersion: '2.1.336', block: [{ kind: 'exact', version: '2.1.340' }] } as const;
    const [claude] = createBrains({ ...BASE_CONFIG, brainAllowlist: ['claude'], brains: { claude: { versionPolicy } } });
    expect(claude?.descriptor()).toMatchObject({ id: 'claude' });
  });
});

describe('diagnostics/brain-probe: probeBrains', () => {
  it('maps a present adapter\'s detect()+capabilities() into a flattened ProbedBrain', async () => {
    const adapter = new StubBrainAdapter('pi', { kind: 'available', version: '1.2.3', authPresent: true });
    const [probed] = await probeBrains([brainFromAdapter(adapter)]);
    expect(probed).toEqual({
      id: 'pi',
      present: true,
      outcome: 'available',
      version: '1.2.3',
      authPresent: true,
      steer: true,
      resume: true,
      // M5 batch-3: StubBrainAdapter's default capabilities are
      // deliberately maximally permissive (all four modes) — see
      // fixtures/stub-adapter.ts's `DEFAULT_STUB_CAPABILITIES` doc comment —
      // not modeled on the real pi adapter's own narrower declared set
      // (pi-adapter.test.ts pins that real set separately).
    });
  });

  it('maps an absent adapter without version/authPresent', async () => {
    const brain = stubBrain('claude', { probe: async () => { throw OpenError.unavailable('not_installed', 'not found'); } });
    const [probed] = await probeBrains([brain]);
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
    const [probed] = await probeBrains([
      brainFromAdapter(new StubBrainAdapter('codex', { kind: 'available', version: 'codex-cli 0.175.1', versionVerdict: { state: 'block', minimumVersion: '0.175.0', matched: '0.175.1' } })),
    ]);
    expect(probed).toMatchObject({ present: true, version: 'codex-cli 0.175.1', versionVerdict: { state: 'block', minimumVersion: '0.175.0', matched: '0.175.1' } });
  });

  it('probes multiple adapters in parallel, preserving input order', async () => {
    const pi = stubBrain('pi', { probe: async () => ({ executable: '/stub/pi' }) });
    const claude = stubBrain('claude', { probe: async () => { throw OpenError.unavailable('not_installed', 'not found'); } });
    const codex = stubBrain('codex', { probe: async () => ({ executable: '/stub/codex', version: '9.9.9' }) });
    const probed = await probeBrains([pi, claude, codex]);
    expect(probed.map((r) => r.id)).toEqual(['pi', 'claude', 'codex']);
    expect(probed.map((r) => r.present)).toEqual([true, false, true]);
  });

  it('reports a throwing detect() as probe-failed without rejecting other probes', async () => {
    const broken = stubBrain('broken', { probe: () => Promise.reject(new Error('boom')) });
    const [probed] = await probeBrains([broken]);
    expect(probed?.present).toBe(false);
    expect(probed?.outcome).toBe('probe-failed');
    expect(probed?.id).toBe('broken');
  });

  it('a wrapper deadline stays timeout after a late typed refusal, without claiming cancellation', async () => {
    vi.useFakeTimers();
    try {
      let settle!: (value: { executable: string; version: string }) => void;
      const probe = vi.fn(() => new Promise<{ executable: string; version: string }>(resolve => { settle = resolve; }));
      const brain = stubBrain('codex', { probe });
      const pending = probeBrains([brain], { timeoutMs: 25 });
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
    expect(BRAIN_PROBE_TIMEOUT_MS).toBe(35_000);
    let received: AbortSignal | undefined;
    const brain = stubBrain('claude', {
      probe: (launch) => { received = launch.signal; return new Promise<never>(() => {}); },
    });
    const [result] = await probeBrains([brain], { timeoutMs: 25 });
    expect(result).toMatchObject({ outcome: 'timeout', present: false });
    expect(received?.aborted).toBe(true);
  });

  it('does not parse a custom error message into a trusted reason or expose it', async () => {
    const brain = stubBrain('codex', {
      probe: async () => { throw new Error('app_server_unavailable /private/PRIVATE_SENTINEL credential=PRIVATE_SENTINEL'); },
    });
    const [result] = await probeBrains([brain]);
    expect(result).toMatchObject({ outcome: 'probe-failed', present: false });
    expect(result).not.toHaveProperty('reason');
    expect(JSON.stringify(result)).not.toContain('PRIVATE_SENTINEL');
  });
});
