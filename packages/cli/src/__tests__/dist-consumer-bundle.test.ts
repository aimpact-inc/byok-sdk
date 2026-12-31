import { execFile } from 'node:child_process';
import { mkdtempSync, promises as fs, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import type * as RuntimeInternalEntry from '@byok-sdk/runtime/internal';
import type * as ClaudeEntry from '@byok-sdk/worker/claude';
import type * as PlatformTestingEntry from '@byok-sdk/platform/testing';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';
import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { FRESH_OFFER } from '../../../device/src/__tests__/fixtures/fresh-offer';
import { testRuntimeEnvironment } from '../../../device/src/__tests__/fixtures/runtime-env';
import { freshTestAgentRef, testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';

const execFileAsync = promisify(execFile);
const clientRoot = fileURLToPath(new URL('../..', import.meta.url));
const requireFromClient = createRequire(path.join(clientRoot, 'package.json'));
/** Loads a built entry outside vitest, whose aliases resolve every `@byok-sdk/*` import to source. */
const builtEntry = (entry: string): unknown => requireFromClient(path.resolve(clientRoot, '..', entry));
// esbuild is the bundler downstream hosts use; take tsup's copy instead of a new dependency.
const esbuild = createRequire(requireFromClient.resolve('tsup'))('esbuild') as {
  build(options: Record<string, unknown>): Promise<unknown>;
};

/**
 * A consumer that bundles the root entry into one file shares one
 * `import.meta` across every inlined module, so `import.meta.main` is true for
 * all of them. Importing the root entry must still run nothing at load time.
 */
describe('dist/index.js inside a consumer single-file bundle', () => {
  it('loads under node without running any inlined CLI entry', async () => {
    // The scratch dir sits inside the package so externals resolve from its node_modules.
    const scratch = mkdtempSync(path.join(clientRoot, 'node_modules', '.consumer-bundle-'));
    try {
      const entry = path.join(scratch, 'entry.mjs');
      const outfile = path.join(scratch, 'bundle.mjs');
      writeFileSync(entry, `import { runSdkReservedHelperCommand } from ${JSON.stringify(path.join(clientRoot, 'dist/index.js'))};\nconsole.log('loaded', typeof runSdkReservedHelperCommand);\n`);
      await esbuild.build({
        entryPoints: [entry],
        outfile,
        bundle: true,
        platform: 'node',
        format: 'esm',
        packages: 'external',
        logLevel: 'silent',
      });
      const { stdout, stderr } = await execFileAsync(process.execPath, [outfile], { cwd: scratch, timeout: 60_000 });
      expect(stderr).toBe('');
      expect(stdout).toBe('loaded function\n');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 120_000);
});

/**
 * #2505: a Host composes the daemon from the root entry and its adapters from
 * the adapters entry. Both packaged entries must share one runtime-detection
 * state, or the daemon loses the delegated fast admission (#2495) and
 * `prepare()` re-resolves what admission already verified (#2469).
 */
describe.skipIf(process.platform === 'win32')('packaged root and adapters entries (#2505)', () => {
  it('a root-entry daemon keeps an adapters-entry delegation and reuses its verified detection in prepare()', async () => {
    const deviceMod = builtEntry('device/dist/internal.js') as typeof import('@byok-sdk/device/internal');
    const runtimeMod = builtEntry('runtime/dist/internal.js') as typeof RuntimeInternalEntry;
    const claudeMod = builtEntry('worker/dist/adapters/claude/claude-adapter.js') as typeof ClaudeEntry;
    const platformTesting = builtEntry('platform/dist/testing/device-credentials.js') as typeof PlatformTestingEntry;
    const command = fileURLToPath(new URL('../../../worker/src/__tests__/fixtures/fake-claude.mjs', import.meta.url));
    const resolveBin = vi.fn(() => ({ command, source: 'env' as const }));
    const claude = new claudeMod.ClaudeAdapter({ resolveBin });
    const runtimeEnvironment = testRuntimeEnvironment();
    vi.spyOn(claude, 'runtimeEnvironment').mockResolvedValue({ ...runtimeEnvironment, env: { ...runtimeEnvironment.env,
      FAKE_CLAUDE_AUTH_STATUS: JSON.stringify({ loggedIn: true, authMethod: 'api_key', apiKeySource: 'apiKeyHelper' }) } });
    const originalPrepare = claude.prepare.bind(claude);
    const seenDetected: RuntimeInternalEntry.RuntimeDetectResult[] = [];
    vi.spyOn(claude, 'prepare').mockImplementation(async (input) => {
      if (input.detected !== undefined) seenDetected.push(input.detected);
      return originalPrepare(input);
    });
    const server = await TestServer.start();
    const daemon = deviceMod.createDaemonWithAdapters({
      storage: { scratchRoot: testScratchRoot() }, localAgentRelease: { version: '0.0.0-test' },
      productName: 'Test Product', productId: 'test-product-dist-detection', serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      storeDir: await fs.mkdtemp(path.join(os.tmpdir(), 'byok-dist-detection-')),
    }, [deviceMod.driverAdapterFromRuntime(claude)], { deviceCredentials: new platformTesting.InMemoryDeviceCredentialBackend() });
    expect(typeof runtimeMod.observeAdmissionDetection).toBe('function');
    try {
      await daemon.pair('pairing-code');
      await daemon.start();
      await server.waitFor(envelope => envelope.type === 'conn.hello');
      seenDetected.splice(0);
      resolveBin.mockClear();
      const taskId = 'dist-shared-detection';
      server.send(createEnvelope('task.offer', { target: { lane: 'harness', harnessId: 'claude', selection: { mode: 'subscription', modelId: 'fixture-model' } },
        agentRef: freshTestAgentRef(), instruction: 'x', ...FRESH_OFFER }, { taskId, seq: server.nextSeq() }));
      await server.waitFor(envelope => envelope.type === 'task.decline' && envelope.task_id === taskId);
      // Leave claude.detect untouched: shadowing ClaudeAdapter.prototype.detect breaks
      // runtime-detection.ts's identity check and bypasses registerAdmissionDetect.
      // Full detect() always sets boolean authPresent on available results, so
      // authPresent === undefined proves admission took the fast path.
      expect(seenDetected).toHaveLength(1);
      expect(seenDetected[0]?.kind).toBe('available');
      expect('authPresent' in seenDetected[0]!).toBe(false);
      expect(resolveBin).toHaveBeenCalledOnce();
    } finally {
      await daemon.stop();
      await server.close();
    }
  }, 60_000);
});
