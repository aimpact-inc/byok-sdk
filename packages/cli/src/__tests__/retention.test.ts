import { type Envelope, createEnvelope } from '@byok-sdk/wire';
import { TaskRunner } from '../../../device/src/daemon/task-runner.js';
import { AgentEgressController } from '../../../device/src/daemon/agent-egress-controller.js';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';
import { ApprovalRegistry } from '../../../device/src/daemon/approvals.js';
import { testScratchOwner } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from '../../../device/src/__tests__/fixtures/activity-ingress';
import { FRESH_OFFER } from '../../../device/src/__tests__/fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from '../../../device/src/__tests__/support/advertised-capabilities';
import {
  acquireAgySessionRetention,
  acquirePiSessionRetention,
  acquirePiSessionWriter,
} from '@byok-sdk/platform/internal';
import type { RetentionLimits } from '@byok-sdk/device/internal';
import {
  RETENTION_LIMITS,
  runtimeReclaimedBytes,
} from '../../../device/src/daemon/retention/runtime-accounting.js';
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentHomeManager } from '../../../device/src/agent-home.js';
import {
  AgentSessionHandoffStore,
  sessionFileName,
} from '../../../device/src/daemon/agent-session-handoff-store.js';
import { SqliteLocalTaskJournal } from '@byok-sdk/device';
import { journalHash } from '@byok-sdk/device';
import {
  type JournalIdentity,
  JournalIntegrityError,
} from '../../../device/src/daemon/journal/journal.js';
import { acquireReplicaLock } from '../../../worker/src/adapters/pi-durable/replica.js';
import { sqliteFileProbe } from '@byok-sdk/store/sqlite';
import { ScratchRootPathError } from '@byok-sdk/platform';
import { ScratchRoot, defaultScratchRoot, validateScratchRoot } from '@byok-sdk/platform/internal';
import { createRetentionRegistry } from '../../../device/src/daemon/retention/producers.js';
import { RetentionSweeper } from '../../../device/src/daemon/retention/sweeper.js';
import { StoragePressure } from '../../../device/src/daemon/retention/pressure.js';
import { resolveStorageConfig } from '@byok-sdk/device/internal';
import {
  LocalStorageConfigError,
  type StorageBudgetInput,
} from '../../../device/src/daemon/retention/config.js';
import {
  type ClassAuthority,
  type ClassUsage,
  EXPIRING_CLASS_IDS,
  type ExpiringClassId,
  PROTECTED_CLASS_BOUNDS,
  PROTECTED_CLASS_IDS,
  type ProtectedClassId,
  type RetentionClassId,
  RetentionRegistry,
  type SweepBudget,
} from '../../../device/src/daemon/retention/registry.js';
import { createTestEngineWithAdapters } from './fixtures/test-device';
import { createSupportBundle } from '../diagnostics/support-bundle';
import { testScratchRoot, testExecutionScratch } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { StubRuntimeAdapter } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
const cleanups: (()=>Promise<void>)[]=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();vi.restoreAllMocks();});
const DAY=86_400_000;
const identity:JournalIdentity={productId:'retention',tenantId:'tenant',deviceId:'device'};
// Counts, not wall-clock windows, decide what a fixture pass removes; a test of the time cuts injects RETENTION_LIMITS.
const untimedLimits:RetentionLimits={...RETENTION_LIMITS,homeDeletionWindowMs:DAY};
async function fixture(input:{max?:number;journal?:SqliteLocalTaskJournal;home?:AgentHomeManager;store?:string;budget?:StorageBudgetInput;freeBytes?:number;usageScanLimit?:number;piSessionDir?:string;agySessionStore?:string;ttlMs?:Partial<Record<ExpiringClassId,number>>;maxPassDurationMs?:number;limits?:RetentionLimits}={}) {
 const store=input.store??testScratchRoot();let time=Date.parse('2026-10-14T00:00:00.000Z');const clock=()=>new Date(time);
 const config=resolveStorageConfig(store,{scratchRoot:testScratchRoot(),retention:{maxDeletionsPerPass:input.max??256,ttlMs:input.ttlMs,maxPassDurationMs:input.maxPassDurationMs??DAY},...(input.budget?{budget:input.budget}:{})});
 const scratch=new ScratchRoot(config.scratchRoot,clock);await scratch.open();
 const registry=createRetentionRegistry({storeDir:store,scratch,config,clock,journal:()=>input.journal,identity:()=>identity,preparation:()=>undefined,
  ...(input.home?{home:input.home,handoffs:new AgentSessionHandoffStore()}:{}),...(input.usageScanLimit===undefined?{}:{usageScanLimit:input.usageScanLimit}),...(input.piSessionDir===undefined?{}:{piSessionDir:input.piSessionDir}),...(input.agySessionStore===undefined?{}:{agySessionStore:input.agySessionStore}),limits:input.limits??untimedLimits});
 const pressure=new StoragePressure(config.budget),failures:string[]=[];
 const sweeper=new RetentionSweeper({registry,config,clock,pressure,freeBytes:async()=>input.freeBytes??1_000_000_000,jitter:(_s,ms)=>ms,onFailure:(_t,id,code,taskId,file)=>{failures.push([id,code,...(taskId===undefined?[]:[taskId]),...(file===undefined?[]:[file])].join(':'));}});
 cleanups.push(()=>sweeper.stop());return {store,scratch,sweeper,registry,pressure,failures,config,clock,advance:(ms:number)=>{time+=ms;}};
}
const fakeAuthority=(id:RetentionClassId):ClassAuthority=>({roots:[],owner:'sdk',scope:'store',bound:PROTECTED_CLASS_IDS.includes(id as ProtectedClassId)?PROTECTED_CLASS_BOUNDS[id as ProtectedClassId]:{kind:'ttl',ttlMs:DAY}});
const fakeRegistry=(measure:(id:RetentionClassId)=>Promise<ClassUsage>,...rest:ConstructorParameters<typeof RetentionRegistry> extends [unknown,...infer R]?R:never)=>
 new RetentionRegistry([...EXPIRING_CLASS_IDS.map(id=>({id,authority:fakeAuthority(id),measure:()=>measure(id),sweep:async()=>{}})),...PROTECTED_CLASS_IDS.map(id=>({id,authority:fakeAuthority(id),measure:()=>measure(id)}))],...rest);
const usage=(f:{sweeper:RetentionSweeper},id:RetentionClassId)=>f.sweeper.snapshot().classes.find(entry=>entry.classId===id)!;
async function stamp(file:string,iso:string){const when=new Date(iso);await fs.utimes(file,when,when);}
async function idleHome(files=0){
 const home=new AgentHomeManager({hostStorageRoot:testScratchRoot()}),binding=await home.prepare({agentId:'agent',profileRevision:'1'}),directory=binding.resolution.canonicalHome;
 for(let index=0;index<files;index++)await fs.writeFile(path.join(directory,`file-${index}`),'x');
 return {home,binding,directory};
}
const exists=(file:string)=>fs.lstat(file).then(()=>true,(error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return false;throw error;});
async function old(file:string){const when=new Date('2026-10-01T00:00:00Z');await fs.utimes(file,when,when);}
async function terminal(journal:SqliteLocalTaskJournal,taskId:string,state:'pending'|'confirmed',at='2026-09-01T00:00:00.000Z',owner:JournalIdentity=identity) {
 const bytes=JSON.stringify({task_id:taskId});await journal.appendEnvelope({identity:owner,taskId,envelopeId:taskId,seq:1,bytes,bytesHash:journalHash(bytes),receivedAt:at,opensTask:true});
 await journal.recordTerminal({taskId,terminalType:'complete',bytes,payloadHash:journalHash(bytes),truthState:state,attempt:1,recordedAt:at});
}
it('disposal deletes SDK secrets and execution directory immediately without a released marker; abandoned runs expire by mtime',async()=>{
 const f=await fixture(),s=await f.scratch.create();expect(s.token).toMatch(/^[1-9][0-9]*$/u);expect(s.env).toEqual({TMPDIR:s.runtimeDir,TEMP:s.runtimeDir,TMP:s.runtimeDir});
 await fs.writeFile(path.join(s.sdkDir,'mcp-config.json'),'secret');await fs.writeFile(path.join(s.runtimeDir,'output'),'output');
 await f.sweeper.runPass('periodic');expect(await exists(s.sdkDir)).toBe(true);await s.release();
 expect(await exists(s.sdkDir)).toBe(false);expect(await exists(s.runtimeDir)).toBe(false);expect(await exists(path.dirname(s.sdkDir))).toBe(false);
 const abandoned=await f.scratch.create();expect(abandoned.token).toBe('2');
 await fs.writeFile(path.join(abandoned.sdkDir,'mcp-config.json'),'secret');await fs.writeFile(path.join(abandoned.runtimeDir,'output'),'output');
 f.scratch.abandon(abandoned.token);
 f.advance(DAY-1);await f.sweeper.runPass('periodic');expect(await exists(abandoned.sdkDir)).toBe(false);expect(await exists(abandoned.runtimeDir)).toBe(true);
 expect(await exists(path.join(path.dirname(abandoned.sdkDir),'released'))).toBe(false);
 f.advance(1);await f.sweeper.runPass('periodic');expect(await exists(abandoned.runtimeDir)).toBe(false);
});
it('startup open clears leftover execution directories under the device lock while preserving held Grok logins',async()=>{
 const f=await fixture(),s=await f.scratch.create(),held=await f.scratch.create();
 await fs.writeFile(path.join(s.sdkDir,'mcp-config.json'),'secret');await fs.writeFile(path.join(s.runtimeDir,'output'),'residue');
 const login=path.join(held.sdkDir,'grok-home','auth.json');
 await fs.mkdir(path.dirname(login),{mode:0o700});await fs.writeFile(login,'refreshed',{mode:0o600});
 f.scratch.abandon(s.token);f.scratch.abandon(held.token);
 const restart=new ScratchRoot(f.config.scratchRoot,f.clock);await restart.open();
 expect(await exists(path.dirname(s.sdkDir))).toBe(false);
 expect(await fs.readFile(login,'utf8')).toBe('refreshed');
 // Subsequent creations skip the slot occupied by the preserved Grok login.
 const next=await restart.create();expect(next.token).toBe('1');
 const second=await restart.create();expect(second.token).toBe('3');
 await next.release();await second.release();
});
it('keeps an execution holding a Grok login through release, both sweeps and a restart, reports it each pass, and reclaims it once it is gone',async()=>{
 const f=await fixture({ttlMs:{'exec-runtime':DAY}}),held=await f.scratch.create(),other=await f.scratch.create(),named=await f.scratch.create();
 const login=path.join(held.sdkDir,'grok-home','auth.json'),execution=path.dirname(held.sdkDir);
 await fs.mkdir(path.dirname(login),{mode:0o700});await fs.writeFile(login,'refreshed',{mode:0o600});
 // A directory of the same name holds no login.
 await fs.mkdir(path.join(named.sdkDir,'grok-home','auth.json'),{recursive:true});
 await expect(held.release()).rejects.toMatchObject({name:'RuntimeDisposalFailure',stage:'cleanup',message:expect.stringContaining(login)});
 await other.release();await named.release();expect(await exists(named.sdkDir)).toBe(false);
 f.advance(2*DAY);await f.sweeper.runPass('periodic');
 expect([...f.failures].sort()).toEqual([`exec-runtime:grok_login_preserved:${login}`,`exec-sdk:grok_login_preserved:${login}`]);
 expect(await fs.readFile(login,'utf8')).toBe('refreshed');expect((await fs.stat(login)).mode&0o777).toBe(0o600);
 expect(await exists(path.dirname(other.sdkDir))).toBe(false);
 await f.sweeper.runPass('periodic');expect(f.failures).toHaveLength(4);
 // A daemon restart: a new owner of the same scratch root preserves the held login across startup open and sweep.
 const restart=new ScratchRoot(f.config.scratchRoot,f.clock);await restart.open();
 const registry=createRetentionRegistry({storeDir:f.store,scratch:restart,config:f.config,clock:f.clock,journal:()=>undefined,identity:()=>identity,preparation:()=>undefined,limits:untimedLimits});
 const reported:string[]=[],sweeper=new RetentionSweeper({registry,config:f.config,clock:f.clock,pressure:new StoragePressure(),freeBytes:async()=>1_000_000_000,jitter:(_s,ms)=>ms,onFailure:(trigger,id,code,_taskId,file)=>{reported.push([trigger,id,code,file].join(':'));}});
 cleanups.push(()=>sweeper.stop(),()=>registry.close());
 await expect(sweeper.runPass('startup')).resolves.toMatchObject({failures:2});
 expect([...reported].sort()).toEqual([`startup:exec-runtime:grok_login_preserved:${login}`,`startup:exec-sdk:grok_login_preserved:${login}`]);
 expect(await fs.readFile(login,'utf8')).toBe('refreshed');expect((await fs.stat(login)).mode&0o777).toBe(0o600);
 await fs.rm(login);await f.sweeper.runPass('periodic');expect(await exists(held.sdkDir)).toBe(false);
 expect(await exists(execution)).toBe(false);expect(f.failures).toHaveLength(4);
});
it('cleanup failure stays typed and keeps live ownership until retry completes',async()=>{
 const f=await fixture(),s=await f.scratch.create(),original=fs.rm;
 const spy=vi.spyOn(fs,'rm').mockImplementationOnce(async()=>{throw Object.assign(new Error('busy'),{code:'EBUSY'});});
 await expect(s.release()).rejects.toMatchObject({name:'RuntimeDisposalFailure',stage:'cleanup'});expect(f.scratch.isLive(s.token)).toBe(true);
 spy.mockImplementation(original);await s.release();expect(f.scratch.isLive(s.token)).toBe(false);
});
it('bounded startup refuses capability publication when any secret-bearing SDK directory remains',async()=>{
 const f=await fixture({max:1}),a=await f.scratch.create(),b=await f.scratch.create();f.scratch.abandon(a.token);f.scratch.abandon(b.token);
 await expect(f.sweeper.runPass('startup')).rejects.toThrow('retention_startup_incomplete');expect(f.sweeper.snapshot().lastSweep).toMatchObject({truncated:true,failures:1});
});
it.skipIf(process.platform==='win32')('symlink checks on scratch root and exec preserve unrelated data',async()=>{
 const f=await fixture(),s=await f.scratch.create();
 const alias=path.join(testScratchRoot(),'alias');await fs.symlink(f.scratch.root,alias);await expect(new ScratchRoot(alias).create()).rejects.toThrow(ScratchRootPathError);
 expect(await exists(s.sdkDir)).toBe(true);await s.release();
});
it.skipIf(process.getuid===undefined)('refuses a different reported UID before chmod in an isolated child',async()=>{
 const root=testScratchRoot();await fs.chmod(root,0o755);
 // Only the child-reported UID is injected. The OS identity and filesystem
 // metadata stay real; this proves mutation order, not OS multi-user isolation.
 const script=`
  import {promises as fs,readFileSync} from 'node:fs';
  import {createRequire,registerHooks} from 'node:module';
  // Node 26 removed native TS transforms. Use the build tool's existing
  // compiler to load real source, including constructor parameter properties.
  const {transformSync}=createRequire(import.meta.resolve('tsup'))('esbuild');
  registerHooks({load(url,context,nextLoad){
   if(!url.endsWith('.ts'))return nextLoad(url,context);
   return {format:'module',shortCircuit:true,source:transformSync(readFileSync(new URL(url),'utf8'),{loader:'ts',format:'esm',sourcefile:url}).code};
  }});
  const {ScratchRoot}=await import(${JSON.stringify(new URL('../../../platform/src/daemon/retention/scratch.ts',import.meta.url).href)});
  const root=${JSON.stringify(root)},uid=process.geteuid();process.geteuid=()=>uid+1;
  const chmod=fs.chmod;let chmodCalls=0;fs.chmod=async(...args)=>{chmodCalls++;return chmod(...args);};
  let error;try{await new ScratchRoot(root).create();}catch(cause){error={name:cause.name,message:cause.message};}
  console.log(JSON.stringify({error,chmodCalls,mode:(await fs.lstat(root)).mode&0o777}));
 `;
 const {stdout}=await promisify(execFile)(process.execPath,['--import',new URL('../../../worker/src/__tests__/fixtures/ts-source-resolve-hook.mjs',import.meta.url).href,'--input-type=module','-e',script]);
 expect(JSON.parse(stdout)).toEqual({error:{name:'ScratchRootPathError',message:`DaemonConfig.storage.scratchRoot (${root}) is owned by another user`},chmodCalls:0,mode:0o755});
 expect((await fs.lstat(root)).mode&0o777).toBe(0o755);expect(await exists(path.join(root,'owner.json'))).toBe(false);
});
it.skipIf(process.platform==='win32')('an owned scratch root whose mode cannot be set to 0700 is refused with secure_dir_mode',async()=>{
 const root=path.join(testScratchRoot(),'mode');await fs.mkdir(root,{mode:0o755});await fs.chmod(root,0o755);const failure=Object.assign(new Error('EPERM'),{code:'EPERM'});
 vi.spyOn(fs,'chmod').mockRejectedValueOnce(failure);
 await expect(new ScratchRoot(root).create()).rejects.toMatchObject({name:'SecureDirModeError',code:'secure_dir_mode',dir:root,cause:failure});
});
it('opens an existing store-owned tmp namespace without touching tmp/daemon and without writing owner.json',async()=>{
 const store=testScratchRoot();
 await fs.mkdir(path.join(store,'tmp','daemon'),{recursive:true});
 await fs.writeFile(path.join(store,'tmp','daemon','diagnostic'),'protected startup artifact');
 const configuredStore=process.platform==='win32'?store.toUpperCase():store;
 const scratch=new ScratchRoot(path.join(configuredStore,'tmp'));await scratch.open();
 const execution=await scratch.create();await execution.release();
 expect(await fs.readFile(path.join(store,'tmp','daemon','diagnostic'),'utf8')).toBe('protected startup artifact');
 expect(await exists(path.join(store,'tmp','owner.json'))).toBe(false);
 expect(await exists(path.join(store,'scratch-owner.json'))).toBe(false);
});
it('refuses a second daemon sharing an explicit external storage.scratchRoot while the first is running, preserving live execution scratch',async()=>{
 const server=await TestServer.start();cleanups.push(()=>server.close());
 const storeA=testScratchRoot(),storeB=testScratchRoot(),sharedScratch=testScratchRoot();
 const baseConfig=(productId:string,storeDir:string)=>({
  productId,productName:`Shared Scratch ${productId}`,localAgentRelease:{version:'0.0.0-test'},
  serverUrl:server.url,storeDir,storage:{scratchRoot:sharedScratch},
 });
 const daemonA=createTestEngineWithAdapters(baseConfig('shared-scratch-a',storeA),[new StubRuntimeAdapter('pi')]);
 cleanups.push(()=>daemonA.stop().catch(()=>undefined));
 await daemonA.pair('code-a');await daemonA.start();
 const liveExec=path.join(sharedScratch,'exec','1','sdk');
 await fs.mkdir(liveExec,{recursive:true});
 await fs.writeFile(path.join(liveExec,'live-config.json'),'active');

 const daemonB=createTestEngineWithAdapters(baseConfig('shared-scratch-b',storeB),[new StubRuntimeAdapter('pi')]);
 cleanups.push(()=>daemonB.stop().catch(()=>undefined));
 await daemonB.pair('code-b');
 await expect(daemonB.start()).rejects.toMatchObject({name:'DaemonHaltError',reason:'store_owned'});
 expect(await fs.readFile(path.join(liveExec,'live-config.json'),'utf8')).toBe('active');

 await daemonA.stop();
 await daemonB.start();
 expect(await exists(path.join(sharedScratch,'exec','1'))).toBe(false);
 await daemonB.stop();
});
it('enforces exclusive scratch ownership in both startup orders between a default <storeDir>/tmp root and an explicit storage.scratchRoot (T37-01)',async()=>{
 const server=await TestServer.start();cleanups.push(()=>server.close());
 const storeA=testScratchRoot(),storeB=testScratchRoot();
 const defaultScratchA=path.join(storeA,'tmp');
 const configA={productId:'scratch-order-a',productName:'Order A',localAgentRelease:{version:'0.0.0-test'},serverUrl:server.url,storeDir:storeA};
 const configB={productId:'scratch-order-b',productName:'Order B',localAgentRelease:{version:'0.0.0-test'},serverUrl:server.url,storeDir:storeB,storage:{scratchRoot:defaultScratchA}};
 const daemonA=createTestEngineWithAdapters(configA,[new StubRuntimeAdapter('pi')]);
 const daemonB=createTestEngineWithAdapters(configB,[new StubRuntimeAdapter('pi')]);
 cleanups.push(()=>daemonA.stop().catch(()=>undefined),()=>daemonB.stop().catch(()=>undefined));
 await daemonA.pair('code-order-a');await daemonB.pair('code-order-b');

 // Order 1: default-scratch daemon A starts first; explicit daemon B pointing at A's tmp fails closed.
 await daemonA.start();
 const liveA=path.join(defaultScratchA,'exec','1','sdk');
 await fs.mkdir(liveA,{recursive:true});await fs.writeFile(path.join(liveA,'a.json'),'live-a');
 await expect(daemonB.start()).rejects.toMatchObject({name:'DaemonHaltError',reason:'store_owned'});
 expect(await fs.readFile(path.join(liveA,'a.json'),'utf8')).toBe('live-a');
 await daemonA.stop();

 // Order 2: explicit daemon B starts first; default-scratch daemon A fails closed without wiping B's live execution.
 await daemonB.start();
 const liveB=path.join(defaultScratchA,'exec','1','sdk');
 await fs.mkdir(liveB,{recursive:true});await fs.writeFile(path.join(liveB,'b.json'),'live-b');
 await expect(daemonA.start()).rejects.toMatchObject({name:'DaemonHaltError',reason:'store_owned'});
 expect(await fs.readFile(path.join(liveB,'b.json'),'utf8')).toBe('live-b');
 await daemonB.stop();
});
it('ScratchRoot.open() removes only numeric SDK execution directories and preserves unrecognized files and folders under exec/ (T37-02)',async()=>{
 const root=testScratchRoot(),execDir=path.join(root,'exec');
 await fs.mkdir(path.join(execDir,'1','sdk'),{recursive:true});
 await fs.writeFile(path.join(execDir,'1','sdk','stale.json'),'stale');
 await fs.writeFile(path.join(execDir,'notes.txt'),'keep-note');
 await fs.mkdir(path.join(execDir,'archives'),{recursive:true});
 await fs.writeFile(path.join(execDir,'archives','keep.txt'),'keep-archive');
 const scratch=new ScratchRoot(root);
 await scratch.open();
 expect(await exists(path.join(execDir,'1'))).toBe(false);
 expect(await fs.readFile(path.join(execDir,'notes.txt'),'utf8')).toBe('keep-note');
 expect(await fs.readFile(path.join(execDir,'archives','keep.txt'),'utf8')).toBe('keep-archive');
});
it('default journal retention discovers old confirmed rows and protects unconfirmed and recovery-marked closure',async()=>{
 const store=testScratchRoot(),journal=new SqliteLocalTaskJournal({storeDir:store});cleanups.push(()=>journal.close());
 await terminal(journal,'expired','confirmed');await terminal(journal,'pending','pending');await terminal(journal,'marked','confirmed');await journal.markRecovered('marked',{disposition:'interrupted'});
 await terminal(journal,'recent','confirmed','2026-10-13T00:00:00.000Z');const f=await fixture({store,journal});await f.sweeper.runPass('startup');
 expect(await journal.readTask('expired',identity)).toBeUndefined();for(const id of ['pending','marked','recent'])expect(await journal.readTask(id,identity)).toBeDefined();
 expect(await journal.pruneConfirmedJournalTask('marked',new Date())).toBe(false);
});
it('confirmed tasks that cannot be pruned are paged past with one cursor query per page, not taking the only deletion slot',async()=>{
 const store=testScratchRoot(),journal=new SqliteLocalTaskJournal({storeDir:store});cleanups.push(()=>journal.close());
 for(const id of ['broken-0','broken-1','broken-2'])await terminal(journal,id,'confirmed','2026-08-01T00:00:00.000Z');await terminal(journal,'expired','confirmed');
 const prune=journal.pruneConfirmedJournalTask.bind(journal);
 vi.spyOn(journal,'pruneConfirmedJournalTask').mockImplementation(async(taskId,cutoff)=>{if(taskId.startsWith('broken'))throw new JournalIntegrityError(taskId,new Error('integrity'));return prune(taskId,cutoff);});
 const list=vi.spyOn(journal,'listPrunableConfirmedTasks');
 const f=await fixture({store,journal,max:1});await f.sweeper.runPass('periodic');
 expect(f.failures).toEqual(['broken-0','broken-1','broken-2'].map(id=>`confirmed-journal:sweep_failed:${id}`));
 expect(list.mock.calls.map(([,limit,after])=>[limit,after])).toEqual([[1,undefined],[1,'broken-0'],[1,'broken-1'],[1,'broken-2']]);
 expect(await journal.readTask('expired',identity)).toBeUndefined();expect(await journal.readTask('broken-0',identity)).toBeDefined();
});
it('a failed page query is reported after the task integrity failures already collected',async()=>{
 const store=testScratchRoot(),journal=new SqliteLocalTaskJournal({storeDir:store});cleanups.push(()=>journal.close());
 for(const id of ['broken-0','expired'])await terminal(journal,id,'confirmed','2026-08-01T00:00:00.000Z');
 vi.spyOn(journal,'pruneConfirmedJournalTask').mockImplementation(async taskId=>{throw new JournalIntegrityError(taskId,new Error('integrity'));});
 const list=journal.listPrunableConfirmedTasks.bind(journal);
 vi.spyOn(journal,'listPrunableConfirmedTasks').mockImplementation(async(cutoff,limit,after)=>{if(after!==undefined)throw new Error('page');return list(cutoff,limit,after);});
 const f=await fixture({store,journal,max:1});await f.sweeper.runPass('periodic');
 expect(f.failures).toEqual(['confirmed-journal:sweep_failed:broken-0','confirmed-journal:sweep_failed']);
});
it('a journal that ignores the after cursor fails the confirmed-journal sweep with a contract error',async()=>{
 const store=testScratchRoot(),journal=new SqliteLocalTaskJournal({storeDir:store});cleanups.push(()=>journal.close());
 for(const id of ['broken-0','broken-1'])await terminal(journal,id,'confirmed');
 const list=journal.listPrunableConfirmedTasks.bind(journal);
 vi.spyOn(journal,'listPrunableConfirmedTasks').mockImplementation((cutoff,limit)=>list(cutoff,limit));
 vi.spyOn(journal,'pruneConfirmedJournalTask').mockRejectedValue(new Error('integrity'));
 const f=await fixture({store,journal}),tally={deleted:0,bytes:0};
 await expect(f.registry.sweep('confirmed-journal',runtimeBudget(f,tally))).rejects.toBeInstanceOf(LocalStorageConfigError);
});
it('locked and unknown replicas survive; journal-terminal replicas require an exclusive lock before deletion',async()=>{
 const store=testScratchRoot(),journal=new SqliteLocalTaskJournal({storeDir:store});cleanups.push(()=>journal.close());await terminal(journal,'locked','pending');await terminal(journal,'closed','pending');
 const root=path.join(store,'durable-replicas','a'.repeat(64));await fs.mkdir(root,{recursive:true});const files=Object.fromEntries(['locked','closed','unknown'].map(id=>[id,path.join(root,`durable-${id}.sqlite`)]));
 for(const file of Object.values(files))await fs.writeFile(file,'transcript');const lock=await acquireReplicaLock(files.locked!,'test',sqliteFileProbe);cleanups.push(async()=>lock.release());
 const f=await fixture({store,journal});await f.sweeper.runPass('startup');expect(await exists(files.locked!)).toBe(true);expect(await exists(files.unknown!)).toBe(true);expect(await exists(files.closed!)).toBe(false);
});
it('a daemon built with createDaemonWithAdapters and no replica option removes the replica of an ended task at startup',async()=>{
 const server=await TestServer.start();cleanups.push(()=>server.close());const store=testScratchRoot();
 const daemon=createTestEngineWithAdapters({localAgentRelease:{version:'0.0.0-test'},productName:'Retention',productId:'retention',serverUrl:server.url,storeDir:store,storage:{scratchRoot:testScratchRoot()}},[new StubRuntimeAdapter()]);
 cleanups.push(()=>daemon.stop());const device=await daemon.pair('pairing-code');
 const journal=new SqliteLocalTaskJournal({storeDir:store});
 await terminal(journal,'ended','confirmed',new Date().toISOString(),{productId:'retention',tenantId:'tenant-test',deviceId:device.deviceId});await journal.close();
 const root=path.join(store,'durable-replicas','a'.repeat(64));await fs.mkdir(root,{recursive:true});const file=path.join(root,'durable-ended.sqlite');await fs.writeFile(file,'transcript');
 await daemon.start();await vi.waitFor(async()=>expect(await exists(file)).toBe(false));
});
it('home maintenance shares the Attempt base lease, preserves tombstones and releases reservations on corrupt-marker refusal',async()=>{
 const home=new AgentHomeManager({hostStorageRoot:testScratchRoot()}),binding=await home.prepare({agentId:'agent',profileRevision:'1'}),directory=binding.resolution.canonicalHome;
 const temp=path.join(directory,'.byok-memory-12345678-1234-1234-1234-123456789012.tmp'),tombstone=path.join(directory,'.byok-memory-delete-12345678-1234-1234-1234-123456789012.tmp');
 await fs.writeFile(temp,'pending');await fs.writeFile(tombstone,'evidence');await old(temp);await old(tombstone);const f=await fixture({home});
 expect((await f.sweeper.runPass('periodic')).busyHomes).toBe(1);expect(await exists(temp)).toBe(true);await binding.lease.release();expect((await f.sweeper.runPass('periodic')).busyHomes).toBe(0);expect(await exists(temp)).toBe(false);expect(await exists(tombstone)).toBe(true);
 await fs.writeFile(temp,'pending');await old(temp);const marker=path.join(directory,'.byok','agent-home.lease');await fs.writeFile(marker,'invalid');
 expect((await f.sweeper.runPass('periodic')).failures).toBeGreaterThan(0);expect(await exists(temp)).toBe(true);await fs.rm(marker);expect(await home.withIdleHomeLease('agent',async()=>{})).toBe(true);await f.sweeper.runPass('periodic');await f.sweeper.runPass('periodic');expect(await exists(temp)).toBe(false);
});
it('a usage walk past its entry limit reports lower bounds per root without failing startup or latching emergency',async()=>{
 const budget={maxStoreBytes:1_000_000,minFreeBytes:100_000,ackCriticalReserveBytes:10_000};
 const store=testScratchRoot();await fs.writeFile(path.join(store,'daemon.db'),'x'.repeat(2000));
 const {binding,home}=await idleHome(40);await binding.lease.release();
 const f=await fixture({store,home,budget,usageScanLimit:20});
 expect((await f.sweeper.runPass('startup')).failures).toBe(0);expect(f.failures).toEqual([]);expect(f.pressure.state).toBe('normal');
 expect(usage(f,'journal')).toMatchObject({measured:true,truncated:false,bytes:2000});expect(usage(f,'exec-sdk')).toMatchObject({measured:true,truncated:false});
 expect(usage(f,'agent-content')).toMatchObject({truncated:true});expect(usage(f,'agent-content').entries).toBeLessThan(20);
 const early=testScratchRoot();await fs.writeFile(path.join(early,'daemon.db'),'x');
 const other=await idleHome(1);await other.binding.lease.release();
 const g=await fixture({store:early,home:other.home,budget,usageScanLimit:1});expect((await g.sweeper.runPass('startup')).failures).toBe(0);
 expect(usage(g,'journal')).toMatchObject({measured:true,truncated:true,bytes:0});expect(usage(g,'store-authority')).toMatchObject({measured:true,truncated:true});
 for(const id of ['exec-sdk','agent-content','reader-run'] as const)expect(usage(g,id)).toMatchObject({measured:false,truncated:true});
 expect(usage(g,'confirmed-journal')).toMatchObject({truncated:false});
});
it('a truncated lower bound above the hard watermark still refuses admission',async()=>{
 const store=testScratchRoot();await fs.writeFile(path.join(store,'big'),'x'.repeat(2000));
 const {binding,home}=await idleHome(40);await binding.lease.release();
 const f=await fixture({store,home,budget:{maxStoreBytes:1000,minFreeBytes:100_000,ackCriticalReserveBytes:10_000},usageScanLimit:20});
 await f.sweeper.runPass('startup');expect(usage(f,'agent-content').truncated).toBe(true);expect(f.pressure.state).toBe('hard-pressure');expect(f.pressure.admissionGuard().admit).toBe(false);
});
it.skipIf(process.platform==='win32'||process.getuid?.()===0)('a real walk error still latches emergency and fails startup; a later truncated measurement clears the latch',async()=>{
 const store=testScratchRoot(),locked=path.join(store,'locked');await fs.mkdir(locked);await fs.chmod(locked,0o000);cleanups.push(()=>fs.chmod(locked,0o700));
 const {binding,home}=await idleHome(40);await binding.lease.release();
 const f=await fixture({store,home,budget:{maxStoreBytes:1_000_000,minFreeBytes:100_000,ackCriticalReserveBytes:10_000},usageScanLimit:20});
 await expect(f.sweeper.runPass('startup')).rejects.toMatchObject({code:'EACCES'});expect(f.pressure.state).toBe('emergency');expect(f.failures).toContain('store-authority:measurement_failed');
 await fs.chmod(locked,0o700);await f.sweeper.runPass('periodic');expect(usage(f,'agent-content').truncated).toBe(true);expect(f.pressure.state).toBe('normal');
});
it('a daemon runs a jittered retention timer and reports path-free classes in status and support bundle',async()=>{
 const server=await TestServer.start();cleanups.push(()=>server.close());let handler:(()=>void)|undefined;const delays:number[]=[];
 const config={localAgentRelease:{version:'0.0.0-test'},productName:'Retention',productId:'retention',serverUrl:server.url,storeDir:testScratchRoot(),storage:{scratchRoot:testScratchRoot()}};
 const daemon=createTestEngineWithAdapters(config,[new StubRuntimeAdapter()],{retention:{timers:{setTimeout:(h,ms)=>{handler=h;delays.push(ms);return 'timer';},clearTimeout:()=>{}}}});
 cleanups.push(()=>daemon.stop());await daemon.pair('pairing-code');await daemon.start();expect(delays[0]).toBeGreaterThanOrEqual(675_000);expect(delays[0]).toBeLessThanOrEqual(1_125_000);
 expect(daemon.status().storage.classes).toHaveLength(23);handler!();await vi.waitFor(()=>expect(daemon.status().storage.lastSweep?.trigger).toBe('periodic'));
 const bundle=await createSupportBundle(config,config.storeDir);expect(bundle.storage.classes).toHaveLength(23);expect(bundle.storage.lastSweep?.trigger).toBe('periodic');
 expect(JSON.stringify(bundle.storage)).not.toContain(config.storeDir);expect(JSON.stringify(bundle.storage)).not.toContain(config.storage.scratchRoot);
});
it('uses newly measured pressure for maintenance even when the timer fired as periodic',async()=>{
 const prepare=vi.fn(async()=>{}),measure=async(id:RetentionClassId):Promise<ClassUsage>=>({classId:id,protected:PROTECTED_CLASS_IDS.includes(id as never),measured:true,truncated:false,bytes:0,entries:0,oldestAgeMs:null});
 const registry=fakeRegistry(measure,async()=>{},()=>{},prepare);
 const config=resolveStorageConfig(testScratchRoot(),{budget:{maxStoreBytes:1_000_000,minFreeBytes:100_000,ackCriticalReserveBytes:10_000}});
 const sweeper=new RetentionSweeper({registry,config,pressure:new StoragePressure(config.budget),freeBytes:async()=>50_000,jitter:(_s,ms)=>ms});
 await sweeper.runPass('periodic');expect(prepare).toHaveBeenCalledWith(expect.objectContaining({trigger:'periodic'}),true);await sweeper.stop();
});
it('passes serialize and stop waits for an in-flight pass before releasing maintenance resources',async()=>{
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});const order:string[]=[];
 const measure=async(id:RetentionClassId):Promise<ClassUsage>=>{await gate;return {classId:id,protected:PROTECTED_CLASS_IDS.includes(id as never),measured:true,truncated:false,bytes:0,entries:0,oldestAgeMs:null};};
 const registry=fakeRegistry(measure,async()=>{order.push('closed');});
 const sweeper=new RetentionSweeper({registry,config:resolveStorageConfig(testScratchRoot()),pressure:new StoragePressure(),freeBytes:async()=>1_000_000,jitter:(_s,ms)=>ms});
 const pass=sweeper.runPass('periodic');expect(sweeper.runPass('pressure')).toBe(pass);let stopped=false;const stop=sweeper.stop().then(()=>{stopped=true;});await Promise.resolve();expect(stopped).toBe(false);
 release();await pass;await stop;expect(order).toEqual(['closed']);
});
it('real pinned Pi bash writes truncated output under the managed runtime directory',async()=>{
 const s=await testExecutionScratch(),entry=await fs.realpath(path.resolve(import.meta.dirname,'../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js'));
 const command=`${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(100000))"`;
 const script=`import {createBashTool} from ${JSON.stringify(entry)};const result=await createBashTool(process.cwd()).execute('truncation',{command:${JSON.stringify(command)}});console.log(JSON.stringify(result.details));`;
 const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',script],{env:{...process.env,...s.env},maxBuffer:1_000_000});
 const detail=JSON.parse(stdout);expect(detail.fullOutputPath.startsWith(s.runtimeDir+path.sep)).toBe(true);expect((await fs.stat(detail.fullOutputPath)).size).toBe(100_000);
 await s.release();expect(await exists(detail.fullOutputPath)).toBe(false);
});
it('default scratch root always stays under <storeDir>/tmp and fails closed past the runtime Unix socket budget (T37)',()=>{
 const short='/byok-missing-root/p',long='/byok-missing-root/Library/Application Support/Product/Local Agent/'+'a'.repeat(64)+'/device';
 expect(defaultScratchRoot(short,'darwin')).toBe('/byok-missing-root/p/tmp');
 expect(defaultScratchRoot(long,'win32')).toBe(path.join(long,'tmp'));
 expect(()=>defaultScratchRoot(long,'darwin')).toThrow(/: \d+ bytes, darwin allows at most 61;/u);
 expect(()=>defaultScratchRoot(long,'linux')).toThrow(/: \d+ bytes, linux allows at most 65;/u);
 expect(()=>validateScratchRoot(path.join(long,'tmp'),'darwin')).toThrow(/: \d+ bytes, darwin allows at most 61;/u);
 expect(()=>validateScratchRoot('/'+'r'.repeat(65),'linux')).toThrow(/66 bytes, linux allows at most 65;/u);
 expect(validateScratchRoot('/'+'r'.repeat(64),'linux')).toBe('/'+'r'.repeat(64));
});
it.skipIf(process.platform==='win32')('startup open refuses symlinks and foreign-owned exec directories without touching targets (T37)',async()=>{
 const store=testScratchRoot(),root=path.join(store,'tmp'),execDir=path.join(root,'exec');
 const outside=testScratchRoot();await fs.writeFile(path.join(outside,'keep'),'safe');
 await fs.mkdir(execDir,{recursive:true});
 const execLink=path.join(execDir,'1');await fs.symlink(outside,execLink);
 await expect(new ScratchRoot(root).open()).rejects.toThrow(new ScratchRootPathError(`(${root}) contains a non-directory or symbolic link`));
 expect(await fs.readFile(path.join(outside,'keep'),'utf8')).toBe('safe');await fs.unlink(execLink);
 if (process.geteuid!==undefined) {
  const realLstat=fs.lstat.bind(fs),chmodSpy=vi.spyOn(fs,'chmod');
  const lstatSpy=vi.spyOn(fs,'lstat').mockImplementation(async(target,...rest)=>{
   const result=await realLstat(target,...rest);
   if (String(target)===execDir) return Object.assign(Object.create(Object.getPrototypeOf(result)),result,{uid:process.geteuid!()+1});
   return result;
  });
  try {
   await expect(new ScratchRoot(root).open()).rejects.toThrow(new ScratchRootPathError(`(${execDir}) is owned by another user`));
   expect(chmodSpy).not.toHaveBeenCalled();
  } finally { lstatSpy.mockRestore();chmodSpy.mockRestore(); }
 }
 await fs.rm(execDir,{recursive:true});await fs.symlink(outside,execDir);
 await expect(new ScratchRoot(root).open()).rejects.toThrow(new ScratchRootPathError(`(${execDir}) contains a non-directory or symbolic link`));
 expect(await fs.readFile(path.join(outside,'keep'),'utf8')).toBe('safe');
});

it('production retention limits keep their reviewed values',()=>{
 expect(RETENTION_LIMITS).toEqual({passInspections:8192,treeScanEntries:16_384,shares:{'exec-runtime':4096,'exec-sdk':1024,'daemon-temp':1024,'reader-run':1024},homeDeletionWindowMs:250});
});
// Production limits scaled down 64x keep their ratios, so small fixtures reach the same branches.
const limits:RetentionLimits={passInspections:128,treeScanEntries:256,shares:{'exec-runtime':64,'exec-sdk':16,'daemon-temp':16,'reader-run':16},homeDeletionWindowMs:DAY};
// Inspections, not wall-clock time, must bound these passes: under load the 10 s
// default pass limit ends a pass before the runtime share is spent (#2082).
it('reclaims an abandoned runtime larger than the runtime pass share across periodic passes', async () => {
 const share=limits.shares['exec-runtime'],LARGE=share*3/2,f=await fixture({limits}),large=await f.scratch.create(),small=await f.scratch.create();
 await Promise.all(Array.from({length:LARGE},(_,index)=>fs.writeFile(path.join(large.runtimeDir,`empty-${index}`),'')));
 await fs.writeFile(path.join(small.runtimeDir,'small'),'small');
 f.scratch.abandon(large.token);f.scratch.abandon(small.token);f.advance(DAY+1);
 const observations=[];
 for(let pass=0;pass<5;pass++) {
  await f.sweeper.runPass('periodic');
  observations.push({pass,largeExists:await exists(large.runtimeDir),largeFiles:await fs.readdir(large.runtimeDir).then(x=>x.length,()=>0),smallExists:await exists(small.runtimeDir),errors:f.failures.filter(x=>x==='exec-runtime:sweep_failed').length});
 }
 expect(observations.some(item=>item.largeFiles<LARGE)).toBe(true);
 // The first pass makes progress but spends at most the runtime share of the pass budget.
 expect(observations[0]!.largeFiles).toBeLessThan(LARGE);expect(observations[0]!.largeFiles).toBeGreaterThanOrEqual(LARGE-share);
 expect(f.failures).not.toContain('exec-runtime:sweep_failed');
 expect(await exists(small.runtimeDir)).toBe(false);
 expect(await exists(large.runtimeDir)).toBe(false);
});

it('accounts partial runtime bytes and resumes after registry restart without counting partial tokens',async()=>{
 const f=await fixture(),s=await f.scratch.create();
 for(let i=0;i<12;i++)await fs.writeFile(path.join(s.runtimeDir,`file-${i}`),'abc');
 f.scratch.abandon(s.token);await fs.rm(s.sdkDir,{recursive:true,force:true});await fs.utimes(path.dirname(s.runtimeDir),f.clock(),f.clock());f.advance(DAY);
 const target=path.dirname(s.runtimeDir),initialMtime=(await fs.stat(target)).mtimeMs;
 let deleted=0,bytes=0,steps=0;
 const budget: SweepBudget={now:f.clock(),trigger:'periodic',available:()=>++steps<=5,remaining:()=>1-deleted,removed:n=>{deleted++;bytes+=n;},truncate:()=>{},report:()=>{},busy:()=>{}};
 await f.registry.sweep('exec-runtime',budget);
 expect(deleted).toBe(0);expect(runtimeReclaimedBytes.get(budget)).toBeGreaterThan(0);expect(runtimeReclaimedBytes.get(budget)).toBeLessThan(36);
 expect((await fs.stat(target)).mtimeMs).toBe(initialMtime);
 await f.registry.close();
 const restart=createRetentionRegistry({storeDir:f.store,scratch:f.scratch,config:f.config,clock:f.clock,journal:()=>undefined,identity:()=>identity,preparation:()=>undefined});
 cleanups.push(()=>restart.close());
 for(let pass=0;pass<20&&deleted===0;pass++){steps=0;await restart.sweep('exec-runtime',budget);}
 expect(deleted).toBe(1);expect(bytes+(runtimeReclaimedBytes.get(budget)??0)).toBe(36);expect(await exists(target)).toBe(false);
});
it('rechecks mtime eligibility before resuming a partial runtime cleanup',async()=>{
 const f=await fixture(),s=await f.scratch.create();
 for(let i=0;i<12;i++)await fs.writeFile(path.join(s.runtimeDir,`file-${i}`),'abc');
 f.scratch.abandon(s.token);await fs.rm(s.sdkDir,{recursive:true,force:true});await fs.utimes(path.dirname(s.runtimeDir),f.clock(),f.clock());f.advance(DAY);
 let steps=0;const budget: SweepBudget={now:f.clock(),trigger:'periodic',available:()=>++steps<=5,remaining:()=>1,removed:()=>{},truncate:()=>{},report:()=>{},busy:()=>{}};
 await f.registry.sweep('exec-runtime',budget);
 const remaining=await fs.readdir(s.runtimeDir);
 await fs.utimes(path.dirname(s.runtimeDir),f.clock(),f.clock());
 steps=0;await f.registry.sweep('exec-runtime',budget);
 expect(await fs.readdir(s.runtimeDir)).toEqual(remaining);
});
it('retains expiry eligibility when final token removal fails and accounts its retry once',async()=>{
 const f=await fixture(),s=await f.scratch.create();await fs.writeFile(path.join(s.runtimeDir,'payload'),'abc');
 f.scratch.abandon(s.token);await fs.rm(s.sdkDir,{recursive:true,force:true});await fs.utimes(path.dirname(s.runtimeDir),f.clock(),f.clock());f.advance(DAY);
 const target=path.dirname(s.runtimeDir),initialMtime=(await fs.stat(target)).mtimeMs;
 const realRemove=fs.rm.bind(fs);let refused=false;
 vi.spyOn(fs,'rm').mockImplementation(async(file,options)=>{
  if(file===target&&!refused){refused=true;throw Object.assign(new Error('synthetic refusal'),{code:'EACCES'});}
  return realRemove(file,options);
 });
 const first=await f.sweeper.runPass('periodic');expect(refused).toBe(true);expect(first.deleted).toBe(0);expect(first.bytesReclaimed).toBe(3);expect(first.failures).toBe(1);
 expect((await fs.stat(target)).mtimeMs).toBe(initialMtime);
 let deleted=0,bytes=0;
 for(let pass=0;pass<3;pass++){const report=await f.sweeper.runPass('periodic');deleted+=report.deleted;bytes+=report.bytesReclaimed;}
 expect(deleted).toBe(1);expect(bytes).toBe(0);expect(await exists(target)).toBe(false);
});
const runtimeBudget=(f:{clock:()=>Date},tally:{deleted:number;bytes:number}):SweepBudget=>({now:f.clock(),trigger:'periodic',available:()=>true,remaining:()=>1-tally.deleted,removed:n=>{tally.deleted++;tally.bytes+=n;},truncate:()=>{},report:()=>{},busy:()=>{}});
it.skipIf(process.platform==='win32')('unlinks a symlink inside an abandoned runtime without touching its target',async()=>{
 const f=await fixture(),s=await f.scratch.create(),outside=testScratchRoot(),keep=path.join(outside,'keep');
 await fs.writeFile(keep,'protected');const link=path.join(s.runtimeDir,'link');await fs.symlink(outside,link);const linkBytes=(await fs.lstat(link)).size;
 f.scratch.abandon(s.token);await fs.rm(s.sdkDir,{recursive:true,force:true});await fs.utimes(path.dirname(s.runtimeDir),f.clock(),f.clock());f.advance(DAY);
 const target=path.dirname(s.runtimeDir),tally={deleted:0,bytes:0},budget=runtimeBudget(f,tally);
 await f.registry.sweep('exec-runtime',budget);
 expect(tally.deleted).toBe(1);expect((runtimeReclaimedBytes.get(budget)??0)+tally.bytes).toBe(linkBytes);
 expect(await exists(target)).toBe(false);expect(await fs.readFile(keep,'utf8')).toBe('protected');
});
it('refuses whole-token removal when payload appears after the leaf walk, then removes it on retry',async()=>{
 const f=await fixture(),s=await f.scratch.create();await fs.writeFile(path.join(s.runtimeDir,'output'),'12345');
 f.scratch.abandon(s.token);await fs.rm(s.sdkDir,{recursive:true,force:true});await fs.utimes(path.dirname(s.runtimeDir),f.clock(),f.clock());f.advance(DAY);
 const target=path.dirname(s.runtimeDir),late=path.join(target,'late');
 const realOpendir=fs.opendir.bind(fs);let injected=false;
 const opendir=vi.spyOn(fs,'opendir').mockImplementation(async(directory,options)=>{
  const handle=await realOpendir(directory,options);
  if(directory!==target)return handle;
  // The payload lands after the token's final empty read, just before the capped whole-token removal.
  const read=handle.read.bind(handle);
  handle.read=(async()=>{const entry=await read();if(entry===null&&!injected&&!await exists(s.runtimeDir)){injected=true;await fs.writeFile(late,'new payload');}return entry;}) as typeof handle.read;
  return handle;
 });
 const rm=vi.spyOn(fs,'rm'),tally={deleted:0,bytes:0},first=runtimeBudget(f,tally);
 await expect(f.registry.sweep('exec-runtime',first)).rejects.toThrow('retention_usage_scan_limit');
 expect(injected).toBe(true);expect(rm.mock.calls.some(([file])=>file===target)).toBe(false);
 expect(runtimeReclaimedBytes.get(first)).toBe(5);expect(tally.deleted).toBe(0);
 expect(await fs.readFile(late,'utf8')).toBe('new payload');
 opendir.mockRestore();
 let retried=0;for(let pass=0;pass<3&&tally.deleted===0;pass++){const retry=runtimeBudget(f,tally);await f.registry.sweep('exec-runtime',retry);retried+=runtimeReclaimedBytes.get(retry)??0;}
 expect(tally.deleted).toBe(1);expect(retried+tally.bytes).toBe(Buffer.byteLength('new payload'));
 expect(await exists(target)).toBe(false);
});
it('keeps bytes already removed when a later unlink fails mid-pass, then completes on retry',async()=>{
 const f=await fixture(),s=await f.scratch.create();
 for(const name of ['one','two','three'])await fs.writeFile(path.join(s.runtimeDir,name),'12345');
 f.scratch.abandon(s.token);await fs.rm(s.sdkDir,{recursive:true,force:true});await fs.utimes(path.dirname(s.runtimeDir),f.clock(),f.clock());f.advance(DAY);
 const target=path.dirname(s.runtimeDir);
 const realUnlink=fs.unlink.bind(fs);let calls=0;
 const unlink=vi.spyOn(fs,'unlink').mockImplementation(async file=>{if(String(file).startsWith(s.runtimeDir)&&++calls===2)throw Object.assign(new Error('busy'),{code:'EBUSY'});return realUnlink(file);});
 const tally={deleted:0,bytes:0},first=runtimeBudget(f,tally);
 await expect(f.registry.sweep('exec-runtime',first)).rejects.toThrow('busy');
 expect(runtimeReclaimedBytes.get(first)).toBe(5);expect(tally.deleted).toBe(0);
 expect(await fs.readdir(s.runtimeDir)).toHaveLength(2);
 unlink.mockRestore();
 let retried=0;for(let pass=0;pass<3&&tally.deleted===0;pass++){const retry=runtimeBudget(f,tally);await f.registry.sweep('exec-runtime',retry);retried+=runtimeReclaimedBytes.get(retry)??0;}
 expect(tally.deleted).toBe(1);expect(5+retried+tally.bytes).toBe(15);
 expect(await exists(target)).toBe(false);
});
// The backlog alone exceeds the whole pass, so only the runtime share leaves home-temp its turn.
it('a large expired runtime backlog leaves pass budget for home-temp in the same pass',async()=>{
 const {home,binding,directory}=await idleHome();
 const temp=path.join(directory,'.byok-memory-12345678-1234-1234-1234-123456789012.tmp');
 await fs.writeFile(temp,'{}');await old(temp);await binding.lease.release();
 const f=await fixture({home,limits}),s=await f.scratch.create();
 const backlog=limits.passInspections+limits.shares['reader-run'];
 await Promise.all(Array.from({length:backlog},(_,index)=>fs.writeFile(path.join(s.runtimeDir,`empty-${index}`),'')));
 f.scratch.abandon(s.token);await fs.rm(s.sdkDir,{recursive:true,force:true});await fs.utimes(path.dirname(s.runtimeDir),f.clock(),f.clock());f.advance(DAY);
 const report=await f.sweeper.runPass('periodic');
 expect(report.truncated).toBe(true);expect(await exists(temp)).toBe(false);
 expect((await fs.readdir(s.runtimeDir)).length).toBeGreaterThan(0);
 expect(f.failures).toEqual([]);
});
const ledgerHex=(c:string)=>c.repeat(64);
async function sessionLedgers(directory:string,files:Record<string,string>){
 const root=path.join(directory,'.byok','runtime-sessions');await fs.mkdir(root,{recursive:true});
 for(const [name,when] of Object.entries(files)){const file=path.join(root,name);await fs.writeFile(file,`{"entry":"${name}"}\n`);await stamp(file,when);}
 return root;
}
const EXPIRED='2026-09-01T00:00:00Z',FRESH='2026-10-13T00:00:00Z';
it('keeps a custom-task resume authority until the session-ledger TTL despite zero terminal-evidence TTL',async()=>{
 const {home,binding,directory}=await idleHome(),handoffs=new AgentSessionHandoffStore();
 const match={agentRef:{agentId:'agent',profileRevision:'1'},runtimeId:'custom-task',sessionRef:'custom-session',cwd:directory};
 await handoffs.record({...match,taskId:'recorded-task',leaseId:binding.lease.leaseId});
 await binding.lease.release();
 const root=path.join(directory,'.byok','runtime-sessions'),[name]=await fs.readdir(root),file=path.join(root,name!);
 const f=await fixture({home,ttlMs:{'terminal-evidence':0,'session-ledger':30*DAY}});
 await fs.utimes(file,f.clock(),f.clock());
 await expect(handoffs.requireMatch(match)).resolves.toMatchObject({sessionRef:match.sessionRef});
 f.advance(DAY);await f.sweeper.runPass('periodic');
 await expect(handoffs.requireMatch(match)).resolves.toMatchObject({sessionRef:match.sessionRef});
 expect(f.failures).toEqual([]);
 f.advance(29*DAY-1);await f.sweeper.runPass('periodic');expect(await exists(file)).toBe(true);
 f.advance(1);await f.sweeper.runPass('periodic');expect(await exists(file)).toBe(false);
 await expect(handoffs.requireMatch(match)).rejects.toThrow('does not exist on this device');
});
it('expires an unambiguous pi session ledger immediately with zero session TTL despite longer terminal TTL',async()=>{
 const {home,binding,directory}=await idleHome(),handoffs=new AgentSessionHandoffStore();
 const match={agentRef:{agentId:'agent',profileRevision:'1'},runtimeId:'pi',sessionRef:'ordinary-session',cwd:directory};
 await handoffs.record({...match,taskId:'recorded-task',leaseId:binding.lease.leaseId});
 await binding.lease.release();
 const root=path.join(directory,'.byok','runtime-sessions'),[name]=await fs.readdir(root),file=path.join(root,name!);
 const f=await fixture({home,ttlMs:{'session-ledger':0,'terminal-evidence':30*DAY}});
 await fs.utimes(file,f.clock(),f.clock());
 await expect(handoffs.requireMatch(match)).resolves.toMatchObject({sessionRef:match.sessionRef});
 const report=await f.sweeper.runPass('periodic');
 expect(report.deleted).toBe(1);expect(await exists(file)).toBe(false);expect(f.failures).toEqual([]);
 await expect(handoffs.requireMatch(match)).rejects.toThrow('does not exist on this device');
});
it.each([
 {runtimeId:'pi',sessionTtlMs:30*DAY,terminalTtlMs:0,expiresAfter:30*DAY},
 {runtimeId:'pi',sessionTtlMs:0,terminalTtlMs:30*DAY,expiresAfter:30*DAY},
 {runtimeId:'x'.repeat(59),sessionTtlMs:30*DAY,terminalTtlMs:0,expiresAfter:30*DAY},
 {runtimeId:'x'.repeat(60),sessionTtlMs:30*DAY,terminalTtlMs:0,expiresAfter:0},
])('terminal evidence respects both possible TTLs only for ambiguous names: $runtimeId / $sessionTtlMs / $terminalTtlMs',async({runtimeId,sessionTtlMs,terminalTtlMs,expiresAfter})=>{
 const {home,binding,directory}=await idleHome(),handoffs=new AgentSessionHandoffStore();
 await handoffs.recordTaskTerminal({agentRef:{agentId:'agent',profileRevision:'1'},runtimeId,taskId:'failed-task',cwd:directory,leaseId:binding.lease.leaseId,terminalReason:'start failed'});
 await binding.lease.release();
 const root=path.join(directory,'.byok','runtime-sessions'),[name]=await fs.readdir(root),file=path.join(root,name!);
 const f=await fixture({home,ttlMs:{'session-ledger':sessionTtlMs,'terminal-evidence':terminalTtlMs}});
 await fs.utimes(file,f.clock(),f.clock());
 if(expiresAfter>0){
  f.advance(expiresAfter-1);await f.sweeper.runPass('periodic');expect(await exists(file)).toBe(true);
  f.advance(1);
 }
 await f.sweeper.runPass('periodic');expect(await exists(file)).toBe(false);expect(f.failures).toEqual([]);
});
const thread=(digit:string)=>`${digit.repeat(8)}-0000-4000-8000-000000000000`,rolloutName=(digit:string)=>`rollout-2026-10-01T00-00-00-${thread(digit)}.jsonl`;
it('Codex rollouts expire by last write unless a live ledger names them; a held home, links and other files stay',async()=>{
 const {home,binding,directory}=await idleHome();
 const rollout=(store:string,day:string,name:string)=>path.join(directory,'.byok','codex',store,'2026','10',day,name);
 const [idle,archived,recent,other,named]=[rollout('sessions','01',rolloutName('a')),rollout('archived_sessions','01',rolloutName('b')),rollout('sessions','02',rolloutName('c')),rollout('sessions','02','notes.txt'),rollout('sessions','03',rolloutName('d'))];
 for(const file of [idle,archived,recent,other,named]){await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'{}');await stamp(file,EXPIRED);}
 await stamp(recent,FRESH);
 // A terminal record after close leaves the ledger younger than its rollout.
 const ledger=path.join(directory,'.byok','runtime-sessions',sessionFileName('codex',thread('d')));await fs.mkdir(path.dirname(ledger),{recursive:true});await fs.writeFile(ledger,'');
 const outside=testScratchRoot(),escaped=path.join(outside,rolloutName('e'));await fs.writeFile(escaped,'{}');await stamp(escaped,EXPIRED);
 const linked=rollout('sessions','04',rolloutName('f')),linkedDir=path.join(directory,'.byok','codex','sessions','2026','10','05');await fs.mkdir(path.dirname(linked),{recursive:true});
 if(process.platform!=='win32'){await fs.symlink(escaped,linked);await fs.symlink(outside,linkedDir);}
 const f=await fixture({home});
 expect(f.registry.classes.find(entry=>entry.id==='codex-session-store')!.authority).toEqual(expect.objectContaining({scope:'agent-home',bound:{kind:'ttl',ttlMs:31*DAY}}));
 await f.sweeper.runPass('periodic');
 expect(await Promise.all([idle,archived,recent,other,named].map(exists))).toEqual([true,true,true,true,true]);
 await binding.lease.release();await f.sweeper.runPass('periodic');
 expect(await Promise.all([idle,archived,recent,other,named].map(exists))).toEqual([false,false,true,true,true]);
 expect(await exists(path.dirname(idle))).toBe(true);expect(await exists(escaped)).toBe(true);
 expect(await fs.readdir(outside)).toEqual([rolloutName('e')]);
 await stamp(ledger,EXPIRED);await f.sweeper.runPass('periodic');expect(await exists(named)).toBe(false);
 expect(usage(f,'codex-session-store')).toMatchObject({protected:false,measured:true});expect(f.failures).toEqual([]);
});
it('Codex rollout cleanup under a one-deletion budget reaches every expired rollout across passes and a restart',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const store=testScratchRoot(),files:string[]=[];
 for(const [name,days] of [['sessions',['01','02','03']],['archived_sessions',['01']]] as const)for(const day of days)for(const id of ['a','b'])files.push(path.join(directory,'.byok','codex',name,'2026','10',day,rolloutName(id)));
 for(const file of files){await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'{}');await stamp(file,EXPIRED);}
 const kept=path.join(directory,'.byok','codex','sessions','2026','10','01',rolloutName('c'));await fs.writeFile(kept,'{}');await stamp(kept,FRESH);
 let f=await fixture({home,store,max:1});
 for(let pass=0;pass<30&&(await Promise.all(files.map(exists))).some(Boolean);pass++){await f.sweeper.runPass('periodic');if(pass===3)f=await fixture({home,store,max:1});}
 expect(await Promise.all(files.map(exists))).toEqual(files.map(()=>false));expect(await exists(kept)).toBe(true);
});
it.each([5,18,19])('Codex rollout cleanup reaches every folder through wide day folders when each pass is cut after %i rollouts, across a restart',async reads=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const store=testScratchRoot(),root=path.join(directory,'.byok','codex','sessions','2026','10');
 for(let day=1;day<=3;day++)for(let index=0;index<18;index++){const file=path.join(root,String(day).padStart(2,'0'),`rollout-2026-10-01T00-00-00-${index.toString(16).padStart(8,'0')}-0000-4000-8000-00000000000${day}.jsonl`);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'{}');await stamp(file,FRESH);}
 const target=path.join(root,'04',rolloutName('f'));await fs.mkdir(path.dirname(target),{recursive:true});await fs.writeFile(target,'{}');await stamp(target,EXPIRED);
 // Only this class's sweep is counted: once it has lstat'd `reads` rollouts the clock jumps past the per-home deadline, whatever the directory order or the usage walk does.
 let seen=0,counting=false;const now=performance.now.bind(performance),lstat=fs.lstat.bind(fs);vi.spyOn(performance,'now').mockImplementation(()=>now()+(counting&&seen>=reads?60_000:0));
 vi.spyOn(fs,'lstat').mockImplementation((async(...args:Parameters<typeof fs.lstat>)=>{if(counting&&String(args[0]).endsWith('.jsonl'))seen++;return lstat(...args);}) as typeof fs.lstat);
 let f=await fixture({home,store,limits:RETENTION_LIMITS}),cut=0;
 const count=(g:typeof f)=>{const entry=g.registry.classes.find(item=>item.id==='codex-session-store') as {sweep(budget:never):Promise<void>},sweep=entry.sweep.bind(entry);entry.sweep=async budget=>{seen=0;counting=true;try{await sweep(budget);}finally{counting=false;}};};
 count(f);
 // A fixed number of passes, so the cuts do not depend on which pass finds the target.
 for(let pass=0;pass<25;pass++){const report=await f.sweeper.runPass('periodic');if(report.truncated)cut++;if(pass===2){f=await fixture({home,store,limits:RETENTION_LIMITS});count(f);}}
 expect(await exists(target)).toBe(false);expect(cut).toBeGreaterThan(1);
});
it.skipIf(process.platform==='win32')('Codex rollout cleanup never reads or deletes through a linked store root or date folder',async()=>{
 const outside=testScratchRoot(),escaped=path.join(outside,'2026','10','01',rolloutName('e'));await fs.mkdir(path.dirname(escaped),{recursive:true});await fs.writeFile(escaped,'{}');await stamp(escaped,EXPIRED);
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const linkedYear=path.join(directory,'.byok','codex','sessions');await fs.mkdir(linkedYear,{recursive:true});await fs.symlink(path.join(outside,'2026'),path.join(linkedYear,'2026'));
 const f=await fixture({home});await f.sweeper.runPass('periodic');await f.sweeper.runPass('periodic');
 expect(await exists(escaped)).toBe(true);expect(f.failures).toEqual([]);
 await fs.rm(path.join(linkedYear,'2026'));await fs.rm(linkedYear,{recursive:true});await fs.symlink(outside,linkedYear);
 await f.sweeper.runPass('periodic');
 expect(await exists(escaped)).toBe(true);expect(f.failures).toEqual(['codex-session-store:sweep_failed']);
});
it('Codex rollout cleanup walks only the date folders',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const unrelated=path.join(directory,'.byok','codex','sessions','junk','nested',rolloutName('e')),nested=path.join(directory,'.byok','codex','sessions','2026','10','01','nested',rolloutName('d'));
 for(const file of [unrelated,nested]){await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'{}');await stamp(file,EXPIRED);}
 const f=await fixture({home});await f.sweeper.runPass('periodic');await f.sweeper.runPass('periodic');
 expect(await exists(unrelated)).toBe(true);expect(await exists(nested)).toBe(true);
});
const grokSession=(directory:string,cwd:string,id:string)=>path.join(directory,'.byok','grok','sessions',cwd,id);
async function grokStore(directory:string,sessions:Record<string,string>){
 for(const [session,time] of Object.entries(sessions)){const file=path.join(directory,'.byok','grok','sessions',session,'nested','events.jsonl');await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'{}');await stamp(file,time);await stamp(path.dirname(file),time);await stamp(path.dirname(path.dirname(file)),EXPIRED);}
}
it('Grok session folders expire by their newest write unless a live ledger names them; a held home, the index, links and other entries stay',async()=>{
 const {home,binding,directory}=await idleHome();
 await grokStore(directory,{'cwd-a/s-old':EXPIRED,'cwd-a/s-new':FRESH,'cwd-b/s-named':EXPIRED});
 const sessions=path.join(directory,'.byok','grok','sessions'),index=[path.join(sessions,'session_search.sqlite'),path.join(sessions,'session_search.sqlite-wal'),path.join(sessions,'cwd-a','stray.txt')];
 for(const file of index){await fs.writeFile(file,'x');await stamp(file,EXPIRED);}
 const ledger=path.join(directory,'.byok','runtime-sessions',sessionFileName('grok','s-named'));await fs.mkdir(path.dirname(ledger),{recursive:true});await fs.writeFile(ledger,'');
 const outside=testScratchRoot(),escaped=path.join(outside,'s-out','events.jsonl');await fs.mkdir(path.dirname(escaped),{recursive:true});await fs.writeFile(escaped,'{}');await stamp(escaped,EXPIRED);await stamp(path.dirname(escaped),EXPIRED);
 if(process.platform!=='win32'){await fs.symlink(outside,path.join(sessions,'cwd-link'));const link=path.join(grokSession(directory,'cwd-a','s-old'),'linked');await fs.symlink(escaped,link);await fs.lutimes(link,new Date(EXPIRED),new Date(EXPIRED));await stamp(grokSession(directory,'cwd-a','s-old'),EXPIRED);}
 const f=await fixture({home});
 expect(f.registry.classes.find(entry=>entry.id==='grok-session-store')!.authority).toEqual(expect.objectContaining({scope:'agent-home',bound:{kind:'ttl',ttlMs:31*DAY}}));
 const kept=()=>Promise.all(['s-old','s-new','s-named'].map((id,n)=>exists(grokSession(directory,n===2?'cwd-b':'cwd-a',id))));
 await f.sweeper.runPass('periodic');expect(await kept()).toEqual([true,true,true]);
 await binding.lease.release();await f.sweeper.runPass('periodic');
 expect(await kept()).toEqual([false,true,true]);expect(await Promise.all(index.map(exists))).toEqual([true,true,true]);expect(await exists(escaped)).toBe(true);
 await stamp(ledger,EXPIRED);await f.sweeper.runPass('periodic');expect(await kept()).toEqual([false,true,false]);
 expect(await exists(path.join(sessions,'cwd-b'))).toBe(true);expect(await exists(escaped)).toBe(true);
 expect(usage(f,'grok-session-store')).toMatchObject({protected:false,measured:true});expect(f.failures).toEqual([]);
});
it('Grok session cleanup cut after each unlink finishes one folder before it starts another, across passes and a restart',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const store=testScratchRoot(),expired=['cwd-a/s-1','cwd-a/s-2','cwd-b/s-3'].map(id=>path.join(directory,'.byok','grok','sessions',id));
 await grokStore(directory,{'cwd-a/s-1':EXPIRED,'cwd-a/s-2':EXPIRED,'cwd-b/s-3':EXPIRED,'cwd-b/s-kept':FRESH});
 // Each Grok unlink moves the clock past the per-home deletion window, so every pass is cut inside a folder.
 let cut=false;const now=performance.now.bind(performance),unlink=fs.unlink.bind(fs);vi.spyOn(performance,'now').mockImplementation(()=>now()+(cut?60_000:0));
 vi.spyOn(fs,'unlink').mockImplementation((async(...args:Parameters<typeof fs.unlink>)=>{await unlink(...args);if(String(args[0]).includes(`${path.sep}grok${path.sep}`))cut=true;}) as typeof fs.unlink);
 const partial=async()=>(await Promise.all(expired.map(async dir=>await exists(dir)&&!await exists(path.join(dir,'nested','events.jsonl'))))).filter(Boolean).length;
 let f=await fixture({home,store,limits:RETENTION_LIMITS});
 for(let pass=0;pass<20&&(await Promise.all(expired.map(exists))).some(Boolean);pass++){cut=false;await f.sweeper.runPass('periodic');expect(await partial()).toBeLessThanOrEqual(1);if(pass===2)f=await fixture({home,store,limits:RETENTION_LIMITS});}
 expect(await Promise.all(expired.map(exists))).toEqual([false,false,false]);expect(await exists(grokSession(directory,'cwd-b','s-kept'))).toBe(true);expect(f.failures).toEqual([]);
});
it.skipIf(process.platform==='win32')('Grok session cleanup never reads or deletes through a linked sessions root',async()=>{
 const outside=testScratchRoot(),escaped=path.join(outside,'cwd-a','s-out','events.jsonl');await fs.mkdir(path.dirname(escaped),{recursive:true});await fs.writeFile(escaped,'{}');await stamp(escaped,EXPIRED);await stamp(path.dirname(escaped),EXPIRED);
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const grokRoot=path.join(directory,'.byok','grok');await fs.mkdir(grokRoot,{recursive:true});await fs.symlink(outside,path.join(grokRoot,'sessions'));
 const f=await fixture({home});await f.sweeper.runPass('periodic');
 expect(await exists(escaped)).toBe(true);expect(f.failures).toEqual(['grok-session-store:sweep_failed']);
});
it.skipIf(process.platform==='win32')('Grok session cleanup resuming after a cut fails before lstat or measureTree when sessions becomes a symlink between passes',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const store=testScratchRoot(),outside=testScratchRoot(),escaped=path.join(outside,'cwd-a','s-1','events.jsonl');
 await fs.mkdir(path.dirname(escaped),{recursive:true});await fs.writeFile(escaped,'{}');await stamp(escaped,EXPIRED);await stamp(path.dirname(escaped),EXPIRED);
 await grokStore(directory,{'cwd-a/s-1':EXPIRED});
 const extra=path.join(grokSession(directory,'cwd-a','s-1'),'extra');await fs.writeFile(extra,'{}');await stamp(extra,EXPIRED);await stamp(grokSession(directory,'cwd-a','s-1'),EXPIRED);
 let cut=false;const now=performance.now.bind(performance),unlink=fs.unlink.bind(fs);
 vi.spyOn(performance,'now').mockImplementation(()=>now()+(cut?60_000:0));
 vi.spyOn(fs,'unlink').mockImplementation((async(...args:Parameters<typeof fs.unlink>)=>{await unlink(...args);if(String(args[0]).includes(`${path.sep}grok${path.sep}`))cut=true;}) as typeof fs.unlink);
 const f=await fixture({home,store,limits:RETENTION_LIMITS});
 await f.sweeper.runPass('periodic');expect(await exists(grokSession(directory,'cwd-a','s-1'))).toBe(true);
 await fs.rm(path.join(directory,'.byok','grok','sessions'),{recursive:true,force:true});
 await fs.symlink(outside,path.join(directory,'.byok','grok','sessions'));
 const lstatSpy=vi.spyOn(fs,'lstat');cut=false;await f.sweeper.runPass('periodic');
 expect(lstatSpy.mock.calls.some(([target])=>String(target)===grokSession(directory,'cwd-a','s-1'))).toBe(false);
 expect(await exists(escaped)).toBe(true);expect(f.failures).toEqual(['grok-session-store:sweep_failed']);
});
it('session ledgers and terminal evidence expire by last append; other names, directories and symlinks stay',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const root=await sessionLedgers(directory,{[`pi-${ledgerHex('a')}.jsonl`]:EXPIRED,[`pi-${ledgerHex('b')}.jsonl`]:FRESH,[`my-task-runner-${ledgerHex('c')}.jsonl`]:EXPIRED,
  [`pi-task-${ledgerHex('d')}.jsonl`]:EXPIRED,[`x-task-${ledgerHex('e')}.jsonl`]:EXPIRED,['notes.txt']:EXPIRED});
 await fs.writeFile(path.join(root,`corrupt-${ledgerHex('f')}.jsonl`),'{not json');await stamp(path.join(root,`corrupt-${ledgerHex('f')}.jsonl`),EXPIRED);
 await fs.mkdir(path.join(root,`dir-${ledgerHex('1')}.jsonl`));
 const outside=path.join(testScratchRoot(),'outside.jsonl');await fs.writeFile(outside,'keep');
 if(process.platform!=='win32')await fs.symlink(outside,path.join(root,`link-${ledgerHex('2')}.jsonl`));
 const f=await fixture({home});
 for(const id of ['session-ledger','terminal-evidence'] as const)expect(f.registry.classes.find(entry=>entry.id===id)!.authority).toEqual(expect.objectContaining({owner:'sdk',scope:'agent-home',bound:{kind:'ttl',ttlMs:30*DAY}}));
 const report=await f.sweeper.runPass('periodic');
 expect(usage(f,'session-ledger')).toMatchObject({measured:true,entries:4});
 expect(usage(f,'terminal-evidence')).toMatchObject({measured:true,entries:2});
 const removed=[`pi-${ledgerHex('a')}.jsonl`,`my-task-runner-${ledgerHex('c')}.jsonl`,`corrupt-${ledgerHex('f')}.jsonl`,`pi-task-${ledgerHex('d')}.jsonl`,`x-task-${ledgerHex('e')}.jsonl`];
 for(const name of removed)expect(await exists(path.join(root,name))).toBe(false);
 for(const name of [`pi-${ledgerHex('b')}.jsonl`,'notes.txt',`dir-${ledgerHex('1')}.jsonl`])expect(await exists(path.join(root,name))).toBe(true);
 expect(await fs.readFile(outside,'utf8')).toBe('keep');
 if(process.platform!=='win32')expect((await fs.lstat(path.join(root,`link-${ledgerHex('2')}.jsonl`))).isSymbolicLink()).toBe(true);
 expect(report.deleted).toBe(5);expect(report.bytesReclaimed).toBe(removed.reduce((sum,name)=>sum+(name.startsWith('corrupt')?9:`{"entry":"${name}"}\n`.length),0));
 // These fixtures are not valid handoff records, so reader-run reports them; session-ledger never parses them.
 expect(f.failures.filter(failure=>failure.startsWith('session-ledger:'))).toEqual([]);
});
it('session ledgers wait while the home is busy and keep expiring under pressure',async()=>{
 const busy=await idleHome(),ledger=`pi-${ledgerHex('a')}.jsonl`;
 const busyRoot=await sessionLedgers(busy.directory,{[ledger]:EXPIRED});
 const f=await fixture({home:busy.home});await f.sweeper.runPass('periodic');expect(await exists(path.join(busyRoot,ledger))).toBe(true);
 const idle=await idleHome();await idle.binding.lease.release();const idleRoot=await sessionLedgers(idle.directory,{[ledger]:EXPIRED});
 const g=await fixture({home:idle.home,budget:{maxStoreBytes:1_000_000_000,minFreeBytes:100_000,ackCriticalReserveBytes:10_000},freeBytes:150_000});
 await g.sweeper.runPass('periodic');expect(g.pressure.state).toBe('pressure');expect(await exists(path.join(idleRoot,ledger))).toBe(false);
});
it('session ledgers sweep last: earlier classes spend the pass first and a large ledger directory drains across passes',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const temp=path.join(directory,'.byok-memory-12345678-1234-1234-1234-123456789012.tmp');await fs.writeFile(temp,'{}');await old(temp);
 const names=Array.from({length:5},(_,index)=>`pi-${index.toString(16).repeat(64)}.jsonl`);
 const root=await sessionLedgers(directory,Object.fromEntries(names.map(name=>[name,EXPIRED])));
 const f=await fixture({home,max:1});
 await f.sweeper.runPass('periodic');expect(await exists(temp)).toBe(false);expect(await fs.readdir(root)).toHaveLength(5);
 for(let pass=0;pass<10&&(await fs.readdir(root)).length>0;pass++)await f.sweeper.runPass('periodic');
 expect(await fs.readdir(root)).toEqual([]);expect(f.failures.filter(failure=>failure.startsWith('session-ledger:'))).toEqual([]);
});
it('removing an expired corrupt ledger lets reader-run retention run again in that home',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const root=await sessionLedgers(directory,{});const corrupt=path.join(root,`pi-${ledgerHex('a')}.jsonl`);await fs.writeFile(corrupt,'{not json');await stamp(corrupt,EXPIRED);
 const f=await fixture({home});
 await f.sweeper.runPass('periodic');expect(f.failures).toContain('reader-run:sweep_failed');expect(await exists(corrupt)).toBe(false);
 const before=f.failures.length;await f.sweeper.runPass('periodic');expect(f.failures.slice(before)).toEqual([]);
});
it('session-ledger TTL defaults to thirty days and accepts any non-negative integer',()=>{
 const store=testScratchRoot();expect(resolveStorageConfig(store).ttlMs['session-ledger']).toBe(30*DAY);
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':0}}}).ttlMs['session-ledger']).toBe(0);
 for(const value of [-1,1.5])expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':value}}})).toThrow('DaemonConfig.storage.retention.ttlMs.session-ledger is invalid');
});
it('every retention class declares a bound, and a registry with an undeclared or mismatched class is refused',async()=>{
 const f=await fixture();
 for(const entry of f.registry.classes){
  const bound=entry.authority.bound;
  if(EXPIRING_CLASS_IDS.includes(entry.id as ExpiringClassId))expect(bound).toMatchObject({kind:'ttl',ttlMs:f.config.ttlMs[entry.id as ExpiringClassId]});
  else expect(bound).toBe(PROTECTED_CLASS_BOUNDS[entry.id as ProtectedClassId]);
  if(bound.kind==='exempt'){expect(bound.reason.trim()).not.toBe('');expect(bound.api.trim()).not.toBe('');}
 }
 const measure=async(id:RetentionClassId):Promise<ClassUsage>=>({classId:id,protected:false,measured:true,truncated:false,bytes:0,entries:0,oldestAgeMs:null});
 const build=(target:RetentionClassId,authority:ClassAuthority)=>()=>new RetentionRegistry([
  ...EXPIRING_CLASS_IDS.map(id=>({id,authority:id===target?authority:fakeAuthority(id),measure:()=>measure(id),sweep:async()=>{}})),
  ...PROTECTED_CLASS_IDS.map(id=>({id,authority:id===target?authority:fakeAuthority(id),measure:()=>measure(id)}))]);
 const undeclared={roots:[],owner:'sdk',scope:'store'} as unknown as ClassAuthority;
 for(const id of ['pi-session-dir','journal'] as const)expect(build(id,undeclared)).toThrow(`retention class ${id} does not declare its bound`);
 expect(build('terminal-evidence',{...fakeAuthority('terminal-evidence'),bound:PROTECTED_CLASS_BOUNDS.journal})).toThrow('retention class terminal-evidence does not declare its bound');
 expect(build('journal',{...fakeAuthority('journal'),bound:{kind:'ttl',ttlMs:DAY}})).toThrow('retention class journal does not declare its bound');
 expect(build('quarantine',{...fakeAuthority('quarantine'),bound:{kind:'exempt',reason:' ',cleanedBy:'operator',api:'x'}})).toThrow('retention class quarantine does not declare its bound');
});
const piSession=(c:string)=>`2026-09-01T00-00-00-000Z_0192f0c4-0000-7000-8000-${c.repeat(12)}.jsonl`;
it.each(['complete', 'cancel', 'start-failure', 'handoff-failure', 'busy', 'close-failure'] as const)('TaskRunner retains an expired Pi resume before requireMatch through %s disposal',async(outcome)=>{
 const {home,binding,directory}=await idleHome();
 const sessionRef='0192f0c4-0000-7000-8000-aaaaaaaaaaaa',dir=testScratchRoot(),file=path.join(dir,piSession('a'));
 const handoffs=new AgentSessionHandoffStore();
 const match={agentRef:binding.resolution.agentRef,sessionRef,runtimeId:'pi',home:directory,cwd:directory};
 await handoffs.record({...match,taskId:'original',leaseId:binding.lease.leaseId});
 const ledgerDir=path.join(directory,'.byok','runtime-sessions'),ledger=path.join(ledgerDir,(await fs.readdir(ledgerDir))[0]!);
 await fs.writeFile(file,JSON.stringify({type:'session',id:sessionRef})+'\n');
 await stamp(file,EXPIRED);await stamp(ledger,EXPIRED);await binding.lease.release();
 // A different daemon/store owns the same session directory. No process-local
 // live map or original store's home lease can protect this sweep.
 const f=await fixture({piSessionDir:dir}),adapter=new StubRuntimeAdapter('pi'),sent:Envelope[]=[];
 const prepare=adapter.prepare.bind(adapter);
 vi.spyOn(adapter,'prepare').mockImplementation(async input=>{
  const prepared=await prepare(input);if(prepared.kind!=='prepared')return prepared;
  return {...prepared,operation:{...prepared.operation,acquireSessionLease:ref=>acquirePiSessionRetention(dir,ref),start:async input=>{
   expect(input.sessionLease?.sessionRef).toBe(sessionRef);
   expect(await exists(file)).toBe(true);
   return prepared.operation.start(input);
  }}};
 });
 const requireMatch=handoffs.requireMatch.bind(handoffs);
 let protectedBeforeMatch=false;
 vi.spyOn(handoffs,'requireMatch').mockImplementation(async input=>{
  await f.sweeper.runPass('periodic');protectedBeforeMatch=await exists(file);
  if(outcome==='handoff-failure')throw new Error('deterministic rejected handoff');
  return requireMatch(input);
 });
 const competing=outcome==='busy'?await acquirePiSessionRetention(dir,sessionRef):undefined;
 if(competing)cleanups.push(()=>competing.release());
 if(outcome==='start-failure')adapter.startError=new Error('deterministic failed start');
 const runner=new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); },advertisedCapabilities:advertiseEveryDeviceFlag,agentEgressPolicy:DEFAULT_AGENT_EGRESS_POLICY,agentEgress:new AgentEgressController({ policy: DEFAULT_AGENT_EGRESS_POLICY }),getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement,scratchRoot:testScratchOwner(),
  adapters:[adapter],agentHome:home,agentSessionHandoffs:handoffs,deviceId:'device-1',send:e=>sent.push(e),
  blobClient:{resolveInstruction:async()=>{throw new Error('unused');},uploadArtifact:async()=>{throw new Error('unused');}},
  approvalRegistry:new ApprovalRegistry(),storeDir:testScratchRoot(),productId:'product-1'});
 cleanups.push(()=>runner.shutdownActiveTasks('test cleanup'));
 await runner.handleEnvelope(createEnvelope('task.offer',{instruction:'resume old Pi transcript',target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },agentRef:match.agentRef,...FRESH_OFFER,session:{mode:'resume',sessionRef}},{taskId:'retained-resume',seq:1}));
 if(outcome==='busy'){
  expect(handoffs.requireMatch).not.toHaveBeenCalled();
  expect(sent.find(e=>e.type==='task.decline')?.payload).toMatchObject({retryable:true});
  expect(adapter.startCalls).toHaveLength(0);await competing!.release();
 }else expect(protectedBeforeMatch).toBe(true);
 if(outcome==='close-failure'){
  const session=adapter.sessions[0]!,close=vi.spyOn(session,'close');
  close.mockRejectedValueOnce(new Error('deterministic disposal failure'));
  session.emit({type:'turn_end'});
  await vi.waitFor(()=>expect(close).toHaveBeenCalled());
  await f.sweeper.runPass('periodic');expect(await exists(file)).toBe(true);expect(runner.activeTaskCount).toBe(1);
  await runner.handleEnvelope(createEnvelope('task.cancel',{reason:'retry disposal'},{taskId:'retained-resume',seq:2}));
  await vi.waitFor(()=>expect(runner.activeTaskCount).toBe(0));
 }
 if(outcome==='complete'||outcome==='cancel'){
  const session=adapter.sessions[0]!;expect(session).toBeDefined();
  const releaseClose=session.blockClose(),close=vi.spyOn(session,'close');
  cleanups.push(async()=>releaseClose());
  const finish=outcome==='cancel'?runner.handleEnvelope(createEnvelope('task.cancel',{reason:'cancel'},{taskId:'retained-resume',seq:2})):undefined;
  if(outcome==='complete')session.emit({type:'turn_end'});
  await vi.waitFor(()=>expect(close).toHaveBeenCalled());
  await f.sweeper.runPass('periodic');expect(await exists(file)).toBe(true);
  releaseClose();await finish;
  await vi.waitFor(()=>expect(session.closeCalled).toBe(true));
  // Ownership stays registered through terminal evidence and lease release.
  await vi.waitFor(()=>expect(runner.activeTaskCount).toBe(0));
 }
 await f.sweeper.runPass('periodic');expect(await exists(file)).toBe(false);expect(f.failures).toEqual([]);
});
it('shared Pi directories keep busy writers, permit different sessions, and preserve mismatched header identities',async()=>{
 const dir=testScratchRoot(),active=path.join(dir,piSession('a')),idle=path.join(dir,piSession('b')),mismatch=path.join(dir,piSession('c'));
 for(const file of [active,idle,mismatch]){await fs.writeFile(file,'{}\n');await stamp(file,EXPIRED);}
 await fs.writeFile(mismatch,JSON.stringify({type:'session',padding:'x'.repeat(5000),id:'different-id'})+'\n');await stamp(mismatch,EXPIRED);
 const writer=await acquirePiSessionWriter(active);cleanups.push(()=>writer.release());
 const other=await acquirePiSessionWriter(idle);await other.release();
 const f=await fixture({piSessionDir:dir});await f.sweeper.runPass('periodic');
 expect(await exists(active)).toBe(true);expect(await exists(idle)).toBe(false);expect(await exists(mismatch)).toBe(true);
 await writer.release();await f.sweeper.runPass('periodic');expect(await exists(active)).toBe(false);
});
it('agy cleanup expires one session as a unit, keeps a leased or recent one, and never touches agy settings',async()=>{
 const dir=testScratchRoot(),[idle,leased,recent]=['1','2','3'].map(digit=>`${digit.repeat(8)}-0000-4000-8000-000000000000`) as [string,string,string];
 const sessionFiles=(id:string)=>[path.join(dir,'conversations',`${id}.db`),path.join(dir,'brain',id,'scratch','note.txt'),path.join(dir,'annotations',`${id}.pbtxt`)];
 const files=[...sessionFiles(idle),...sessionFiles(leased),...sessionFiles(recent),path.join(dir,'implicit','old.pb'),path.join(dir,'log','acp-worker-1.log'),path.join(dir,'settings.json')];
 for(const file of files){await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,'x');await stamp(file,EXPIRED);}
 await fs.writeFile(sessionFiles(recent)[0]!,'x');
 const lease=await acquireAgySessionRetention(dir,leased);cleanups.push(()=>lease.release());
 const f=await fixture({agySessionStore:dir});await f.sweeper.runPass('periodic');
 expect(await Promise.all(sessionFiles(idle).map(exists))).toEqual([false,false,false]);
 expect(await exists(path.join(dir,'brain',idle))).toBe(false);
 expect(await Promise.all([...sessionFiles(leased),...sessionFiles(recent)].map(exists))).toEqual(Array(6).fill(true));
 expect(await exists(path.join(dir,'implicit','old.pb'))).toBe(false);expect(await exists(path.join(dir,'log','acp-worker-1.log'))).toBe(false);
 expect(await exists(path.join(dir,'settings.json'))).toBe(true);
 await lease.release();await f.sweeper.runPass('periodic');expect(await exists(sessionFiles(leased)[0]!)).toBe(false);
});
it('agy cleanup expires coordinator conversations in an idle Agent home',async()=>{
 const {home,binding,directory}=await idleHome(),store=path.join(directory,'.byok','agy','antigravity-cli');
 const conversation=(digit:string)=>path.join(store,'conversations',`${digit.repeat(8)}-0000-4000-8000-000000000000.db`);
 const settings=path.join(store,'settings.json'),oldOne=conversation('1'),recent=conversation('2');
 await fs.mkdir(path.dirname(oldOne),{recursive:true});
 for(const file of [oldOne,recent,settings])await fs.writeFile(file,'x');
 for(const file of [oldOne,settings])await stamp(file,EXPIRED);await stamp(recent,FRESH);
 const f=await fixture({home});await f.sweeper.runPass('periodic');expect(await exists(oldOne)).toBe(true);
 await binding.lease.release();await f.sweeper.runPass('periodic');
 expect(await Promise.all([oldOne,recent,settings].map(exists))).toEqual([false,true,true]);
 expect(usage(f,'agy-session-store')).toMatchObject({measured:true});expect(f.failures).toEqual([]);
});
it('Pi cleanup rechecks last write after selection, and preserves header ids that disagree with filenames',async()=>{
 const dir=testScratchRoot(),refreshed=path.join(dir,piSession('a')),mismatch=path.join(dir,piSession('b'));
 await fs.writeFile(refreshed,'{}\n');await stamp(refreshed,EXPIRED);
 await fs.writeFile(mismatch,JSON.stringify({type:'session',id:'other-id'})+'\n');await stamp(mismatch,EXPIRED);
 const lstat=fs.lstat.bind(fs);let selected=false;
 vi.spyOn(fs,'lstat').mockImplementation((async(...args:Parameters<typeof fs.lstat>)=>{
  const stat=await lstat(...args);
  if(args[0]===refreshed&&!selected){selected=true;await stamp(refreshed,FRESH);}
  return stat;
 }) as typeof fs.lstat);
 const f=await fixture({piSessionDir:dir});await f.sweeper.runPass('periodic');
 expect(selected).toBe(true);expect(await exists(refreshed)).toBe(true);expect(await exists(mismatch)).toBe(true);expect(f.failures).toEqual([]);
});
it.each(['\nmalformed\n','null\n','false\n','0\n'])('Pi cleanup preserves a native-resumable header after prefix %j',async prefix=>{
 const dir=testScratchRoot(),file=path.join(dir,piSession('a'));
 await fs.writeFile(file,prefix+JSON.stringify({type:'session',version:3,id:'0192f0c4-0000-7000-8000-bbbbbbbbbbbb',timestamp:EXPIRED,cwd:dir})+'\n');
 await stamp(file,EXPIRED);
 const f=await fixture({piSessionDir:dir});await f.sweeper.runPass('periodic');
 expect(await exists(file)).toBe(true);expect(f.failures).toEqual([]);
});
it('Pi BYOK session files expire by last write; other names, folders and symlinks in the session folder stay',async()=>{
 const dir=testScratchRoot(),files={old:piSession('a'),fresh:piSession('b'),host:'host-notes.jsonl',odd:'2026-09-01_session.jsonl'};
 for(const name of Object.values(files)){await fs.writeFile(path.join(dir,name),'{}\n');await stamp(path.join(dir,name),EXPIRED);}
 await stamp(path.join(dir,files.fresh),FRESH);await fs.mkdir(path.join(dir,piSession('c')));
 const outside=path.join(testScratchRoot(),'outside.jsonl');await fs.writeFile(outside,'keep');
 if(process.platform!=='win32')await fs.symlink(outside,path.join(dir,piSession('d')));
 const f=await fixture({piSessionDir:dir});
 expect(f.registry.classes.find(entry=>entry.id==='pi-session-dir')!.authority).toEqual({roots:[dir],owner:'sdk',scope:'host',bound:{kind:'ttl',ttlMs:31*DAY}});
 const report=await f.sweeper.runPass('periodic');
 expect(await exists(path.join(dir,files.old))).toBe(false);
 for(const name of [files.fresh,files.host,files.odd,piSession('c')])expect(await exists(path.join(dir,name))).toBe(true);
 expect(await fs.readFile(outside,'utf8')).toBe('keep');
 expect(report.deleted).toBe(1);expect(f.failures).toEqual([]);
 expect(usage(f,'pi-session-dir')).toMatchObject({protected:false,measured:true});
 // Without a Pi BYOK launcher the class is empty and measured, not an unknown Host scope.
 const g=await fixture();await g.sweeper.runPass('periodic');expect(usage(g,'pi-session-dir')).toMatchObject({measured:true,entries:0});
 expect(usage(g,'runtime-session-external')).toMatchObject({protected:true,measured:false});
});
it('Pi session TTL defaults to 31 days and must outlive the session-ledger TTL by a day; terminal evidence defaults to 30 days',()=>{
 const store=testScratchRoot(),config=resolveStorageConfig(store);
 expect([config.ttlMs['pi-session-dir'],config.ttlMs['terminal-evidence']]).toEqual([31*DAY,30*DAY]);
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':0,'pi-session-dir':DAY}}}).ttlMs['pi-session-dir']).toBe(DAY);
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'agy-session-store':30*DAY}}})).toThrow("DaemonConfig.storage.retention.ttlMs.agy-session-store must be at least retention.ttlMs['session-ledger'] plus one day");
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':45*DAY,'pi-session-dir':46*DAY}}}).ttlMs['agy-session-store']).toBe(46*DAY);
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'pi-session-dir':30*DAY}}})).toThrow("DaemonConfig.storage.retention.ttlMs.pi-session-dir must be at least retention.ttlMs['session-ledger'] plus one day");
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':60*DAY}}})).toThrow('DaemonConfig.storage.retention.ttlMs.pi-session-dir');
 expect(resolveStorageConfig(store).ttlMs['codex-session-store']).toBe(31*DAY);
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':45*DAY,'pi-session-dir':46*DAY}}}).ttlMs['codex-session-store']).toBe(46*DAY);
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'codex-session-store':30*DAY}}})).toThrow("DaemonConfig.storage.retention.ttlMs.codex-session-store must be at least retention.ttlMs['session-ledger'] plus one day");
 expect(resolveStorageConfig(store).ttlMs['grok-session-store']).toBe(31*DAY);
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':45*DAY,'pi-session-dir':46*DAY}}}).ttlMs['grok-session-store']).toBe(46*DAY);
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'grok-session-store':30*DAY}}})).toThrow("DaemonConfig.storage.retention.ttlMs.grok-session-store must be at least retention.ttlMs['session-ledger'] plus one day");
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'terminal-evidence':0}}}).ttlMs['terminal-evidence']).toBe(0);
});
