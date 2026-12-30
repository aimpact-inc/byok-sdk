import { freshTestAgentRef, testAgentHomeConfig } from './fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_INPUT_PREPARATION_CAPABILITY, createEnvelope } from '@byok-sdk/wire';
import { type Daemon, type DaemonConfig } from '../daemon/create-daemon';
import { createPiInputPreparationCompiler, resolvePinnedPiRuntimeIdentity } from '@byok-sdk/worker/internal';
import { PiAdapter } from '@byok-sdk/worker/pi';
import {
  ControlError,
  INPUT_PREPARATION_CANCEL_METHOD,
  INPUT_PREPARATION_LOOKUP_METHOD,
  INPUT_PREPARATION_PREPARE_METHOD,
  NdjsonLineReader,
  controlEndpointPath,
  encodeFrame,
  type InputPreparationResult,
} from '../daemon/control-protocol';
import { connectControlClient, type ControlClient } from '../daemon/control-client';
import {
  type InputPreparationAuthorityResolver,
  type InputPreparationCounterAdapter,
  type InputPreparationCounterResultV1,
  validateInputPreparationLimits,
} from '@byok-sdk/runtime';
import {
  INPUT_PREPARATION_REQUEST_FORMAT,
  INPUT_PREPARATION_VERSION,
  type InputPreparationCancelParamsV1,
  type InputPreparationLookupParamsV1,
  type InputPreparationReceiptV1,
  type InputPreparationRequestV1,
} from '@byok-sdk/runtime/internal';
import type { InputPreparationCounterRequestV1 } from '../../../runtime/src/input-preparation.js';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { testRuntimeEnvironment } from './fixtures/runtime-env';
import { TestServer } from './fixtures/test-server';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../daemon/agent-egress-policy';
import { FRESH_OFFER } from './fixtures/fresh-offer';
import { createTestDaemonWithAdapters } from './fixtures/test-device';

/**
 * One real stdio MCP server, configured as a device toolset.
 *
 * It is here because the request contract no longer lets a caller state a tool
 * manifest: a preparation names `requiredToolsets`, and the daemon observes
 * them itself. So the end-to-end path only exists when this device actually
 * has a toolset to observe, and these cases now exercise the real probe and
 * the real fingerprints along with everything else.
 */
const MCP_FIXTURE = fileURLToPath(new URL('./fixtures/mcp-fixture-server.mjs', import.meta.url));
const TOOLSETS = {
  team: {
    mcpServers: {
      teamserver: { command: process.execPath, args: [MCP_FIXTURE, '{}'] },
    },
  },
} as const;

/**
 * B-P2 §10.5 across the WHOLE local stack: the real control server and its
 * HMAC handshake, the real `create-daemon` method registry, the real durable
 * store, and the REAL native compiler — the only stub is the counter, which
 * performs no live call and is marked `test_fixture`.
 *
 * The two facts this file exists to pin, which no unit test can:
 *
 * - An unauthenticated peer never reaches compile, store or counter.
 * - Preparing does not create a task, claim, Execution or nonce: the daemon's
 *   active-task list stays empty across a successful preparation.
 */

const TRUSTED = {
  deviceId: 'device-1',
  agentRef: 'agent-1',
  profileId: 'profile-1',
  profileRevision: 'profile-rev-1',
} as const;

const LIMITS = validateInputPreparationLimits({
  revision: 'limits-rev-1',
  maxRequestBytes: 32_000,
  maxArtifactBytes: 256_000,
  maxScopeAggregateBytes: 512_000,
  maxInFlight: 4,
  maxCounterCallsPerScope: 16,
  counterTimeoutMs: 2_000,
  preparationDeadlineMs: 4_000,
  retentionMs: 60_000,
  retryHorizonMs: 30_000,
});

/** Authorizes exactly one trusted local record. Every other claim is refused. */
const authorityResolver: InputPreparationAuthorityResolver = {
  async resolveSource({ source }) { return { authorized: true, source }; },
  async resolveScope(claim) {
    if (
      claim.deviceId !== TRUSTED.deviceId ||
      claim.agentRef !== TRUSTED.agentRef ||
      claim.profileId !== TRUSTED.profileId
    ) {
      return { authorized: false, reason: 'unknown_device' };
    }
    if (claim.profileRevision !== TRUSTED.profileRevision) return { authorized: false, reason: 'profile_revision_drift' };
    return { authorized: true, grant: { agentMemory: 'none', scopeId: 'scope:device-1', ...claim } };
  },
};

interface RecordingCounter extends InputPreparationCounterAdapter {
  readonly calls: InputPreparationCounterRequestV1[];
}

function fixtureCounter(): RecordingCounter {
  const calls: InputPreparationCounterRequestV1[] = [];
  return {
    calls,
    async count(request: InputPreparationCounterRequestV1): Promise<InputPreparationCounterResultV1> {
      calls.push(request);
      return {
        method: 'fixture.tokenizer',
        methodVersion: '0',
        authority: 'test_fixture',
        value: 4_242,
        coverage: { covered: false, reason: 'offline fixture' },
        // Bound to the exact projection the adapter was handed: a count whose
        // projection nobody can name is refused before it is persisted.
        providerEvidence: {
          projectionDigest: createHash('sha256').update(request.counterProjection, 'utf8').digest('hex'),
          endpoint: request.target.endpoint,
          modelId: request.target.modelId,
          asserted: { httpStatus: 200, usageFields: { prompt_tokens: 4_242 }, responseDigest: 'e'.repeat(64) },
        },
      };
    },
  };
}

function preparationRequest(overrides: Partial<InputPreparationRequestV1> = {}): InputPreparationRequestV1 {
  return {
    format: INPUT_PREPARATION_REQUEST_FORMAT,
    version: INPUT_PREPARATION_VERSION,
    requestId: 'prep-1',
    policyRevision: LIMITS.revision,
    scope: { ...TRUSTED },
    source: { revision: 'src-rev-1', digest: 'src-digest-1' },
    selection: {
      model: {
        id: 'glm-4.6',
        name: 'GLM 4.6',
        api: 'openai-completions',
        provider: 'zai',
        baseUrl: 'https://api.z.ai/api/coding/paas/v4',
        reasoning: false,
        input: ['text'],
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200_000,
        maxTokens: 8_192,
      },
      options: { cacheRetention: 'none', maxTokens: 4_096 },
    },
    snapshot: {
      prompt: { systemPrompt: 'be precise\nprefer small diffs' },
      messages: [{ role: 'user', content: 'summarise the repository', timestamp: 1_700_000_000_000 }],
    },
    agentMemory: 'none', requiredToolsets: ['team'],
    ...overrides,
  };
}

async function tmpDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function requestInputPreparation(client: ControlClient, request: InputPreparationRequestV1): Promise<InputPreparationReceiptV1> {
  return (await client.request<InputPreparationResult>(INPUT_PREPARATION_PREPARE_METHOD, request)).receipt;
}

async function lookupInputPreparation(client: ControlClient, params: InputPreparationLookupParamsV1): Promise<InputPreparationReceiptV1> {
  return (await client.request<InputPreparationResult>(INPUT_PREPARATION_LOOKUP_METHOD, params)).receipt;
}

async function cancelInputPreparation(client: ControlClient, params: InputPreparationCancelParamsV1): Promise<InputPreparationReceiptV1> {
  return (await client.request<InputPreparationResult>(INPUT_PREPARATION_CANCEL_METHOD, params)).receipt;
}

async function controlErrorCode(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof ControlError) return error.code;
    throw error;
  }
  throw new Error('expected the control call to reject');
}

describe('B-P2 control surface: end to end over the real control socket', () => {
  let server: TestServer;
  let daemon: Daemon | undefined;
  let client: ControlClient | undefined;
  let counter: RecordingCounter;

  beforeEach(async () => {
    server = await TestServer.start();
    counter = fixtureCounter();
  });

  afterEach(async () => {
    client?.close();
    client = undefined;
    await daemon?.stop();
    daemon = undefined;
    await server.close();
  });

  async function start(options: { enabled: boolean; productId: string; adapters?: Parameters<typeof createTestDaemonWithAdapters>[1] }): Promise<{ storeDir: string; config: DaemonConfig }> {
    const storeDir = await tmpDir(`byok-prep-${options.productId}-store-`);
    const config: DaemonConfig = {
      localAgentRelease: { version: '0.0.0-test' },
      productName: 'Acme',
      productId: options.productId,
      serverUrl: server.url,
      agentHome: testAgentHomeConfig(),
      storeDir,
      mcpToolsets: { ...TOOLSETS },
      ...(options.enabled ? { inputPreparation: { limits: LIMITS, authorityResolver, counter } } : {}),
    };
    daemon = createTestDaemonWithAdapters(
      { agentHome: testAgentHomeConfig(), storage: { scratchRoot: testScratchRoot() }, ...config },
      options.adapters ?? [new StubRuntimeAdapter('pi')],
      options.adapters ? undefined : { inputPreparationCompiler: () => createPiInputPreparationCompiler(resolvePinnedPiRuntimeIdentity()) },
    );
    await daemon.pair('pairing-code');
    await daemon.start();
    const connected = await connectControlClient({ storeDir, productId: options.productId });
    if (!connected.ok) throw new Error(`expected a control endpoint: ${connected.reason}`);
    client = connected.client;
    return { storeDir, config };
  }

  it('declares only the versioned capability token, never the retired unversioned one', async () => {
    await start({ enabled: true, productId: 'acme-prep-token' });
    const hello = await server.waitFor((envelope) => envelope.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).toContain(AGENT_INPUT_PREPARATION_CAPABILITY);
    expect(AGENT_INPUT_PREPARATION_CAPABILITY).toBe(`agent-input-preparation-v${INPUT_PREPARATION_VERSION}`);
    expect(hello.payload.capabilities).not.toContain('agent-input-preparation');
  });

  it('starts with a leftover version-5 record log: only the preparation lane refuses, typed, and other tasks run', async () => {
    const productId = 'acme-prep-v5-log';
    const storeDir = await tmpDir(`byok-prep-${productId}-store-`);
    // A record log exactly as a pre-cut build left it.
    const logPath = path.join(storeDir, 'input-preparation', 'records.jsonl');
    await fs.mkdir(path.dirname(logPath), { recursive: true, mode: 0o700 });
    const leftover = `${JSON.stringify({
      format: 'byok.input-preparation.record',
      version: 5,
      recordId: 'r'.repeat(64),
      state: 'counted',
    })}\n`;
    await fs.writeFile(logPath, leftover, { mode: 0o600 });

    const adapter = new StubRuntimeAdapter('pi');
    daemon = createTestDaemonWithAdapters({ storage: { scratchRoot: testScratchRoot() },
      localAgentRelease: { version: '0.0.0-test' },
      productName: 'Acme',
      productId,
      serverUrl: server.url,
      agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      storeDir,
      mcpToolsets: { ...TOOLSETS },
      inputPreparation: { limits: LIMITS, authorityResolver, counter },
    }, [adapter], { inputPreparationCompiler: () => createPiInputPreparationCompiler(resolvePinnedPiRuntimeIdentity()) });
    await daemon.pair('pairing-code');
    // The daemon starts: the refusal is scoped to the lane, not to startup.
    await daemon.start();
    const connected = await connectControlClient({ storeDir, productId });
    if (!connected.ok) throw new Error(`expected a control endpoint: ${connected.reason}`);
    client = connected.client;

    // Every preparation verb refuses with the typed code, naming the log.
    for (const call of [
      () => requestInputPreparation(client!, preparationRequest()),
      () => lookupInputPreparation(client!, { requestId: 'prep-1', scope: { ...TRUSTED } }),
      () => cancelInputPreparation(client!, { requestId: 'prep-1', scope: { ...TRUSTED } }),
    ]) {
      const refusal = await call().then(() => undefined, (error: unknown) => error);
      expect(refusal).toBeInstanceOf(ControlError);
      expect((refusal as ControlError).code).toBe('input_preparation_record_log_unsupported');
      expect((refusal as ControlError).message).toContain(logPath);
    }
    // The lane is not advertised, so a cloud refuses to enqueue onto it.
    const hello = await server.waitFor((envelope) => envelope.type === 'conn.hello');
    if (hello.type !== 'conn.hello') throw new Error('unreachable');
    expect(hello.payload.capabilities).not.toContain(AGENT_INPUT_PREPARATION_CAPABILITY);
    // No migration, no read-forward, no deletion: the log is byte-identical.
    expect(await fs.readFile(logPath, 'utf8')).toBe(leftover);
    expect(counter.calls).toEqual([]);

    // An ordinary task still runs end to end.
    server.send(
      createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER,  instruction: 'do work' }, { taskId: 't-ordinary', seq: server.nextSeq() }),
    );
    await server.waitFor((envelope) => envelope.type === 'task.started');
    await vi.waitFor(() => expect(adapter.sessions).toHaveLength(1));
    adapter.sessions[0]!.emit({ type: 'turn_end' });
    await server.waitFor((envelope) => envelope.type === 'task.complete');
  });

  it('keeps the whole surface off when no inputPreparation section is configured', async () => {
    await start({ enabled: false, productId: 'acme-prep-off' });
    for (const method of [INPUT_PREPARATION_PREPARE_METHOD, INPUT_PREPARATION_LOOKUP_METHOD, INPUT_PREPARATION_CANCEL_METHOD]) {
      // Checked before the params are even parsed: a disabled daemon says
      // nothing about request shapes.
      expect(await controlErrorCode(client!.request(method, { nonsense: true }))).toBe('input_preparation_unconfigured');
    }
    expect(counter.calls).toEqual([]);
  });

  it('refuses a daemon whose configured limits policy is invalid, at construction', async () => {
    const storeDir = await tmpDir('byok-prep-badpolicy-store-');
    expect(() =>
      createTestDaemonWithAdapters(
        { storage: { scratchRoot: testScratchRoot() },
          localAgentRelease: { version: '0.0.0-test' },
          productName: 'Acme',
          productId: 'acme-prep-badpolicy',
          serverUrl: server.url,
          agentHome: testAgentHomeConfig(),
          storeDir,
          inputPreparation: {
            limits: { revision: 'r', maxRequestBytes: 0 } as never,
            authorityResolver,
            counter,
          },
        },
        [new StubRuntimeAdapter('pi')],
      ),
    ).toThrow(/maxRequestBytes must be a positive safe integer/u);
  });

  it('prepares an artifact with the real native compiler and creates no task, claim or Execution', async () => {
    const { storeDir } = await start({ enabled: true, productId: 'acme-prep-happy' });
    const receipt = await requestInputPreparation(client!, preparationRequest());

    expect(receipt.format).toBe('byok.input-preparation.receipt');
    expect(receipt.state).toBe('prepared');
    // The native compiler's own structural projection contract, carried
    // verbatim — not a label this SDK chose.
    expect(receipt.artifact?.projection.version).toBe(3);
    expect(receipt.artifact?.projection.kind).toBe('content_complete');
    expect(receipt.artifact?.projection.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(receipt.artifact?.residual).toEqual([]);
    for (const entry of receipt.artifact?.residual ?? []) {
      expect(typeof entry.key).toBe('string');
      expect(typeof entry.valueClass).toBe('string');
    }
    expect(receipt.artifact?.requestBytes).toBeGreaterThan(0);
    expect(receipt.binding.runtime.packageName).toBe('@earendil-works/pi-coding-agent');
    expect(receipt.binding.runtime.upstreamCommit).toMatch(/^[0-9a-f]{40}$/u);
    expect(receipt.binding.runtime.compilerVersion).toBe(4);
    // No permission mode is bound into a preparation.
    expect(receipt.binding).not.toHaveProperty('permissionMode');
    // The tools were OBSERVED from the configured toolset.
    expect(receipt.artifact?.toolNames).toEqual([
      'mcp__teamserver__echo',
      'mcp__teamserver__find_leads',
    ]);
    expect(receipt.artifact?.observationDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(receipt.artifact?.toolBindingDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(receipt.counter).toMatchObject({ authority: 'test_fixture', value: 4_242 });

    // A fixture count and an unruled residual set can
    // never be ready. `projection_unknown` is absent on purpose: the compiler
    // DID prove a content-complete projection, so what is missing is the Host's
    // accounting ruling, which this request deliberately does not carry.
    expect(receipt.ready).toBe(false);
    expect(receipt.readinessReasons).toEqual(
      expect.arrayContaining([
        'accounting_policy_missing',
        'counter_authority_not_production',
        'counter_coverage_incomplete',
      ]),
    );
    expect(receipt.readinessReasons).not.toContain('projection_unknown');

    // Task-free: nothing entered the runner.
    const status = await client!.request<{ activeTasks: unknown[]; runtimes: unknown[] }>('status');
    expect(status.activeTasks).toEqual([]);

    // The retained artifact is on disk, 0600, under the daemon's own store.
    const artifactDir = path.join(storeDir, 'input-preparation', 'artifacts');
    const files = await fs.readdir(artifactDir);
    expect(files).toHaveLength(1);
    const stat = await fs.stat(path.join(artifactDir, files[0]!));
    expect(stat.mode & 0o777).toBe(0o600);
  });

  it('prepares an artifact when the Host passes only a PiAdapter', async () => {
    const adapter = new PiAdapter();
    vi.spyOn(adapter, 'detect').mockResolvedValue({ kind: 'not-found' });
    vi.spyOn(adapter, 'runtimeEnvironment').mockResolvedValue(testRuntimeEnvironment());
    await start({ enabled: true, productId: 'acme-prep-adapter', adapters: [adapter] });

    expect((await requestInputPreparation(client!, preparationRequest())).state).toBe('prepared');
  });

  it('collects expired artifacts at daemon restart before any preparation RPC', async () => {
    const { storeDir, config } = await start({ enabled: true, productId: 'acme-prep-startup-gc' });
    await requestInputPreparation(client!, preparationRequest());
    client!.close();
    client = undefined;
    await daemon!.stop();
    const logPath = path.join(storeDir, 'input-preparation', 'records.jsonl');
    const lines = (await fs.readFile(logPath, 'utf8')).trim().split('\n').map((line) => ({
      ...JSON.parse(line), artifactExpiresAt: new Date(0).toISOString(), recordExpiresAt: new Date(1).toISOString(),
    }));
    await fs.writeFile(logPath, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
    daemon = createTestDaemonWithAdapters(
      { agentHome: testAgentHomeConfig(), storage: { scratchRoot: testScratchRoot() }, ...config },
      [new StubRuntimeAdapter('pi')],
      { inputPreparationCompiler: () => createPiInputPreparationCompiler(resolvePinnedPiRuntimeIdentity()) },
    );
    await daemon.start();
    expect(await fs.readdir(path.join(storeDir, 'input-preparation', 'artifacts'))).toEqual([]);
    expect(await fs.readFile(logPath, 'utf8')).toBe('');
    expect(counter.calls).toHaveLength(1);
  });

  it('answers lookup and cancel from the same durable record, and never across a scope', async () => {
    await start({ enabled: true, productId: 'acme-prep-scope' });
    const prepared = await requestInputPreparation(client!, preparationRequest());

    const looked = await lookupInputPreparation(client!, { requestId: 'prep-1', scope: { ...TRUSTED } });
    expect(looked.reference).toBe(prepared.reference);

    const foreign = { ...TRUSTED, deviceId: 'device-2' };
    expect(await controlErrorCode(lookupInputPreparation(client!, { requestId: 'prep-1', scope: foreign }))).toBe('scope_denied');
    expect(await controlErrorCode(cancelInputPreparation(client!, { requestId: 'prep-1', scope: foreign }))).toBe('scope_denied');

    // A scope the authority DOES trust but that has no such record is a plain
    // not-found, and cancelling a settled record is a no-op.
    expect(await controlErrorCode(lookupInputPreparation(client!, { requestId: 'prep-missing', scope: { ...TRUSTED } }))).toBe(
      'not_found',
    );
    expect((await cancelInputPreparation(client!, { requestId: 'prep-1', scope: { ...TRUSTED } })).state).toBe('prepared');
    expect(counter.calls).toHaveLength(1);
  });

  it('refuses a wrong device, Agent or profile revision before compiling or counting', async () => {
    await start({ enabled: true, productId: 'acme-prep-authz' });
    for (const scope of [
      { ...TRUSTED, deviceId: 'device-2' },
      { ...TRUSTED, agentRef: 'agent-2' },
      { ...TRUSTED, profileRevision: 'profile-rev-2' },
    ]) {
      expect(await controlErrorCode(requestInputPreparation(client!, preparationRequest({ scope })))).toBe('scope_denied');
    }
    expect(counter.calls).toEqual([]);
  });

  it('rejects an unknown field, a wrong format tag and a mismatched policy revision', async () => {
    await start({ enabled: true, productId: 'acme-prep-shape' });
    expect(
      await controlErrorCode(client!.request(INPUT_PREPARATION_PREPARE_METHOD, { ...preparationRequest(), extra: 1 })),
    ).toBe('bad_request');
    expect(
      await controlErrorCode(client!.request(INPUT_PREPARATION_PREPARE_METHOD, { ...preparationRequest(), format: 'other' })),
    ).toBe('bad_request');
    expect(
      await controlErrorCode(requestInputPreparation(client!, preparationRequest({ policyRevision: 'limits-rev-9' }))),
    ).toBe('policy_revision_mismatch');
    expect(counter.calls).toEqual([]);
  });

  it('rejects an input outside the declared first support set instead of filling the gap', async () => {
    await start({ enabled: true, productId: 'acme-prep-unsupported' });
    const base = preparationRequest();
    // A toolset this device does not configure is refused as unsupported
    // input: the daemon will not prepare a manifest it cannot observe, and it
    // will not silently prepare a smaller one.
    expect(
      await controlErrorCode(requestInputPreparation(client!, preparationRequest({ agentMemory: 'none', requiredToolsets: ['nonesuch'] }))),
    ).toBe('unsupported_input');
    expect(counter.calls).toEqual([]);

    // A caller-stated tool schema or executor map is refused by the wire gate
    // as bad_request: the model-visible manifest is a local observation on
    // the device.
    expect(
      await controlErrorCode(
        client!.request(INPUT_PREPARATION_PREPARE_METHOD, {
          ...base,
          snapshot: { ...base.snapshot, tools: [{ name: 'read', description: 'd', parameters: { type: 'object' } }] },
        }),
      ),
    ).toBe('bad_request');
    expect(
      await controlErrorCode(
        client!.request(INPUT_PREPARATION_PREPARE_METHOD, { ...base, toolExecutors: { read: 'exec:read@1' } }),
      ),
    ).toBe('bad_request');
    expect(counter.calls).toEqual([]);

    // An assistant message WITHOUT the host-canonical origin discriminant is
    // refused by the wire gate itself: it claims provenance this surface
    // cannot check, and the support set admits host-canonical text only.
    expect(
      await controlErrorCode(
        client!.request(INPUT_PREPARATION_PREPARE_METHOD, {
          ...base,
          snapshot: { ...base.snapshot, messages: [{ role: 'assistant', content: 'hi', timestamp: 1 }] },
        }),
      ),
    ).toBe('bad_request');
    // And host-canonical text that carries a fabricated provenance field is
    // refused the same way rather than having the field stripped.
    expect(
      await controlErrorCode(
        client!.request(INPUT_PREPARATION_PREPARE_METHOD, {
          ...base,
          snapshot: {
            ...base.snapshot,
            messages: [
              { role: 'assistant', origin: 'host_canonical', content: 'hi', timestamp: 1, usage: { input: 1 } },
            ],
          },
        }),
      ),
    ).toBe('bad_request');
  });

  it('is idempotent over the socket: a repeated call rereads the receipt without a second counter call', async () => {
    await start({ enabled: true, productId: 'acme-prep-idem' });
    const first = await requestInputPreparation(client!, preparationRequest());
    const second = await requestInputPreparation(client!, preparationRequest());
    expect(second.reference).toBe(first.reference);
    expect(second.counter).toEqual(first.counter);
    expect(counter.calls).toHaveLength(1);

    expect(
      await controlErrorCode(
        requestInputPreparation(client!, preparationRequest({ source: { revision: 'src-rev-2', digest: 'src-digest-2' } })),
      ),
    ).toBe('request_conflict');
    expect(counter.calls).toHaveLength(1);
  });

  it('never reaches compile, store or counter without the HMAC handshake', async () => {
    const { storeDir, config } = await start({ enabled: true, productId: 'acme-prep-unauth' });
    const endpoint = controlEndpointPath(config.productId, storeDir);

    // A raw socket that skips the handshake entirely and sends the request
    // frame straight away.
    const outcome = await new Promise<'closed' | 'answered'>((resolve) => {
      const socket = net.createConnection(endpoint);
      const reader = new NdjsonLineReader();
      socket.on('error', () => undefined);
      socket.once('connect', () => {
        socket.write(
          encodeFrame({ v: 1, id: 'x1', method: INPUT_PREPARATION_PREPARE_METHOD, params: preparationRequest() }),
        );
      });
      socket.on('data', (chunk: Buffer) => {
        for (const line of reader.push(chunk)) {
          const parsed = JSON.parse(line) as { id?: string };
          if (parsed.id === 'x1') {
            socket.destroy();
            resolve('answered');
            return;
          }
        }
      });
      socket.once('close', () => resolve('closed'));
    });

    expect(outcome).toBe('closed');
    expect(counter.calls).toEqual([]);
    const artifactDir = path.join(storeDir, 'input-preparation', 'artifacts');
    expect(await fs.readdir(artifactDir)).toEqual([]);
  });
});
