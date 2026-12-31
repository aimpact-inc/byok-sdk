import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { type AgentEvent, type Envelope, createEnvelope } from '@byok-sdk/wire';
import { AgentEgressController } from '../../../device/src/daemon/agent-egress-controller.js';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';
import { TaskRunner } from '../../../device/src/daemon/task-runner.js';
import { AgentHomeManager } from '../../../device/src/agent-home.js';
import {
  AgentSessionHandoffStore,
} from '../../../device/src/daemon/agent-session-handoff-store.js';
import { ApprovalRegistry } from '../../../device/src/daemon/approvals.js';
import { FRESH_OFFER } from '../../../device/src/__tests__/fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from '../../../device/src/__tests__/support/advertised-capabilities';
import { testExecutionScratch, testScratchOwner } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from '../../../device/src/__tests__/fixtures/activity-ingress';
import { RuntimeDisposalFailure } from '@byok-sdk/platform';
import { RuntimeStartupDisposalFailure } from '@byok-sdk/runtime';
import { projectRuntimeBoundaryFailure } from '@byok-sdk/runtime/internal';
import * as driver from '../adapters/opencode/opencode-driver';
import type { RawAcpSession } from '../adapters/acp-types';
import { opencodeRuntime } from '@botiverse/oar/runtimes/opencode';
import { driverAdapterFromRuntime } from '@byok-sdk/device/internal';
import { OpenCodeAdapter } from '../adapters/opencode/opencode-adapter';
import { OPENCODE_RUNTIME_CAPABILITIES } from '../adapters/opencode/opencode-capabilities';
import { opencodeVersionToken } from '../adapters/opencode/opencode-version';
import { resolveOpenCodeBin } from '../adapters/opencode/resolve-bin';
import { createRuntimes } from '../adapters/runtime-adapters';
import { resolveRuntimeInvocation } from '../adapters/runtime-invocation';
import { npmNodeShim } from './fixtures/npm-node-shim';
import { check, defineRuntimeCases } from './runtime-contract/contract';
import { startPreparedOperation } from './fixtures/prepared-operation';
import { captureProcessIdentity, expectProcessNotLive, type ProcessIdentity } from '../../../platform/src/__tests__/support/process-liveness';
import { validateRuntimeDetectResult } from '@byok-sdk/runtime/internal';
import type { MessageDraftDelta } from '@byok-sdk/runtime';
import type { DriverSession } from '../adapters/runtime-session.js';

const OPENCODE_TARGET = { lane: 'harness', harnessId: 'opencode', selection: { mode: 'device-default' } } as const;

const fake = path.join(import.meta.dirname, 'fixtures/fake-acp-agent.mjs');
const models = ['fixture/first', 'fixture/next', 'fixture/third'];
const TASK_MODEL_TARGET = { lane: 'harness', harnessId: 'opencode', selection: { mode: 'adapter-model', modelId: 'fixture/task' } } as const;
const sessions: DriverSession[] = [];
const runtime = opencodeRuntime.withPlacement('isolated');

// Keep a real npm session and inject failures at the API BYOK actually owns.
async function interceptSession(patch: (raw: RawAcpSession) => Partial<RawAcpSession>) {
  const installed = await driver.openCodeDriver();
  return vi.spyOn(driver, 'openCodeDriver').mockResolvedValue({
    ...installed,
    async openSession(...args) {
      const raw = await installed.openSession(...args);
      return Object.assign(Object.create(raw), patch(raw));
    },
  });
}
const dirs: string[] = [];
afterEach(async () => {
  for (const session of sessions.splice(0)) await session.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
function setup(version = '1.18.35', extra: Record<string, string> = {}, options: { versionPolicy?: import('@byok-sdk/runtime').RuntimeVersionPolicy | null } = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'oc-'));
  dirs.push(cwd);
  const log = path.join(cwd, 'log');
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', FAKE_ACP_VERSION: version, FAKE_ACP_OPENCODE: '1', FAKE_ACP_SESSION_ID: 'ses_opencode_fixture', FAKE_ACP_LOG: log, FAKE_ACP_LISTED_CWD: cwd, ...extra };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  const versionPolicy = options.versionPolicy === null ? undefined : (options.versionPolicy ?? { minimumVersion: '1.18.35' });
  const adapter = new OpenCodeAdapter({
    models, resolveBin: () => ({ command: fake, source: 'env' }), runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_ACP_*'] },
    ...(versionPolicy === undefined ? {} : { versionPolicy }),
  });
  const facts = (): Array<Record<string, any>> => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const start = async (instruction: string, sessionRef?: string, mcpServers?: { host: { command: string } }) => {
    const session = await startPreparedOperation(adapter, { target: OPENCODE_TARGET, instruction, ...(sessionRef === undefined ? {} : { sessionRef }) }, { workspaceDir: cwd, env, ...(mcpServers === undefined ? {} : { mcpServers }) });
    sessions.push(session);
    return session;
  };
  return { cwd, env, log, adapter, facts, start };
}

it('shares the OpenCode initialize budget across queued starts and reports retryable startup failures', async () => {
  const box = setup();
  const home = path.join(box.cwd, 'filtered-home');
  const data = path.join(home, '.local', 'share');
  const gate = path.join(box.cwd, 'initialized');
  vi.stubEnv('XDG_DATA_HOME', path.join(box.cwd, 'ambient-data'));
  const start = (env: Record<string, string>, signal?: AbortSignal) => startPreparedOperation(
    box.adapter, { target: OPENCODE_TARGET, instruction: 'hello' },
    { workspaceDir: box.cwd, env: { ...box.env, ...env }, ...(signal === undefined ? {} : { signal }) },
  ).then(session => { sessions.push(session); return session; });
  const owner = start({ HOME: home, USERPROFILE: home, FAKE_ACP_INITIALIZE_GATE: gate });
  try {
    await vi.waitFor(() => expect(box.facts().filter(f => f.kind === 'initialize')).toHaveLength(1), { timeout: 5000 });
    const other = await start({ XDG_DATA_HOME: path.join(box.cwd, 'other-data') });
    await other.close();
    const nativeTimeout = globalThis.setTimeout;
    const timeouts = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) =>
      nativeTimeout(fn, ms === 60_000 ? 15 : ms, ...args));
    try {
      await expect(start({ XDG_DATA_HOME: data })).rejects.toMatchObject({
        phase: 'start', retry: 'retryable', failure: { class: 'unknown' },
        cause: { kind: 'timeout', method: 'startup queue', timeoutMs: 60_000 },
      });
    } finally { timeouts.mockRestore(); }
    const controller = new AbortController();
    const queued = Promise.withResolvers<void>();
    const queueTimer = vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms, ...args) => {
      if (ms === 60_000) queued.resolve();
      return nativeTimeout(fn, ms, ...args);
    });
    try {
      const cancelled = expect(start({ XDG_DATA_HOME: data }, controller.signal)).rejects.toMatchObject({ phase: 'start' });
      await queued.promise;
      controller.abort();
      await cancelled;
    } finally { queueTimer.mockRestore(); }
    expect(box.facts().filter(f => f.kind === 'initialize')).toHaveLength(2);
    expect(existsSync(data)).toBe(false);
  } finally {
    writeFileSync(gate, 'release');
    await owner;
  }
  await start({ XDG_DATA_HOME: data });
  expect(box.facts().filter(f => f.kind === 'initialize')).toHaveLength(3);
});

it('keeps non-ENOENT OpenCode data directory failures typed and path-free', async () => {
  const box = setup();
  const file = path.join(box.cwd, 'non-directory');
  writeFileSync(file, 'fixture');
  box.env.XDG_DATA_HOME = file;
  await expect(box.start('hello')).rejects.toMatchObject({
    phase: 'start', retry: 'retryable', failure: { class: 'unknown' }, cause: { kind: 'startup_directory' },
    message: 'OpenCode could not resolve its startup data directory',
  });
  expect(existsSync(box.log)).toBe(false);
});

async function collect(session: DriverSession) {
  const events: AgentEvent[] = [];
  for await (const event of session.events) events.push(event as AgentEvent);
  return events;
}

it.each([
  ['1.18.35', '1.18.35'], ['opencode v2.0.26', '2.0.26'], ['1.19.5', '1.19.5'], ['opencode v2.3.0', '2.3.0'],
  ['1.18.34', '1.18.34'], ['2.0.25', '2.0.25'], ['2.0.26-rc.1', '2.0.26-rc.1'],
  ['opencode v3.0.0', undefined], ['garbage 1.18.35', undefined], ['1.18.35\n2.0.26', undefined],
])('normalizes a complete release version %s from a supported major', (raw, expected) => expect(opencodeVersionToken(raw)).toBe(expected));

it.each([
  ['1.18.34', '1.18.35'], ['2.0.25', '2.0.26'], ['2.0.26-rc.1', '2.0.26'],
])('reports %s below the native ACP floor %s when Host lowers versionPolicy', async (installedVersion, requiredVersion) => {
  const { adapter } = setup(installedVersion, {}, { versionPolicy: { minimumVersion: '1.0.0' } });
  await expect(adapter.detect()).resolves.toEqual({
    kind: 'refused', reason: 'version_unsupported', unsupportedVersion: { installedVersion, requiredVersion },
  });
});

it.each(['1.19.4', '1.18.35'])('refuses %s below the default SDK minimum 1.19.5', async installedVersion => {
  const { adapter } = setup(installedVersion, {}, { versionPolicy: null });
  await expect(adapter.detect()).resolves.toEqual({
    kind: 'refused', reason: 'version_unsupported', unsupportedVersion: { installedVersion, requiredVersion: '1.19.5' },
  });
});

it.each(['1.19.5', '2.2.6', '2.3.0'])('allows %s at or above the default SDK minimum 1.19.5', async version => {
  const { adapter } = setup(version, {}, { versionPolicy: null });
  await expect(adapter.detect()).resolves.toMatchObject({
    kind: 'available', version, versionVerdict: { state: 'allow', minimumVersion: '1.19.5' },
  });
});

it.each(['1.18.35', '2.0.26'])('detects %s at its ACP floor under a Host-lowered versionPolicy', async version => {
  const { adapter } = setup(version);
  await expect(adapter.detect()).resolves.toMatchObject({ kind: 'available', version });
});

it('#2469: detect(signal) rethrows a pre-aborted reason', async () => {
  const { adapter } = setup();
  const reason = new Error('offer cancelled');
  await expect(adapter.detect(AbortSignal.abort(reason))).rejects.toBe(reason);
});

it('#2469: prepare() reuses the admission observation of the same executable and otherwise probes afresh', async () => {
  const box = setup();
  const log = path.join(box.cwd, 'probes');
  vi.stubEnv('FAKE_ACP_PROBE_LOG', log);
  const probes = () => {
    const lines = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    rmSync(log, { force: true });
    return lines;
  };
  const detected = await box.adapter.detect();
  if (detected.kind !== 'available') throw new Error('fixture opencode is unavailable');
  expect(probes()).toEqual(['--version']);
  const input = { offer: { target: OPENCODE_TARGET, instruction: 'x' }, descriptor: box.adapter.driverDescriptor, requiredToolsetIds: [] };
  expect(await box.adapter.prepare({ ...input, detected })).toMatchObject({ kind: 'prepared', detected: { version: '1.18.35' } });
  expect(probes()).toEqual([]);
  expect(await box.adapter.prepare({ ...input, detected: { ...detected, executableSource: 'path' } })).toMatchObject({ kind: 'prepared' });
  expect(probes()).toEqual(['--version']);
  expect(await box.adapter.prepare(input)).toMatchObject({ kind: 'prepared' });
  expect(probes()).toEqual(['--version']);
  // A plain object never skips the version floor.
  vi.stubEnv('FAKE_ACP_VERSION', '1.18.34');
  expect(await box.adapter.prepare({ ...input, detected: { kind: 'available', version: '1.18.35', executableSource: 'config' } }))
    .toEqual({ kind: 'reject', reason: 'opencode installation refused: refused', retryable: false });
});

for (const version of ['1.18.35', 'opencode v2.0.26']) {
  defineRuntimeCases(`OpenCode ${version} replay contract`, {
    'open.model.resume': ['passes the Host model, checks readback and resumes only in the original cwd', check(async () => {
      const box = setup(version);
      const first = await box.start('hello');
      expect((await collect(first)).at(-1)).toEqual({ type: 'turn_end' });
      await first.close();
      const second = await box.start('hello', first.sessionRef);
      expect(second.sessionRef).toBe('ses_opencode_fixture');
      expect(second.sessionRef).toBe(first.sessionRef);
      expect(await collect(second)).not.toContainEqual({ type: 'progress', text: 'historical replay' });
      expect(box.facts().filter(fact => fact.kind === 'config').map(fact => fact.params.value)).toEqual([models[0], models[0]]);
      expect(box.facts().find(fact => fact.kind === 'open' && fact.method === 'session/resume')).toBeDefined();
      const wrong = path.join(box.cwd, 'elsewhere');
      box.env.FAKE_ACP_LISTED_CWD = wrong;
      await expect(box.start('hello', first.sessionRef)).rejects.toMatchObject({
        name: 'RuntimeExecutionFailure', phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' },
        message: 'the session was saved in a different directory and this runtime resumes it only there',
      });
      expect(box.facts().filter(fact => fact.kind === 'open' && fact.method === 'session/resume')).toHaveLength(1);
      expect(box.facts().filter(fact => fact.kind === 'prompt')).toHaveLength(2);
    })],
    'model.mismatch': ['refuses a differing native readback before any prompt', check(async () => {
      const box = setup(version, { FAKE_ACP_MODEL_READBACK: 'fixture/wrong' });
      await expect(box.start('hello')).rejects.toThrow(/readback/);
      expect(box.facts().some(fact => fact.kind === 'prompt')).toBe(false);
    })],
    'model.fallback': ['retries only the next Host candidate and records the switch', check(async () => {
      const box = setup(version);
      const gate = path.join(box.cwd, 'release-rate-limit');
      box.env.FAKE_ACP_SESSION_STORE = path.join(box.cwd, 'native-session.json');
      box.env.FAKE_ACP_RATE_GATE = gate;
      const session = await box.start('opencode-limit', undefined, { host: { command: 'fixture-mcp' } });
      const published = session.sessionRef;
      writeFileSync(gate, 'release');
      const events = await collect(session);
      expect(session.sessionRef).toBe(published);
      expect(box.facts().filter(fact => fact.kind === 'native-session').map(fact => fact.sessionId)).toEqual([published]);
      expect(box.facts().filter(fact => fact.kind === 'open' && fact.method === 'session/resume').map(fact => fact.params.sessionId)).toEqual([published]);
      expect(box.facts().filter(fact => fact.kind === 'open').map(fact => fact.params.mcpServers)).toEqual([
        [{ name: 'host', command: 'fixture-mcp', args: [], env: [] }], [{ name: 'host', command: 'fixture-mcp', args: [], env: [] }],
      ]);
      const switchEvent = events.find(event => event.type === 'error');
      expect(switchEvent?.type === 'error' && JSON.parse(switchEvent.message)).toEqual({ event: 'model_switch', from: models[0], to: models[1], reason: 'rate_limited' });
      expect(events).toContainEqual({ type: 'progress', text: 'fallback reply' });
      expect(box.facts().filter(fact => fact.kind === 'config').map(fact => fact.params.value)).toEqual(models.slice(0, 2));
    })],
    'permissions.cancel': ['declines unsupported permission requests and cancellation settles', check(async () => {
      const box = setup(version);
      await collect(await box.start('permission'));
      expect(box.facts().find(fact => fact.kind === 'permission')?.reply).toEqual({ outcome: { outcome: 'cancelled' } });
      const held = await box.start('hold');
      if (version.startsWith('1.')) {
        await held.steer('change direction');
        await vi.waitFor(() => expect(box.facts().some(fact => fact.kind === 'prompt' && fact.text === 'change direction')).toBe(true));
      } else {
        await expect(held.steer('no')).rejects.toMatchObject({ name: 'SteerUnsupportedError' });
      }
      await held.interrupt();
      expect((await collect(held)).at(-1)).toEqual({ type: 'turn_end' });
      await held.close();
    })],
  });
}

it.each(['opencode-limit-always', 'opencode-limit-after-output', 'opencode-limit-after-thought', 'opencode-limit-after-tool'])('bounds fallback for %s', async instruction => {
  const box = setup();
  // Reproduce OAR delivering the error before notifications from the same read.
  const installed = await driver.openCodeDriver();
  vi.spyOn(driver, 'openCodeDriver').mockResolvedValue({
    ...installed,
    observe(raw, receive, exit) {
      const pending: Parameters<typeof receive>[0][] = [];
      let ended = false;
      installed.observe(raw, record => {
        const type = (record.body as { type?: string })?.type;
        if (!ended && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(type ?? '')) {
          pending.push(record);
          return;
        }
        receive(record);
        if (type === 'session/prompt/error') {
          ended = true;
          pending.splice(0).forEach(receive);
        }
      }, exit);
    },
  });
  const session = await box.start(instruction);
  const events: AgentEvent[] = [];
  await expect((async () => {
    for await (const event of session.events) events.push(event as AgentEvent);
  })()).rejects.toMatchObject({ failure: { class: 'rate_limited' } });
  if (instruction === 'opencode-limit-after-output') expect(events).toEqual([{ type: 'progress', text: 'already emitted' }]);
  if (instruction !== 'opencode-limit-always') expect(events.some(event => event.type === 'error')).toBe(false);
  expect(box.facts().filter(fact => fact.kind === 'config')).toHaveLength(instruction === 'opencode-limit-always' ? 2 : 1);
});

it('keeps v2 child calls distinct and execute opaque, and emits only native usage', async () => {
  const box = setup('opencode v2.0.26');
  const events = await collect(await box.start('opencode-child'));
  expect(events.filter(event => event.type === 'tool_use')).toEqual([
    { type: 'tool_use', tool: 'shell', toolCallId: 'same-id', input: { code: 'host.lookup()' } },
    { type: 'tool_use', tool: 'execute', toolCallId: 'native-child:same-id', agentPath: ['native-child'], input: { code: 'host.lookup()' } },
  ]);
  expect(events).toContainEqual({ type: 'usage', contextTokens: 321, contextWindow: 1000 });
  expect(events.filter(event => event.type === 'progress')).toEqual([
    { type: 'progress', text: 'child private text', agentPath: ['native-child'] },
    { type: 'progress', text: 'done' },
  ]);
  expect(events.filter(event => event.type === 'turn_end')).toEqual([{ type: 'turn_end' }]);
});

// #2188: 2.2.7 is the standard channel (no child-session-updates, as OAR 0.103 opened 2.3.0); 2.3.0 is child_update with OAR's fence.
it('delivers the same background child events on both OpenCode child channels and none after the root answer', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const runs: AgentEvent[][] = [];
    for (const version of ['opencode v2.2.7', 'opencode v2.3.0']) {
      const box = setup(version);
      runs.push(await collect(await box.start('opencode-background-child')));
      expect(box.facts().find(fact => fact.kind === 'initialize')?.params.clientCapabilities._meta?.['opencode/child-session-updates']).toBe(version.endsWith('2.3.0') ? true : undefined);
    }
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[0]).toEqual([
      { type: 'tool_use', tool: 'read', toolCallId: 'ses_bg_child:ses_bg_child:in-call', agentPath: ['ses_bg_child'], input: { filePath: 'in-call.md' } },
      { type: 'tool_result', tool: 'read', toolCallId: 'ses_bg_child:ses_bg_child:in-call', agentPath: ['ses_bg_child'], output: [{ type: 'text', text: 'in-call read' }] },
      { type: 'progress', text: 'done' },
      { type: 'turn_end' },
    ]);
    expect(warn.mock.calls.filter(([line]) => String(line).includes('opencode child ses_bg_child update after the root prompt answer'))).toHaveLength(2);
  } finally { warn.mockRestore(); }
});

it.each(['appendSystemPrompt', 'systemPrompt'] as const)('refuses v2 %s before launch', async option => {
  const box = setup('opencode v2.0.26');
  await expect(runtime.session(
    { kind: 'available', via: 'executable', command: fake, version: '2.0.26' },
    { cwd: box.cwd, env: box.env, [option]: 'required persona' },
  )).rejects.toMatchObject({ option });
  expect(existsSync(box.log)).toBe(false);
});

it('cleans a detached descendant before reporting success', async () => {
  const box = setup();
  const pidFile = path.join(box.cwd, 'daemon.pid');
  let daemon: ProcessIdentity | undefined;
  await interceptSession(raw => ({ dispose: async () => {
    daemon ??= captureProcessIdentity(Number(readFileSync(pidFile, 'utf8')));
    await raw.dispose();
  } }));
  await collect(await box.start(`agy-daemon:${pidFile}`));
  if (daemon === undefined) throw new Error('The descendant was never observed before disposal');
  expectProcessNotLive(daemon);
});

it('distinguishes declared v1 steering from v2 negotiation', async () => {
  expect(await setup().adapter.detect()).toMatchObject({ kind: 'available', sessionCapabilities: { steer: true } });
  const box = setup('opencode v2.3.0', { FAKE_ACP_STEERING: '1', FAKE_ACP_IMAGES: '1' });
  expect(await box.adapter.detect()).toMatchObject({ kind: 'available', sessionCapabilities: {} });
  const session = await box.start('hold');
  expect(session.capabilities?.images).toBe(true);
  await session.steer('change direction');
  expect(box.facts().find(fact => fact.kind === 'steer')?.params.prompt).toEqual([{ type: 'text', text: 'change direction' }]);
  await session.interrupt();
});

it('registers an opt-in adapter with truthful capabilities', async () => {
  const box = setup();
  const [adapter] = createRuntimes({ runtimeAllowlist: ['opencode'], runtimes: { opencode: { models, executable: fake } } });
  expect((adapter as OpenCodeAdapter).driverDescriptor).toEqual(expect.objectContaining({ id: 'opencode', platforms: ['darwin', 'win32'], capabilities: OPENCODE_RUNTIME_CAPABILITIES, versionPolicy: { minimumVersion: '1.19.5' } }));
  expect(validateRuntimeDetectResult(await box.adapter.detect())).toMatchObject({ kind: 'available', version: '1.18.35', rawVersion: '1.18.35\n', executableSource: 'config' });
  expect(OPENCODE_RUNTIME_CAPABILITIES.mcpToolsets).toBe(true);
});

it.each([undefined, 'ses_opencode_fixture'])('applies OpenCode task options and never falls back from a task model (resume=%s)', async sessionRef => {
  const box = setup('1.19.5', { FAKE_ACP_EFFORT_MENU: '1', OPENAI_API_KEY: 'host-key' });
  const adapter = new OpenCodeAdapter({ models: [...models, 'fixture/task'], resolveBin: () => ({ command: fake, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_ACP_*'] }, versionPolicy: { minimumVersion: '1.18.35' } });
  const session = await startPreparedOperation(adapter, { target: TASK_MODEL_TARGET, effort: 'high',
    instruction: 'opencode-limit-always', sessionRef }, { workspaceDir: box.cwd, env: box.env });
  sessions.push(session);
  await expect(collect(session)).rejects.toMatchObject({ retry: 'non-retryable', failure: { class: 'rate_limited' } });
  expect(box.facts().filter(row => row.kind === 'config').map(row => row.params.value)).toEqual(['fixture/task', 'high']);
  expect(box.facts().filter(row => row.kind === 'open')).toHaveLength(1);
  expect(box.facts().find(row => row.kind === 'start')?.env).not.toHaveProperty('OPENAI_API_KEY');
});

it('uses an explicit model without a configured list and keeps native model refusal typed', async () => {
  const box = setup('opencode v2.3.0', { FAKE_ACP_REFUSE_MODEL: 'fixture/task' });
  const [adapter] = createRuntimes({ runtimeAllowlist: ['opencode'], runtimes: { opencode: { executable: fake,
    runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_ACP_*'] } } } });
  expect((adapter as OpenCodeAdapter).driverDescriptor.selectionModes).toEqual(['adapter-model']);
  await expect(startPreparedOperation(adapter as OpenCodeAdapter, { target: TASK_MODEL_TARGET, instruction: 'hello' }, { workspaceDir: box.cwd, env: box.env }))
    .rejects.toMatchObject({ phase: 'start', failure: { class: 'model_unavailable' } });
});

it('rejects omitted or out-of-list models before probing the installation', async () => {
  const resolveBin = vi.fn(() => ({ command: fake, source: 'env' as const }));
  const dynamic = new OpenCodeAdapter({ resolveBin });
  const fixed = new OpenCodeAdapter({ models, resolveBin });
  expect(fixed.driverDescriptor.defaultModelModes).toEqual(['adapter-model']);
  await expect(dynamic.prepare({ offer: { target: OPENCODE_TARGET, instruction: 'test' }, descriptor: dynamic.driverDescriptor, requiredToolsetIds: [] }))
    .resolves.toMatchObject({ kind: 'reject', code: 'invalid_request' });
  await expect(fixed.prepare({ offer: { target: TASK_MODEL_TARGET, instruction: 'test' }, descriptor: fixed.driverDescriptor, requiredToolsetIds: [] }))
    .resolves.toMatchObject({ kind: 'reject', code: 'model_unavailable' });
  expect(resolveBin).not.toHaveBeenCalled();
});

it.each(['1.19.5', 'opencode v2.3.0'])('passes admitted MCP servers on new and resumed %s sessions', async version => {
  const box = setup(version);
  const server = { command: '/fixture/mcp', args: ['--stdio'], env: { TASK_SECRET: 'fixture-secret' } };
  const resources = { workspaceDir: box.cwd, env: box.env, mcpServers: { host: server } };
  const first = await startPreparedOperation(box.adapter, { target: OPENCODE_TARGET, instruction: 'hello' }, resources); sessions.push(first);
  await collect(first); await first.close();
  const second = await startPreparedOperation(box.adapter, { target: OPENCODE_TARGET, instruction: 'hello', sessionRef: first.sessionRef }, resources); sessions.push(second);
  await collect(second);
  const opens = box.facts().filter(fact => fact.kind === 'open');
  expect(opens.map(fact => fact.method)).toEqual(['session/new', 'session/resume']);
  for (const open of opens) expect(open.params.mcpServers).toEqual([{ name: 'host', command: server.command, args: server.args, env: [{ name: 'TASK_SECRET', value: 'fixture-secret' }] }]);
});

it.each(['1.19.5', 'opencode v2.3.0'])('uses MCP servers supplied at start on %s', async version => {
  const box = setup(version);
  const prepare = box.adapter.prepare.bind(box.adapter);
  vi.spyOn(box.adapter, 'prepare').mockImplementation(async input => {
    const prepared = await prepare(input);
    if (prepared.kind === 'reject') return prepared;
    const start = prepared.operation.start;
    return { ...prepared, operation: { ...prepared.operation, start: input => start({ ...input,
      mcpServers: { late: { command: 'late-mcp', env: { TOKEN: 'late-secret' } } },
    }) } };
  });
  const session = await startPreparedOperation(box.adapter, { target: OPENCODE_TARGET, instruction: 'hello' }, {
    workspaceDir: box.cwd, env: box.env, mcpServers: { admitted: { command: 'admitted-mcp' } },
  });
  sessions.push(session); await collect(session);
  expect(box.facts().find(fact => fact.kind === 'open')?.params.mcpServers).toEqual([
    { name: 'late', command: 'late-mcp', args: [], env: [{ name: 'TOKEN', value: 'late-secret' }] },
  ]);
});

it.each([{ '': { command: 'server' } }, { host: { command: '' } }, { host: { command: 'server', env: { KEY: null } } }])('rejects malformed MCP authority during preparation', async mcpServers => {
  const box = setup(); const result = await box.adapter.prepare({ offer: { target: OPENCODE_TARGET, instruction: 'hello' }, descriptor: box.adapter.driverDescriptor, requiredToolsetIds: [], mcpServers: mcpServers as any });
  expect(result).toMatchObject({ kind: 'reject', retryable: false }); expect(existsSync(box.log)).toBe(false);
});

it('resolves a PATH executable, then the installer location, without configuration reads', () => {
  const box = setup();
  const bin = path.join(box.cwd, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  writeFileSync(bin, '', { mode: 0o700 });
  expect(resolveOpenCodeBin({ PATH: box.cwd, HOME: box.cwd }).command).toBe(bin);
});

it('uses the exact npm command-shim entry and node through the owned-process invocation contract', () => {
  const shim = 'C:\\npm\\opencode.cmd';
  const node = 'C:\\npm\\node.exe';
  expect(resolveRuntimeInvocation(shim, { platform: 'win32', env: {}, isFile: file => [shim, node].includes(file), isExecutable: () => false, readFile: () => npmNodeShim('node_modules\\@opencode\\cli\\bin\\opencode.js') })).toEqual({
    command: node, args: ['C:\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.js'], executable: shim,
  });
});

it('retains the v1 appended-persona overlay and removes its private instruction file on disposal', async () => {
  const box = setup();
  const raw = await runtime.session(
    { kind: 'available', via: 'executable', command: fake, version: '1.18.35' },
    { cwd: box.cwd, env: box.env, appendSystemPrompt: 'required persona {env:UNCHANGED}' },
  );
  try {
    const env = box.facts().find(fact => fact.kind === 'start')!.env;
    const file = JSON.parse(env.OPENCODE_CONFIG_CONTENT).instructions[0];
    expect(readFileSync(file, 'utf8')).toBe('required persona {env:UNCHANGED}');
    await raw.dispose();
    expect(existsSync(file)).toBe(false);
  } finally { await raw.dispose(); }
});

it('refuses to start when the manifest changes the admitted model', async () => {
  const box = setup();
  const prepare = box.adapter.prepare.bind(box.adapter);
  vi.spyOn(box.adapter, 'prepare').mockImplementation(async input => {
    const prepared = await prepare(input);
    if (prepared.kind === 'reject') return prepared;
    return { kind: 'prepared', operation: { start: start => prepared.operation.start({ ...start,
      manifest: { ...start.manifest, selection: { mode: 'adapter-model', modelId: models[1] } },
    }) } };
  });
  await expect(box.start('hello')).rejects.toThrow('manifest with different runtime selection');
  expect(existsSync(box.log)).toBe(false);
});

it('reports native model refusal after claim as task.fail', async () => {
  const box = setup('opencode v2.3.0', { FAKE_ACP_REFUSE_MODEL: 'fixture/task' });
  const adapter = new OpenCodeAdapter({ resolveBin: () => ({ command: fake, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_ACP_*'] } });
  const descriptor = adapter.driverDescriptor;
  vi.spyOn(adapter, 'driverDescriptor', 'get').mockReturnValue({ ...descriptor, platforms: [process.platform] });
  const sent: Envelope[] = [];
  const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }),
    getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
    adapters: [driverAdapterFromRuntime(adapter)!], agentHome: new AgentHomeManager({ hostStorageRoot: path.join(box.cwd, 'homes') }),
    agentSessionHandoffs: new AgentSessionHandoffStore(),
    deviceId: 'device-1', productId: 'opencode-test', storeDir: path.join(box.cwd, 'store'),
    send: envelope => { sent.push(envelope); }, approvalRegistry: new ApprovalRegistry(), runWithoutAsking: true,
    blobClient: { resolveInstruction: async () => { throw new Error('unused'); }, uploadArtifact: async () => { throw new Error('unused'); } },
  });
  try {
    await runner.handleEnvelope(createEnvelope('task.offer', { target: TASK_MODEL_TARGET,
      agentRef: { agentId: 'opencode-agent', profileRevision: 'r1' }, instruction: 'hello', agentMemory: 'none', ...FRESH_OFFER,
    }, { taskId: 'model-refusal', seq: 1 }));
    expect(sent.find(envelope => envelope.type === 'task.claim')?.payload, JSON.stringify(sent.map(({ type, payload }) => ({ type, payload })))).toMatchObject({ executor: { id: 'opencode' } });
    expect(sent.find(envelope => envelope.type === 'task.fail')?.payload).toMatchObject({ failure: { class: 'model_unavailable' } });
  } finally { await runner.shutdownActiveTasks('test cleanup'); }
});

it('refuses a v2 Agent-memory reader before launching ACP', async () => {
  const box = setup('opencode v2.0.26');
  await expect(startPreparedOperation(box.adapter, { target: OPENCODE_TARGET, instruction: 'reader' }, {
    workspaceDir: box.cwd, env: box.env, reader: { canonicalHome: box.cwd },
  })).rejects.toThrow(/transient instruction channel/);
  expect(existsSync(box.log)).toBe(false);
});

it('keeps the admitted native identity in task.complete and persisted terminal evidence after fallback', async () => {
  const box = setup();
  const gate = path.join(box.cwd, 'release-rate-limit');
  vi.stubEnv('FAKE_ACP_SESSION_STORE', path.join(box.cwd, 'native-session.json'));
  vi.stubEnv('FAKE_ACP_RATE_GATE', gate);
  const descriptor = box.adapter.driverDescriptor;
  vi.spyOn(box.adapter, 'driverDescriptor', 'get').mockReturnValue({ ...descriptor, platforms: [process.platform] });
  const sent: Envelope[] = [];
  const handoffs = new AgentSessionHandoffStore();
  const recorded = vi.spyOn(handoffs, 'recordTerminal');
  const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); }, advertisedCapabilities: advertiseEveryDeviceFlag, agentEgressPolicy: DEFAULT_AGENT_EGRESS_POLICY, agentEgress: new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }), getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement, scratchRoot: testScratchOwner(),
    adapters: [driverAdapterFromRuntime(box.adapter)!], agentHome: new AgentHomeManager({ hostStorageRoot: path.join(box.cwd, 'homes') }), agentSessionHandoffs: handoffs,
    deviceId: 'device-1', productId: 'opencode-test', storeDir: path.join(box.cwd, 'store'),
    send: envelope => { sent.push(envelope); }, approvalRegistry: new ApprovalRegistry(), runWithoutAsking: true,
    blobClient: { resolveInstruction: async () => { throw new Error('unused'); }, uploadArtifact: async () => { throw new Error('unused'); } },
  });
  try {
    await runner.handleEnvelope(createEnvelope('task.offer', { target: { lane: 'harness', harnessId: 'opencode', selection: { mode: 'device-default' } }, agentRef: { agentId: 'opencode-agent', profileRevision: 'r1' },
      instruction: 'opencode-limit', agentMemory: 'none', ...FRESH_OFFER }, { taskId: 'identity-fallback', seq: 1 }));
    expect(sent.some(envelope => envelope.type === 'task.started')).toBe(true);
    const published = box.facts().find(fact => fact.kind === 'native-session')!.sessionId;
    writeFileSync(gate, 'release');
    // The fallback starts a second native process, which takes over 1s on a busy macOS runner.
    await vi.waitFor(() => expect(sent.some(envelope => envelope.type === 'task.complete')).toBe(true), { timeout: 5_000 });
    const terminal = sent.find(envelope => envelope.type === 'task.complete')!;
    expect(terminal.payload).toMatchObject({ sessionRef: published, finalMessage: 'fallback reply' });
    expect(recorded).toHaveBeenCalledTimes(1);
    expect(recorded.mock.calls[0]![0].sessionRef).toBe(published);
    await expect(handoffs.get(recorded.mock.calls[0]![0])).resolves.toMatchObject({ sessionRef: published, terminalCause: 'complete' });
  } finally { await runner.shutdownActiveTasks('test cleanup'); }
});

it.each([
  ['1.18.35', 'resume'], ['1.18.35', 'model'],
  ['opencode v2.0.26', 'resume'], ['opencode v2.0.26', 'model'],
] as const)('preserves the original rate-limit failure when %s fallback %s RPC is refused', async (version, refusal) => {
  const box = setup(version, refusal === 'resume' ? { FAKE_ACP_REFUSE_RESUME: '1' } : { FAKE_ACP_REFUSE_MODEL: models[1]! });
  box.env.FAKE_ACP_SESSION_STORE = path.join(box.cwd, 'native-session.json');
  const events: AgentEvent[] = [];
  const session = await box.start('opencode-limit');
  const admitted = session.sessionRef;
  await expect((async () => { for await (const event of session.events) events.push(event as AgentEvent); })()).rejects.toMatchObject({
    message: 'Rate limit exceeded', phase: 'run', retry: 'non-retryable', failure: { class: 'rate_limited' },
  });
  expect(events).toEqual([]);
  expect(session.sessionRef).toBe(admitted);
  expect(box.facts().filter(fact => fact.kind === 'native-session').map(fact => fact.sessionId)).toEqual([admitted]);
  expect(box.facts().filter(fact => fact.kind === 'prompt')).toHaveLength(1);
});

// The class comes from data.errorName; a failure classified from its words is reported unknown and never switches models.
it.each([
  ['opencode-limit-text', 'Rate limit exceeded', 'unknown'],
  ['opencode-error:provider.free-limit|Free usage exceeded', 'Internal error: Free usage exceeded', 'quota'],
  ['opencode-error:provider.something-new|Rate limit exceeded', 'Internal error: Rate limit exceeded', 'unknown'],
  ['opencode-error:APIError|invalid x-api-key', 'Internal error: invalid x-api-key', 'unknown'],
] as const)('opencode %s fails as %s without switching models', async (prompt, message, failureClass) => {
  const box = setup('1.18.35');
  const session = await box.start(prompt);
  await expect((async () => { for await (const _event of session.events); })()).rejects.toMatchObject({
    message, phase: 'run', retry: 'non-retryable', failure: { class: failureClass },
  });
  expect(box.facts().filter(fact => fact.kind === 'prompt')).toHaveLength(1);
  expect(box.facts().some(fact => fact.kind === 'open' && fact.method === 'session/resume')).toBe(false);
});

it('classifies OpenCode process exits during start and a turn', async () => {
  const opening = setup('1.18.35', { FAKE_ACP_INITIALIZE: 'exit' });
  await expect(opening.start('hello')).rejects.toMatchObject({
    phase: 'start', retry: 'retryable', failure: { class: 'runtime_exited' },
  });
  vi.unstubAllEnvs();
  const running = setup();
  const session = await running.start('exit');
  await expect(collect(session)).rejects.toMatchObject({
    phase: 'run', retry: 'non-retryable', failure: { class: 'runtime_exited' },
  });
});

it('validates the shared session limits', () => {
  expect(() => new OpenCodeAdapter({ models, interruptTimeoutMs: 0.5 })).not.toThrow();
  expect(() => new OpenCodeAdapter({ models, maxRetainedBytes: 0 })).toThrow('invalid opencode retention budget');
});

it('normalizes startup failures to start while retaining native classification', async () => {
  for (const { env, failure } of [
    { env: { FAKE_ACP_INITIALIZE: 'error' }, failure: 'unknown' },
    { env: { FAKE_ACP_INITIALIZE: 'auth' }, failure: 'auth' },
    { env: { FAKE_ACP_MODEL_READBACK: 'fixture/wrong' }, failure: 'unknown' },
  ]) {
    const box = setup('1.18.35', env as Record<string, string>);
    const error = await box.start('hello').then(() => undefined, error => error);
    expect(error).toMatchObject({ phase: 'start', failure: { class: failure } });
    expect(projectRuntimeBoundaryFailure(error, 'start')).toMatchObject({ contractViolation: false, failure: { class: failure } });
  }
});

it('reports a refused abort without sending native cancel', async () => {
  const box = setup();
  let cancelledBeforeDispose: boolean | undefined;
  const spy = await interceptSession(raw => ({
    abort: async () => ({ response: { body: {
      kind: 'rejected', code: 'error', reason: 'Process table ps: timeout after 5000 ms',
    } } }),
    async dispose() {
      // OAR can issue its own cancellation when disposing an active turn.
      cancelledBeforeDispose = box.facts().some(fact => fact.kind === 'cancel');
      await raw.dispose();
    },
  }));
  const adapter = new OpenCodeAdapter({ models, interruptTimeoutMs: 1_000, resolveBin: () => ({ command: fake, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', pass: ['FAKE_ACP_*'] }, versionPolicy: { minimumVersion: '1.18.35' } });
  const session = await startPreparedOperation(adapter, { target: OPENCODE_TARGET, instruction: 'hold' }, { workspaceDir: box.cwd, env: box.env });
  sessions.push(session);
  await vi.waitFor(() => expect(box.facts().some(fact => fact.kind === 'prompt')).toBe(true));
  try {
    await expect(session.interrupt()).rejects.toMatchObject({ phase: 'run', retry: 'non-retryable',
      message: 'opencode interrupt refused: Process table ps: timeout after 5000 ms' });
    expect(cancelledBeforeDispose).toBe(false);
    expectProcessNotLive(box.facts().find(fact => fact.kind === 'start')!.pid);
  } finally { spy.mockRestore(); }
});

it('times out when the active prompt never answers cancellation', async () => {
  const box = setup();
  const session = await box.start('hold-silent');
  await vi.waitFor(() => expect(box.facts().some(fact => fact.kind === 'prompt')).toBe(true));
  await expect(session.interrupt()).rejects.toMatchObject({ phase: 'run', message: 'opencode interrupt timed out' });
  expect(box.facts().filter(fact => fact.kind === 'cancel')).toHaveLength(1);
});

it.each(['hello', 'hold'])('preserves the %s turn result when disposal exceeds the interrupt deadline', async instruction => {
  const box = setup();
  const gate = Promise.withResolvers<void>();
  let disposing = false;
  const spy = await interceptSession(raw => ({ dispose: async () => {
    disposing = true;
    await gate.promise;
    await raw.dispose();
  } }));
  try {
    const session = await box.start(instruction);
    if (instruction === 'hello') await vi.waitFor(() => expect(disposing).toBe(true));
    else await vi.waitFor(() => expect(box.facts().some(fact => fact.kind === 'prompt')).toBe(true));
    let settled = false;
    const interrupted = session.interrupt().then(() => undefined, error => error).finally(() => { settled = true; });
    await vi.waitFor(() => expect(disposing).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 1_100));
    expect(settled).toBe(false);
    gate.resolve();
    expect(await interrupted).toBeUndefined();
    expect((await collect(session)).at(-1)).toEqual({ type: 'turn_end' });
    await expect(session.interrupt()).resolves.toBeUndefined();
    expect(box.facts().filter(fact => fact.kind === 'cancel')).toHaveLength(instruction === 'hold' ? 1 : 0);
  } finally { gate.resolve(); spy.mockRestore(); }
});

it.each(['1.18.35', 'opencode v2.0.26'])('does not start fallback after interrupt during %s cleanup', async version => {
  const box = setup(version);
  const rateGate = path.join(box.cwd, 'release-rate-limit');
  box.env.FAKE_ACP_SESSION_STORE = path.join(box.cwd, 'native-session.json');
  box.env.FAKE_ACP_RATE_GATE = rateGate;
  const gate = Promise.withResolvers<void>();
  let disposing = false;
  const spy = await interceptSession(raw => ({ dispose: async () => {
    disposing = true;
    await gate.promise;
    await raw.dispose();
  } }));
  try {
    const session = await box.start('opencode-limit');
    await vi.waitFor(() => expect(box.facts().some(fact => fact.kind === 'prompt')).toBe(true));
    writeFileSync(rateGate, 'release');
    await vi.waitFor(() => expect(disposing).toBe(true));
    const interrupted = session.interrupt();
    gate.resolve();
    await expect(interrupted).resolves.toBeUndefined();
    const events: AgentEvent[] = [];
    let failure: unknown;
    try { for await (const event of session.events) events.push(event as AgentEvent); }
    catch (error) { failure = error; }
    expect(failure).toMatchObject({ phase: 'run', failure: { class: 'rate_limited' } });
    expect(events.some(event => event.type === 'error' && event.message.includes('model_switch'))).toBe(false);
    expect(box.facts().filter(fact => fact.kind === 'prompt')).toHaveLength(1);
    expect(box.facts().some(fact => fact.kind === 'cancel')).toBe(false);
  } finally { gate.resolve(); spy.mockRestore(); }
});

it('disposes the native session after running with a small retained-record budget', async () => {
  const box = setup();
  const adapter = new OpenCodeAdapter({ models, maxRetainedBytes: 1, resolveBin: () => ({ command: fake, source: 'env' }), versionPolicy: { minimumVersion: '1.18.35' } });
  const session = await startPreparedOperation(adapter, { target: OPENCODE_TARGET, instruction: 'hello' }, { workspaceDir: box.cwd, env: box.env });
  sessions.push(session);
  expect((await collect(session)).at(-1)).toEqual({ type: 'turn_end' });
  const started = box.facts().find(fact => fact.kind === 'start')!;
  expectProcessNotLive(started.pid);
});

it('retains startup cleanup for retry when npm disposal fails before signalling', async () => {
  const box = setup();
  const scratch = await testExecutionScratch();
  const release = vi.fn(() => scratch.release());
  let blocked = true;
  let owned: RawAcpSession | undefined;
  await interceptSession(raw => {
    owned = raw;
    return {
      prompt: async () => { throw new Error('opening prompt failed'); },
      dispose: async () => {
        if (blocked) throw new RuntimeDisposalFailure({ stage: 'signal', reason: 'injected signal failure' });
        await raw.dispose();
      },
    };
  });
  try {
    const error = await startPreparedOperation(box.adapter, { target: OPENCODE_TARGET, instruction: 'hello' },
      { workspaceDir: box.cwd, env: box.env, scratch: { ...scratch, release } }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(RuntimeStartupDisposalFailure);
    expect((error as RuntimeStartupDisposalFailure).cause).toMatchObject({ stage: 'signal' });
    expect(release).not.toHaveBeenCalled();
    await owned!.dispose();
    blocked = false;
    await (error as RuntimeStartupDisposalFailure).retryDisposal();
    expect(release).toHaveBeenCalledTimes(1);
    expect(box.facts().some(fact => fact.kind === 'prompt')).toBe(false);
    expectProcessNotLive(box.facts().find(fact => fact.kind === 'start')!.pid);
  } finally {
    blocked = false;
    await owned?.dispose();
    await scratch.release();
  }
});

it('shares concurrent close and retries a failed npm terminal cleanup', async () => {
  const box = setup();
  const gate = Promise.withResolvers<void>();
  let reclaims = 0;
  await interceptSession(raw => ({ dispose: async () => {
    if (++reclaims === 1) await gate.promise;
    await raw.dispose();
  } }));
  const session = await box.start('opencode-terminal-hang');
  try {
    await vi.waitFor(() => expect(box.facts().some(fact => fact.kind === 'terminal')).toBe(true));
    const concurrent = Promise.allSettled([session.close(), session.close()]);
    await vi.waitFor(() => expect(reclaims).toBe(1));
    gate.reject(new Error('temporary terminal reclaim failure'));
    expect((await concurrent).map(result => result.status)).toEqual(['rejected', 'rejected']);
    await session.close();
    expect(reclaims).toBe(2);
    await session.close();
    expect(reclaims).toBe(2);
  } finally {
    gate.resolve();
    await session.close();
  }
});

it.each(['status', 'input', 'completion'] as const)('buffers ACP tool input until %s', async branch => {
  const { AcpProjection } = await import('../adapters/acp-dialect');
  const { GrokProjection } = await import('../adapters/grok/projection');
  const { AgyProjection } = await import('../adapters/antigravity/projection');
  for (const projection of [new AcpProjection('root', { runtime: 'opencode', trackOutput: true }), new GrokProjection('root'), new AgyProjection('root', new Map())]) {
    const events: AgentEvent[] = [];
    const send = (update: Record<string, unknown>, derived: object[]) => projection.consume({ kind: 'frame', sessionId: 'root', agentPath: [], body: { native: { update }, events: derived } } as never, event => events.push(event as AgentEvent), () => {});
    send({ toolCallId: 'c', status: 'pending', rawInput: { cwd: '/repo' } }, [{ kind: 'tool_call_started', callId: 'c', tool: 'shell' }]);
    expect(events).toEqual([]);
    const input = { command: 'pwd', cwd: '/repo' };
    if (branch === 'input') send({ toolCallId: 'c', rawInput: input }, [{ kind: 'tool_call_input', callId: 'c', input: JSON.stringify(input) }]);
    else if (branch === 'status') send({ toolCallId: 'c', status: 'in_progress', rawInput: input }, []);
    else send({ toolCallId: 'c', status: 'completed', rawInput: input }, [{ kind: 'tool_call_input', callId: 'c', input: JSON.stringify(input) }, { kind: 'tool_call_ended', callId: 'c', result: 'ok' }]);
    expect(events[0]).toEqual({ type: 'tool_use', tool: 'shell', toolCallId: 'c', input });
    if (branch !== 'completion') send({ toolCallId: 'c', status: 'completed' }, [{ kind: 'tool_call_ended', callId: 'c', result: 'ok' }]);
    expect(events.map(event => event.type)).toEqual(['tool_use', 'tool_result']);
  }
});

it('emits dsh tool use when complete native arguments arrive', async () => {
  const { DshProjection } = await import('../adapters/dsh/projection');
  const projection = new DshProjection('root');
  const events: AgentEvent[] = [];
  projection.consume({ kind: 'frame', sessionId: 'root', agentPath: [], body: {
    native: { data: { arguments: '{"command":"sleep 600"}' } },
    events: [{ kind: 'tool_call_started', callId: 'c', tool: 'shell' }],
  } } as never, event => events.push(event), () => {});
  expect(events).toEqual([{ type: 'tool_use', tool: 'shell', toolCallId: 'c', input: { command: 'sleep 600' } }]);
});

it('preserves a dsh tool identity when redaction withholds its entire data object', async () => {
  const { DshProjection } = await import('../adapters/dsh/projection');
  const projection = new DshProjection('root');
  const emit = vi.fn();
  projection.consume({ kind: 'frame', seq: 1, sessionId: 'root', agentPath: [], body: {
    native: { data: '[redacted]' }, events: [{ kind: 'tool_call_started', callId: 'c', tool: 'shell' }],
  } }, emit, () => {});
  expect(emit).toHaveBeenCalledExactlyOnceWith({ type: 'tool_use', tool: 'shell', toolCallId: 'c' });
});

it('settles dsh and agy turns using private root membership when the recorded IDs collide', async () => {
  const { DshProjection } = await import('../adapters/dsh/projection');
  const { AgyProjection } = await import('../adapters/antigravity/projection');
  for (const projection of [new DshProjection('root-with-key'), new AgyProjection('root-with-key', new Map())]) {
    const outcome = vi.fn();
    const record = { kind: 'frame', seq: 1, sessionId: 'root-[redacted]', agentPath: [], body: {
      byokRoot: true, events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
    } };
    projection.consume({ ...record, body: { ...record.body, byokRoot: false } }, () => {}, outcome);
    expect(outcome).not.toHaveBeenCalled();
    projection.consume(record, () => {}, outcome);
    expect(outcome).toHaveBeenCalledExactlyOnceWith({ kind: 'completed' });
  }
});

it.each(['aborted', 'failed', 'completed'])('drains pending ACP calls once with their latest input when a turn is %s', async kind => {
  const { AcpProjection } = await import('../adapters/acp-dialect');
  const { GrokProjection } = await import('../adapters/grok/projection');
  const { AgyProjection } = await import('../adapters/antigravity/projection');
  for (const projection of [new AcpProjection('root', { runtime: 'opencode', trackOutput: true }), new GrokProjection('root'), new AgyProjection('root', new Map())]) {
    const events: AgentEvent[] = [];
    const emit = (event: AgentEvent | MessageDraftDelta) => { if (event.type !== 'message_draft_delta') events.push(event); };
    const send = (update: object, derived: object[]) => projection.consume({ kind: 'frame', sessionId: 'root', agentPath: [], body: { native: { update }, events: derived } } as never, emit,
      () => { expect(events.filter(event => event.type === 'tool_use')).toHaveLength(2); });
    send({ toolCallId: 'pending', status: 'pending', rawInput: {} }, [{ kind: 'tool_call_started', callId: 'pending', tool: 'shell' }]);
    const input = { command: 'pwd', cwd: '/repo' };
    send({ toolCallId: 'pending', status: 'pending', rawInput: input }, []);
    send({ toolCallId: 'running', status: 'in_progress', rawInput: input }, [{ kind: 'tool_call_started', callId: 'running', tool: 'shell' }]);
    send({}, [{ kind: 'turn_ended', outcome: { kind } }]);
    send({}, [{ kind: 'turn_ended', outcome: { kind } }]);
    expect(events.filter(event => event.type === 'tool_use')).toEqual([
      { type: 'tool_use', tool: 'shell', toolCallId: 'running', input },
      { type: 'tool_use', tool: 'shell', toolCallId: 'pending', input },
    ]);
  }
});

it('isolates interleaved Grok and Antigravity child turn state', async () => {
  const { GrokProjection } = await import('../adapters/grok/projection');
  const { AgyProjection } = await import('../adapters/antigravity/projection');
  for (const projection of [new GrokProjection('root'), new AgyProjection('root', new Map())]) {
    const events: AgentEvent[] = [];
    const end = vi.fn();
    const consume = (agentPath: string[], events: object[], update?: object) => projection.consume({
      kind: 'frame', seq: 1, sessionId: 'root', agentPath, body: { events, native: { update } },
    }, event => { if (event.type !== 'message_draft_delta') collected.push(event); }, end);
    const collected = events;
    const root: string[] = [], a = ['outer', 'a'], b = ['outer', 'b'];
    const delta = (text: string) => ({ kind: 'text_delta', text });
    const usage = (input: number) => ({ kind: 'usage', usage: { tokens: { input, output: 1 } } });
    const ended = { kind: 'turn_ended', outcome: { kind: 'completed' } };
    const call = (tool: string) => ({ kind: 'tool_call_started', callId: 'same', tool });
    const result = { kind: 'tool_call_ended', callId: 'same' };
    consume(root, [delta('root '), usage(100)]);
    consume(a, [delta('first '), call('read')], { toolCallId: 'same', rawInput: { file: 'a' }, status: 'in_progress' });
    consume(b, [call('write')], { toolCallId: 'same', rawInput: { file: 'b' }, status: 'in_progress' });
    consume(a, [result, delta('child a'), usage(20), ended]);
    expect(end).not.toHaveBeenCalled();
    expect(events.filter(event => event.type === 'tool_result')).toEqual([
      { type: 'tool_result', tool: 'read', toolCallId: JSON.stringify([a, 'same']), agentPath: a, output: {} },
    ]);
    consume(b, [result, delta('child b'), usage(30), ended]);
    consume(root, [delta('reply'), usage(120), ended]);
    expect(end).toHaveBeenCalledOnce();
    expect(events.filter(event => event.type === 'progress')).toEqual([
      { type: 'progress', text: 'first ', agentPath: a },
      { type: 'progress', text: 'child a', agentPath: a },
      { type: 'progress', text: 'child b', agentPath: b },
      { type: 'progress', text: 'root reply' },
    ]);
    expect(events.filter(event => event.type === 'usage')).toEqual([
      { type: 'usage', inputTokens: 20, outputTokens: 1, agentPath: a },
      { type: 'usage', inputTokens: 30, outputTokens: 1, agentPath: b },
      { type: 'usage', inputTokens: 120, outputTokens: 1 },
    ]);
  }
});

it('flushes pending text before a directly completed ACP call', async () => {
  const { GrokProjection } = await import('../adapters/grok/projection');
  const { AgyProjection } = await import('../adapters/antigravity/projection');
  for (const projection of [new GrokProjection('root'), new AgyProjection('root', new Map())]) {
    const events: Array<{ type: string }> = [];
    const send = (update: object, derived: object[]) => projection.consume({ kind: 'frame', sessionId: 'root', agentPath: [], body: { native: { update }, events: derived } } as never, event => events.push(event), () => {});
    send({ toolCallId: 'c', status: 'pending', rawInput: { cwd: '/repo' } }, [{ kind: 'tool_call_started', callId: 'c', tool: 'shell' }]);
    send({}, [{ kind: 'text_delta', text: 'waiting' }]);
    send({ toolCallId: 'c', status: 'completed', rawInput: { command: 'pwd', cwd: '/repo' } }, [{ kind: 'tool_call_input', callId: 'c' }, { kind: 'tool_call_ended', callId: 'c', result: 'ok' }]);
    expect(events.filter(event => event.type !== 'message_draft_delta').map(event => event.type)).toEqual(['progress', 'tool_use', 'tool_result']);
  }
});
