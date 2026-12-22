import { createEnvelope, type Envelope } from '@byok-sdk/protocol';
import { TaskRunner } from '../daemon/task-runner';
import { ApprovalRegistry } from '../daemon/approvals';
import { testScratchOwner } from './fixtures/execution-scratch';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { FRESH_OFFER, freshOfferEgressDeps } from './fixtures/fresh-offer';
import { advertiseEveryDeviceFlag } from './support/advertised-capabilities';
import { acquirePiSessionRetention, acquirePiSessionWriter } from '../util/pi-session-retention';
import { acquireAgySessionRetention, brandAgySessionStore } from '../util/agy-session-retention';
import { RETENTION_LIMITS, runtimeReclaimedBytes, type RetentionLimits } from '../daemon/retention/runtime-accounting';
import { acquirePathMutationGate, PathMutationGateBusyError } from '../util/path-mutation-gate';
import { projectResolvedSkills } from '../daemon/skill-projection';
import type { ResolvedSkillSnapshot } from '../daemon/skill-registry';
import { promises as fs } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentHomeManager } from '../agent-home';
import { AgentSessionHandoffStore, sessionFileName } from '../daemon/agent-session-handoff-store';
import { SqliteLocalTaskJournal } from '../daemon/journal/sqlite-journal';
import { JournalIntegrityError, journalHash, type JournalIdentity } from '../daemon/journal/journal';
import { acquireReplicaLock } from '../adapters/pi-durable/replica';
import { defaultScratchRoot, ScratchRoot, ScratchRootPathError, validateScratchRoot } from '../daemon/retention/scratch';
import { createRetentionRegistry } from '../daemon/retention/producers';
import { RetentionSweeper } from '../daemon/retention/sweeper';
import { StoragePressure } from '../daemon/retention/pressure';
import { LocalStorageConfigError, resolveStorageConfig, type StorageBudgetInput } from '../daemon/retention/config';
import { assertAgySessionStoreTtl } from '../daemon/create-daemon/support';
import { EXPIRING_CLASS_IDS, PROTECTED_CLASS_BOUNDS, PROTECTED_CLASS_IDS, RetentionRegistry, type SweepBudget, type RetentionClassId, type ClassUsage, type ClassAuthority, type ExpiringClassId, type ProtectedClassId } from '../daemon/retention/registry';
import { createDaemonWithAdapters } from '../daemon/create-daemon';
import { createSupportBundle } from '../diagnostics/support-bundle';
import { testScratchRoot, testExecutionScratch } from './fixtures/execution-scratch';
import { StubRuntimeAdapter } from './fixtures/stub-adapter';
import { TestServer } from './fixtures/test-server';
const cleanups: (()=>Promise<void>)[]=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0).reverse())await cleanup();vi.restoreAllMocks();});
const DAY=86_400_000;
const identity:JournalIdentity={productId:'retention',tenantId:'tenant',deviceId:'device'};
// Counts, not wall-clock windows, decide what a fixture pass removes; a test of the time cuts injects RETENTION_LIMITS.
const untimedLimits:RetentionLimits={...RETENTION_LIMITS,homeDeletionWindowMs:DAY};
async function fixture(input:{max?:number;journal?:SqliteLocalTaskJournal;home?:AgentHomeManager;store?:string;budget?:StorageBudgetInput;freeBytes?:number;usageScanLimit?:number;piSessionDir?:string;agySessionStore?:string;ttlMs?:Partial<Record<ExpiringClassId,number>>;maxPassDurationMs?:number;limits?:RetentionLimits}={}) {
 const store=input.store??testScratchRoot();let time=Date.parse('2026-10-14T00:00:00.000Z');const clock=()=>new Date(time);
 const config=resolveStorageConfig(store,{scratchRoot:testScratchRoot(),retention:{maxDeletionsPerPass:input.max??256,ttlMs:input.ttlMs,maxPassDurationMs:input.maxPassDurationMs??DAY},...(input.budget?{budget:input.budget}:{})});
 const scratch=new ScratchRoot(config.scratchRoot,clock);await scratch.open(store);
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
const resultName=(n:number)=>`result-${n.toString(16).padStart(64,'0')}.json`;
async function stamp(file:string,iso:string){const when=new Date(iso);await fs.utimes(file,when,when);}
async function idleHome(files=0){
 const home=new AgentHomeManager({hostStorageRoot:testScratchRoot()}),binding=await home.prepare({agentId:'agent',profileRevision:'1'}),directory=binding.resolution.canonicalHome;
 for(let index=0;index<files;index++)await fs.writeFile(path.join(directory,`file-${index}`),'x');
 return {home,binding,directory,results:path.join(directory,'.byok','results')};
}
const exists=(file:string)=>fs.lstat(file).then(()=>true,(error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return false;throw error;});
async function old(file:string){const when=new Date('2026-10-01T00:00:00Z');await fs.utimes(file,when,when);}
async function terminal(journal:SqliteLocalTaskJournal,taskId:string,state:'pending'|'confirmed',at='2026-09-01T00:00:00.000Z') {
 const bytes=JSON.stringify({task_id:taskId});await journal.appendEnvelope({identity,taskId,envelopeId:taskId,seq:1,bytes,bytesHash:journalHash(bytes),receivedAt:at,opensTask:true});
 await journal.recordTerminal({taskId,terminalType:'complete',bytes,payloadHash:journalHash(bytes),truthState:state,attempt:1,recordedAt:at});
}
it('disposal deletes SDK secrets before receipt and runtime residue expires exactly at its TTL',async()=>{
 const f=await fixture(),s=await f.scratch.create();expect(s.token).toMatch(/^[a-f0-9]{12}$/u);expect(s.env).toEqual({TMPDIR:s.runtimeDir,TEMP:s.runtimeDir,TMP:s.runtimeDir});
 await fs.writeFile(path.join(s.sdkDir,'mcp-config.json'),'secret');await fs.writeFile(path.join(s.runtimeDir,'output'),'output');
 await f.sweeper.runPass('periodic');expect(await exists(s.sdkDir)).toBe(true);await s.release();expect(await exists(s.sdkDir)).toBe(false);
 f.advance(DAY-1);await f.sweeper.runPass('periodic');expect(await exists(s.runtimeDir)).toBe(true);
 f.advance(1);await f.sweeper.runPass('periodic');expect(await exists(s.runtimeDir)).toBe(false);
});
it('crash residue begins runtime TTL at restart, regardless of its old directory mtime',async()=>{
 const f=await fixture(),s=await f.scratch.create();f.scratch.abandon(s.token);f.advance(3*DAY);
 await f.sweeper.runPass('startup');expect(await exists(s.sdkDir)).toBe(false);expect(await exists(s.runtimeDir)).toBe(true);
 f.advance(DAY-1);await f.sweeper.runPass('periodic');expect(await exists(s.runtimeDir)).toBe(true);
 f.advance(1);await f.sweeper.runPass('periodic');expect(await exists(s.runtimeDir)).toBe(false);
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
 // A daemon restart: a new owner of the same scratch root, whose startup exec-sdk sweep must prove the namespace without the login.
 const restart=new ScratchRoot(f.config.scratchRoot,f.clock);await restart.open(f.store);
 const registry=createRetentionRegistry({storeDir:f.store,scratch:restart,config:f.config,clock:f.clock,journal:()=>undefined,identity:()=>identity,preparation:()=>undefined,limits:untimedLimits});
 const reported:string[]=[],sweeper=new RetentionSweeper({registry,config:f.config,clock:f.clock,pressure:new StoragePressure(),freeBytes:async()=>1_000_000_000,jitter:(_s,ms)=>ms,onFailure:(trigger,id,code,_taskId,file)=>{reported.push([trigger,id,code,file].join(':'));}});
 cleanups.push(()=>sweeper.stop(),()=>registry.close());
 await expect(sweeper.runPass('startup')).resolves.toMatchObject({failures:2});
 expect([...reported].sort()).toEqual([`startup:exec-runtime:grok_login_preserved:${login}`,`startup:exec-sdk:grok_login_preserved:${login}`]);
 expect(await fs.readFile(login,'utf8')).toBe('refreshed');expect((await fs.stat(login)).mode&0o777).toBe(0o600);
 await fs.rm(login);await f.sweeper.runPass('periodic');expect(await exists(held.sdkDir)).toBe(false);
 f.advance(2*DAY);await f.sweeper.runPass('periodic');expect(await exists(execution)).toBe(false);expect(f.failures).toHaveLength(4);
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
it('external-root ownership and symlink checks preserve unrelated data',async()=>{
 const f=await fixture(),s=await f.scratch.create();await expect(new ScratchRoot(f.scratch.root).open(testScratchRoot())).rejects.toThrow(ScratchRootPathError);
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
  const {ScratchRoot}=await import(${JSON.stringify(new URL('../daemon/retention/scratch.ts',import.meta.url).href)});
  const root=${JSON.stringify(root)},uid=process.geteuid();process.geteuid=()=>uid+1;
  const chmod=fs.chmod;let chmodCalls=0;fs.chmod=async(...args)=>{chmodCalls++;return chmod(...args);};
  let error;try{await new ScratchRoot(root).create();}catch(cause){error={name:cause.name,message:cause.message};}
  console.log(JSON.stringify({error,chmodCalls,mode:(await fs.lstat(root)).mode&0o777}));
 `;
 const {stdout}=await promisify(execFile)(process.execPath,['--import',new URL('./fixtures/ts-source-resolve-hook.mjs',import.meta.url).href,'--input-type=module','-e',script]);
 expect(JSON.parse(stdout)).toEqual({error:{name:'ScratchRootPathError',message:`DaemonConfig.storage.scratchRoot (${root}) is owned by another user`},chmodCalls:0,mode:0o755});
 expect((await fs.lstat(root)).mode&0o777).toBe(0o755);expect(await exists(path.join(root,'owner.json'))).toBe(false);
});
it.skipIf(process.platform==='win32')('an owned scratch root whose mode cannot be set to 0700 is refused with secure_dir_mode',async()=>{
 const root=path.join(testScratchRoot(),'mode');await fs.mkdir(root,{mode:0o755});await fs.chmod(root,0o755);const failure=Object.assign(new Error('EPERM'),{code:'EPERM'});
 vi.spyOn(fs,'chmod').mockRejectedValueOnce(failure);
 await expect(new ScratchRoot(root).create()).rejects.toMatchObject({name:'SecureDirModeError',code:'secure_dir_mode',dir:root,cause:failure});
});
it('claims an existing store-owned tmp namespace using canonical filesystem ancestry',async()=>{
 const store=testScratchRoot();
 await fs.mkdir(path.join(store,'tmp','daemon'),{recursive:true});
 await fs.writeFile(path.join(store,'tmp','daemon','diagnostic'),'protected startup artifact');
 const configuredStore=process.platform==='win32'?store.toUpperCase():store;
 const scratch=new ScratchRoot(path.join(configuredStore,'tmp'));await scratch.open(store);
 const execution=await scratch.create();await execution.release();
 expect(await fs.readFile(path.join(store,'tmp','daemon','diagnostic'),'utf8')).toBe('protected startup artifact');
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
 for(const file of Object.values(files))await fs.writeFile(file,'transcript');const lock=await acquireReplicaLock(files.locked!,'test');cleanups.push(async()=>lock.release());
 const f=await fixture({store,journal});await f.sweeper.runPass('startup');expect(await exists(files.locked!)).toBe(true);expect(await exists(files.unknown!)).toBe(true);expect(await exists(files.closed!)).toBe(false);
});
it('home maintenance shares the Attempt base lease, preserves tombstones and releases reservations on corrupt-marker refusal',async()=>{
 const home=new AgentHomeManager({hostStorageRoot:testScratchRoot()}),binding=await home.prepare({agentId:'agent',profileRevision:'1'}),directory=binding.resolution.canonicalHome;
 const temp=path.join(directory,'.byok-memory-12345678-1234-1234-1234-123456789012.tmp'),tombstone=path.join(directory,'.byok-memory-delete-12345678-1234-1234-1234-123456789012.tmp');
 await fs.writeFile(temp,'pending');await fs.writeFile(tombstone,'evidence');await old(temp);await old(tombstone);const f=await fixture({home});
 expect((await f.sweeper.runPass('periodic')).busyHomes).toBe(1);expect(await exists(temp)).toBe(true);await binding.lease.release();expect((await f.sweeper.runPass('periodic')).busyHomes).toBe(0);expect(await exists(temp)).toBe(false);expect(await exists(tombstone)).toBe(true);
 await fs.writeFile(temp,'pending');await old(temp);const marker=path.join(directory,'.byok','agent-home.lease');await fs.writeFile(marker,'invalid');
 expect((await f.sweeper.runPass('periodic')).failures).toBeGreaterThan(0);expect(await exists(temp)).toBe(true);await fs.rm(marker);expect(await home.withIdleHomeLease('agent',async()=>{})).toBe(true);await f.sweeper.runPass('periodic');await f.sweeper.runPass('periodic');expect(await exists(temp)).toBe(false);
});
it('idle homes lose result records past the TTL or the 256-record bound; a leased home and other names keep theirs',async()=>{
 const {home,binding,results}=await idleHome();await fs.mkdir(results,{recursive:true});
 const expired=path.join(results,resultName(0)),expiredTemp=path.join(results,`${resultName(1)}.123-4.tmp`),freshTemp=path.join(results,`${resultName(2)}.123-5.tmp`);
 const other=path.join(results,'notes.json'),nested=path.join(results,resultName(3)),link=path.join(results,resultName(4)),outside=path.join(testScratchRoot(),'outside.json');
 await fs.writeFile(expired,'{malformed');await fs.writeFile(expiredTemp,'partial');await fs.writeFile(freshTemp,'partial');await fs.writeFile(other,'{}');
 await fs.mkdir(nested);await fs.writeFile(path.join(nested,'inner'),'x');await fs.writeFile(outside,'{}');await fs.symlink(outside,link);
 for(const file of [expired,expiredTemp,other,nested,outside])await old(file);
 const fresh=Array.from({length:258},(_,index)=>path.join(results,resultName(16+index)));
 for(const [index,file] of fresh.entries()){await fs.writeFile(file,'{}');await stamp(file,new Date(Date.parse('2026-10-13T00:00:00Z')+index*1000).toISOString());}
 await stamp(freshTemp,'2026-10-13T00:00:00Z');
 const f=await fixture({home});
 expect(f.registry.classes.find(entry=>entry.id==='agent-result')!.authority).toMatchObject({owner:'sdk',scope:'agent-home',bound:{kind:'ttl',ttlMs:7*DAY,maxEntries:256}});
 await f.sweeper.runPass('periodic');expect(usage(f,'agent-result')).toMatchObject({measured:true,truncated:false,entries:261});
 for(const file of [expired,expiredTemp,fresh[0]!])expect(await exists(file)).toBe(true);
 await binding.lease.release();for(let pass=0;pass<3;pass++)await f.sweeper.runPass('periodic');
 for(const file of [expired,expiredTemp,fresh[0]!,fresh[1]!])expect(await exists(file)).toBe(false);
 for(const file of [freshTemp,other,nested,link,outside,...fresh.slice(2)])expect(await exists(file)).toBe(true);
 expect(usage(f,'agent-result')).toMatchObject({entries:257});expect(f.failures).toEqual([]);
});
it('result retention keeps sweeping under pressure while old home temps wait',async()=>{
 const {binding,directory,results,home}=await idleHome();await binding.lease.release();await fs.mkdir(results,{recursive:true});
 const record=path.join(results,resultName(0)),temp=path.join(directory,'.byok-memory-12345678-1234-1234-1234-123456789012.tmp');
 await fs.writeFile(record,'{}');await fs.writeFile(temp,'pending');await old(record);await old(temp);
 const f=await fixture({home,budget:{maxStoreBytes:1_000_000_000,minFreeBytes:100_000,ackCriticalReserveBytes:10_000},freeBytes:150_000});
 await f.sweeper.runPass('periodic');expect(f.pressure.state).toBe('pressure');expect(await exists(record)).toBe(false);expect(await exists(temp)).toBe(true);
});
it.skipIf(process.platform==='win32')('a result directory replaced by a symbolic link fails the sweep and removes nothing behind it',async()=>{
 const {binding,results,home}=await idleHome();await binding.lease.release();
 const target=testScratchRoot(),record=path.join(target,resultName(0));await fs.writeFile(record,'{}');await old(record);
 await fs.rm(results,{recursive:true,force:true});await fs.symlink(target,results);
 const f=await fixture({home});await f.sweeper.runPass('periodic');expect(f.failures).toContain('agent-result:sweep_failed');expect(await exists(record)).toBe(true);
});
it('a usage walk past its entry limit reports lower bounds per root without failing startup or latching emergency',async()=>{
 const budget={maxStoreBytes:1_000_000,minFreeBytes:100_000,ackCriticalReserveBytes:10_000};
 const store=testScratchRoot();await fs.writeFile(path.join(store,'daemon.db'),'x'.repeat(2000));
 const {binding,home}=await idleHome(40);await binding.lease.release();
 const f=await fixture({store,home,budget,usageScanLimit:20});
 expect((await f.sweeper.runPass('startup')).failures).toBe(0);expect(f.failures).toEqual([]);expect(f.pressure.state).toBe('normal');
 expect(usage(f,'journal')).toMatchObject({measured:true,truncated:false,bytes:2000});expect(usage(f,'exec-sdk')).toMatchObject({measured:true,truncated:false});
 expect(usage(f,'agent-content')).toMatchObject({truncated:true});expect(usage(f,'agent-content').entries).toBeLessThan(20);
 expect(usage(f,'agent-result')).toMatchObject({measured:true,truncated:true});
 const early=testScratchRoot();await fs.writeFile(path.join(early,'daemon.db'),'x');
 const other=await idleHome(1);await other.binding.lease.release();
 const g=await fixture({store:early,home:other.home,budget,usageScanLimit:1});expect((await g.sweeper.runPass('startup')).failures).toBe(0);
 expect(usage(g,'journal')).toMatchObject({measured:true,truncated:true,bytes:0});expect(usage(g,'store-authority')).toMatchObject({measured:true,truncated:true});
 for(const id of ['exec-sdk','agent-result','agent-content','reader-run'] as const)expect(usage(g,id)).toMatchObject({measured:false,truncated:true});
 expect(usage(g,'confirmed-journal')).toMatchObject({truncated:false});
});
it('a skill-pack listing past the entry limit leaves every walked class unreached while old revisions still expire',async()=>{
 const f=await fixture({usageScanLimit:1}),root=path.join(f.store,'skill-packs','known'),current=path.join(root,'a'.repeat(64)),prior=path.join(root,'b'.repeat(64));
 await fs.mkdir(current,{recursive:true});await fs.mkdir(prior);await fs.writeFile(path.join(current,'current'),'keep');await fs.writeFile(path.join(prior,'old'),'remove');await old(prior);
 await fs.writeFile(path.join(root,'lock.json'),JSON.stringify({schema:'byok-skill-pack-lock-v1',name:'known',content_hash:'sha256:'+'a'.repeat(64),files:[]}));
 await fs.mkdir(path.join(f.store,'skill-packs','unknown'));
 expect((await f.sweeper.runPass('startup')).failures).toBe(0);expect(f.failures).toEqual([]);
 for(const id of ['skill-pack-current','skill-pack-old','journal','exec-sdk'] as const)expect(usage(f,id)).toMatchObject({measured:false,truncated:true,bytes:0});
 expect(await exists(prior)).toBe(false);expect(await exists(current)).toBe(true);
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
it('agent-result TTL defaults to seven days and accepts any non-negative integer',()=>{
 const store=testScratchRoot();expect(resolveStorageConfig(store).ttlMs['agent-result']).toBe(7*DAY);
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'agent-result':0}}}).ttlMs['agent-result']).toBe(0);
 for(const value of [-1,1.5])expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'agent-result':value}}})).toThrow('DaemonConfig.storage.retention.ttlMs.agent-result is invalid');
});
it('a daemon runs a jittered retention timer and reports path-free classes in status and support bundle',async()=>{
 const server=await TestServer.start();cleanups.push(()=>server.close());let handler:(()=>void)|undefined;const delays:number[]=[];
 const config={localAgentRelease:{version:'0.0.0-test'},productName:'Retention',productId:'retention',serverUrl:server.url,storeDir:testScratchRoot(),storage:{scratchRoot:testScratchRoot()}};
 const daemon=createDaemonWithAdapters(config,[new StubRuntimeAdapter()],{retention:{timers:{setTimeout:(h,ms)=>{handler=h;delays.push(ms);return 'timer';},clearTimeout:()=>{}}}});
 cleanups.push(()=>daemon.stop());await daemon.pair('pairing-code');await daemon.start();expect(delays[0]).toBeGreaterThanOrEqual(675_000);expect(delays[0]).toBeLessThanOrEqual(1_125_000);
 expect(daemon.status().storage.classes).toHaveLength(27);handler!();await vi.waitFor(()=>expect(daemon.status().storage.lastSweep?.trigger).toBe('periodic'));
 const bundle=await createSupportBundle(config,config.storeDir);expect(bundle.storage.classes).toHaveLength(27);expect(bundle.storage.lastSweep?.trigger).toBe('periodic');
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
 await s.release();expect(await exists(detail.fullOutputPath)).toBe(true);
});
it('old skill revisions expire while the authoritative current lock and unknown packs stay protected',async()=>{
 const f=await fixture(),root=path.join(f.store,'skill-packs','known'),current=path.join(root,'a'.repeat(64)),prior=path.join(root,'b'.repeat(64));
 await fs.mkdir(current,{recursive:true});await fs.mkdir(prior);await fs.writeFile(path.join(current,'current'),'keep');await fs.writeFile(path.join(prior,'old'),'remove');await old(prior);
 await fs.writeFile(path.join(root,'lock.json'),JSON.stringify({schema:'byok-skill-pack-lock-v1',name:'known',content_hash:'sha256:'+'a'.repeat(64),files:[]}));
 const unknown=path.join(f.store,'skill-packs','unknown','c'.repeat(64));await fs.mkdir(unknown,{recursive:true});await old(unknown);
 await f.sweeper.runPass('periodic');expect(await exists(prior)).toBe(false);expect(await exists(current)).toBe(true);expect(await exists(unknown)).toBe(true);
});
it('projection and maintenance honor the same skill publication gate',async()=>{
 const f=await fixture(),root=path.join(f.store,'skill-packs');await fs.mkdir(root);
 const gate=await acquirePathMutationGate({scope:'skill-pack-store',targetPath:root});
 try { await expect(projectResolvedSkills([{sourceKind:'pack',packStoreRoot:root} as ResolvedSkillSnapshot],testScratchRoot(),{deadlineMs:Date.now()})).rejects.toBeInstanceOf(PathMutationGateBusyError);expect((await f.sweeper.runPass('periodic')).failures).toBe(0); }
 finally { await gate.release(); }
});
it('default scratch root leaves an application-data storeDir that is too long for runtime sockets',async()=>{
 const short='/byok-missing-root/p',long='/byok-missing-root/Library/Application Support/Product/Local Agent/'+'a'.repeat(64)+'/device';
 expect(defaultScratchRoot(short,'darwin')).toBe('/byok-missing-root/p/tmp');expect(defaultScratchRoot(long,'win32')).toBe(path.join(long,'tmp'));
 const darwin=defaultScratchRoot(long,'darwin'),linux=defaultScratchRoot(long,'linux');
 expect(darwin).toMatch(/^\/private\/tmp\/byok-scratch-[0-9a-f]{16}$/u);expect(linux).toBe(darwin.replace('/private/tmp','/tmp'));
 expect(defaultScratchRoot(long+'/','darwin')).toBe(darwin);expect(defaultScratchRoot(long+'2','darwin')).not.toBe(darwin);
 expect(validateScratchRoot(darwin,'darwin')).toBe(darwin);expect(validateScratchRoot(linux,'linux')).toBe(linux);
 expect(()=>validateScratchRoot(path.join(long,'tmp'),'darwin')).toThrow(/: \d+ bytes, darwin allows at most 61;/u);
 expect(()=>validateScratchRoot('/'+'r'.repeat(65),'linux')).toThrow(/66 bytes, linux allows at most 65;/u);
 expect(validateScratchRoot('/'+'r'.repeat(64),'linux')).toBe('/'+'r'.repeat(64));
});
it.skipIf(process.platform==='win32')('every alias of a long store selects the same default scratch root',async()=>{
 const base=testScratchRoot(),store=path.join(base,'Application Support','Product','Local Agent','a'.repeat(64),'device'),alias=path.join(base,'alias'),longAlias=path.join(base,'a'.repeat(64));
 await fs.mkdir(store,{recursive:true});await fs.symlink(store,alias);await fs.symlink(store,longAlias);
 const expected=defaultScratchRoot(store);expect(expected).toMatch(/byok-scratch-[0-9a-f]{16}$/u);
 expect(defaultScratchRoot(alias)).toBe(expected);expect(defaultScratchRoot(longAlias)).toBe(expected);expect(defaultScratchRoot(await fs.realpath(store))).toBe(expected);
 expect(defaultScratchRoot(path.join(alias,'later'))).toBe(defaultScratchRoot(path.join(store,'later')));
});
it.skipIf(process.platform==='win32')('a short canonical store keeps its natural root and refuses an overlong alias',async()=>{
 const store=testScratchRoot(),alias=path.join(testScratchRoot(),'a'.repeat(64));await fs.symlink(store,alias);
 expect(defaultScratchRoot(store)).toBe(path.join(store,'tmp'));
 expect(()=>defaultScratchRoot(alias)).toThrow(/is too long for runtime Unix sockets/u);
 const shortAlias=path.join(testScratchRoot(),'alias');await fs.symlink(store,shortAlias);
 await expect(new ScratchRoot(defaultScratchRoot(shortAlias)).open(shortAlias)).rejects.toThrow(/symbolic link/u);
});
it.skipIf(process.platform==='win32')('restart through a long store alias reclaims the original scratch secrets and runtime residue',async()=>{
 const store=path.join(testScratchRoot(),'s'.repeat(64)),alias=path.join(testScratchRoot(),'alias');await fs.mkdir(store);await fs.symlink(store,alias);
 let time=Date.parse('2026-10-14T00:00:00Z');const clock=()=>new Date(time),config=resolveStorageConfig(store),scratch=new ScratchRoot(config.scratchRoot,clock);
 cleanups.push(()=>fs.rm(config.scratchRoot,{recursive:true,force:true}));await scratch.open(store);const execution=await scratch.create();
 await fs.writeFile(path.join(execution.sdkDir,'mcp-config.json'),'secret');await fs.writeFile(path.join(execution.runtimeDir,'output'),'residue');scratch.abandon(execution.token);
 const restartConfig=resolveStorageConfig(alias),restart=new ScratchRoot(restartConfig.scratchRoot,clock);await restart.open(alias);
 const registry=createRetentionRegistry({storeDir:alias,scratch:restart,config:restartConfig,clock,journal:()=>undefined,identity:()=>undefined,preparation:()=>undefined});
 const sweeper=new RetentionSweeper({registry,config:restartConfig,clock,pressure:new StoragePressure(),freeBytes:async()=>1_000_000_000,jitter:(_s,ms)=>ms});cleanups.push(()=>sweeper.stop());
 expect((await sweeper.runPass('startup')).failures).toBe(0);expect(await exists(execution.sdkDir)).toBe(false);expect(await exists(execution.runtimeDir)).toBe(true);
 time+=DAY;expect((await sweeper.runPass('periodic')).failures).toBe(0);expect(await exists(execution.runtimeDir)).toBe(false);
});
it('a daemon store with a long path claims and uses its short default scratch root',async()=>{
 const store=path.join(testScratchRoot(),'Application Support','Product','Local Agent','a'.repeat(64),'device');await fs.mkdir(store,{recursive:true});
 const config=resolveStorageConfig(store);expect(config.scratchRoot).not.toBe(path.join(store,'tmp'));
 cleanups.push(()=>fs.rm(config.scratchRoot,{recursive:true,force:true}));
 const scratch=new ScratchRoot(config.scratchRoot);await scratch.open(store);const s=await scratch.create();
 expect(s.runtimeDir.startsWith(config.scratchRoot+path.sep)).toBe(true);await s.release();
 await new ScratchRoot(resolveStorageConfig(store).scratchRoot).open(store);
});
it.skipIf(process.platform==='win32')('restores lost short-root owner.json on restart and create from the store claim without losing execution residue',async()=>{
 const store=path.join(testScratchRoot(),'Application Support','Product','Local Agent','b'.repeat(64),'device');await fs.mkdir(store,{recursive:true});
 const realStore=await fs.realpath(store),clock=()=>new Date('2026-10-14T00:00:00Z');
 const config=resolveStorageConfig(store),scratch=new ScratchRoot(config.scratchRoot,clock);
 cleanups.push(()=>fs.rm(config.scratchRoot,{recursive:true,force:true}));
 await scratch.open(store);
 const claimPath=path.join(realStore,'scratch-owner.json'),ownerPath=path.join(config.scratchRoot,'owner.json');
 expect(JSON.parse(await fs.readFile(claimPath,'utf8'))).toEqual({version:1,store:realStore,root:config.scratchRoot});
 expect((await fs.lstat(claimPath)).mode&0o777).toBe(0o600);
 const released=await scratch.create(),abandoned=await scratch.create();
 await fs.writeFile(path.join(released.runtimeDir,'out'),'keep');await released.release();
 await fs.writeFile(path.join(abandoned.sdkDir,'mcp-config.json'),'secret');await fs.writeFile(path.join(abandoned.runtimeDir,'res'),'keep');scratch.abandon(abandoned.token);
 // Simulate OS temp cleanup reaping owner.json while non-empty exec/ remains.
 await fs.rm(ownerPath);
 const restart=new ScratchRoot(config.scratchRoot,clock);await restart.open(store);
 expect(JSON.parse(await fs.readFile(ownerPath,'utf8'))).toEqual({version:1,kind:'store',identity:realStore});
 const registry=createRetentionRegistry({storeDir:store,scratch:restart,config,clock,journal:()=>undefined,identity:()=>undefined,preparation:()=>undefined});
 const sweeper=new RetentionSweeper({registry,config,clock,pressure:new StoragePressure(),freeBytes:async()=>1_000_000_000,jitter:(_s,ms)=>ms});cleanups.push(()=>sweeper.stop());
 expect((await sweeper.runPass('startup')).failures).toBe(0);
 expect(await exists(abandoned.sdkDir)).toBe(false);expect(await exists(abandoned.runtimeDir)).toBe(true);expect(await exists(released.runtimeDir)).toBe(true);
 // Simulate midnight reap while the daemon is still running: next create() restores owner.json too.
 await fs.rm(ownerPath);
 const next=await restart.create();expect(JSON.parse(await fs.readFile(ownerPath,'utf8'))).toEqual({version:1,kind:'store',identity:realStore});
 await next.release();
});
it.skipIf(process.platform==='win32')('backfills the store claim when reopening an existing short root that still has owner.json',async()=>{
 const store=path.join(testScratchRoot(),'Application Support','Product','Local Agent','c'.repeat(64),'device');await fs.mkdir(store,{recursive:true});
 const realStore=await fs.realpath(store),config=resolveStorageConfig(store),scratch=new ScratchRoot(config.scratchRoot);
 cleanups.push(()=>fs.rm(config.scratchRoot,{recursive:true,force:true}));
 await scratch.open(store);const s=await scratch.create();await s.release();
 // Simulate an upgraded deployment that predates scratch-owner.json.
 const claimPath=path.join(realStore,'scratch-owner.json'),ownerPath=path.join(config.scratchRoot,'owner.json');
 await fs.rm(claimPath);
 await new ScratchRoot(config.scratchRoot).open(store);
 expect(JSON.parse(await fs.readFile(claimPath,'utf8'))).toEqual({version:1,store:realStore,root:config.scratchRoot});
 await fs.rm(ownerPath);
 await new ScratchRoot(config.scratchRoot).open(store);
 expect(JSON.parse(await fs.readFile(ownerPath,'utf8'))).toEqual({version:1,kind:'store',identity:realStore});
});
it.skipIf(process.platform==='win32')('refuses unclaimed, relocated, or non-short external roots with unowned artifacts and names the scratch root path',async()=>{
 // Unclaimed short root pre-populated before this store ever claimed it.
 const freshStore=path.join(testScratchRoot(),'Application Support','Product','Local Agent','d'.repeat(64),'device');await fs.mkdir(freshStore,{recursive:true});
 const freshConfig=resolveStorageConfig(freshStore);cleanups.push(()=>fs.rm(freshConfig.scratchRoot,{recursive:true,force:true}));
 const preexisting=path.join(freshConfig.scratchRoot,'exec','0123456789ab');await fs.mkdir(preexisting,{recursive:true});
 await expect(new ScratchRoot(freshConfig.scratchRoot).open(freshStore)).rejects.toThrow(
  new ScratchRootPathError(`(${freshConfig.scratchRoot}) contains unowned artifacts`),
 );
 expect(await exists(path.join(freshConfig.scratchRoot,'owner.json'))).toBe(false);expect(await exists(preexisting)).toBe(true);
 // Copied/relocated store claim pointing to a different store path does not authorize recovery.
 const copiedClaim=path.join(await fs.realpath(freshStore),'scratch-owner.json');
 await fs.writeFile(copiedClaim,JSON.stringify({version:1,store:'/other/store',root:freshConfig.scratchRoot}),{mode:0o600});
 await expect(new ScratchRoot(freshConfig.scratchRoot).open(freshStore)).rejects.toThrow(
  new ScratchRootPathError(`(${freshConfig.scratchRoot}) contains unowned artifacts`),
 );
 expect(await exists(path.join(freshConfig.scratchRoot,'owner.json'))).toBe(false);
 // Explicit non-short external scratch root stays fail-closed without owner.json.
 const explicitStore=testScratchRoot(),explicitRoot=testScratchRoot();
 const explicit=new ScratchRoot(explicitRoot);await explicit.open(explicitStore);const ex=await explicit.create();await ex.release();
 await fs.rm(path.join(explicitRoot,'owner.json'));
 await expect(new ScratchRoot(explicitRoot).open(explicitStore)).rejects.toThrow(
  new ScratchRootPathError(`(${explicitRoot}) contains unowned artifacts`),
 );
 expect(await exists(path.join(explicitRoot,'owner.json'))).toBe(false);
 // Ownership mismatch, malformed metadata, and invalid metadata all name this.root.
 await fs.writeFile(path.join(explicitRoot,'owner.json'),'{bad');
 await expect(new ScratchRoot(explicitRoot).open(explicitStore)).rejects.toThrow(
  new ScratchRootPathError(`(${explicitRoot}) has malformed ownership metadata`),
 );
 await fs.writeFile(path.join(explicitRoot,'owner.json'),JSON.stringify({version:1,kind:'store',identity:'/some/other/store'}));
 await expect(new ScratchRoot(explicitRoot).open(explicitStore)).rejects.toThrow(
  new ScratchRootPathError(`(${explicitRoot}) belongs to another owner`),
 );
});
it.skipIf(process.platform==='win32')('short-root recovery fails closed on unknown artifacts, symlinks, foreign-owned exec, and invalid store claims',async()=>{
 const store=path.join(testScratchRoot(),'Application Support','Product','Local Agent','e'.repeat(64),'device');await fs.mkdir(store,{recursive:true});
 const realStore=await fs.realpath(store),config=resolveStorageConfig(store),scratch=new ScratchRoot(config.scratchRoot);
 cleanups.push(()=>fs.rm(config.scratchRoot,{recursive:true,force:true}));
 await scratch.open(store);const s=await scratch.create();await s.release();
 const ownerPath=path.join(config.scratchRoot,'owner.json'),execDir=path.join(config.scratchRoot,'exec'),claimPath=path.join(realStore,'scratch-owner.json');
 const outside=testScratchRoot();await fs.writeFile(path.join(outside,'keep'),'safe');
 // 1. Unknown file beside exec/
 await fs.rm(ownerPath);const stray=path.join(config.scratchRoot,'stray.txt');await fs.writeFile(stray,'x');
 await expect(new ScratchRoot(config.scratchRoot).open(store)).rejects.toThrow(
  new ScratchRootPathError(`(${config.scratchRoot}) contains unowned artifacts`),
 );
 expect(await exists(ownerPath)).toBe(false);expect(await exists(stray)).toBe(true);await fs.rm(stray);
 // 2. Unknown non-token entry inside exec/
 const odd=path.join(execDir,'not-a-token');await fs.mkdir(odd);
 await expect(new ScratchRoot(config.scratchRoot).open(store)).rejects.toThrow(
  new ScratchRootPathError(`(${config.scratchRoot}) contains unowned artifacts`),
 );
 expect(await exists(ownerPath)).toBe(false);await fs.rm(odd,{recursive:true});
 // 3. Symlink inside exec/
 const execLink=path.join(execDir,'0123456789ab');await fs.symlink(outside,execLink);
 await expect(new ScratchRoot(config.scratchRoot).open(store)).rejects.toThrow(
  new ScratchRootPathError(`(${config.scratchRoot}) contains a non-directory or symbolic link`),
 );
 expect(await exists(ownerPath)).toBe(false);expect(await fs.readFile(path.join(outside,'keep'),'utf8')).toBe('safe');await fs.unlink(execLink);
 // 4. Foreign-owned exec/ is refused before chmod
 if (process.geteuid!==undefined) {
  const realLstat=fs.lstat.bind(fs),chmodSpy=vi.spyOn(fs,'chmod');
  const lstatSpy=vi.spyOn(fs,'lstat').mockImplementation(async(target,...rest)=>{
   const result=await realLstat(target,...rest);
   if (String(target)===execDir) return Object.assign(Object.create(Object.getPrototypeOf(result)),result,{uid:process.geteuid!()+1});
   return result;
  });
  try {
   await expect(new ScratchRoot(config.scratchRoot).open(store)).rejects.toThrow(
    new ScratchRootPathError(`(${config.scratchRoot}) is owned by another user`),
   );
   expect(chmodSpy).not.toHaveBeenCalled();expect(await exists(ownerPath)).toBe(false);
  } finally { lstatSpy.mockRestore();chmodSpy.mockRestore(); }
 }
 // 5. Symlinked store claim record is refused
 const savedClaim=await fs.readFile(claimPath,'utf8');
 await fs.rm(claimPath);await fs.symlink(path.join(outside,'keep'),claimPath);
 await expect(new ScratchRoot(config.scratchRoot).open(store)).rejects.toThrow(
  new ScratchRootPathError(`(${config.scratchRoot}) has invalid store ownership record at ${claimPath}`),
 );
 expect(await exists(ownerPath)).toBe(false);await fs.unlink(claimPath);
 // 6. Malformed store claim record is refused
 await fs.writeFile(claimPath,'{broken',{mode:0o600});
 await expect(new ScratchRoot(config.scratchRoot).open(store)).rejects.toThrow(
  new ScratchRootPathError(`(${config.scratchRoot}) has malformed store ownership record at ${claimPath}`),
 );
 expect(await exists(ownerPath)).toBe(false);await fs.writeFile(claimPath,savedClaim,{mode:0o600});
 // 7. exec itself replaced by a symlink is refused
 await fs.rm(execDir,{recursive:true});await fs.symlink(outside,execDir);
 await expect(new ScratchRoot(config.scratchRoot).open(store)).rejects.toThrow(
  new ScratchRootPathError(`(${config.scratchRoot}) contains a non-directory or symbolic link`),
 );
 expect(await exists(ownerPath)).toBe(false);expect(await fs.readFile(path.join(outside,'keep'),'utf8')).toBe('safe');
});

it('production retention limits keep their reviewed values',()=>{
 expect(RETENTION_LIMITS).toEqual({passInspections:8192,treeScanEntries:16_384,shares:{'exec-runtime':4096,'exec-sdk':1024,'daemon-temp':1024,'reader-run':1024},homeDeletionWindowMs:250});
});
// Production limits scaled down 64x keep their ratios, so small fixtures reach the same branches.
const limits:RetentionLimits={passInspections:128,treeScanEntries:256,shares:{'exec-runtime':64,'exec-sdk':16,'daemon-temp':16,'reader-run':16},homeDeletionWindowMs:DAY};
// Inspections, not wall-clock time, must bound these passes: under load the 10 s
// default pass limit ends a pass before the runtime share is spent (#2082).
it('reclaims a released runtime larger than the runtime pass share across periodic passes', async () => {
 const share=limits.shares['exec-runtime'],LARGE=share*3/2,f=await fixture({limits}),large=await f.scratch.create(),small=await f.scratch.create();
 await Promise.all(Array.from({length:LARGE},(_,index)=>fs.writeFile(path.join(large.runtimeDir,`empty-${index}`),'')));
 await fs.writeFile(path.join(small.runtimeDir,'small'),'small');
 await large.release();await small.release();f.advance(DAY+1);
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
 await s.release();f.advance(DAY);
 const marker=path.join(path.dirname(s.runtimeDir),'released'),released=await fs.readFile(marker,'utf8');
 let deleted=0,bytes=0,steps=0;
 const budget: SweepBudget={now:f.clock(),trigger:'periodic',available:()=>++steps<=5,remaining:()=>1-deleted,removed:n=>{deleted++;bytes+=n;},truncate:()=>{},report:()=>{},busy:()=>{}};
 await f.registry.sweep('exec-runtime',budget);
 expect(deleted).toBe(0);expect(runtimeReclaimedBytes.get(budget)).toBeGreaterThan(0);expect(runtimeReclaimedBytes.get(budget)).toBeLessThan(36);
 expect(await fs.readFile(marker,'utf8')).toBe(released);
 await f.registry.close();
 const restart=createRetentionRegistry({storeDir:f.store,scratch:f.scratch,config:f.config,clock:f.clock,journal:()=>undefined,identity:()=>identity,preparation:()=>undefined});
 cleanups.push(()=>restart.close());
 for(let pass=0;pass<20&&deleted===0;pass++){steps=0;await restart.sweep('exec-runtime',budget);}
 expect(deleted).toBe(1);expect(bytes+(runtimeReclaimedBytes.get(budget)??0)).toBe(36+Buffer.byteLength(released));expect(await exists(path.dirname(s.runtimeDir))).toBe(false);
});
it('rechecks release eligibility before resuming a partial runtime cleanup',async()=>{
 const f=await fixture(),s=await f.scratch.create();
 for(let i=0;i<12;i++)await fs.writeFile(path.join(s.runtimeDir,`file-${i}`),'abc');
 await s.release();f.advance(DAY);
 let steps=0;const budget: SweepBudget={now:f.clock(),trigger:'periodic',available:()=>++steps<=5,remaining:()=>1,removed:()=>{},truncate:()=>{},report:()=>{},busy:()=>{}};
 await f.registry.sweep('exec-runtime',budget);
 const remaining=await fs.readdir(s.runtimeDir);
 await fs.writeFile(path.join(path.dirname(s.runtimeDir),'released'),f.clock().toISOString());
 steps=0;await f.registry.sweep('exec-runtime',budget);
 expect(await fs.readdir(s.runtimeDir)).toEqual(remaining);
});
it('retains release eligibility when final token removal fails and accounts its retry once',async()=>{
 const f=await fixture(),s=await f.scratch.create();await fs.writeFile(path.join(s.runtimeDir,'payload'),'abc');await s.release();f.advance(DAY);
 const target=path.dirname(s.runtimeDir),marker=path.join(target,'released'),released=await fs.readFile(marker,'utf8');
 const realRemove=fs.rm.bind(fs);let refused=false;
 vi.spyOn(fs,'rm').mockImplementation(async(file,options)=>{
  if(file===target&&!refused){refused=true;throw Object.assign(new Error('synthetic refusal'),{code:'EACCES'});}
  return realRemove(file,options);
 });
 const first=await f.sweeper.runPass('periodic');expect(refused).toBe(true);expect(first.deleted).toBe(0);expect(first.bytesReclaimed).toBe(3);expect(first.failures).toBe(1);
 expect(await fs.readFile(marker,'utf8')).toBe(released);
 let deleted=0,bytes=0;
 for(let pass=0;pass<3;pass++){const report=await f.sweeper.runPass('periodic');deleted+=report.deleted;bytes+=report.bytesReclaimed;}
 expect(deleted).toBe(1);expect(bytes).toBe(Buffer.byteLength(released));expect(await exists(target)).toBe(false);
});
const runtimeBudget=(f:{clock:()=>Date},tally:{deleted:number;bytes:number}):SweepBudget=>({now:f.clock(),trigger:'periodic',available:()=>true,remaining:()=>1-tally.deleted,removed:n=>{tally.deleted++;tally.bytes+=n;},truncate:()=>{},report:()=>{},busy:()=>{}});
it.skipIf(process.platform==='win32')('unlinks a symlink inside a released runtime without touching its target',async()=>{
 const f=await fixture(),s=await f.scratch.create(),outside=testScratchRoot(),keep=path.join(outside,'keep');
 await fs.writeFile(keep,'protected');const link=path.join(s.runtimeDir,'link');await fs.symlink(outside,link);const linkBytes=(await fs.lstat(link)).size;
 await s.release();f.advance(DAY);
 const target=path.dirname(s.runtimeDir),released=await fs.readFile(path.join(target,'released'),'utf8'),tally={deleted:0,bytes:0},budget=runtimeBudget(f,tally);
 await f.registry.sweep('exec-runtime',budget);
 expect(tally.deleted).toBe(1);expect((runtimeReclaimedBytes.get(budget)??0)+tally.bytes).toBe(linkBytes+Buffer.byteLength(released));
 expect(await exists(target)).toBe(false);expect(await fs.readFile(keep,'utf8')).toBe('protected');
});
it('refuses whole-token removal when payload appears after the leaf walk, then removes it on retry',async()=>{
 const f=await fixture(),s=await f.scratch.create();await fs.writeFile(path.join(s.runtimeDir,'output'),'12345');await s.release();f.advance(DAY);
 const target=path.dirname(s.runtimeDir),marker=path.join(target,'released'),released=await fs.readFile(marker,'utf8'),late=path.join(target,'late');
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
 expect(await fs.readFile(late,'utf8')).toBe('new payload');expect(await fs.readFile(marker,'utf8')).toBe(released);
 opendir.mockRestore();
 let retried=0;for(let pass=0;pass<3&&tally.deleted===0;pass++){const retry=runtimeBudget(f,tally);await f.registry.sweep('exec-runtime',retry);retried+=runtimeReclaimedBytes.get(retry)??0;}
 expect(tally.deleted).toBe(1);expect(retried+tally.bytes).toBe(Buffer.byteLength('new payload')+Buffer.byteLength(released));
 expect(await exists(target)).toBe(false);
});
it('keeps bytes already removed when a later unlink fails mid-pass, then completes on retry',async()=>{
 const f=await fixture(),s=await f.scratch.create();
 for(const name of ['one','two','three'])await fs.writeFile(path.join(s.runtimeDir,name),'12345');
 await s.release();f.advance(DAY);
 const target=path.dirname(s.runtimeDir),marker=path.join(target,'released'),released=await fs.readFile(marker,'utf8');
 const realUnlink=fs.unlink.bind(fs);let calls=0;
 const unlink=vi.spyOn(fs,'unlink').mockImplementation(async file=>{if(String(file).startsWith(s.runtimeDir)&&++calls===2)throw Object.assign(new Error('busy'),{code:'EBUSY'});return realUnlink(file);});
 const tally={deleted:0,bytes:0},first=runtimeBudget(f,tally);
 await expect(f.registry.sweep('exec-runtime',first)).rejects.toThrow('busy');
 expect(runtimeReclaimedBytes.get(first)).toBe(5);expect(tally.deleted).toBe(0);
 expect(await fs.readdir(s.runtimeDir)).toHaveLength(2);expect(await fs.readFile(marker,'utf8')).toBe(released);
 unlink.mockRestore();
 let retried=0;for(let pass=0;pass<3&&tally.deleted===0;pass++){const retry=runtimeBudget(f,tally);await f.registry.sweep('exec-runtime',retry);retried+=runtimeReclaimedBytes.get(retry)??0;}
 expect(tally.deleted).toBe(1);expect(5+retried+tally.bytes).toBe(15+Buffer.byteLength(released));
 expect(await exists(target)).toBe(false);
});
// The backlog alone exceeds the whole pass, so only the runtime share leaves agent-result its turn.
it('a large expired runtime backlog leaves pass budget for agent-result in the same pass',async()=>{
 const {home,binding,results}=await idleHome();await fs.mkdir(results,{recursive:true});
 const record=path.join(results,resultName(0));await fs.writeFile(record,'{}');await old(record);await binding.lease.release();
 const f=await fixture({home,limits}),s=await f.scratch.create();
 const backlog=limits.passInspections+limits.shares['reader-run'];
 await Promise.all(Array.from({length:backlog},(_,index)=>fs.writeFile(path.join(s.runtimeDir,`empty-${index}`),'')));
 await s.release();f.advance(DAY);
 const report=await f.sweeper.runPass('periodic');
 expect(report.truncated).toBe(true);expect(await exists(record)).toBe(false);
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
const cursorSessionDir=(directory:string,id:string)=>path.join(directory,'.byok','cursor','acp-sessions',id);
async function cursorStore(directory:string,sessions:Record<string,string>){
 for(const [session,time] of Object.entries(sessions)){
  const dir=cursorSessionDir(directory,session);const db=path.join(dir,'store.db');const wal=path.join(dir,'store.db-wal');
  await fs.mkdir(dir,{recursive:true});await fs.writeFile(db,'{}');await fs.writeFile(wal,'{}');await stamp(db,time);await stamp(wal,time);await stamp(dir,time);
 }
}
it('Cursor session folders expire by their newest write unless a live ledger names them; a held home, links and stray entries stay',async()=>{
 const {home,binding,directory}=await idleHome();
 await cursorStore(directory,{'s-old':EXPIRED,'s-new':FRESH,'s-named':EXPIRED});
 const sessionTemp=path.join(cursorSessionDir(directory,'s-new'),'.byok-memory-00000000-0000-0000-0000-000000000000.tmp');
 await fs.writeFile(sessionTemp,'tmp');await stamp(sessionTemp,FRESH);
 const sessions=path.join(directory,'.byok','cursor','acp-sessions'),stray=path.join(sessions,'stray.txt'),configFile=path.join(directory,'.byok','cursor','acp-config.json');
 const strayTemp=path.join(sessions,'.byok-memory-11111111-1111-1111-1111-111111111111.tmp');
 await fs.writeFile(stray,'x');await stamp(stray,EXPIRED);
 await fs.writeFile(strayTemp,'str4');await stamp(strayTemp,EXPIRED);
 await fs.writeFile(configFile,'{"model":"auto"}');await stamp(configFile,EXPIRED);
 const ledger=path.join(directory,'.byok','runtime-sessions',sessionFileName('cursor','s-named'));await fs.mkdir(path.dirname(ledger),{recursive:true});await fs.writeFile(ledger,'');
 const outside=testScratchRoot(),escaped=path.join(outside,'s-out','store.db');await fs.mkdir(path.dirname(escaped),{recursive:true});await fs.writeFile(escaped,'{}');await stamp(escaped,EXPIRED);await stamp(path.dirname(escaped),EXPIRED);
 if(process.platform!=='win32'){await fs.symlink(outside,path.join(sessions,'s-link'));const link=path.join(cursorSessionDir(directory,'s-old'),'linked');await fs.symlink(escaped,link);await fs.lutimes(link,new Date(EXPIRED),new Date(EXPIRED));await stamp(cursorSessionDir(directory,'s-old'),EXPIRED);}
 const f=await fixture({home});
 expect(f.registry.classes.find(entry=>entry.id==='cursor-session-store')!.authority).toEqual(expect.objectContaining({scope:'agent-home',bound:{kind:'ttl',ttlMs:31*DAY}}));
 const kept=()=>Promise.all(['s-old','s-new','s-named'].map(id=>exists(cursorSessionDir(directory,id))));
 await f.sweeper.runPass('periodic');expect(await kept()).toEqual([true,true,true]);
 await binding.lease.release();await f.sweeper.runPass('periodic');
 expect(await kept()).toEqual([false,true,true]);expect(await exists(stray)).toBe(true);expect(await exists(strayTemp)).toBe(true);expect(await exists(configFile)).toBe(true);expect(await exists(escaped)).toBe(true);
 await stamp(ledger,EXPIRED);await f.sweeper.runPass('periodic');expect(await kept()).toEqual([false,true,false]);
 await f.sweeper.runPass('periodic');
 expect(await exists(stray)).toBe(true);expect(await exists(strayTemp)).toBe(true);expect(await exists(sessionTemp)).toBe(true);expect(await exists(configFile)).toBe(true);expect(await exists(escaped)).toBe(true);
 expect(usage(f,'cursor-session-store')).toMatchObject({protected:false,measured:true,truncated:false,entries:3,bytes:7});
 expect(usage(f,'home-temp')).toMatchObject({entries:0,bytes:0});
 expect(usage(f,'byok-authority').bytes).toBeGreaterThanOrEqual(Buffer.byteLength('{"model":"auto"}')+1+4);
 expect(f.failures).toEqual([]);
});
it.skipIf(process.platform==='win32')('Cursor session cleanup never reads or deletes through a linked acp-sessions root',async()=>{
 const outside=testScratchRoot(),escaped=path.join(outside,'s-out','store.db');await fs.mkdir(path.dirname(escaped),{recursive:true});await fs.writeFile(escaped,'{}');await stamp(escaped,EXPIRED);await stamp(path.dirname(escaped),EXPIRED);
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const cursorRoot=path.join(directory,'.byok','cursor');await fs.mkdir(cursorRoot,{recursive:true});await fs.symlink(outside,path.join(cursorRoot,'acp-sessions'));
 const f=await fixture({home});await f.sweeper.runPass('periodic');
 expect(await exists(escaped)).toBe(true);expect(f.failures).toEqual(['cursor-session-store:sweep_failed']);
});
it.skipIf(process.platform==='win32')('Cursor session cleanup resuming after a cut fails before lstat or measureTree when acp-sessions becomes a symlink between passes',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const store=testScratchRoot(),outside=testScratchRoot(),escaped=path.join(outside,'s-1','store.db');
 await fs.mkdir(path.dirname(escaped),{recursive:true});await fs.writeFile(escaped,'{}');await stamp(escaped,EXPIRED);await stamp(path.dirname(escaped),EXPIRED);
 await cursorStore(directory,{'s-1':EXPIRED});
 const extra=path.join(cursorSessionDir(directory,'s-1'),'extra');await fs.writeFile(extra,'{}');await stamp(extra,EXPIRED);await stamp(cursorSessionDir(directory,'s-1'),EXPIRED);
 let cut=false;const now=performance.now.bind(performance),unlink=fs.unlink.bind(fs);
 vi.spyOn(performance,'now').mockImplementation(()=>now()+(cut?60_000:0));
 vi.spyOn(fs,'unlink').mockImplementation((async(...args:Parameters<typeof fs.unlink>)=>{await unlink(...args);if(String(args[0]).includes(`${path.sep}cursor${path.sep}`))cut=true;}) as typeof fs.unlink);
 const f=await fixture({home,store,limits:RETENTION_LIMITS});
 await f.sweeper.runPass('periodic');expect(await exists(cursorSessionDir(directory,'s-1'))).toBe(true);
 await fs.rm(path.join(directory,'.byok','cursor','acp-sessions'),{recursive:true,force:true});
 await fs.symlink(outside,path.join(directory,'.byok','cursor','acp-sessions'));
 const lstatSpy=vi.spyOn(fs,'lstat');cut=false;await f.sweeper.runPass('periodic');
 expect(lstatSpy.mock.calls.some(([target])=>String(target)===cursorSessionDir(directory,'s-1'))).toBe(false);
 expect(await exists(escaped)).toBe(true);expect(f.failures).toEqual(['cursor-session-store:sweep_failed']);
});
it('Cursor session cleanup cut after each unlink finishes one folder before it starts another, across passes and a restart',async()=>{
 const {home,binding,directory}=await idleHome();await binding.lease.release();
 const store=testScratchRoot(),expired=['s-1','s-2','s-3'].map(id=>cursorSessionDir(directory,id));
 await cursorStore(directory,{'s-1':EXPIRED,'s-2':EXPIRED,'s-3':EXPIRED,'s-kept':FRESH});
 let cut=false;const now=performance.now.bind(performance),unlink=fs.unlink.bind(fs);vi.spyOn(performance,'now').mockImplementation(()=>now()+(cut?60_000:0));
 vi.spyOn(fs,'unlink').mockImplementation((async(...args:Parameters<typeof fs.unlink>)=>{await unlink(...args);if(String(args[0]).includes(`${path.sep}cursor${path.sep}`))cut=true;}) as typeof fs.unlink);
 const partial=async()=>(await Promise.all(expired.map(async dir=>await exists(dir)&&!await exists(path.join(dir,'store.db'))))).filter(Boolean).length;
 let f=await fixture({home,store,limits:RETENTION_LIMITS});
 for(let pass=0;pass<20&&(await Promise.all(expired.map(exists))).some(Boolean);pass++){cut=false;await f.sweeper.runPass('periodic');expect(await partial()).toBeLessThanOrEqual(1);if(pass===2)f=await fixture({home,store,limits:RETENTION_LIMITS});}
 expect(await Promise.all(expired.map(exists))).toEqual([false,false,false]);expect(await exists(cursorSessionDir(directory,'s-kept'))).toBe(true);expect(f.failures).toEqual([]);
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
 const {home,binding,directory,results}=await idleHome();await binding.lease.release();await fs.mkdir(results,{recursive:true});
 const record=path.join(results,resultName(0));await fs.writeFile(record,'{}');await old(record);
 const names=Array.from({length:5},(_,index)=>`pi-${index.toString(16).repeat(64)}.jsonl`);
 const root=await sessionLedgers(directory,Object.fromEntries(names.map(name=>[name,EXPIRED])));
 const f=await fixture({home,max:1});
 await f.sweeper.runPass('periodic');expect(await exists(record)).toBe(false);expect(await fs.readdir(root)).toHaveLength(5);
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
 const runner=new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); },advertisedCapabilities:advertiseEveryDeviceFlag,...freshOfferEgressDeps(),getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement,scratchRoot:testScratchOwner(),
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
 const agy={};brandAgySessionStore(agy,store);
 expect(()=>assertAgySessionStoreTtl(resolveStorageConfig(store,{retention:{ttlMs:{'agy-session-store':30*DAY}}}).ttlMs,[agy])).toThrow('DaemonConfig.storage.retention.ttlMs.agy-session-store');
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'pi-session-dir':30*DAY}}})).toThrow("DaemonConfig.storage.retention.ttlMs.pi-session-dir must be at least retention.ttlMs['session-ledger'] plus one day");
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':60*DAY}}})).toThrow('DaemonConfig.storage.retention.ttlMs.pi-session-dir');
 expect(resolveStorageConfig(store).ttlMs['codex-session-store']).toBe(31*DAY);
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':45*DAY,'pi-session-dir':46*DAY}}}).ttlMs['codex-session-store']).toBe(46*DAY);
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'codex-session-store':30*DAY}}})).toThrow("DaemonConfig.storage.retention.ttlMs.codex-session-store must be at least retention.ttlMs['session-ledger'] plus one day");
 expect(resolveStorageConfig(store).ttlMs['grok-session-store']).toBe(31*DAY);
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':45*DAY,'pi-session-dir':46*DAY}}}).ttlMs['grok-session-store']).toBe(46*DAY);
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'grok-session-store':30*DAY}}})).toThrow("DaemonConfig.storage.retention.ttlMs.grok-session-store must be at least retention.ttlMs['session-ledger'] plus one day");
 expect(resolveStorageConfig(store).ttlMs['cursor-session-store']).toBe(31*DAY);
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'session-ledger':45*DAY,'pi-session-dir':46*DAY}}}).ttlMs['cursor-session-store']).toBe(46*DAY);
 expect(()=>resolveStorageConfig(store,{retention:{ttlMs:{'cursor-session-store':30*DAY}}})).toThrow("DaemonConfig.storage.retention.ttlMs.cursor-session-store must be at least retention.ttlMs['session-ledger'] plus one day");
 expect(resolveStorageConfig(store,{retention:{ttlMs:{'terminal-evidence':0}}}).ttlMs['terminal-evidence']).toBe(0);
});
