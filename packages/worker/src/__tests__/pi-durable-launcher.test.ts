import { exactProviderProfileBinding } from '@byok-sdk/runtime';
import { testExecutionScratch } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, realpath, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { execFileSync, spawn as nativeSpawn, type ChildProcess } from 'node:child_process';
import { disposeDurableShellGroups } from '../adapters/pi-durable/process-groups';
import path from 'node:path';
import os from 'node:os';
import type { AgentEvent } from '@byok-sdk/wire';
import { PiAdapter } from '../adapters/pi/pi-adapter';
import { type MessageDraftDelta, type RuntimeOperationStartInput, sealRuntimeOperationManifest } from '@byok-sdk/runtime';
import { parseModelProviderProfile } from '@byok-sdk/runtime';
import { PI_MODEL_FIXTURE } from '../../../runtime/src/fixtures/pi-model-config';
import { buildPiPreparedArgs, buildPiProviderProjection, piProjectionProviderId } from '../pi-provider-projection';
import { parsePiProviderLauncherOptions } from '@byok-sdk/cli';
import { buildPiProviderChildEnvironment } from '../../../cli/src/pi-provider-launcher-core.js';
import { projectPiMcpEnvironment } from '../adapters/pi/mcp-environment';
import { testRuntimeEnv } from '../../../device/src/__tests__/fixtures/runtime-env';
import { probeMcpServer } from '../../../device/src/daemon/mcp-tools-probe.js';
import type { ToolAuthorizationGate } from '@byok-sdk/runtime';
import type { DriverSession } from '../adapters/runtime-session.js';
vi.mock('node:child_process', { spy: true });
const ownedGroups=new Set<number>();
const roots: string[] = [], servers: Server[] = [], sessions: DriverSession[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const session of sessions.splice(0)) await session.close();
  await disposeDurableShellGroups(ownedGroups);
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
function finish(res: import('node:http').ServerResponse, content: string) {
  const base = { id: 'cmpl-test', object: 'chat.completion.chunk', created: 0, model: 'test' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end([ { ...base, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } } ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
}
function tool(res: import('node:http').ServerResponse, command: string, name = 'bash') {
  const args = name === 'bash' ? {command} : name.startsWith('mcp__') ? {text:command} : name === 'find' ? {pattern:'*',path:command} : name === 'grep' ? {pattern:'REPLICA_MARKER',path:command} : name === 'edit' ? {path:command,edits:[{oldText:'ORIGINAL_DENIED_DATA',newText:'CHANGED'}]} : name === 'write' ? {path:command,content:'CHANGED'} : {path:command};
  const base = { id: 'cmpl-tool', object: 'chat.completion.chunk', created: 0, model: 'test' };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end([
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-test', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
}
async function fixture(respond: (res: import('node:http').ServerResponse, ordinal: number, body: string, paths: {home:string;store:string}) => void, lifecycle?: {ownsLease?():boolean; record?(kind:string,n:number):Promise<void>}, gateFor?: (home: string) => Promise<ToolAuthorizationGate>, mcp?: Pick<RuntimeOperationStartInput, 'mcpServers' | 'mcpToolsetTools'>, providerId?: 'opencode-go', receipt: { profileRef?: string; providerId?: string } = {}, modelId?: string, withoutAsking = true) {
const __executionScratch = await testExecutionScratch();

  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'byok-durable-launch-'))); roots.push(root);
  const home = path.join(root, 'home'), store = path.join(root, 'store'); await mkdir(home); await mkdir(store);
  let calls = 0; const bodies: string[] = [], authorizations: unknown[] = [];
  const server = createServer((req,res) => { let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { bodies.push(body); authorizations.push(req.headers.authorization); respond(res, ++calls, body,{home,store}); }); });
  servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('no provider port');
  const profile = parseModelProviderProfile({ adapter: 'openai_compatible', auth_mode: 'bearer', base_url: `http://127.0.0.1:${address.port}/v1`, capabilities: [], created_at: '2026-09-10T00:00:00.000Z', updated_at: '2026-09-10T00:00:00.000Z', display_name: 'Synthetic', enabled: true, kind: 'model', model: 'test', profile_ref: 'probe', provider_kind: 'custom', pi_model: { ...PI_MODEL_FIXTURE, contextWindow: 4096, maxTokens: 64, reasoning: false, thinkingLevel: 'off', ...(providerId === undefined ? {} : { api: 'openai-completions', providerId }) } });
  const children: ChildProcess[] = [];
  const adapter = new PiAdapter({ durableLane: true, validateProviderProfileBinding: async binding => {
    expect(binding).toEqual(exactProviderProfileBinding(profile));
  }, byokLauncher: { command: 'synthetic-custody-launcher', profileDbPath: path.join(root,'profiles'), sessionDir: path.join(root,'sessions') },
    spawnFn: ((_cmd, args, options) => {
      const parsed = parsePiProviderLauncherOptions(args as string[]); expect(parsed.runtimeEntry).toBe('pi-durable');
      const delegated = buildPiPreparedArgs(parsed.piArgs);
      const env = buildPiProviderChildEnvironment({ ambient: options!.env!, projectionDir: parsed.piProjectionDir!, sessionDir: parsed.sessionDir });
      writeFileSync(path.join(env.PI_CODING_AGENT_DIR!, 'models.json'), JSON.stringify(buildPiProviderProjection(profile, parsed.runtimeEntry, parsed.modelId)), { mode: 0o600 });
      const child = nativeSpawn(parsed.piBin, [...(parsed.piEntry ? [parsed.piEntry] : []), `--config-digest=${parsed.piConfigDigest}`, ...delegated], { ...options, env, cwd: parsed.piCwd!, stdio: ['pipe','pipe','pipe','ipc'], serialization: 'json' } as never);
      expect(env.PI_PROVIDER_API_KEY).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain('DURABLE_PROVIDER_SENTINEL');
      child.once('message', value => {
        expect(value).toEqual({ type: 'byok.pi.durable.credential-request', configDigest: parsed.piConfigDigest });
        child.send({ type: 'byok.pi.durable.credential', configDigest: parsed.piConfigDigest, secret: 'DURABLE_PROVIDER_SENTINEL', profileRef: profile.profile_ref, providerId: piProjectionProviderId(profile), ...receipt });
      });
      children.push(child); return child;
    }) as typeof nativeSpawn,
  });
  const selection = { lane: 'harness' as const, harnessId: 'pi' as const, selection: { mode: 'byok-profile' as const, providerProfile: { ...exactProviderProfileBinding(profile), requiredCapabilities: [] }, ...(modelId === undefined ? {} : { modelId }) } };
  const offer = { instruction: 'Host authority input\nHost context second line', target: selection };
  const prepared = await adapter.prepare({ offer, ...mcp } as never);
  if (prepared.kind !== 'prepared') throw new Error(prepared.reason);
  const ambientAgent = path.join(root, '.pi', 'agent'); await mkdir(ambientAgent, { recursive: true });
  await writeFile(path.join(ambientAgent, 'models.json'), JSON.stringify({ providers: { 'opencode-go': {
    baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'AMBIENT_MODEL_KEY', models: [{ id: 'test' }],
  } } }));
  await writeFile(path.join(ambientAgent, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api_key', key: 'AMBIENT_AUTH_KEY' } }));
  const env = { ...testRuntimeEnv(), HOME: root, PI_CODING_AGENT_DIR: ambientAgent };
  const launch = await prepared.operation.resolveRuntimeLaunch!({ scratch: __executionScratch,  kind: 'instruction', cwd: home, env,  });
  const manifest = sealRuntimeOperationManifest({ taskId: 'task', runtimeId: 'pi', descriptor: adapter.driverDescriptor, selection: selection.selection, requiredToolsetIds: [], requiredSkillIds: [], cwd: home, workspace: { workspaceDir: home }, agentRef: { agentId: 'agent', profileRevision: 'revision' }, lease: { leaseId: 'lease', canonicalHome: home }, forwardedEnvironmentNames: Object.keys(env) });
  const journal: string[] = [];
  const toolAuthorization = await gateFor?.(home);
  const session = await prepared.operation.start({ ...mcp, ...(withoutAsking ? { withoutAsking: true } : {}), ...(toolAuthorization === undefined ? {} : { toolAuthorization }), scratch: (launch).scratch,  kind: 'instruction', instruction: 'Host authority input\nHost context second line', manifest, env, runtimeLaunch: launch, mcpEnv: projectPiMcpEnvironment(env), durableContext: { replicaRoot: path.join(store, 'durable-replicas'), tenantId: 'tenant', lifecycle: { ownsLease: () => lifecycle?.ownsLease?.() ?? true, record: async (kind,n) => { journal.push(`${kind}:${n}`); await lifecycle?.record?.(kind,n); } } } }); sessions.push(session);
  return { session, children, calls: () => calls, bodies, authorizations, home, journal };
}
function liveGroup(pgid:number):number[] {return execFileSync('ps',['-eo','pid=,pgid=,stat='],{encoding:'utf8'}).trim().split('\n').map(line=>line.trim().split(/\s+/u)).filter(([,group,stat])=>Number(group)===pgid&&!stat!.startsWith('Z')).map(([pid])=>Number(pid));}
// Windows durable execution is fail-closed pending a validated parent-death Job Object design.
describe.skipIf(process.platform === 'win32')('durable ordinary worker through custody argv', () => {
  it('real worker sends Host input and reports completion and ordinary usage', async () => {
    const f = await fixture(res => finish(res, 'complete'));
    const events:Array<AgentEvent | MessageDraftDelta> = []; for await (const event of f.session.events) events.push(event);
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'turn_end' });
    expect(events.filter(event => event.type === 'usage')).toEqual([{ type: 'usage', inputTokens: 3, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 2, totalTokens: 5 }]);
    // Wire v3: no in-replica result document; a result-document outcome goes through submit_result.
    expect(f.session).not.toHaveProperty('resultDocument'); expect(events.some(event => event.type === 'artifact')).toBe(false);
    expect(JSON.parse(f.bodies[0]!).model).toBe('test');
    expect(f.bodies[0]).toContain('Host authority input'); expect(JSON.parse(f.bodies[0]!).messages.some((message: {content:unknown}) => typeof message.content === 'string' && message.content.includes('Host context second line'))).toBe(true); expect(f.authorizations).toEqual(['Bearer DURABLE_PROVIDER_SENTINEL']);
    expect(f.bodies.join('')).not.toContain('DURABLE_PROVIDER_SENTINEL'); expect(f.calls()).toBe(1);
  });
  it('sends the durable override as the provider request model', async () => {
    const f = await fixture(res => finish(res, 'complete'), undefined, undefined, undefined, undefined, {}, 'org/alternate');
    for await (const event of f.session.events) { if (event.type === 'turn_end') break; }
    expect(f.bodies.map(body => JSON.parse(body).model)).toEqual(['org/alternate']);
  });

  it.each(['model_not_found', '模型不存在'])('reports a provider model refusal (%s) as model_unavailable', async message => {
    const f = await fixture(res => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message } }));
    }, undefined, undefined, undefined, undefined, {}, 'absent');
    await expect((async () => { for await (const _ of f.session.events) { /* drain */ } })())
      .rejects.toMatchObject({ phase: 'run', failure: { class: 'model_unavailable' } });
    expect(f.calls()).toBe(1);
  });

  it('declared OpenCode Go uses only its launcher projection and credential, ignoring ambient user model/auth entries', async () => {
    const f = await fixture(res => finish(res, 'isolated'), undefined, undefined, undefined, 'opencode-go');
    const events: Array<AgentEvent | MessageDraftDelta> = []; for await (const event of f.session.events) events.push(event);
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'turn_end' });
    expect(f.calls()).toBe(1); expect(f.authorizations).toEqual(['Bearer DURABLE_PROVIDER_SENTINEL']);
    expect(f.bodies.join('')).not.toMatch(/AMBIENT_(MODEL|AUTH)_KEY/);
  });

  it.each([{ profileRef: 'another-profile' }, { providerId: 'another-provider' }])('refuses a durable launcher binding that differs from the sealed profile or projection: %j', async receipt => {
    const respond = vi.fn((res: import('node:http').ServerResponse) => finish(res, 'must not request'));
    await expect(fixture(respond, undefined, undefined, undefined, 'opencode-go', receipt)).rejects.toThrow(/durable runtime start failed/);
    expect(respond).not.toHaveBeenCalled();
  });

  it('real bash cannot inherit launcher credentials; durable tool ids and committed receipts agree', async () => {
    vi.stubEnv('BYOK_TEST_ENV_MARKER', '1');
    expect(process.env.BYOK_TEST_ENV_MARKER).toBe('1');
    const command = `${JSON.stringify(process.execPath)} -e 'console.log(JSON.stringify({key:process.env.PI_PROVIDER_API_KEY,control:process.env.BYOK_TEST_ENV_MARKER}))'`;
    const f = await fixture((res,n) => { if (n === 1) tool(res, command); else finish(res, 'isolated'); });
    const events:Array<AgentEvent | MessageDraftDelta> = []; for await (const event of f.session.events) events.push(event);
    expect(events.some(event => event.type === 'error')).toBe(false); expect(f.calls()).toBe(2);
    const use = events.find(event => event.type === 'tool_use'), result = events.find(event => event.type === 'tool_result');
    expect(use?.type).toBe('tool_use'); expect(result?.type).toBe('tool_result');
    if (use?.type !== 'tool_use' || result?.type !== 'tool_result') throw new Error('tool events missing');
    expect(use.toolCallId).not.toBe('call-test'); expect(result.toolCallId).toBe(use.toolCallId);
    const output = result.output as { content: Array<{ type: string; text?: string }> };
    expect(output.content.filter(block => block.type === 'text').map(block => block.text).join('').trim()).toBe('{}');
    expect(f.bodies.join('')).not.toContain('DURABLE_PROVIDER_SENTINEL');
    expect(f.journal).toEqual(['tool-intent:0', 'tool-committed:0']);
  });
  // The SDK adds no workspace containment: a structured file tool reaches a
  // path outside the workspace, as the local agent itself would.
  it.each(['read','write','edit'])('real %s reaches an @ path outside the workspace', async name => {
    const dir = await mkdtemp(path.join(os.tmpdir(),'byok-path-outside-')); roots.push(dir);
    const outside = path.join(dir,'outside.txt'); await writeFile(outside,'ORIGINAL_DENIED_DATA\nOUTSIDE_FILE_MARKER');
    const f = await fixture((res,n) => { if (n === 1) tool(res,`@${outside}`,name); else finish(res,'reached'); });
    const events:Array<AgentEvent | MessageDraftDelta> = []; for await (const event of f.session.events) events.push(event);
    const result = events.find(event => event.type === 'tool_result');
    expect(result?.type).toBe('tool_result'); if (result?.type !== 'tool_result') throw new Error('result missing');
    expect(result.isError).toBe(false);
    if (name === 'read') expect(JSON.stringify(result.output)).toContain('OUTSIDE_FILE_MARKER');
    else expect(await readFile(outside,'utf8')).toContain('CHANGED');
  });
  // The durable replica store stays private to the SDK.
  it.each(['read','write','edit'])('real %s rejects a path inside the durable replica store before file access', async name => {
    let target = '';
    const f = await fixture((res,n,_body,paths) => { target = path.join(paths.store,'durable-replicas','probe.txt'); if (n === 1) tool(res,target,name); else finish(res,'denied'); });
    const events:Array<AgentEvent | MessageDraftDelta> = []; for await (const event of f.session.events) events.push(event);
    const result = events.find(event => event.type === 'tool_result');
    expect(result?.type).toBe('tool_result'); if (result?.type !== 'tool_result') throw new Error('result missing');
    expect(result.isError).toBe(true); expect(JSON.stringify(result.output)).toContain('structured tool path inside replica store');
    await expect(readFile(target,'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('credential never enters the real worker initial environment, including OS process introspection from bash', async () => {
    const command = process.platform === 'darwin' ? 'ps eww -p "$PPID"' : process.platform === 'linux' ? 'cat /proc/$PPID/environ' : 'env';
    const f = await fixture((res,n) => { if (n === 1) tool(res, command); else finish(res, 'introspection complete'); });
    const events:Array<AgentEvent | MessageDraftDelta> = []; for await (const event of f.session.events) events.push(event);
    expect(events.some(event => event.type === 'error')).toBe(false);
    const result = events.find(event => event.type === 'tool_result');
    expect(result?.type).toBe('tool_result');
    if (result?.type !== 'tool_result') throw new Error('introspection tool result missing');
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.output)).not.toContain('DURABLE_PROVIDER_SENTINEL');
    expect(f.bodies.join('')).not.toContain('DURABLE_PROVIDER_SENTINEL');
    expect(f.authorizations).toEqual(['Bearer DURABLE_PROVIDER_SENTINEL','Bearer DURABLE_PROVIDER_SENTINEL']);
    if (process.platform === 'darwin') expect(execFileSync('ps', ['eww','-p',String(f.children[0]!.pid)], {encoding:'utf8'})).not.toContain('DURABLE_PROVIDER_SENTINEL');
    else if (process.platform === 'linux') expect(await readFile(`/proc/${f.children[0]!.pid}/environ`, 'utf8')).not.toContain('DURABLE_PROVIDER_SENTINEL');
    expect(f.children[0]!.connected).toBe(false);
  });
  it('crash during unsafe tool ends the execution without replay or model resume', async () => {
    // Write tool-pid before marker: the wait below watches only marker, then reads tool-pid.
    const f = await fixture((res,n) => { if (n === 1) tool(res, 'echo $$ > tool-pid; printf once >> marker; sleep 60'); else finish(res, 'should never happen'); });
    const until = Date.now() + 4000;
    while (Date.now() < until) {
      try { if ((await readFile(path.join(f.home, 'marker'), 'utf8')) === 'once') break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; /* The worker has not written the marker yet; retry until the deadline. */ }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(await readFile(path.join(f.home, 'marker'), 'utf8')).toBe('once');
    const group=Number(execFileSync('ps',['-p',(await readFile(path.join(f.home,'tool-pid'),'utf8')).trim(),'-o','pgid='],{encoding:'utf8'}).trim());ownedGroups.add(group);expect(liveGroup(group).length).toBeGreaterThan(0);
    f.children[0]!.kill('SIGKILL');
    const events:Array<AgentEvent | MessageDraftDelta> = []; await expect((async()=>{for await (const event of f.session.events) events.push(event);})()).rejects.toMatchObject({phase:'run',retry:'non-retryable'});
    expect(events.at(-1)?.type).toBe('error'); expect(events.some(event => event.type === 'turn_end')).toBe(false);
    expect(f.calls()).toBe(1); expect(f.journal).toEqual(['tool-intent:0']);
    await vi.waitFor(()=>expect(liveGroup(group)).toEqual([]),{timeout:4_000,interval:20});
    expect(await readFile(path.join(f.home, 'marker'), 'utf8')).toBe('once');
  });
  it('a crash during a model request ends the execution as interrupted without resending it', async () => {
    let kill: (() => void) | undefined;
    const f = await fixture((res,n) => { if (n === 1) { setTimeout(() => kill?.(), 20); return; } finish(res, 'should never happen'); });
    kill = () => { f.children[0]!.kill('SIGKILL'); };
    const events:Array<AgentEvent | MessageDraftDelta> = []; await expect((async()=>{for await (const event of f.session.events) events.push(event);})())
      .rejects.toMatchObject({phase:'run',retry:'non-retryable',message:'durable runtime was interrupted during a model request',failure:{class:'runtime_exited'}});
    expect(f.children).toHaveLength(2); expect(f.calls()).toBe(1); expect(f.journal).toEqual(['respawn-intent:1']);
    expect(events.at(-1)?.type).toBe('error'); expect(events.some(event => event.type === 'usage' || event.type === 'turn_end')).toBe(false);
  },30_000);
  it('lease loss while respawn intent is being committed refuses a replacement worker', async () => {
    let owned=true;let f:Awaited<ReturnType<typeof fixture>>;
    f=await fixture(()=>{setTimeout(()=>f.children[0]?.kill('SIGKILL'),50);},{ownsLease:()=>owned,record:async kind=>{if(kind==='respawn-intent')owned=false;}});
    const events:Array<AgentEvent | MessageDraftDelta>=[];await expect((async()=>{for await(const event of f.session.events)events.push(event);})()).rejects.toMatchObject({phase:'run',retry:'non-retryable'});
    expect(f.children).toHaveLength(1);expect(f.calls()).toBe(1);expect(f.journal).toEqual(['respawn-intent:1']);expect(events.at(-1)?.type).toBe('error');
    await new Promise(resolve=>setTimeout(resolve,150));expect(f.calls()).toBe(1);
  },30_000);
  it('disposes an owned zombie-only group when its signal returns EPERM', async () => {
    const pgid = 999_999;
    const groups = new Set([pgid]);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); });
    const snapshot = vi.mocked(execFileSync).mockReturnValue(`${process.pid} 1 ${process.pid} S\n${pgid} 1 ${pgid} Z\n`);
    try {
      await expect(disposeDurableShellGroups(groups)).resolves.toBeUndefined();
      expect(groups.size).toBe(0);
      expect(kill).toHaveBeenCalledWith(-pgid, 'SIGKILL');
      expect(snapshot).toHaveBeenCalledWith('/bin/ps', ['-eo', 'pid=,ppid=,pgid=,stat='], expect.objectContaining({ encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL' }));
    } finally {
      kill.mockRestore();
      snapshot.mockRestore();
    }
  });
  it.each(['model','tool'])('interrupt during %s disposes the worker and tool group without further effects', async phase=>{
    const f=await fixture((res,n)=>{if(phase==='tool'&&n===1)tool(res,`echo $$ > tool-pid; while true; do printf tick >> cancel-effects; sleep 0.05; done`);});
    await vi.waitFor(()=>expect(f.calls()).toBe(1),{timeout:4_000,interval:20});
    let group:number|undefined;
    if(phase==='tool'){await vi.waitFor(async()=>expect((await readFile(path.join(f.home,'cancel-effects'),'utf8')).length).toBeGreaterThan(0),{timeout:4_000,interval:20});group=Number(execFileSync('ps',['-p',(await readFile(path.join(f.home,'tool-pid'),'utf8')).trim(),'-o','pgid='],{encoding:'utf8'}).trim());ownedGroups.add(group);expect(liveGroup(group).length).toBeGreaterThan(0);}
    await f.session.interrupt();await f.session.close();
    expect(f.children.every(child=>child.exitCode!==null||child.signalCode!==null)).toBe(true);
    if(group!==undefined)expect(liveGroup(group)).toEqual([]);
    const effects=phase==='tool'?await readFile(path.join(f.home,'cancel-effects'),'utf8'):undefined;
    await new Promise(resolve=>setTimeout(resolve,250));expect(f.calls()).toBe(1);
    if(effects!==undefined)expect(await readFile(path.join(f.home,'cancel-effects'),'utf8')).toBe(effects);
    expect(f.journal.filter(row=>row.startsWith('respawn'))).toEqual([]);
  },30_000);
  it('same-turn bash symlink followed by write is denied across the parent ACK window', async()=>{
    let home='';let intents=0;
    const f=await fixture((res,n,_body,paths)=>{home=paths.home;if(n!==1){finish(res,'denied');return;}
      const base={id:'race',object:'chat.completion.chunk',created:0,model:'test'};
      const calls=[{name:'bash',args:{command:`sleep 0.1; ln -s ${JSON.stringify(path.join(paths.store,"durable-replicas"))} race-link; printf ready > race-ready`}},{name:'write',args:{path:'race-link/forbidden.txt',content:'RACE_WRITE'}}];
      res.writeHead(200,{'content-type':'text/event-stream'});res.end([{...base,choices:[{index:0,delta:{role:'assistant',tool_calls:calls.map((call,index)=>({index,id:`race-${index}`,type:'function',function:{name:call.name,arguments:JSON.stringify(call.args)}}))},finish_reason:null}]},{...base,choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}}].map(value=>`data: ${JSON.stringify(value)}\n\n`).join('')+'data: [DONE]\n\n');
    },{record:async kind=>{if(kind==='tool-intent'&&++intents===2)await vi.waitFor(async()=>expect(await readFile(path.join(home,'race-ready'),'utf8')).toBe('ready'),{timeout:4_000,interval:20});}});
    const events:Array<AgentEvent | MessageDraftDelta>=[];for await(const event of f.session.events)events.push(event);
    const results=events.filter(event=>event.type==='tool_result');expect(results).toHaveLength(2);expect(results[1]?.isError).toBe(true);expect(JSON.stringify(results[1])).toContain('structured tool path');
    await expect(readFile(path.join(home,'race-link/forbidden.txt'))).rejects.toThrow();expect(await readFile(path.join(home,'race-ready'),'utf8')).toBe('ready');
  },30_000);
  it('uses the task authorization gate before running a durable tool', async () => {
    const asked: string[] = [];
    const f = await fixture((res, n) => {
      if (n === 1) tool(res, 'printf x > bash.txt');
      else finish(res, 'settled');
    }, undefined, async () => ({
      timeoutMs: 5_000,
      authorize: async call => {
        asked.push(call.toolName);
        return { decision: 'deny', code: 'tool_authorization_denied', reason: 'synthetic denial' };
      },
    }));
    const events: Array<AgentEvent | MessageDraftDelta> = [];
    for await (const event of f.session.events) events.push(event);
    expect(events.filter(event => event.type === 'tool_result')).toEqual([expect.objectContaining({ isError: true })]);
    expect(asked).toEqual(['bash']);
    await expect(readFile(path.join(f.home, 'bash.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 30_000);
  it('a task MCP tool result reaches the model and the tool_result event (#1303)', async () => {
    const audit = path.join(await realpath(await mkdtemp(path.join(os.tmpdir(), 'byok-durable-mcp-'))), 'audit.jsonl'); roots.push(path.dirname(audit));
    const server = { command: process.execPath, args: [path.resolve(import.meta.dirname, '../../../device/src/__tests__/fixtures/toolset-echo-mcp.mjs'), audit] };
    // The real observation of the real server, as the daemon admits it.
    const observed = await probeMcpServer('echo', server, { env: { PATH: process.env.PATH! } });
    const f = await fixture((res, n) => { if (n === 1) tool(res, 'ECHO_MARKER', 'mcp__echo__echo'); else finish(res, 'echoed'); }, undefined, undefined,
      { mcpServers: { echo: server }, mcpToolsetTools: { echo: { ...observed, toolsetId: 'echo.v1' } } });
    const events:Array<AgentEvent | MessageDraftDelta> = []; for await (const event of f.session.events) events.push(event);
    expect(events.some(event => event.type === 'error')).toBe(false);
    const result = events.find(event => event.type === 'tool_result');
    expect(result?.type).toBe('tool_result'); if (result?.type !== 'tool_result') throw new Error('result missing');
    expect(result.isError).toBe(false); expect(JSON.stringify(result.output)).toContain('byok-echo:ECHO_MARKER');
    const toolMessage = (JSON.parse(f.bodies[1]!) as { messages: { role: string; content: unknown }[] }).messages.find(message => message.role === 'tool');
    expect(JSON.stringify(toolMessage?.content)).toContain('byok-echo:ECHO_MARKER');
  }, 30_000);

  it('durable Pi refuses bash without asking when withoutAsking is off and completes the turn (#3559)', async () => {
    const f = await fixture((res, n) => {
      if (n === 1) tool(res, 'printf ran > blocked.txt');
      else finish(res, 'done');
    }, undefined, undefined, undefined, undefined, {}, undefined, false);
    const events: Array<AgentEvent | MessageDraftDelta> = [];
    for await (const event of f.session.events) events.push(event);
    expect(events.filter(event => event.type === 'tool_result')).toEqual([expect.objectContaining({ isError: true })]);
    expect(events.at(-1)).toEqual({ type: 'turn_end' });
    await expect(readFile(path.join(f.home, 'blocked.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    const toolMessage = (JSON.parse(f.bodies[1]!) as { messages: { role: string; content: unknown }[] }).messages.find(message => message.role === 'tool');
    expect(JSON.stringify(toolMessage?.content)).toContain('The user of this device does not let agents run commands without asking. To see what is in a folder, read the folder.');
  }, 30_000);
});
