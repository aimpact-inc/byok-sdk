import { testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CodexAdapterOptions } from '@byok-sdk/worker/codex';
import { type DaemonConfig } from '@byok-sdk/device/internal';
import { createTestEngine, createTestEngineWithAdapters } from './fixtures/test-device';

/**
 * `DaemonConfig.codexSandbox` of the bundled Codex adapter. The recording subclass captures the options
 * `createDaemon` constructs the adapter with; the adapter's own argv
 * behavior is pinned in `minimal-guardrails-launch.test.ts`.
 */
const constructed = vi.hoisted(() => [] as CodexAdapterOptions[]);
vi.mock('../../../worker/src/adapters/codex/codex-adapter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@byok-sdk/worker/codex')>();
  class RecordingCodexAdapter extends actual.CodexAdapter {
    constructor(options: CodexAdapterOptions = {}) {
      super(options);
      constructed.push(options);
    }
  }
  return { ...actual, CodexAdapter: RecordingCodexAdapter };
});

function config(extra: Partial<DaemonConfig> = {}): DaemonConfig {
  return {
    localAgentRelease: { version: '0.0.0-test' }, productName: 'Test',
    productId: 'codex-sandbox-config-test',
    serverUrl: 'http://127.0.0.1:1',
    agentHome: testAgentHomeConfig(),
    storeDir: path.join(os.tmpdir(), 'byok-codex-sandbox-store'),
    runtimeAllowlist: ['codex'],
    ...extra,
  };
}

afterEach(() => { constructed.splice(0); });

describe('DaemonConfig.codexSandbox', () => {
  it('leaves the adapter default when unset', () => {
    createTestEngine({ storage: { scratchRoot: testScratchRoot() }, ...(config()) });
    expect(constructed).toHaveLength(1);
    expect(constructed[0]).not.toHaveProperty('sandbox');
  });

  it.each(['read-only', 'workspace-write', 'inherit'] as const)('passes %s to the bundled Codex adapter', (codexSandbox) => {
    createTestEngine({ storage: { scratchRoot: testScratchRoot() }, ...(config({ codexSandbox })) });
    expect(constructed).toHaveLength(1);
    expect(constructed[0]?.sandbox).toBe(codexSandbox);
  });

  it.each(['yolo', '', 'READ-ONLY', 1])('throws a TypeError for %j before any adapter is built', (codexSandbox) => {
    expect(() => createTestEngine({ storage: { scratchRoot: testScratchRoot() }, ...(config({ codexSandbox: codexSandbox as never })) })).toThrow(TypeError);
    expect(() => createTestEngine({ storage: { scratchRoot: testScratchRoot() }, ...(config({ codexSandbox: codexSandbox as never })) })).toThrow(/DaemonConfig\.codexSandbox must be one of/);
    expect(constructed).toHaveLength(0);
  });

  it('names the setting of the user for danger-full-access', () => {
    expect(() => createTestEngine({ storage: { scratchRoot: testScratchRoot() }, ...(config({ codexSandbox: 'danger-full-access' as never })) })).toThrow(/runWithoutAsking/);
  });
});

describe('injected adapter sandbox configuration', () => {
  it.each(['inherit', 'read-only', 'invalid', null, undefined])('rejects an explicit codexSandbox (%j)', (codexSandbox) => {
    expect(() => createTestEngineWithAdapters({ storage: { scratchRoot: testScratchRoot() }, ...(config({ codexSandbox: codexSandbox as never })) }, []))
      .toThrow(/codexSandbox.*createDaemon.*adapter/i);
    expect(constructed).toHaveLength(0);
  });

  it('accepts injected adapters when no default-adapter option is present', () => {
    expect(() => createTestEngineWithAdapters({ storage: { scratchRoot: testScratchRoot() }, ...(config()) }, [])).not.toThrow();
  });
});
