import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as realSpawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { PiAdapter, type PiAdapterOptions } from '../adapters/pi/pi-adapter';
import { parsePiAgentResources } from '../adapters/pi/agent-resources';
import { serializePiHostConfig } from '../adapters/pi/runtime-host-binding';
import { startPreparedOperation } from './fixtures/prepared-operation';
import { sealRuntimeOperationManifest } from '@byok-sdk/runtime';
import { testExecutionScratch } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { projectPiMcpEnvironment } from '../adapters/pi/mcp-environment';
import type { DriverSession } from '../adapters/runtime-session.js';

const PI_TARGET = { lane: 'auto' } as const;

const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));
const roots: string[] = [];
const sessions: DriverSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map(session=>session.close()));
  await Promise.all(roots.splice(0).map(root=>fs.rm(root,{recursive:true,force:true})));
});

describe('Pi Agent resources', () => {
  it.each([
    { agentUserContext:'excluded', agentExtensionPaths:[path.resolve('approved.ts')] },
    { agentUserContext:'inherit' },
  ] satisfies PiAdapterOptions[])('seals explicit resources only for Agent operations: %j', async (options) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'byok-pi-agent-policy-')));
    roots.push(root);
    const configs: Record<string,unknown>[] = [];
    const adapter = new PiAdapter({ ...options, resolveBin:()=>({command:FAKE_PI,source:'env'}),
      spawnFn: ((_command:string,args:string[],spawnOptions:Parameters<typeof realSpawn>[2])=>{
        const configPath = args[args.indexOf('--config')+1]!;
        // Capture the configuration while the process is being launched.
        configs.push(JSON.parse(readFileSync(configPath, 'utf8')));
        return realSpawn(FAKE_PI,args,spawnOptions);
      }) as typeof realSpawn,
    });
    for (const agent of [false,true]) {
      const session = await startPreparedOperation(adapter,{ target: PI_TARGET, instruction:'hello'}, {
        workspaceDir:root,env:process.env,...(agent?{agentHome:root}:{}),
      });
      sessions.push(session);
    }
    expect(configs.map(config=>config.version)).toEqual([14,14]);
    expect(configs[0]).toMatchObject({agentUserContext:'inherit',agentHome:null,skillPaths:[],agentExtensionPaths:[],fileScope:null});
    expect(configs[1]).toMatchObject({agentUserContext:options.agentUserContext,agentHome:options.agentUserContext==='excluded'?root:null,skillPaths:[],agentExtensionPaths:options.agentExtensionPaths ?? [],fileScope:null});
    for (const config of configs) expect(config).not.toHaveProperty('agentToolPolicy');
  });

  it('copies explicit resource grants and binds them into the launch digest', () => {
    const extensionPaths = [path.resolve('approved-extension.ts')];
    const resources = parsePiAgentResources({agentUserContext:'excluded',extensionPaths});
    extensionPaths.length = 0;
    expect(resources.extensionPaths).toEqual([path.resolve('approved-extension.ts')]);
    expect(serializePiHostConfig(resources).digest).not.toBe(serializePiHostConfig({...resources,extensionPaths:[]}).digest);
  });

  it.each([
    {agentUserContext:'excluded-ish'}, {agentUserContext:null},
    {agentExtensionPaths:['npm:unapproved']}, {agentExtensionPaths:[path.resolve('x'),path.resolve('x')]},
  ])('rejects invalid resource grants %j', options => {
    expect(()=>new PiAdapter(options as PiAdapterOptions)).toThrow('Pi Agent resources');
  });

  it('refuses excluded user context on the RPC lane before spawning when the Agent manifest has no canonical-home lease', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'byok-pi-unleased-')));
    roots.push(root);
    let spawned = false;
    const adapter = new PiAdapter({agentUserContext:'excluded',resolveBin:()=>({command:FAKE_PI,source:'env'}),spawnFn:(()=>{spawned=true;throw new Error('unexpected spawn');}) as never});
    const prepared = await adapter.prepare({offer:{ target: PI_TARGET, instruction:'hello'},descriptor:adapter.driverDescriptor,requiredToolsetIds:[]});
    if (prepared.kind !== 'prepared') throw new Error(prepared.reason);
    const scratch = await testExecutionScratch();
    try {
      const runtimeLaunch = await prepared.operation.resolveRuntimeLaunch!({kind:'instruction',cwd:root,env:process.env,scratch});
      const manifest = sealRuntimeOperationManifest({
        taskId:'unleased',runtimeId:'pi',descriptor:adapter.driverDescriptor,requiredToolsetIds:[], requiredSkillIds:[],
        cwd:root,agentRef:{agentId:'unleased',profileRevision:'r1'},
        workspace:{workspaceDir:root},forwardedEnvironmentNames:[],
      });
      await expect(prepared.operation.start({kind:'instruction',scratch,runtimeLaunch,manifest,env:process.env,mcpEnv:projectPiMcpEnvironment(process.env),instruction:'hello'} as never))
        .rejects.toThrow('Pi Agent user-context exclusion requires a sealed canonical-home lease');
      expect(spawned).toBe(false);
    } finally { await scratch.release(); }
  });

  it('serializes a canonical skill path when the scratch directory is an alias', async () => {
    const workspaceDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-pi-scratch-alias-')));
    roots.push(workspaceDir);
    const scratch = await testExecutionScratch();
    try {
      const sdkDir = path.join(workspaceDir, 'sdk-alias');
      await fs.symlink(scratch.sdkDir, sdkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const skillDir = path.join(await fs.realpath(scratch.sdkDir), '0-review');
      await fs.mkdir(skillDir);
      let launchSkills: string[] | undefined;
      const adapter = new PiAdapter({ resolveBin: () => ({ command: FAKE_PI, source: 'env' }),
        spawnFn: (_command, args) => {
          if (!Array.isArray(args)) throw new Error('missing Pi launch arguments');
          const config = JSON.parse(readFileSync(args[args.indexOf('--config') + 1]!, 'utf8'));
          launchSkills = config.skillPaths;
          throw new Error('capture launch before spawn');
        } });
      await expect(startPreparedOperation(adapter, { target: PI_TARGET, instruction: 'Review.' }, {
        workspaceDir, env: process.env, scratch: { ...scratch, sdkDir },
        skills: [{ id: 'review', name: 'review', description: 'Review the task.', dir: skillDir }],
      })).rejects.toThrow('pi runtime process could not be spawned');
      expect(launchSkills).toEqual([skillDir]);
    } finally { await scratch.release(); }
  });

  it('refuses a missing explicit skill on the RPC lane before spawning, without a retry', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'byok-pi-missing-skill-')));
    roots.push(root);
    let spawned = false;
    const adapter = new PiAdapter({resolveBin:()=>({command:FAKE_PI,source:'env'}),spawnFn:(()=>{spawned=true;throw new Error('unexpected spawn');}) as never});
    const prepared = await adapter.prepare({offer:{ target: PI_TARGET, instruction:'hello'},descriptor:adapter.driverDescriptor,requiredToolsetIds:[]});
    if (prepared.kind !== 'prepared') throw new Error(prepared.reason);
    const scratch = await testExecutionScratch();
    try {
      const runtimeLaunch = await prepared.operation.resolveRuntimeLaunch!({kind:'instruction',cwd:root,env:process.env,scratch});
      const manifest = sealRuntimeOperationManifest({
        taskId:'missing-skill',runtimeId:'pi',descriptor:adapter.driverDescriptor,requiredToolsetIds:[], requiredSkillIds:['missing'],
        cwd:root,agentRef:{agentId:'missing-skill',profileRevision:'r1'},lease:{leaseId:'lease',canonicalHome:root},
        workspace:{workspaceDir:root},forwardedEnvironmentNames:[],
      });
      await expect(prepared.operation.start({kind:'instruction',scratch,runtimeLaunch,manifest,env:process.env,mcpEnv:projectPiMcpEnvironment(process.env),instruction:'hello', skills:[{ id:'missing', name:'missing', description:'Missing projected skill', dir:path.join(scratch.sdkDir,'missing') }]}))
        .rejects.toMatchObject({name:'RuntimeExecutionFailure',phase:'start',retry:'non-retryable',message:'Pi skill path is missing or unreadable'});
      expect(spawned).toBe(false);
    } finally { await scratch.release(); }
  });

  it.each([{agentUserContext:'excluded'}, {agentExtensionPaths:[path.resolve('extension.ts')]}] satisfies PiAdapterOptions[])('refuses Agent resources %j on the prepared lane before spawning or reading its artifact', async options => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'byok-pi-unsupported-policy-')));
    roots.push(root);
    let spawned = false;
    const adapter = new PiAdapter({...options,resolveBin:()=>({command:FAKE_PI,source:'env'}),spawnFn:(()=>{spawned=true;throw new Error('unexpected spawn');}) as never});
    const prepared = await adapter.prepare({offer:{ target: PI_TARGET, instruction:'hello'},descriptor:adapter.driverDescriptor,requiredToolsetIds:[]});
    if (prepared.kind !== 'prepared') throw new Error(prepared.reason);
    const scratch = await testExecutionScratch();
    try {
      const runtimeLaunch = await prepared.operation.resolveRuntimeLaunch!({kind:'prepared',cwd:root,env:process.env,scratch});
      const manifest = sealRuntimeOperationManifest({
        taskId:'restricted',runtimeId:'pi',descriptor:adapter.driverDescriptor,requiredToolsetIds:[], requiredSkillIds:[],
        cwd:root,agentRef:{agentId:'restricted',profileRevision:'r1'},lease:{leaseId:'lease',canonicalHome:root},
        workspace:{workspaceDir:root},forwardedEnvironmentNames:[],
      });
      await expect(prepared.operation.start({kind:'prepared',scratch,runtimeLaunch,manifest,env:process.env,preparation:{} as never}))
        .rejects.toThrow('Pi Agent resources are supported only by the ordinary RPC lane');
      expect(spawned).toBe(false);
    } finally { await scratch.release(); }
  });
});
