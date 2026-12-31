import { acquirePiSessionRetention } from '../util/pi-session-retention';
import { AsyncQueueOverflowError, DEFAULT_ASYNC_QUEUE_CAPACITY } from '../util/async-queue';
import { PathMutationGateBusyError } from '@byok-sdk/platform';
import { type RuntimeTaskInput } from '@byok-sdk/runtime';
import { PolicyUnsupportedError } from '@byok-sdk/runtime/internal';
import { testExecutionScratch } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { fileURLToPath } from 'node:url';
import { spawn as realSpawn, type ChildProcess } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, ProviderProfileBinding } from '@byok-sdk/wire';
import { projectPiMcpEnvironment } from '../adapters/pi/mcp-environment';
import { resolveFileScopeGrant } from '../file-scope-guard';
import { PiAdapter } from '../adapters/pi/pi-adapter';
import { resolvePiRuntimeIdentity } from '../adapters/pi/resolve-bin';
import type { MessageDraftDelta } from '@byok-sdk/runtime';
import { startPreparedOperation, type PreparedOperationResources } from './fixtures/prepared-operation';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { isSteerNotDeliveredError } from '@byok-sdk/runtime/internal';
import { setLoginShellSnapshotSource } from '@byok-sdk/platform';
import { TEST_LOGIN_SHELL_SNAPSHOT } from '../../../device/src/__tests__/fixtures/runtime-env';
import { observationOf } from '../../../runtime/src/__tests__/fixtures/mcp-observation';
import type { DriverSession } from '../adapters/runtime-session.js';

const PI_TARGET = { lane: 'auto' } as const;
const PROFILE_BINDING: ProviderProfileBinding = {
  profileRef: 'openai', profileRevision: 'r1',
  profileHash: `sha256:${'a'.repeat(64)}`, requiredCapabilities: [],
};
const PI_PROFILE_TARGET = {
  lane: 'harness', harnessId: 'pi', selection: { mode: 'byok-profile', providerProfile: PROFILE_BINDING, modelId: 'gpt-5.2' },
} as const;
const validateProfile = async (binding: typeof PROFILE_BINDING) => {
  expect(binding).toEqual(PROFILE_BINDING);
};

const FIXTURE_PATH = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));
/** A product Pi asset root that holds the SDK asset manifest: the built package assets. */
const PRODUCT_ASSETS = fileURLToPath(new URL('../../dist/assets/', import.meta.url));

function fakePiAdapter(): PiAdapter {
  return new PiAdapter({
    resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }),
  });
}

async function takeEvents(session: DriverSession, count: number): Promise<Array<AgentEvent | MessageDraftDelta>> {
  const results: Array<AgentEvent | MessageDraftDelta> = [];
  for await (const event of session.events) {
    results.push(event);
    if (results.length >= count) break;
  }
  return results;
}

async function makeCtx(env: NodeJS.ProcessEnv = process.env): Promise<PreparedOperationResources> {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-pi-adapter-test-'));
  return { workspaceDir, env };
}

async function startAdapter(adapter: PiAdapter, task: RuntimeTaskInput, resources: PreparedOperationResources): Promise<DriverSession> {
  return startPreparedOperation(adapter, task, resources);
}

const baseTask: RuntimeTaskInput = { target: PI_TARGET,
  instruction: 'say hi',
};

describe('Pi native model selection', () => {
  const modelTarget = (modelId?: string) => ({ lane: 'harness', harnessId: 'pi', selection: { mode: 'adapter-model', modelId } } as const);

  it('advertises native modes for RPC and binds the durable lane to a profile', () => {
    const byokLauncher = { command: process.execPath, profileDbPath: FIXTURE_PATH, sessionDir: path.dirname(FIXTURE_PATH) };
    expect(new PiAdapter().driverDescriptor.selectionModes).toEqual(['device-default', 'adapter-model']);
    expect(new PiAdapter({ byokLauncher }).driverDescriptor.selectionModes).toEqual(['device-default', 'adapter-model', 'byok-profile']);
    expect(new PiAdapter({ byokLauncher, durableLane: true }).driverDescriptor.selectionModes).toEqual(['byok-profile']);
    expect(new PiAdapter().driverDescriptor.defaultModelModes).toBeUndefined();
    for (const durableLane of [false, true]) {
      expect(new PiAdapter({ byokLauncher, durableLane }).driverDescriptor.defaultModelModes).toEqual(['byok-profile']);
    }
  });

  it.each(['--flag', '  ', 'model\tname', 'model\u0085name', 'x'.repeat(161)])('rejects an invalid profile override before checking custody (%j)', async modelId => {
    const validateProviderProfileBinding = vi.fn();
    const adapter = new PiAdapter({ validateProviderProfileBinding, byokLauncher: {
      command: process.execPath, profileDbPath: FIXTURE_PATH, sessionDir: path.dirname(FIXTURE_PATH),
    } });
    await expect(adapter.prepare({ offer: { instruction: 'hi', target: { ...PI_PROFILE_TARGET,
      selection: { ...PI_PROFILE_TARGET.selection, modelId },
    } } } as Parameters<PiAdapter['prepare']>[0])).resolves.toMatchObject({ kind: 'reject', code: 'invalid_request', retryable: false });
    expect(validateProviderProfileBinding).not.toHaveBeenCalled();
  });

  it.each([false, true])('returns provider-qualified native model IDs through the SDK helper (self-hosted=%s)', async selfHosted => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-pi-catalog-'));
    const entry = fileURLToPath(new URL('../../../cli/dist/bin/byok-pi-rpc.js', import.meta.url));
    const catalog = new PiAdapter({ ...(selfHosted ? { sdkHelperHost: { mode: 'self-executable', entry } } : {}),
      runtimeEnvironment: { base: 'allowlist' } });
    const environment = await catalog.runtimeEnvironment();
    vi.spyOn(catalog, 'runtimeEnvironment').mockResolvedValue({ ...environment, env: { ...environment.env,
      PI_CODING_AGENT_DIR: root, XAI_API_KEY: 'synthetic-ambient-key' } });
    try {
      await fs.writeFile(path.join(root, 'auth.json'), JSON.stringify({
        anthropic: { type: 'api_key', key: 'synthetic-anthropic-catalog-auth' },
        openai: { type: 'api_key', key: 'synthetic-openai-catalog-auth' },
      }), { mode: 0o600 });
      const result = await catalog.listModels();
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error(result.kind);
      expect(new Set(result.models.flatMap(model => model.provider?.id ?? []))).toEqual(new Set(['anthropic', 'openai']));
      expect(result.models.every(model => model.id.startsWith(`${model.provider?.id}/`))).toBe(true);
      expect(JSON.stringify(result)).not.toContain('catalog-auth');
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 20_000);

  it('matches the provider and full ID and passes them as separate arguments', async () => {
    const spawnFn = vi.fn(realSpawn);
    const adapter = new PiAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }), spawnFn: spawnFn as never });
    vi.spyOn(adapter, 'listModels').mockResolvedValue({ kind: 'ok', models: [
      { id: 'one/org/model:high', provider: { id: 'one' } }, { id: 'two/org/model:high', provider: { id: 'two' } },
    ] });
    const prepare = (modelId?: string) => adapter.prepare({ offer: { target: modelTarget(modelId), instruction: 'hi' }, descriptor: adapter.driverDescriptor, requiredToolsetIds: [] });
    await expect(prepare()).resolves.toMatchObject({ kind: 'reject', code: 'invalid_request' });
    await expect(prepare('one/org/model')).resolves.toMatchObject({ kind: 'reject', code: 'model_unavailable' });
    await expect(prepare('three/org/model:high')).resolves.toMatchObject({ kind: 'reject', code: 'model_unavailable' });
    expect(spawnFn).not.toHaveBeenCalled();
    const ctx = await makeCtx();
    try {
      const session = await startPreparedOperation(adapter, { target: modelTarget('two/org/model:high'), instruction: 'hi' }, ctx);
      try { expect(spawnFn.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(['--provider', 'two', '--model', 'org/model:high', '--exact-model', 'true'])); }
      finally { await session.close(); }
    } finally { await fs.rm(ctx.workspaceDir, { recursive: true, force: true }); }
  });

  const deviceDefault = { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } } as const;
  it.each([
    [PI_TARGET, deviceDefault, [modelTarget('one/model'), PI_PROFILE_TARGET]],
    [deviceDefault, deviceDefault, [modelTarget('one/model'), PI_PROFILE_TARGET]],
    [modelTarget('one/model'), modelTarget('one/model'), [deviceDefault, modelTarget('one/other'), PI_PROFILE_TARGET]],
  ] as const)('enforces native follow-up selection for %j', async (target, allowed, refused) => {
    const adapter = fakePiAdapter();
    vi.spyOn(adapter, 'listModels').mockResolvedValue({ kind: 'ok', models: [{ id: 'one/model', provider: { id: 'one' } }] });
    const ctx = await makeCtx();
    try {
      const session = await startAdapter(adapter, { ...baseTask, target }, ctx);
      try {
        for (const followUpTarget of refused) {
          await expect(session.followUp({ instruction: 'switch selection', target: followUpTarget })).rejects.toBeInstanceOf(PolicyUnsupportedError);
        }
        await expect(session.followUp({ instruction: 'continue', target: allowed })).resolves.toBeUndefined();
      } finally { await session.close(); }
    } finally { await fs.rm(ctx.workspaceDir, { recursive: true, force: true }); }
  });

  it('refuses to launch when the manifest changes the admitted model', async () => {
    const spawnFn = vi.fn(realSpawn);
    const adapter = new PiAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }), spawnFn: spawnFn as never });
    vi.spyOn(adapter, 'listModels').mockResolvedValue({ kind: 'ok', models: [{ id: 'one/model', provider: { id: 'one' } }] });
    const prepare = adapter.prepare.bind(adapter);
    vi.spyOn(adapter, 'prepare').mockImplementation(async input => {
      const prepared = await prepare(input);
      if (prepared.kind === 'reject') return prepared;
      return { kind: 'prepared', operation: { ...prepared.operation, start: start => prepared.operation.start({ ...start,
        manifest: { ...start.manifest, selection: modelTarget('two/model').selection },
      }) } };
    });
    const ctx = await makeCtx();
    try {
      await expect(startPreparedOperation(adapter, { target: modelTarget('one/model'), instruction: 'hi' }, ctx))
        .rejects.toThrow('manifest with different runtime selection');
      expect(spawnFn).not.toHaveBeenCalled();
    } finally { await fs.rm(ctx.workspaceDir, { recursive: true, force: true }); }
  });
});

describe('PiAdapter against the fake-pi fixture', () => {
  const openSessions: DriverSession[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(openSessions.splice(0).map((s) => s.close()));
  });

  it.each([false,true])('standalone keys Pi retains its session until close (resume=%s), without serializing other sessions',async resume=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pi-retention-'));
    const spawnFn=((_command:string,args:string[],options:Parameters<typeof realSpawn>[2])=>realSpawn(FIXTURE_PATH,args.slice(args.indexOf('--')+1),options)) as never;
    const adapter=new PiAdapter({resolveBin:()=>({command:FIXTURE_PATH,source:'env'}),spawnFn,
      validateProviderProfileBinding: validateProfile,
      byokLauncher:{command:'/opt/byok-pi-provider-launcher',profileDbPath:'/private/providers.sqlite',sessionDir:dir}});
    const task:RuntimeTaskInput={...baseTask,target:PI_PROFILE_TARGET,...(resume?{sessionRef:'fake-session-1'}:{})};
    let session:DriverSession|undefined;
    try{
      session=await startAdapter(adapter,task,await makeCtx({...process.env,FAKE_PI_HANG_AFTER_TOOL:'1'}));
      await expect(acquirePiSessionRetention(dir,session.sessionRef)).rejects.toBeInstanceOf(PathMutationGateBusyError);
      const other=await acquirePiSessionRetention(dir,'another-session');await other.release();
      await session.close();
      const released=await acquirePiSessionRetention(dir,session.sessionRef);await released.release();
    }finally{await session?.close();await fs.rm(dir,{recursive:true,force:true});}
  });

  it('rejects a forged admission lease before spawning a Pi writer',async()=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pi-retention-token-')),spawnFn=vi.fn(()=>{throw new Error('must not spawn');});
    const adapter=new PiAdapter({resolveBin:()=>({command:FIXTURE_PATH,source:'env'}),spawnFn:spawnFn as never,
      validateProviderProfileBinding: validateProfile,
      byokLauncher:{command:'/opt/byok-pi-provider-launcher',profileDbPath:'/private/providers.sqlite',sessionDir:dir}});
    const task:RuntimeTaskInput={...baseTask,sessionRef:'fake-session-1',target:PI_PROFILE_TARGET};
    let retained:import('@byok-sdk/runtime').RuntimeSessionLease|undefined;
    const wrapped:import('../adapters/runtime-session.js').DriverHost={driverDescriptor:adapter.driverDescriptor,detect:()=>adapter.detect(),prepare:async input=>{
      const result=await adapter.prepare(input);if(result.kind!=='prepared')return result;
      retained=await result.operation.acquireSessionLease!(task.sessionRef!);
      return {...result,operation:{...result.operation,start:input=>result.operation.start({...input,sessionLease:{sessionRef:task.sessionRef!,release:async()=>{}}})}};
    }};
    try{await expect(startPreparedOperation(wrapped,task,await makeCtx())).rejects.toThrow('exact session retention lease');expect(spawnFn).not.toHaveBeenCalled();}
    finally{await retained?.release();await fs.rm(dir,{recursive:true,force:true});}
  });

  it('detect() reports present + version from the fake binary', async () => {
    const adapter = fakePiAdapter();
    const result = await adapter.detect();
    expect(result.kind).toBe('available');
    if (result.kind !== 'available') throw new Error('expected available runtime');
    expect(result.version).toBe('1.9.1');
    expect(result.versionVerdict).toEqual({ state: 'allow', minimumVersion: '1.9.1' });
  });

  it('detects a package script without execute permission, preserving its version', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi package 空間 '));
    try {
      const script = path.join(dir, 'entry.mjs');
      await fs.writeFile(script, "if (process.argv[2] !== '--version') process.exit(2); console.log('package-v1');", { mode: 0o600 });
      const result = await new PiAdapter({ resolveBin: () => ({ command: script, source: 'package' }) }).detect();
      expect(result).toMatchObject({ kind: 'available', version: 'package-v1' });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('starts direct package RPC through the interpreter, including a spaced script path', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi package 空間 '));
    let session: DriverSession | undefined;
    try {
      const script = path.join(dir, 'entry.mjs');
      const fakePiSource = (await fs.readFile(FIXTURE_PATH, 'utf8')).replace(
        "'../../../../platform/src/__tests__/fixtures/process-tree-receipt.mjs'",
        "'./process-tree-receipt.mjs'",
      );
      await fs.writeFile(script, fakePiSource);
      await fs.chmod(script, 0o600);
      await fs.copyFile(fileURLToPath(new URL('../../../platform/src/__tests__/fixtures/process-tree-receipt.mjs', import.meta.url)), path.join(dir, 'process-tree-receipt.mjs'));
      const adapter = new PiAdapter({ resolveBin: () => ({ command: script, source: 'package' }) });
      session = await startAdapter(adapter, baseTask, { workspaceDir: dir, env: process.env });
      expect(session.sessionRef.length).toBeGreaterThan(0);
      expect(await takeEvents(session, 5)).toHaveLength(5);
    } finally { await session?.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });

  it('detect() reports probe-failed when a bundle cannot resolve its required external pi sidecar', async () => {
    const adapter = new PiAdapter({
      resolveBin: () => {
        throw new Error('required pi sidecar is not embedded');
      },
    });
    await expect(adapter.detect()).resolves.toEqual({ kind: 'probe-failed' });
  });

  it('start() fails closed when the required package or explicit sidecar cannot resolve', async () => {
    const adapter = new PiAdapter({
      resolveBin: () => {
        throw new Error('required pi runtime is unavailable');
      },
    });
    await expect(startAdapter(adapter, baseTask, await makeCtx())).rejects.toThrow(/required pi runtime is unavailable/);
  });

  it('start() drives the canned prompt sequence into normalized AgentEvents', async () => {
    const adapter = fakePiAdapter();
    const ctx = await makeCtx();
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    expect(typeof session.sessionRef).toBe('string');
    expect(session.sessionRef.length).toBeGreaterThan(0);

    const events = await takeEvents(session, 7);
    expect(events).toEqual([
      { type: 'tool_use', tool: 'bash', input: { command: 'echo hi' }, toolCallId: 'call_1' },
      {
        type: 'tool_result',
        tool: 'bash',
        output: { result: { content: [{ type: 'text', text: 'hi\n' }] } }, toolCallId: 'call_1', isError: false,
      },
      { type: 'progress', text: 'Hello ' },
      { type: 'progress', text: 'world' },
      // The assistant message_end's native usage: prompt = input + cacheRead + cacheWrite.
      { type: 'usage', inputTokens: 120, cachedInputTokens: 30, cacheWriteInputTokens: 0, outputTokens: 12, totalTokens: 132 },
      { type: 'usage', contextTokens: 0, contextWindow: 1000000, contextSource: 'estimate' },
      { type: 'turn_end' },
    ]);
  });

  it('classifies spawn unavailability as typed start infrastructure retryable', async () => {
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }),
      spawnFn: (() => {
        throw new Error('spawn ENOENT');
      }) as never,
    });
    let failure: unknown;
    try {
      await startAdapter(adapter, baseTask, await makeCtx());
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({ phase: 'start', retry: 'retryable' });
  });

  it('routes an authoritative BYOK selection through the credential launcher without a key in argv or env', async () => {
    const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawnFn = ((command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      calls.push({ command, args: [...args], env: options?.env ?? {} });
      const separator = args.indexOf('--');
      return realSpawn(FIXTURE_PATH, args.slice(separator + 1), options);
    }) as never;
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }),
      spawnFn,
      validateProviderProfileBinding: validateProfile,
      byokLauncher: {
        command: '/opt/byok-pi-provider-launcher',
        profileDbPath: '/private/providers.sqlite',
        sessionDir: '/private/pi-sessions',
      },
    });
    const task: RuntimeTaskInput = { ...baseTask, target: PI_PROFILE_TARGET };
    const ctx = await makeCtx({ ...process.env, OPENAI_API_KEY: 'sk-sentinel' });
    const session = await startAdapter(adapter, task, ctx);
    openSessions.push(session);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe('/opt/byok-pi-provider-launcher');
    expect(calls[0]?.args).toEqual([
      '--pi-bin',
      FIXTURE_PATH,
      '--profile-db',
      '/private/providers.sqlite',
      '--session-dir',
      '/private/pi-sessions',
      '--provider',
      'openai',
      '--model',
      'gpt-5.2',
      '--profile-revision', PROFILE_BINDING.profileRevision,
      '--profile-hash', PROFILE_BINDING.profileHash,
      '--required-capabilities', '[]',
      '--validate-only', 'false',
      '--runtime-entry', 'pi-rpc',
      // The Pi process starts in the session cwd, as in OAR.
      '--pi-cwd', await fs.realpath(ctx.workspaceDir),
      '--pi-projection-dir', expect.any(String),
      '--pi-config-digest', expect.stringMatching(/^[0-9a-f]{64}$/),
      '--',
      '--config', expect.any(String),
      '--mode',
      'rpc',
    ]);
    expect(JSON.stringify(calls[0])).not.toContain('sk-sentinel');
    expect(calls[0]?.env.OPENAI_API_KEY).toBeUndefined();
    await expect(session.followUp({
      instruction: 'switch provider',
      target: {
        lane: 'harness',
        harnessId: 'pi',
        selection: { mode: 'byok-profile', providerProfile: PROFILE_BINDING, modelId: 'gpt-5.3' },
      },
    })).rejects.toThrow(/cannot change its authoritative BYOK provider\/model/);
  });

  it('projects an explicit macOS keychain path to the launcher argv unchanged', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const spawnFn = ((command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      calls.push({ command, args: [...args] });
      const separator = args.indexOf('--');
      return realSpawn(FIXTURE_PATH, args.slice(separator + 1), options);
    }) as never;
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }),
      spawnFn,
      validateProviderProfileBinding: validateProfile,
      byokLauncher: {
        command: '/opt/byok-pi-provider-launcher',
        profileDbPath: '/private/providers.sqlite',
        sessionDir: '/private/pi-sessions',
        macosKeychainPath: '/Users/test/Library/Keychains/login.keychain-db',
      },
    });
    const task: RuntimeTaskInput = { ...baseTask, target: PI_PROFILE_TARGET };

    const ctx = await makeCtx();
    const session = await startAdapter(adapter, task, ctx);
    openSessions.push(session);

    expect(calls).toEqual([{
      command: '/opt/byok-pi-provider-launcher',
      args: [
        '--pi-bin',
        FIXTURE_PATH,
        '--profile-db',
        '/private/providers.sqlite',
        '--session-dir',
        '/private/pi-sessions',
        '--macos-keychain-path',
        '/Users/test/Library/Keychains/login.keychain-db',
        '--provider',
        'openai',
        '--model',
        'gpt-5.2',
        '--profile-revision', PROFILE_BINDING.profileRevision,
        '--profile-hash', PROFILE_BINDING.profileHash,
        '--required-capabilities', '[]',
        '--validate-only', 'false',
        '--runtime-entry', 'pi-rpc',
        '--pi-cwd', await fs.realpath(ctx.workspaceDir),
        '--pi-projection-dir', expect.any(String),
      '--pi-config-digest', expect.stringMatching(/^[0-9a-f]{64}$/),
        '--',
        '--config', expect.any(String),
        '--mode',
        'rpc',
      ],
    }]);
  });

  // A single-file/SEA product re-enters its own executable for Pi, the same
  // way it does for every other SDK-reserved helper. No installed Pi package
  // is resolved.
  it('re-enters the product executable through the reserved helper in the ordinary lane', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const spawnFn = ((command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      calls.push({ command, args: [...args] });
      return realSpawn(FIXTURE_PATH, args.slice(2), options);
    }) as never;
    const adapter = new PiAdapter({
      resolveBin: () => { throw new Error('a single-file product resolves no installed Pi package'); },
      spawnFn,
      sdkHelperHost: { mode: 'self-executable' },
      packageDir: PRODUCT_ASSETS,
    });
    const ctx = await makeCtx();
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe(process.execPath);
    expect(calls[0]?.args.slice(0, 3)).toEqual(['__byok_sdk_helper', 'pi-rpc', expect.stringMatching(/^--config-digest=[0-9a-f]{64}$/)]);
    expect(calls[0]?.args.slice(3)).toEqual(['--config', expect.any(String), '--mode', 'rpc']);
  });

  it('re-enters the product executable through the reserved helper in the BYOK keys lane', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const spawnFn = ((command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      calls.push({ command, args: [...args] });
      return realSpawn(FIXTURE_PATH, args.slice(args.indexOf('--') + 1), options);
    }) as never;
    const adapter = new PiAdapter({
      resolveBin: () => { throw new Error('a single-file product resolves no installed Pi package'); },
      spawnFn,
      sdkHelperHost: { mode: 'self-executable', executable: '/product/runtime', entry: '/product/release/sdk.js' },
      validateProviderProfileBinding: validateProfile,
      byokLauncher: { command: '/opt/byok-pi-provider-launcher', profileDbPath: '/private/providers.sqlite', sessionDir: '/private/pi-sessions' },
      packageDir: PRODUCT_ASSETS,
    });
    const task: RuntimeTaskInput = { ...baseTask, target: PI_PROFILE_TARGET };
    const ctx = await makeCtx();
    const session = await startAdapter(adapter, task, ctx);
    openSessions.push(session);
    const args = calls[0]?.args ?? [];
    expect(calls[0]?.command).toBe('/opt/byok-pi-provider-launcher');
    expect(args.slice(0, 2)).toEqual(['--pi-bin', '/product/runtime']);
    expect(args.slice(args.indexOf('--pi-entry'), args.indexOf('--pi-entry') + 4))
      .toEqual(['--pi-entry', '/product/release/sdk.js', '--pi-fixed-args', JSON.stringify(['__byok_sdk_helper', 'pi-rpc'])]);
  });

  it('reports the bundled Pi pin for a single-file product without a version child', async () => {
    const adapter = new PiAdapter({
      resolveBin: () => { throw new Error('a single-file product resolves no installed Pi package'); },
      sdkHelperHost: { mode: 'self-executable' },
      packageDir: PRODUCT_ASSETS,
    });
    await expect(adapter.detect()).resolves.toMatchObject({ kind: 'available', version: resolvePiRuntimeIdentity().version });
    expect(() => new PiAdapter({ sdkHelperHost: { mode: 'self-executable', executable: 'relative' } })).toThrow(/absolute executable path/);
  });

  // L3: an asset root without the SDK manifest is reported early, not as an
  // opaque ENOENT inside the Pi child.
  it('reports a single-file product without its Pi asset manifest as not-found and refuses its launch with the reason', async () => {
const __executionScratch = await testExecutionScratch();

    const sdkHelperHost = { mode: 'self-executable', executable: process.execPath, entry: '/product/sdk.js' } as const;
    const bundle = new PiAdapter({ sdkHelperHost });
    await expect(bundle.detect()).resolves.toEqual({ kind: 'not-found' });
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-empty-pi-assets-'));
    try {
      await expect(new PiAdapter({ sdkHelperHost, packageDir: empty }).detect()).resolves.toEqual({ kind: 'not-found' });
      const compiled = new PiAdapter({ sdkHelperHost: { mode: 'self-executable', executable: path.join(empty, 'product') } });
      await expect(compiled.detect()).resolves.toEqual({ kind: 'not-found' });
    } finally { await fs.rm(empty, { recursive: true, force: true }); }
    const prepared = await bundle.prepare({ offer: { target: PI_TARGET, instruction: 'Never sent' }, descriptor: bundle.driverDescriptor, requiredToolsetIds: [] });
    if (prepared.kind !== 'prepared') throw new Error(prepared.reason);
    await expect(prepared.operation.resolveRuntimeLaunch!({ scratch: __executionScratch,  kind: 'instruction', cwd: os.tmpdir(), env: {},  }))
      .rejects.toMatchObject({ name: 'RuntimeExecutionFailure', phase: 'start', message: 'pi_bundled_assets_unavailable: an interpreter + bundle product must set runtimes.pi.packageDir (PiAdapterOptions.packageDir) to its Pi asset root' });
  });

  // #1315: the asset root of a single-file product is `packageDir` alone, for
  // detect as for the launch. A login-shell or Host PI_PACKAGE_DIR never counts.
  describe('the Pi asset root comes from packageDir only', () => {
    const resolveBin = () => { throw new Error('a single-file product resolves no installed Pi package'); };
    const bundle = { mode: 'self-executable', executable: process.execPath, entry: '/product/sdk.js' } as const;
    const recordingSpawn = (spawned: Array<NodeJS.ProcessEnv | undefined>) => ((_command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      spawned.push(options?.env);
      return realSpawn(FIXTURE_PATH, args.slice(args.indexOf('__byok_sdk_helper') + 2), options);
    }) as never;
    const loginShell = (env: NodeJS.ProcessEnv) => setLoginShellSnapshotSource(async () => ({ status: TEST_LOGIN_SHELL_SNAPSHOT.status, env }));
    const withoutAssetRoot = (): NodeJS.ProcessEnv => {
      const { PI_PACKAGE_DIR: _assetRoot, ...env } = process.env;
      return env;
    };
    const launch = async (adapter: PiAdapter) => startAdapter(adapter, baseTask, await makeCtx((await adapter.runtimeEnvironment()).env));

    // Was: a Host value counted once the policy passed it. Now no environment
    // value counts, passed or not; the configured root reaches the pi-host child.
    it('ignores a Host asset root, even passed, and gives the pi-host child the configured one', async () => {
      vi.stubEnv('PI_PACKAGE_DIR', PRODUCT_ASSETS);
      loginShell(withoutAssetRoot());
      const spawned: Array<NodeJS.ProcessEnv | undefined> = [];
      const passed = new PiAdapter({ resolveBin, spawnFn: recordingSpawn(spawned), sdkHelperHost: bundle, runtimeEnvironment: { pass: ['PI_PACKAGE_DIR'] } });
      await expect(passed.detect()).resolves.toEqual({ kind: 'not-found' });
      await expect(launch(passed)).rejects.toThrow('pi_bundled_assets_unavailable: an interpreter + bundle product must set runtimes.pi.packageDir (PiAdapterOptions.packageDir) to its Pi asset root');
      expect(spawned).toHaveLength(0);
      const configured = new PiAdapter({ resolveBin, spawnFn: recordingSpawn(spawned), sdkHelperHost: bundle, packageDir: PRODUCT_ASSETS });
      await expect(configured.detect()).resolves.toMatchObject({ kind: 'available', version: resolvePiRuntimeIdentity().version });
      openSessions.push(await launch(configured));
      expect(spawned.map((env) => env?.PI_PACKAGE_DIR)).toEqual([PRODUCT_ASSETS]);
    });

    it('#2469: an aborted packaged detect rejects with the reason, without reading auth before it and without returning during the read', async () => {
      const adapter = new PiAdapter({ resolveBin, sdkHelperHost: bundle, packageDir: PRODUCT_ASSETS });
      const reason = new Error('doctor cancelled');
      const original = fs.readFile.bind(fs);
      const authReads: string[] = [];
      let reading!: () => void;
      const authReadStarted = new Promise<void>(resolve => { reading = resolve; });
      const readFile = vi.spyOn(fs, 'readFile').mockImplementation(((file: Parameters<typeof fs.readFile>[0], options?: { signal?: AbortSignal }) => {
        if (!String(file).endsWith('auth.json')) return original(file, options as never);
        authReads.push(String(file));
        reading();
        return new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' }))));
      }) as typeof fs.readFile);
      try {
        await expect(adapter.detect(AbortSignal.abort(reason))).rejects.toBe(reason);
        expect(authReads).toEqual([]);
        const controller = new AbortController();
        const pending = adapter.detect(controller.signal);
        await authReadStarted;
        controller.abort(reason);
        await expect(pending).rejects.toBe(reason);
        expect(authReads).toHaveLength(1);
      } finally {
        readFile.mockRestore();
      }
    });

    // Was: the snapshot value won over a broken Host one. Now neither counts:
    // without packageDir a good snapshot root is refused, and with it a broken
    // snapshot and Host root are both replaced.
    // win32 has no login-shell snapshot: its base is the live session names.
    it.skipIf(process.platform === 'win32')('refuses a snapshot asset root and replaces a broken one with packageDir', async () => {
      const broken = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-broken-pi-assets-'));
      try {
        loginShell({ ...withoutAssetRoot(), PI_PACKAGE_DIR: PRODUCT_ASSETS });
        const spawned: Array<NodeJS.ProcessEnv | undefined> = [];
        const unset = new PiAdapter({ resolveBin, spawnFn: recordingSpawn(spawned), sdkHelperHost: bundle });
        await expect(unset.detect()).resolves.toEqual({ kind: 'not-found' });
        await expect(launch(unset)).rejects.toThrow('pi_bundled_assets_unavailable: an interpreter + bundle product must set runtimes.pi.packageDir (PiAdapterOptions.packageDir) to its Pi asset root');
        loginShell({ ...withoutAssetRoot(), PI_PACKAGE_DIR: broken });
        vi.stubEnv('PI_PACKAGE_DIR', broken);
        const configured = new PiAdapter({ resolveBin, spawnFn: recordingSpawn(spawned), sdkHelperHost: bundle, packageDir: PRODUCT_ASSETS });
        await expect(configured.detect()).resolves.toMatchObject({ kind: 'available' });
        openSessions.push(await launch(configured));
        expect(spawned.map((env) => env?.PI_PACKAGE_DIR)).toEqual([PRODUCT_ASSETS]);
      } finally { await fs.rm(broken, { recursive: true, force: true }); }
    });

    it('finds a compiled executable\'s assets beside it with no PI_PACKAGE_DIR', async () => {
      vi.stubEnv('PI_PACKAGE_DIR', '');
      loginShell(withoutAssetRoot());
      const spawned: Array<NodeJS.ProcessEnv | undefined> = [];
      const compiled = new PiAdapter({ resolveBin, spawnFn: recordingSpawn(spawned), sdkHelperHost: { mode: 'self-executable', executable: path.join(PRODUCT_ASSETS, 'product') } });
      await expect(compiled.detect()).resolves.toMatchObject({ kind: 'available' });
      openSessions.push(await launch(compiled));
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.PI_PACKAGE_DIR ?? '').toBe('');
    });
  });

  it('validates the BYOK launcher at construction before prepare or spawn', () => {
    const spawnFn = (() => {
      throw new Error('spawn must not be reached');
    }) as never;
    const baseLauncher = {
      command: '/opt/byok-pi-provider-launcher',
      profileDbPath: '/private/providers.sqlite',
      sessionDir: '/private/pi-sessions',
    };

    expect(() => new PiAdapter({
      spawnFn,
      byokLauncher: { ...baseLauncher, macosKeychainPath: 'login.keychain-db' },
    })).toThrow(/macosKeychainPath must be an absolute path/);
    expect(() => new PiAdapter({
      spawnFn,
      byokLauncher: { ...baseLauncher, macosKeychainPath: '' },
    })).toThrow(/macosKeychainPath must be a non-empty single-line string/);
    expect(() => new PiAdapter({
      spawnFn,
      byokLauncher: { ...baseLauncher, macosKeychainPath: '/private/login\n.keychain-db' },
    })).toThrow(/macosKeychainPath must be a non-empty single-line string/);
    // Every reserved flag, not just the one: `--runtime-entry` is what selects
    // the delegated-argv grammar the keys launcher applies, so a host-supplied
    // copy of it would decide whether a prepared host or an rpc child is
    // parented — the same class of override as `--pi-bin` or `--provider`.
    for (const reserved of [
      '--', '--pi-bin', '--pi-entry', '--pi-cwd', '--pi-projection-dir', '--pi-config-digest',
      '--runtime-entry', '--profile-db', '--session-dir', '--macos-keychain-path',
      '--secret-service-prefix', '--provider', '--model', '--profile-revision',
      '--profile-hash', '--required-capabilities', '--validate-only',
    ]) {
      expect(() => new PiAdapter({
        spawnFn,
        byokLauncher: { ...baseLauncher, args: [reserved, '/private/other.value'] },
      })).toThrow(new RegExp(`reserved launcher argument ${reserved}`));
    }
  });

  it('fails closed before spawn when a BYOK selection has no credential launcher', async () => {
    const task: RuntimeTaskInput = { ...baseTask, target: PI_PROFILE_TARGET };
    await expect(startAdapter(fakePiAdapter(), task, await makeCtx())).rejects.toThrow(
      /requires a configured credential-custody launcher/,
    );
  });

  it('FAKE_PI_ARTIFACT_NAME drives a >64KB file write + an artifact AgentEvent (M1-4 blob-path e2e fixture)', async () => {
    const adapter = fakePiAdapter();
    const artifactName = 'big-artifact.bin';
    const size = 70000; // > the 64KB inline-artifact limit
    const ctx = await makeCtx({
      ...process.env,
      FAKE_PI_ARTIFACT_NAME: artifactName,
      FAKE_PI_ARTIFACT_SIZE: String(size),
    });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const events = await takeEvents(session, 7);
    expect(events).toEqual([
      { type: 'tool_use', tool: 'bash', input: { command: 'echo hi' }, toolCallId: 'call_1' },
      {
        type: 'tool_result',
        tool: 'bash',
        output: { result: { content: [{ type: 'text', text: 'hi\n' }] } }, toolCallId: 'call_1', isError: false,
      },
      { type: 'tool_use', tool: 'write', input: { path: artifactName, content: `<${size} bytes written by fake-pi>` }, toolCallId: 'call_artifact' },
      {
        type: 'tool_result',
        tool: 'write',
        output: { result: { content: [{ type: 'text', text: `Successfully wrote ${size} bytes to ${artifactName}` }] } }, toolCallId: 'call_artifact', isError: false,
      },
      { type: 'artifact', name: artifactName, contentType: 'application/octet-stream' },
      { type: 'progress', text: 'Hello ' },
      { type: 'progress', text: 'world' },
    ]);

    const written = await fs.readFile(path.join(ctx.workspaceDir, artifactName));
    expect(written.length).toBe(size);
  });

  it('FAKE_PI_HANG_AFTER_TOOL keeps the session Running past the tool call; interrupt()+close() still tear it down cleanly (M1-4 cancel-path e2e fixture)', async () => {
    const adapter = fakePiAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_PI_HANG_AFTER_TOOL: '1' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const events = await takeEvents(session, 2);
    expect(events).toEqual([
      { type: 'tool_use', tool: 'bash', input: { command: 'echo hi' }, toolCallId: 'call_1' },
      {
        type: 'tool_result',
        tool: 'bash',
        output: { result: { content: [{ type: 'text', text: 'hi\n' }] } }, toolCallId: 'call_1', isError: false,
      },
    ]);

    // No turn_end ever arrives on its own — the daemon's cancel path doesn't
    // wait on it; interrupt() (best-effort) + close() (SIGTERM) must still
    // resolve cleanly, exactly as `TaskRunner.handleCancel`/`finish` rely on.
    await expect(session.interrupt()).resolves.toBeUndefined();
    await expect(session.close()).resolves.toBeUndefined();
  });

  it('start() with no sessionRef resolves pi\'s real minted session id via get_state (not a locally-generated UUID)', async () => {
    const adapter = fakePiAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_PI_SESSION_ID: 'fixture-minted-session-xyz' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    expect(session.sessionRef).toBe('fixture-minted-session-xyz');
  });

  it.each([true, false])('delivers prompt and steer images only when Pi confirms model support (images=%s)', async supported => {
    const resources = await makeCtx({ ...process.env, FAKE_PI_IMAGES: supported ? '1' : '0', FAKE_PI_HANG_AFTER_TOOL: '1' });
    const scratch = await testExecutionScratch();
    const imagePath = path.join(scratch.runtimeDir, 'fixture.png');
    const base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
    await fs.writeFile(imagePath, Buffer.from(base64, 'base64'));
    const receipt = path.join(resources.workspaceDir, 'images.jsonl');
    resources.env.FAKE_PI_IMAGE_RECEIPT = receipt;
    const images = [{ path: imagePath, mediaType: 'image/png' }];
    const started = startAdapter(fakePiAdapter(), { ...baseTask, images }, { ...resources, scratch });
    if (!supported) {
      await expect(started).rejects.toMatchObject({ phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' } });
      await expect(fs.stat(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
      return;
    }
    const session = await started;
    openSessions.push(session);
    expect(session.capabilities?.images).toBe(true);
    await session.steer('look again', { images });
    const frames = (await fs.readFile(receipt, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(frames).toEqual(['prompt', 'steer'].map(type => ({ type, images: [{ type: 'image', mimeType: 'image/png', data: base64 }] })));
  });

  it.each([undefined, 'fake-session-1'])('requires Pi to confirm the exact effort (resume=%s)', async sessionRef => {
    const task = { ...baseTask, effort: 'high', sessionRef };
    const live = await startAdapter(fakePiAdapter(), task, await makeCtx());
    openSessions.push(live);
    expect(live.sessionRef).toBe('fake-session-1');
    await expect(startAdapter(fakePiAdapter(), task, await makeCtx({ ...process.env, FAKE_PI_EFFORT_READBACK: 'low' })))
      .rejects.toMatchObject({ phase: 'start', retry: 'non-retryable', failure: { class: 'invalid_request' } });
  });

  it('fails closed (never a fabricated UUID) when get_state cannot yield an authoritative session id (finding F8)', async () => {
    const adapter = fakePiAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_PI_GET_STATE_FAIL: '1' });
    await expect(startAdapter(adapter, baseTask, ctx)).rejects.toThrow(/did not yield an authoritative session id/);
  });

  it('completes after overflow compaction and a successful retry', async () => {
    const session = await startAdapter(fakePiAdapter(), baseTask, await makeCtx({ ...process.env, FAKE_PI_OVERFLOW_RECOVERY: '1' }));
    openSessions.push(session);
    const events = await takeEvents(session, 4);
    expect(events).toContainEqual({ type: 'usage', inputTokens: 1, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2, totalTokens: 3 });
    expect(events.at(-1)).toEqual({ type: 'turn_end' });
  });

  it('fails a provider error turn with redacted diagnostics and its usage', async () => {
    const session = await startAdapter(fakePiAdapter(), baseTask, await makeCtx({ ...process.env, FAKE_PI_PROVIDER_ERROR: '1' }));
    openSessions.push(session);
    const events: Array<AgentEvent | MessageDraftDelta> = [];
    const failure = await (async () => { for await (const event of session.events) { events.push(event); if (event.type === 'turn_end') break; } })().then(() => undefined, (error: unknown) => error);
    expect(events).toContainEqual({ type: 'usage', inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, totalTokens: 0 });
    expect(events).not.toContainEqual({ type: 'turn_end' });
    expect(failure).toMatchObject({ phase: 'run', failure: { class: 'unknown' }, message: '401 authentication_error: Authorization: [redacted]' });
  });

  it('emits the native retry diagnostic, then terminates with typed semantic non-retryable failure', async () => {
    const adapter = fakePiAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_PI_AUTO_RETRY_FAIL: '1' });
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    const iterator = session.events[Symbol.asyncIterator]();
    const events = [];
    let failure: unknown;
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) break;
        events.push(next.value);
      }
    } catch (error) {
      failure = error;
    }
    expect(events).toContainEqual({ type: 'error', message: 'provider still unavailable' });
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({ phase: 'run', retry: 'non-retryable' });
  });

  it.each([
    '429 You exceeded your current quota, please check your plan and billing details',
    '401 Incorrect API key provided',
    '429 Rate limit reached for requests',
    '404 The model `gpt-x` does not exist',
  ])('reports unknown for a provider failure Pi gives only as text, reason unchanged (#869): %s', async (finalError) => {
    const session = await startAdapter(fakePiAdapter(), baseTask, await makeCtx({ ...process.env, FAKE_PI_AUTO_RETRY_FAIL: '1', FAKE_PI_AUTO_RETRY_FINAL_ERROR: finalError }));
    openSessions.push(session);
    const events: Array<AgentEvent | MessageDraftDelta> = [];
    const failure = await (async () => { for await (const event of session.events) events.push(event); })().then(() => undefined, (error: unknown) => error);
    expect(events).toContainEqual({ type: 'error', message: finalError });
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect((failure as RuntimeExecutionFailure).failure).toEqual({ class: 'unknown' });
  });

  it.each([
    ['exit-before-tool', 'retryable'],
    ['killed', 'non-retryable'],
  ] as const)('classifies a Pi exit before agent_settled with trajectory %s', async (trajectory, retry) => {
    const session = await startAdapter(fakePiAdapter(), baseTask, await makeCtx({ ...process.env, FAKE_PI_TRAJECTORY: trajectory }));
    openSessions.push(session);
    const failure = await (async () => { for await (const _event of session.events); })().then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ phase: 'run', retry, failure: { class: 'runtime_exited' } });
  });

  it('does not retry when queue overflow hid a tool start from the event consumer', async () => {
    const closed = Promise.withResolvers<void>();
    const spawnFn = ((command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      const child = realSpawn(command, args, options);
      child.once('close', () => closed.resolve());
      return child;
    }) as never;
    const adapter = new PiAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }), spawnFn });
    const session = await startAdapter(adapter, baseTask, await makeCtx({
      ...process.env, FAKE_PI_BUFFERED_EVENTS: String(DEFAULT_ASYNC_QUEUE_CAPACITY),
    }));
    openSessions.push(session);
    await closed.promise;
    await expect(session.events[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      phase: 'run', retry: 'non-retryable', cause: expect.any(AsyncQueueOverflowError),
    });
  });

  it('does not retry the whole task when the transport fails after a tool result', async () => {
    let child: ReturnType<typeof realSpawn> | undefined;
    const spawnFn = ((command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      child = realSpawn(command, args, options);
      return child;
    }) as never;
    const adapter = new PiAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }), spawnFn });
    const session = await startAdapter(adapter, baseTask, await makeCtx({ ...process.env, FAKE_PI_HANG_AFTER_TOOL: '1' }));
    openSessions.push(session);
    if (!child) throw new Error('pi child was not spawned');
    expect((await takeEvents(session, 2)).map(event => event.type)).toEqual(['tool_use', 'tool_result']);
    child.emit('error', new Error('simulated pi child error'));
    const failure = await (async () => { for await (const _event of session.events); })().then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ phase: 'run', retry: 'non-retryable', failure: { class: 'unknown' } });
  });

  it('marks pi exiting before it answers the initial prompt runtime_exited (#869)', async () => {
    const task: RuntimeTaskInput = { ...baseTask, sessionRef: 'some-other-unknown-id' };
    await expect(startAdapter(fakePiAdapter(), task, await makeCtx())).rejects.toMatchObject({
      phase: 'start', message: expect.stringMatching(/No session found matching/), failure: { class: 'runtime_exited' },
    });
  });

  it('marks pi exiting before get_state runtime_exited, and a refused get_state unknown (#869)', async () => {
    await expect(startAdapter(fakePiAdapter(), baseTask, await makeCtx({ ...process.env, FAKE_PI_GET_STATE_EXIT: '1' }))).rejects.toMatchObject({
      phase: 'start', message: expect.stringMatching(/before yielding an authoritative session id/), failure: { class: 'runtime_exited' },
    });
    await expect(startAdapter(fakePiAdapter(), baseTask, await makeCtx({ ...process.env, FAKE_PI_GET_STATE_FAIL: '1' }))).rejects.toMatchObject({
      phase: 'start', failure: { class: 'unknown' },
    });
  });

  it('surfaces a pi_subagents_tool_conflict startup refusal as a non-retryable conflict error rather than a transport error (#2990)', async () => {
    const conflict = 'pi_subagents_tool_conflict: BYOK owns subagent tools to enforce authorization and file-scope rules, but /tmp/custom-subagent.ts registers tool(s) subagent — remove or disable /tmp/custom-subagent.ts in your Pi extensions/settings';
    const stderr = `byok-pi-rpc: Error: byok-pi-rpc: ${conflict}\n    at fail (file:///app/pi-runtime-host.js:1:1)`;
    const failure = await startAdapter(
      fakePiAdapter(),
      baseTask,
      await makeCtx({ ...process.env, FAKE_PI_CRASH_WITH_STDERR: stderr }),
    ).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(failure).toMatchObject({
      phase: 'start',
      retry: 'non-retryable',
      message: conflict,
      failure: { class: 'unknown' },
    });
  });

  it('a task.offer carrying a known sessionRef resumes it via the real `--session <id>` flag', async () => {
    const adapter = fakePiAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_PI_SESSION_ID: 'resume-me-123' });
    const task: RuntimeTaskInput = { ...baseTask, sessionRef: 'resume-me-123' };
    const session = await startAdapter(adapter, task, ctx);
    openSessions.push(session);
    expect(session.sessionRef).toBe('resume-me-123');
  });

  it('an unresolvable sessionRef surfaces pi\'s real resume rejection as a clean start() failure, not a hang (empirically confirmed against real pi: "No session found matching ...", exit 1)', async () => {
    const adapter = fakePiAdapter();
    // FAKE_PI_SESSION_ID defaults to 'fake-session-1' — this ref never matches it.
    const ctx = await makeCtx();
    const task: RuntimeTaskInput = { ...baseTask, sessionRef: 'some-other-unknown-id' };
    await expect(startAdapter(adapter, task, ctx)).rejects.toThrow(/No session found matching/);
  });

  it('interrupt() sends abort and the fake pi settles afterward', async () => {
    const adapter = fakePiAdapter();
    const ctx = await makeCtx();
    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    await takeEvents(session, 5); // drain the initial prompt's events first
    await expect(session.interrupt()).resolves.toBeUndefined();

    const postAbort = await takeEvents(session, 2);
    expect(postAbort).toEqual([{ type: 'usage', contextTokens: 0, contextWindow: 1000000, contextSource: 'estimate' }, { type: 'turn_end' }]);
  });

  it('resolves a steer Pi delivered and rejects the ones the turn leaves behind', async () => {
    const session = await startAdapter(fakePiAdapter(), baseTask,
      await makeCtx({ ...process.env, FAKE_PI_HANG_AFTER_TOOL: '1', FAKE_PI_STEERS_DELIVERED: '1' }));
    openSessions.push(session);
    const settled: string[] = [];
    // The same text twice: Pi delivers the older one.
    const steers = ['first', 'second'].map(name => session.steer('same text')
      .then(() => settled.push(name), error => settled.push(isSteerNotDeliveredError(error) ? `${name} not delivered` : String(error))));
    await steers[0];
    expect(settled).toEqual(['first']);
    await session.interrupt();
    await Promise.all(steers);
    expect(settled).toEqual(['first', 'second not delivered']);
    await expect(session.steer('after the turn')).rejects.toSatisfy(isSteerNotDeliveredError);
  });

  it('rejects a waiting steer when the Pi process ends', async () => {
    const session = await startAdapter(fakePiAdapter(), baseTask,
      await makeCtx({ ...process.env, FAKE_PI_HANG_AFTER_TOOL: '1', FAKE_PI_STEERS_DELIVERED: '0' }));
    openSessions.push(session);
    const steer = expect(session.steer('too late')).rejects.toSatisfy(isSteerNotDeliveredError);
    await session.close();
    await steer;
  });

  it('surfaces a missing-API-key rejection from the initial prompt as a clean start() failure', async () => {
    const adapter = fakePiAdapter();
    const ctx = await makeCtx({ ...process.env, FAKE_PI_NO_KEY: '1' });
    await expect(startAdapter(adapter, baseTask, ctx)).rejects.toThrow(/No API key found/);
  });

  it('carries the session cwd for a task whose only MCP server is a reserved SDK helper', async () => {
    // The reserved helpers (memory, messaging) are MCP server children like
    // any projected toolset server, and pi's own extension opens them from
    // this config — so the cwd has to be in the file even when the device
    // projected no host toolset at all.
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawnFn = ((_command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      calls.push({ args: [...args], env: options?.env ?? {} });
      return realSpawn(FIXTURE_PATH, args, options);
    }) as never;
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }),
      spawnFn,
    });
    const ctx = await makeCtx();
    ctx.mcpServers = { byokagentmemory: { command: '/opt/byok-agent-memory-mcp' } };

    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    const configPath = calls[0]?.args[calls[0]!.args.indexOf('--config') + 1];
    if (typeof configPath !== 'string') throw new Error('missing pi mcp config path');
    expect(JSON.parse(await fs.readFile(configPath, 'utf8')).mcp).toMatchObject({
      mcpServers: { byokagentmemory: { command: '/opt/byok-agent-memory-mcp' } },
      // `mcp-extension.ts` refuses to open any server without this and passes
      // it straight to `spawn` as the child's cwd (`pi-mcp-launch-cwd.test.ts`
      // reads it back out of a real child). It is the session cwd, as in OAR.
      launchCwd: ctx.workspaceDir,
    });

    await session.close();
    openSessions.splice(openSessions.indexOf(session), 1);
  });

  it('loads bundled web access, subagents, and an isolated task-scoped MCP config, then removes the config on close', async () => {
    const calls: Array<{ args: string[]; env: NodeJS.ProcessEnv }> = [];
    const spawnFn = ((_command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      calls.push({ args: [...args], env: options?.env ?? {} });
      return realSpawn(FIXTURE_PATH, args, options);
    }) as never;
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }),
      spawnFn,
    });
    const ctx = await makeCtx();
    ctx.mcpServers = {
      docs: { command: '/opt/docs-mcp', args: ['--readonly'], env: { BYOK_AGENT_MESSAGE_CONTEXT: 'sealed-context' } },
    };
    ctx.mcpToolsetTools = observationOf({ docs: ['search_docs'] });

    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([
      expect.stringMatching(/^--config-digest=[0-9a-f]{64}$/),
      '--config', expect.any(String),
      '--mode',
      'rpc',
    ]);
    const configPath = calls[0]?.args[calls[0]!.args.indexOf('--config') + 1];
    expect(typeof configPath).toBe('string');
    expect(calls[0]?.env.BYOK_PI_PERMISSION_MODE).toBeUndefined();
    // The daemon's observation travels WITH the servers: the extension
    // registers exactly these tools and discovers none of its own.
    expect(JSON.parse(await fs.readFile(configPath as string, 'utf8')).mcp).toEqual({
      mcpEnv: projectPiMcpEnvironment(ctx.env),
      mcpServers: {
        docs: { command: '/opt/docs-mcp', args: ['--readonly'], env: { BYOK_AGENT_MESSAGE_CONTEXT: 'sealed-context' } },
      },
      observation: observationOf({ docs: ['search_docs'] }),
      // pi's own extension opens these servers, so the operator's
      // command/args are untouched and the session cwd travels beside them —
      // it reaches `spawn` as `cwd`.
      launchCwd: ctx.workspaceDir,
    });

    await session.close();
    openSessions.splice(openSessions.indexOf(session), 1);
    await expect(fs.access(configPath as string)).rejects.toThrow();
  });

  /** Fake Pi started in the memory lane, which only the daemon's dream offer selects. */
  async function memoryLaneFixture(env: NodeJS.ProcessEnv, onSpawn: (args: string[], child: ChildProcess) => void) {
    const ctx = await makeCtx();
    ctx.workspaceDir = await fs.realpath(ctx.workspaceDir);
    ctx.agentHome = ctx.workspaceDir;
    ctx.env = { PATH: process.env.PATH, HOME: ctx.workspaceDir, FAKE_PI_HOST_READY: '1', ...env };
    const memoryLane = await resolveFileScopeGrant({ fileScope: { mode: 'memory' },
      home: { path: ctx.workspaceDir, identity: await fs.stat(ctx.workspaceDir, { bigint: true }) },
      attempt: { homeAccess: 'writer' } });
    const adapter = new PiAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }),
      spawnFn: ((_command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
        const child = realSpawn(FIXTURE_PATH, args, options);
        onSpawn(args, child);
        return child;
      }) as never });
    const wrapped: import('../adapters/runtime-session.js').DriverHost = { driverDescriptor: adapter.driverDescriptor,
      detect: () => adapter.detect(), prepare: async input => {
        const prepared = await adapter.prepare(input);
        if (prepared.kind !== 'prepared') return prepared;
        return { ...prepared, operation: { ...prepared.operation,
          start: input => prepared.operation.start({ ...input, memoryLane }) } };
      } };
    return { ctx, adapter: wrapped };
  }

  it.skipIf(process.platform === 'win32')('keeps runtime PATH and HOME out of the memory-lane MCP config', async () => {
    let mcpEnvNames: string[] | undefined;
    const { ctx, adapter } = await memoryLaneFixture({}, args => {
      mcpEnvNames = Object.keys(JSON.parse(readFileSync(args[args.indexOf('--config') + 1]!, 'utf8')).mcp.mcpEnv);
    });
    try {
      await expect(startPreparedOperation(adapter, baseTask, {
        ...ctx, skills: [{ id: 'review', name: 'review', description: 'Review the task.', dir: ctx.workspaceDir }],
      })).rejects.toThrow('invalid Pi memory-only launch');
      expect(mcpEnvNames).toBeUndefined();
      const session = await startPreparedOperation(adapter, baseTask, ctx);
      openSessions.push(session);
      expect(mcpEnvNames).toEqual([]);
    } finally { await Promise.all(openSessions.splice(0).map(session => session.close())); await fs.rm(ctx.workspaceDir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform === 'win32')('ends the process of a memory run whose Pi never answers the abort', async () => {
    let child: ChildProcess | undefined;
    const { ctx, adapter } = await memoryLaneFixture({ FAKE_PI_ABORT_SILENT: '1', FAKE_PI_HANG_AFTER_TOOL: '1' }, (_args, spawned) => { child = spawned; });
    try {
      const session = await startPreparedOperation(adapter, baseTask, ctx);
      openSessions.push(session);
      await session.interrupt();
      expect(child!.exitCode ?? child!.signalCode).not.toBeNull();
      await session.close();
    } finally { await Promise.all(openSessions.splice(0).map(session => session.close())); await fs.rm(ctx.workspaceDir, { recursive: true, force: true }); }
  }, 30_000);

  it.skipIf(process.platform === 'win32')('writes one private launch file without provider credential values and removes it on close', async () => {
    // Synthetic values only; assertions report booleans, never file text.
    const calls: string[][] = [];
    const spawnFn = ((_command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
      calls.push([...args]);
      return realSpawn(FIXTURE_PATH, args, options);
    }) as never;
    const adapter = new PiAdapter({ resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }), spawnFn });
    const ctx = await makeCtx({
      ...process.env,
      OPENAI_API_KEY: 'synthetic-provider-credential',
      PROBE_USER_SETTING: 'synthetic-user-setting',
    });

    const session = await startAdapter(adapter, baseTask, ctx);
    openSessions.push(session);
    const configPath = calls[0]?.[calls[0]!.indexOf('--config') + 1];
    if (typeof configPath !== 'string') throw new Error('missing pi launch config path');
    const configDir = path.dirname(configPath);
    expect((await fs.stat(configDir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(configPath)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(configDir)).toEqual(['rpc-launch.json']);
    const text = await fs.readFile(configPath, 'utf8');
    const mcpEnvNames = Object.keys((JSON.parse(text) as { mcp: { mcpEnv: Record<string, string> } }).mcp.mcpEnv);
    expect({
      providerName: mcpEnvNames.includes('OPENAI_API_KEY'),
      providerValue: text.includes('synthetic-provider-credential'),
      userName: mcpEnvNames.includes('PROBE_USER_SETTING'),
      userValue: text.includes('synthetic-user-setting'),
    }).toEqual({ providerName: false, providerValue: false, userName: true, userValue: true });

    await session.close();
    openSessions.splice(openSessions.indexOf(session), 1);
    await expect(fs.access(configDir)).rejects.toThrow();
  });

  it('fails non-retryably when the tool observation drifts between prepare() and start()', async () => {
    // pi bakes no grant into a CLI argument — the task-scoped MCP config the
    // extension registers from IS the grant — so without a re-check at start()
    // a caller could hand start() a widened observation and the child would
    // register tools nobody admitted this task for. The refusal lands before
    // the config is written and before anything is spawned.
    const calls: string[][] = [];
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: FIXTURE_PATH, source: 'env' }),
      spawnFn: ((_command: string, args: string[]) => {
        calls.push([...args]);
        throw new Error('spawn must not be reached');
      }) as never,
    });
    const ctx = await makeCtx();
    ctx.mcpServers = { docs: { command: '/opt/docs-mcp' } };
    ctx.mcpToolsetTools = observationOf({ docs: ['search_docs'] });
    ctx.startMcpToolsetTools = observationOf({ docs: ['search_docs', 'peek_docs'] });

    await expect(startAdapter(adapter, baseTask, ctx)).rejects.toMatchObject({
      retry: 'non-retryable',
      message: expect.stringContaining('different MCP toolset tool authority'),
    });
    // The widened observation never reached a process.
    expect(calls).toHaveLength(0);
  });

  it('consumes the daemon observation, like every other toolset-capable adapter', () => {
    // Pi registers one tool per observed MCP tool with that tool's real
    // schema, so it needs the observation the daemon takes before admission.
    expect(fakePiAdapter().driverDescriptor.requiresMcpToolsetToolObservation).toBe(true);
  });

  it('rejects an ungrantable projected server name before anything is spawned', async () => {
    // claude and codex refuse this in prepare() because they interpolate the
    // name into a CLI grant. pi refuses it for its own reason: the projection
    // the extension registers from applies the same name rule, so the failure
    // would otherwise land at extension load inside an already-claimed task's
    // child, where only its stderr carries the message.
    const adapter = new PiAdapter({
      resolveBin: () => { throw new Error('resolveBin must not be reached'); },
      spawnFn: (() => { throw new Error('spawn must not be reached'); }) as never,
    });
    const offer: RuntimeTaskInput = { ...baseTask };
    const rejection = await adapter.prepare({
      offer,
      descriptor: adapter.driverDescriptor,
      requiredToolsetIds: ['docs'],
      mcpServers: { 'docs.read.v1': { command: '/opt/docs-mcp' } },
      mcpToolsetTools: observationOf({ 'docs.read.v1': ['search_docs'] }),
    });
    expect(rejection).toMatchObject({
      kind: 'reject',
      retryable: false,
      reason: expect.stringMatching(/pi adapter cannot register projected MCP toolset tools/u),
    });
    expect((rejection as { reason: string }).reason).toMatch(/docs\.read\.v1/u);
  });

  it('rejects a projected server the daemon never observed, before anything is spawned', async () => {
    const adapter = new PiAdapter({
      resolveBin: () => { throw new Error('resolveBin must not be reached'); },
      spawnFn: (() => { throw new Error('spawn must not be reached'); }) as never,
    });
    const offer: RuntimeTaskInput = { ...baseTask };
    const rejection = await adapter.prepare({
      offer,
      descriptor: adapter.driverDescriptor,
      requiredToolsetIds: ['docs'],
      mcpServers: { docs: { command: '/opt/docs-mcp' } },
    });
    // The extension refuses to discover a projected server's tools itself; the
    // adapter must not hand it a task that can only end that way.
    expect(rejection).toMatchObject({ kind: 'reject', retryable: false });
    expect((rejection as { reason: string }).reason).toMatch(/no tools\/list observation/u);
  });

  it('accepts a toolset offer and hands the observation to the extension', async () => {
    const adapter = fakePiAdapter();
    const offer: RuntimeTaskInput = { ...baseTask };
    await expect(adapter.prepare({
      offer,
      descriptor: adapter.driverDescriptor,
      requiredToolsetIds: ['docs'],
      mcpServers: { docs: { command: '/opt/docs-mcp' } },
      mcpToolsetTools: observationOf({ docs: ['search_docs'] }),
    })).resolves.toMatchObject({ kind: 'prepared' });
  });

  it('prepares a valid blob-ref without fetching it; TaskRunner resolves its string after claim', async () => {
    const adapter = fakePiAdapter();
    const task: RuntimeTaskInput = {
      ...baseTask,
      instruction: { blobRef: { blobId: 'b1', contentHash: `sha256:${'0'.repeat(64)}`, size: 10, contentType: 'text/plain' } },
    };
    await expect(adapter.prepare({
      offer: task,
      descriptor: adapter.driverDescriptor,
      requiredToolsetIds: [],
    })).resolves.toMatchObject({ kind: 'prepared' });
  });

  it('descriptor advertises exactly what the adapter can express', () => {
    const adapter = fakePiAdapter();
    expect(adapter.driverDescriptor.capabilities).toEqual({
      steer: true,
      images: true,
      resume: true,
      mcpToolsets: true,
      skills: true,
      messageDraft: true,
      // pi never requests approval, so it is never handed the approval channel.
      approvalInteractive: false,
      toolAuthorizationAuto: true,
      preparedLane: true,
      isolation: { userInstructions: false, userOutputStyle: true, userMemory: true, userSkills: false, userHookContext: false, userMcpServers: false, sessionPersistence: false },
    });
  });
});

describe('PiAdapter against the pinned package runtime (no network/API key required)', () => {
  it('detect() reads back the pinned executable version', async () => {
    const adapter = new PiAdapter();
    const result = await adapter.detect();
    // The pin is an npm alias onto the SDK's Pi fork, so the executable reports
    // the fork's own version; the client manifest is the one authority for it.
    expect(result).toMatchObject({ kind: 'available', version: resolvePiRuntimeIdentity().version });
  });
});
