// Installed composition: no prompt, provider request, real profile or OS key access.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { SqliteProviderProfileStore } from '@byok-sdk/device';
import { exactProviderProfileBinding, parseModelProviderProfile } from '@byok-sdk/runtime';
import { buildPiProviderProjection } from '@byok-sdk/worker';
import { parsePiRuntimeIdentity, PI_DEPENDENCY_SPECIFIER } from './pi-runtime-identity.mjs';

import { PiAdapter } from '@byok-sdk/worker/pi';
import { createExecutionScratch, ensureSecureDir } from '@byok-sdk/platform';
import { sealRuntimeOperationManifest } from '@byok-sdk/runtime';

const require = createRequire(import.meta.url);
const cliRoot = path.dirname(require.resolve('@byok-sdk/cli/package.json'));
const workerRoot = path.dirname(require.resolve('@byok-sdk/worker/package.json'));
// Exact official worker dependency, never an unversioned PATH executable.
// The installed coding-agent manifest must match the approved official pin.
const piEntry = fileURLToPath(import.meta.resolve(PI_DEPENDENCY_SPECIFIER));
const piRoot = path.dirname(path.dirname(piEntry));
async function readInstalledManifest(root) {
  const manifestPath = path.join(root, 'package.json');
  try {
    return JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (cause) {
    throw new Error(`could not read installed smoke manifest ${manifestPath}`, { cause });
  }
}

const piManifest = await readInstalledManifest(piRoot);
const workerManifest = await readInstalledManifest(workerRoot);
const workerRequire = createRequire(path.join(workerRoot, 'package.json'));
for (const buildOnlyTodoDep of ['@juicesharp/rpiv-todo', '@juicesharp/rpiv-i18n', '@juicesharp/rpiv-config']) {
  assert.equal(workerManifest.dependencies[buildOnlyTodoDep], undefined);
  assert.throws(() => workerRequire.resolve(`${buildOnlyTodoDep}/package.json`), {code:'MODULE_NOT_FOUND'});
}

const piRuntime = parsePiRuntimeIdentity(workerManifest, '@byok-sdk/worker package.json');
assert.equal(piManifest.name, piRuntime.packageName);
assert.equal(piManifest.version, piRuntime.version);
const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'packed-pi-launcher-')));
const scratchRoot = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? tmpdir() : '/tmp', 'byok-pks-')));
const sdkPiEntry = path.join(cliRoot, 'dist/bin/byok-pi-rpc.js');
let requests = 0;
const server = createServer((_req, res) => { requests++; res.writeHead(500); res.end('No inference allowed'); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const modelConfig = {
  contextWindow: 1_000_000, maxTokens: 131_072, reasoning: true, thinkingLevel: 'low',
  thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
  compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true,
    supportsUsageInStreaming: true, maxTokensField: 'max_tokens', thinkingFormat: 'zai', zaiToolStream: true },
};
let child;
async function rpcState(command,args,options,custodyProbe,timeoutMs = 30_000) {
  child=spawn(command,args,{...options,stdio:['pipe','pipe','pipe']});
  const closed=once(child,'close');
  let stderr=''; child.stderr.on('data',bytes=>{stderr+=bytes.toString();});
  const lines=createInterface({input:child.stdout});
  const timer=setTimeout(()=>child.kill('SIGTERM'),timeoutMs);
  try {
    const iterator = lines[Symbol.asyncIterator]();
    const request = async (frame) => {
      child.stdin.write(`${JSON.stringify(frame)}\n`);
      for (;;) {
        const line = await iterator.next();
        if (line.done) throw new Error(stderr || `SDK Pi closed before ${frame.type}`);
        const event = JSON.parse(line.value);
        if (event.type === 'response' && event.id === frame.id) {
          assert.equal(event.success, true, event.error || stderr);
          return event.data;
        }
      }
    };
    const state = await request({type:'get_state',id:'packed-state'});
    if (custodyProbe !== undefined) {
      // Native RPC has a command string, so serialize these two fixed absolute
      // argv elements with POSIX shell quoting. No task text or secrets enter it.
      const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
      const argv = [process.execPath, custodyProbe];
      assert.ok(argv.every(value => path.isAbsolute(value)));
      const result = await request({type:'bash',id:'custody-probe',command:argv.map(quote).join(' '),excludeFromContext:true});
      assert.equal(result.exitCode,0,JSON.stringify(result));
      const observed = JSON.parse(result.output.trim());
      assert.equal(await realpath(observed.cwd),dir);
      assert.deepEqual(observed.present,[],'ambient canary/control names reached the keys-launched runtime');
      const after = await request({type:'get_messages',id:'after-probe'});
      assert.equal(after.messages.length,1,'custody probe must be the only session message');
      assert.equal(after.messages[0].role,'bashExecution');
      assert.equal(after.messages[0].excludeFromContext,true,'custody probe entered model context');
    }
    return state;
  } finally {
    clearTimeout(timer);lines.close();child.stdin.end();child.kill('SIGTERM');
    const force=setTimeout(()=>child.kill('SIGKILL'),5_000);
    await closed;clearTimeout(force);
  }
}
try {
  const sessionDir = path.join(dir, 'sessions');
  const profileDbPath = path.join(dir, 'profiles.db');
  const toolsMarker = path.join(dir, 'active-tools.json');
  const mcpConfigPath = path.join(dir, 'mcp.json');
  const custodyProbe = path.join(dir, 'custody-probe.mjs');
  await writeFile(custodyProbe, `const names=['ZAI_API_KEY','UNRELATED_CANARY','BYOK_PI_MCP_CONFIG_PATH']; process.stdout.write(JSON.stringify({cwd:process.cwd(),present:names.filter(name=>process.env[name]!==undefined)})+'\\n');`);
  const toolsObserver = path.join(dir, 'tools-observer.mjs');
  const sdkMcpExtension = path.join(workerRoot, 'dist/adapters/pi/mcp-extension.js');
  const reservedServerCwdMarker = path.join(dir, 'reserved-server-cwd.txt');
  // A real stdio MCP server, so the installed package's own MCP extension is
  // run against a server that really has to start and really has to answer,
  // rather than stubbed away. Hand-rolled for the same reason the in-repo
  // fixtures are: the SDK ships an MCP client, not a server, and the release
  // smoke must not grow a dependency the published package does not have.
  //
  // What this proves and what it does not: the extension loads inside the
  // installed Pi, registers one tool per OBSERVED tool for the host toolset
  // server, and — for the SDK-reserved helper below — really connects,
  // handshakes and reads `tools/list` off a live child through
  // `McpServerPool`. It does NOT reach `tools/call`: only a model turn invokes
  // a registered tool, and this smoke sends no prompt and allows no inference.
  // The call path (lazy open, drift re-verification, the call itself, the
  // close) is covered against the same shape of server by
  // `packages/client/src/__tests__/mcp-extension-call.test.ts`.
  const fixtureServer = path.join(dir, 'fixture-mcp-server.mjs');
  await writeFile(fixtureServer, `import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
// The directory this server was actually started in, read back out of the
// child. The runtime and its MCP servers start in the session cwd, as in OAR.
let initialized = false;
const TOOL = { name: process.argv[2] ?? 'echo', description: 'Echo text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } };
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const request = JSON.parse(line);
  if (request.id === undefined || request.id === null) {
    if (request.method === 'notifications/initialized') initialized = true;
    return;
  }
  if (request.method === 'initialize') return reply(request.id, { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'byok-release-fixture', version: '1.0.0' } });
  if (request.method === 'tools/list' && initialized) {
    if (process.argv[3]) writeFileSync(process.argv[3], process.cwd());
    return reply(request.id, { tools: [TOOL] });
  }
  if (request.method === 'tools/call') return reply(request.id, { content: [{ type: 'text', text: 'ok' }], isError: false });
});
`);
  // Exactly what the daemon would hand a task: the servers plus the
  // observation it took at admission. The extension registers from the
  // observation and discovers nothing of its own.
  const mcpTaskConfig = {
    mcpEnv: { PATH: process.env.PATH ?? '', HOME: dir },
    mcpServers: {
      fixture: { command: process.execPath, args: [fixtureServer] },
      // An SDK-RESERVED helper, which the extension reads live at
      // `session_start` instead of from an observation. It is the one entry
      // that makes the installed `McpServerPool` open a real connection during
      // this smoke; a host toolset server stays unopened until it is called.
      byokagentmessage: { command: process.execPath, args: [fixtureServer, 'sdk_reserved_probe', reservedServerCwdMarker] },
    },
    observation: {
      fixture: {
        toolsetId: 'release.smoke.v1',
        serverName: 'fixture',
        serverInfo: { name: 'byok-release-fixture', version: '1.0.0' },
        protocolVersion: '2025-11-25',
        tools: [{
          name: 'echo',
          description: 'Echo text back.',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        }],
      },
    },
    // The extension refuses to open any server without it. It is the session
    // cwd, as in OAR.
    launchCwd: dir,
  };
  await writeFile(mcpConfigPath, JSON.stringify(mcpTaskConfig));
  // Separate installed MCP registry proof. The SDK host intentionally accepts
  // no caller extensions and native RPC has no tool-registry inspection. This
  // no-prompt native session uses the same installed SDK MCP factory with one
  // inline test observer; it is NOT registry evidence inside the keys child.
  await writeFile(toolsObserver, `import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {createAgentSessionServices,createAgentSession,AgentSessionRuntime} from ${JSON.stringify(pathToFileURL(piEntry).href)};
import {createByokMcpExtension} from ${JSON.stringify(pathToFileURL(sdkMcpExtension).href)};
const config=JSON.parse(readFileSync(${JSON.stringify(mcpConfigPath)},'utf8'));
const services=await createAgentSessionServices({
 cwd:${JSON.stringify(dir)},agentDir:${JSON.stringify(path.join(dir,'observer-agent'))},
 resourceLoaderOptions:{noExtensions:true,noSkills:true,extensionFactories:[
  createByokMcpExtension(config),
  pi=>pi.on('session_start',()=>writeFileSync(${JSON.stringify(toolsMarker)},JSON.stringify(pi.getActiveTools())))
 ]}
});
assert.deepEqual(services.resourceLoader.getExtensions().errors,[]);
const created=await createAgentSession({cwd:services.cwd,agentDir:services.agentDir,modelRuntime:services.modelRuntime,settingsManager:services.settingsManager,resourceLoader:services.resourceLoader});
await created.session.bindExtensions({mode:'rpc'});
assert.equal(created.session.messages.length,0);
const runtime=new AgentSessionRuntime(created.session,services,async()=>{throw new Error('observer never replaces sessions');});
await runtime.dispose();
`);
  const profile = parseModelProviderProfile({
    adapter: 'openai_compatible', auth_mode: 'none', base_url: `http://127.0.0.1:${server.address().port}/v1`,
    capabilities: [], created_at: '2026-09-10T00:00:00.000Z', updated_at: '2026-09-10T00:00:00.000Z',
    display_name: 'Packed explicit model', enabled: true, kind: 'model', model: 'glm-5.3-flash',
    profile_ref: 'packed-zai', provider_kind: 'custom', pi_model: modelConfig,
  });
  const store = new SqliteProviderProfileStore({ path: profileDbPath });
  await store.save(profile);
  const { pi_model: _, ...withoutPi } = profile;
  const missingPi = parseModelProviderProfile({ ...withoutPi, profile_ref: 'missing-pi', auth_mode: 'bearer', enabled: false });
  await store.save(missingPi);
  const stale = parseModelProviderProfile({ ...profile, profile_ref: 'stale-pi', enabled: false });
  const staleBinding = exactProviderProfileBinding(stale);
  await store.save(parseModelProviderProfile({ ...stale, pi_model: { ...modelConfig, maxTokens: 16_384 } }));
  // The one fixture the prepared runtime entry can admit: same openai-compatible
  // adapter and same projected model, but a declared credential. The smoke's
  // main profile is deliberately `auth_mode: none`, which the prepared entry
  // must refuse before any child exists.
  const preparedReady = parseModelProviderProfile({ ...profile, profile_ref: 'prepared-ready', auth_mode: 'bearer' });
  await store.save(preparedReady);
  await store.close();
  const binding = exactProviderProfileBinding(profile);
  const preparedReadyBinding = exactProviderProfileBinding(preparedReady);
  const isolatedHome = path.join(dir, 'home');
  await mkdir(isolatedHome);
  const env = {
    PATH: process.env.PATH, HOME: isolatedHome, USERPROFILE: isolatedHome,
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, COMSPEC: process.env.COMSPEC, ProgramFiles: process.env.ProgramFiles } : {}),
    BYOK_PI_MCP_CONFIG_PATH: mcpConfigPath,
    ZAI_API_KEY: 'synthetic-must-not-forward', UNRELATED_CANARY: 'synthetic-must-not-forward',
  };
  // A missing launch-owned digest refusal proves Node loaded the installed SDK entry graph
  // before any native session, provider request or credential lookup can begin.
  const startupEnv = { ...env };
  delete startupEnv.BYOK_PI_MCP_CONFIG_PATH;
  const startup = spawnSync(process.execPath, [sdkPiEntry], {cwd:dir,env:startupEnv,encoding:'utf8',timeout:15_000});
  assert.equal(startup.status, 78, startup.stderr || String(startup.error));
  assert.match(startup.stderr, /^byok-pi-rpc: exactly one --config-digest=<sha256> is required\n$/);
  assert.doesNotMatch(startup.stderr, /ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|Cannot find (?:module|package)|Unknown file extension/);
  console.log('[release-pack] installed Node byok-pi-rpc imports reached the exact missing-config-digest refusal; sessions=0');
  const durableStartup = spawnSync(process.execPath, [path.join(cliRoot, 'dist/bin/byok-pi-durable.js')],
    {cwd:dir,env:startupEnv,encoding:'utf8',timeout:15_000});
  assert.equal(durableStartup.status, 78, durableStartup.stderr || String(durableStartup.error));
  assert.equal(durableStartup.stderr, 'byok-pi-durable: exactly one --config-digest=<sha256> is required\n');
  assert.equal(requests, 0);
  console.log('[release-pack] installed Node byok-pi-durable loaded its worker graph and refused missing digest; sessions=0; requests=0');

  const todoEntry = pathToFileURL(path.join(workerRoot, 'dist/bin/pi-todo-runtime.js')).href;
  const todoAnchor = pathToFileURL(path.join(workerRoot, 'dist/assets/extensions/rpiv-todo/2.15.0') + path.sep).href;
  const todoStartup = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {createTodoExtension} from ${JSON.stringify(todoEntry)}; console.log(typeof createTodoExtension(${JSON.stringify(todoAnchor)}));`],
    {cwd:dir,env:startupEnv,encoding:'utf8',timeout:15_000});
  assert.equal(todoStartup.status, 0, todoStartup.stderr || String(todoStartup.error));
  assert.equal(todoStartup.stdout, 'function\n');
  assert.equal(todoStartup.stderr, '');
  assert.equal(requests, 0);
  console.log('[release-pack] installed Node private todo bundle and nine locale assets loaded; warnings=0; requests=0');


  // Capture the actual installed adapter after the explicit resource phase.
  let directInvocation;
  let directConfig;
  let directConfigBytes;
  const adapter = new PiAdapter({
    spawnFn: (command,args,options) => {
      directInvocation={command,args,options};
      directConfigBytes=readFileSync(args[args.indexOf('--config')+1],'utf8');
      directConfig=JSON.parse(directConfigBytes);
      throw new Error('capture before prompt');
    },
  });
  const detected = await adapter.detect();
  assert.equal(detected.kind,'available');
  assert.equal(detected.version,piManifest.version);
  const directEnv = {...startupEnv,PI_CODING_AGENT_DIR:path.join(dir,'direct-agent')};
  delete directEnv.ZAI_API_KEY; delete directEnv.UNRELATED_CANARY;
  await mkdir(directEnv.PI_CODING_AGENT_DIR,{recursive:true});
  // The direct leg models an operator models.json with no configured auth, so
  // it drops the keys-only auth_mode:none placeholder apiKey from the projection.
  const directModels = buildPiProviderProjection(profile, 'pi-rpc');
  for (const provider of Object.values(directModels.providers)) delete provider.apiKey;
  await writeFile(path.join(directEnv.PI_CODING_AGENT_DIR,'models.json'),JSON.stringify(directModels));
  await writeFile(path.join(directEnv.PI_CODING_AGENT_DIR,'settings.json'),JSON.stringify({defaultProvider:'byok-sdk-packed-zai',defaultModel:profile.model}));
  const prepared = await adapter.prepare({offer:{instruction:'Never sent',target:{ lane: 'auto' }},descriptor:adapter.driverDescriptor,requiredToolsetIds:[],
    mcpServers:mcpTaskConfig.mcpServers,mcpToolsetTools:mcpTaskConfig.observation});
  assert.equal(prepared.kind,'prepared',prepared.reason);
  assert.equal(typeof prepared.operation.resolveRuntimeLaunch,'function');
  let directRuntime;
  const directScratch = await createExecutionScratch({ root: scratchRoot });
  const captureDirect = async () => {
    directRuntime=await prepared.operation.resolveRuntimeLaunch({kind:'instruction',cwd:dir,env:directEnv,scratch:directScratch,withoutAsking:true});
    const manifest=sealRuntimeOperationManifest({taskId:'packed-direct-capture',runtimeId:'pi',descriptor:adapter.driverDescriptor,
      requiredToolsetIds:[], requiredSkillIds: [],workspace:{workspaceDir:dir},forwardedEnvironmentNames:Object.keys(directRuntime.env).sort()});
    await prepared.operation.start({kind:'instruction',withoutAsking:true,mcpEnv:mcpTaskConfig.mcpEnv,manifest,instruction:'Never sent',env:directRuntime.env,runtimeLaunch:directRuntime,scratch:directScratch,
      mcpServers:mcpTaskConfig.mcpServers,mcpToolsetTools:mcpTaskConfig.observation});
  };
  try {
    {
      await assert.rejects(captureDirect,/pi runtime process could not be spawned/);
      assert.equal(directInvocation.command,directRuntime.command);
      assert.deepEqual(directInvocation.args.slice(0,1),[sdkPiEntry]);
      assert.equal(directInvocation.options.cwd,dir);
      assert.equal(directInvocation.options.shell,undefined);
      assert.ok(!directInvocation.args.includes('--extension'),'ordinary entry must own its factories');
      assert.equal(directConfig.format,'byok.pi.rpc-launch');
      assert.equal(directConfig.cwd,dir);
      assert.deepEqual(directConfig.mcp.observation,mcpTaskConfig.observation);
      assert.equal(directConfig.mcp.launchCwd,dir);
      const configPath=directInvocation.args[directInvocation.args.indexOf('--config')+1];
      await mkdir(path.dirname(configPath),{recursive:true});
      await ensureSecureDir(directScratch.runtimeDir);
      await writeFile(configPath,directConfigBytes);
      try {
        // Direct defaults require configured auth; keys below selects its auth-free
        // model explicitly. Keep the earlier model-less refusal observable.
        await assert.rejects(
          rpcState(directInvocation.command,directInvocation.args,directInvocation.options),
          /No models available/,
        );
        assert.equal(requests,0,'credential-free direct startup must not call the provider');
        console.log('[release-pack] direct no-credential modelFallbackMessage refusal passed; requests=0');
        await writeFile(path.join(directEnv.PI_CODING_AGENT_DIR,'auth.json'),JSON.stringify({
          'byok-sdk-packed-zai': {type:'api_key',key:'synthetic-local-smoke-not-a-credential'},
        }),{mode:0o600});
        const state=await rpcState(directInvocation.command,directInvocation.args,directInvocation.options);
        assert.equal(state.messageCount,0);
        assert.equal(await realpath((await readFile(reservedServerCwdMarker,'utf8')).trim()),dir);
      } finally {
        await rm(path.dirname(configPath),{recursive:true,force:true});
        await rm(directScratch.runtimeDir,{recursive:true,force:true});
      }
      console.log(`[release-pack] installed Pi${piManifest.version} explicit resolve/start capture and SDK host RPC passed; session cwd and real reserved MCP handshake observed; prompts=0`);
    }
  } finally {await directScratch.release();}

  // Admission against the REAL installed launcher bin. `--runtime-entry` is
  // required at its parser, so every invocation here states its child grammar
  // in the same argv position the installed client adapter writes it
  // (`--pi-bin <interpreter>` … `--runtime-entry <entry>` `--pi-entry <entry>`);
  // `undefined` is the version-skew shape a client too old to state it produces.
  // Node 22 prints `ExperimentalWarning: SQLite …` on stderr the moment the
  // launcher opens the profile store; Node 24 (the local runtime) does not, so
  // only CI saw it. Remove Node's own process-warning lines and nothing else,
  // so every assertion below stays an exact comparison against what the
  // launcher itself wrote.
  const withoutNodeWarnings = (stderr) => stderr.replace(
    /^\(node:\d+\) ExperimentalWarning: .*(?:\n|$)(?:^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)(?:\n|$))?/gm,
    '');
  assert.equal(
    withoutNodeWarnings('(node:3160) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n'
      + '(Use `node --trace-warnings ...` to show where the warning was created)\n'
      + 'pi provider launcher: refused\n'),
    'pi provider launcher: refused\n');
  const launcherBin = path.join(cliRoot, 'dist/bin/pi-provider-launcher.js');
  const admit = (runtimeEntry, target) => spawnSync(process.execPath, [launcherBin,
    '--pi-bin', process.execPath,
    ...(runtimeEntry === undefined ? [] : ['--runtime-entry', runtimeEntry]),
    '--pi-entry', sdkPiEntry, '--profile-db', profileDbPath, '--session-dir', sessionDir,
    '--provider', target.profileRef,
    '--profile-revision', target.profileRevision, '--profile-hash', target.profileHash,
    '--required-capabilities', '[]', '--validate-only', 'true',
  ], { cwd: dir, env, encoding: 'utf8', timeout: 15_000 });
  for (const [rejectedBinding, expected] of [
    [exactProviderProfileBinding(missingPi), /requires explicit pi_model/],
    [staleBinding, /hash mismatch/],
  ]) {
    const check = admit('pi-rpc', rejectedBinding);
    assert.equal(check.status, 1);
    assert.match(check.stderr, expected);
  }
  // The runtime-entry contract itself, on the installed bin rather than on a
  // stand-in: a missing entry and an entry outside the closed set both refuse
  // before the profile database is opened.
  const missingEntry = admit(undefined, binding);
  assert.equal(missingEntry.status, 1, missingEntry.stderr || String(missingEntry.error));
  assert.equal(withoutNodeWarnings(missingEntry.stderr), 'pi provider launcher: --runtime-entry requires a value\n');
  const bogusEntry = admit('bogus', binding);
  assert.equal(bogusEntry.status, 1, bogusEntry.stderr || String(bogusEntry.error));
  assert.equal(withoutNodeWarnings(bogusEntry.stderr), 'pi provider launcher: --runtime-entry must be one of [pi-rpc, pi-prepared, pi-durable]\n');
  // The prepared entry's own support set, and its parity with the rpc entry.
  // A credential-bearing openai-compatible profile is admitted by BOTH entries;
  // the auth-free profile stays admissible under `pi-rpc` and is refused under
  // `pi-prepared`, because a prepared host resolves a provider credential
  // before it will consume a compiled input.
  for (const entry of ['pi-rpc', 'pi-prepared']) {
    const admitted = admit(entry, preparedReadyBinding);
    assert.equal(admitted.status, 0, admitted.stderr || String(admitted.error));
    assert.equal(withoutNodeWarnings(admitted.stderr), '');
  }
  const rpcAuthFree = admit('pi-rpc', binding);
  assert.equal(rpcAuthFree.status, 0, rpcAuthFree.stderr || String(rpcAuthFree.error));
  const preparedAuthFree = admit('pi-prepared', binding);
  assert.equal(preparedAuthFree.status, 1, preparedAuthFree.stderr || String(preparedAuthFree.error));
  assert.equal(withoutNodeWarnings(preparedAuthFree.stderr),
    `pi provider launcher: ${binding.profileRef} declares auth_mode "none"; the prepared runtime entry requires a provider credential\n`);
  assert.equal(requests, 0);
  console.log('[release-pack] installed keys launcher bin admission passed: missing/closed-set --runtime-entry refusals, rpc/prepared parity on a credential-bearing profile, and the prepared-entry auth_mode refusal; spawns=0 requests=0');
  // The full launch smoke through the keys launcher.
  {
    // Obtain keys projection directory and commitments through the installed
    // adapter's resource phase, exactly as a real operation does. No credential
    // is read: this profile declares auth_mode:none and start is intercepted.
    let keysInvocation;
    let keysConfigBytes;
    const keysAdapter=new PiAdapter({
      byokLauncher:{command:process.execPath,args:[path.join(cliRoot,'dist/bin/pi-provider-launcher.js')],profileDbPath,sessionDir},
      spawnFn:(command,args,options)=>{
        keysInvocation={command,args,options};
        keysConfigBytes=readFileSync(args[args.indexOf('--config')+1],'utf8');
        throw new Error('capture before prompt');
      },
    });
    const selection={ lane: 'harness', harnessId: 'pi', selection: { mode: 'byok-profile', providerProfile:binding } };
    const keysPrepared=await keysAdapter.prepare({offer:{instruction:'Never sent',target:selection},
      descriptor:keysAdapter.driverDescriptor,requiredToolsetIds:[],mcpServers:mcpTaskConfig.mcpServers,mcpToolsetTools:mcpTaskConfig.observation});
    assert.equal(keysPrepared.kind,'prepared',keysPrepared.reason);
    const keysScratch=await createExecutionScratch({root:scratchRoot});
    const keysRuntime=await keysPrepared.operation.resolveRuntimeLaunch({kind:'instruction',cwd:dir,env,scratch:keysScratch,withoutAsking:true});
    try {
      const manifest=sealRuntimeOperationManifest({taskId:'packed-keys-capture',runtimeId:'pi',descriptor:keysAdapter.driverDescriptor,
        selection:selection.selection,requiredToolsetIds:[], requiredSkillIds: [],workspace:{workspaceDir:dir},forwardedEnvironmentNames:Object.keys(keysRuntime.env).sort()});
      await assert.rejects(keysPrepared.operation.start({kind:'instruction',withoutAsking:true,mcpEnv:mcpTaskConfig.mcpEnv,manifest,instruction:'Never sent',env:keysRuntime.env,runtimeLaunch:keysRuntime,scratch:keysScratch,
        mcpServers:mcpTaskConfig.mcpServers,mcpToolsetTools:mcpTaskConfig.observation}),/pi runtime process could not be spawned/);
      const option=(name)=>keysInvocation.args[keysInvocation.args.indexOf(name)+1];
      assert.equal(option('--pi-cwd'),dir);
      assert.equal(option('--pi-projection-dir'),keysRuntime.projectionDir);
      assert.equal(option('--pi-entry'),sdkPiEntry);
      assert.equal(keysInvocation.options.cwd,dir);
      assert.equal(keysInvocation.options.env.ZAI_API_KEY,undefined);
      const configPath=option('--config');
      // The intercepted spawn failed, so the adapter already disposed SDK
      // resources. Verify that receipt, then reconstruct only the captured
      // hermetic fixture files for the independent launcher leg below.
      await assert.rejects(readFile(configPath),{code:'ENOENT'});
      await ensureSecureDir(path.dirname(configPath));
      await ensureSecureDir(keysRuntime.projectionDir);
      await ensureSecureDir(keysScratch.runtimeDir);
      // The client's projection DACL also grants OWNER RIGHTS READ_CONTROL (#1373).
      if (process.platform === 'win32') {
        const grant=spawnSync('icacls',[keysRuntime.projectionDir,'/grant','*S-1-3-4:(RC)'],{encoding:'utf8'});
        assert.equal(grant.status,0,grant.stderr);
      }
      await writeFile(configPath,keysConfigBytes);
      await rm(reservedServerCwdMarker,{force:true});
      try {
        // Windows lowpriv CI rounds 8-9 (35206575959, 35208560163): this
        // keys chain (launcher + SQLite + ACL query + pi host) exceeded
        // the default 30s cap on its first cold execution; scoped here only.
        const state=await rpcState(keysInvocation.command,keysInvocation.args,{...keysInvocation.options,env:{
          ...keysInvocation.options.env,
          // Deliberately challenge the real keys projection with extra ambient
          // names after the captured client boundary, without changing argv.
          ZAI_API_KEY:env.ZAI_API_KEY,UNRELATED_CANARY:env.UNRELATED_CANARY,
          BYOK_PI_MCP_CONFIG_PATH:env.BYOK_PI_MCP_CONFIG_PATH,
        }},custodyProbe,process.platform === 'win32' ? 120_000 : 30_000);
        assert.equal(state.model.provider,'byok-sdk-packed-zai');
        assert.equal(state.model.id,profile.model);
        assert.equal(state.model.contextWindow,modelConfig.contextWindow);
        assert.equal(state.model.maxTokens,modelConfig.maxTokens);
        assert.equal(state.model.reasoning,true);
        assert.deepEqual(state.model.thinkingLevelMap,modelConfig.thinkingLevelMap);
        for (const [key,value] of Object.entries(modelConfig.compat)) assert.equal(state.model.compat[key],value);
        assert.equal(state.thinkingLevel,modelConfig.thinkingLevel);
        assert.equal(state.messageCount,0);
        const reservedCwd=(await readFile(reservedServerCwdMarker,'utf8')).trim();
        assert.equal(await realpath(reservedCwd),dir);
      } finally {
        await rm(path.dirname(configPath),{recursive:true,force:true});
        await rm(keysScratch.runtimeDir,{recursive:true,force:true});
      }
    } finally {await keysScratch.release();}

    // Preserve the original active MCP registry checks as explicitly separate
    // native-session evidence; no custom extension is injected into the SDK host.
    const observed=spawnSync(process.execPath,[toolsObserver],{cwd:dir,env:startupEnv,encoding:'utf8',timeout:30_000});
    assert.equal(observed.status,0,observed.stderr||String(observed.error));
    const activeTools=JSON.parse(await readFile(toolsMarker,'utf8'));
    assert.ok(activeTools.includes('mcp__fixture__echo'),`registered tools: ${activeTools.join(', ')}`);
    assert.ok(activeTools.includes('sdk_reserved_probe'),`reserved helper tool missing: ${activeTools.join(', ')}`);
    assert.ok(!activeTools.includes('mcp'),'the retired MCP proxy tool must not be registered');
    assert.ok(!activeTools.includes('mcpScript'),'the retired mcpScript tool must not be registered');
    assert.equal(requests,0);
    console.log(`[release-pack] keys -> installed SDK Pi${piManifest.version} host model/start, actual inherited-subprocess custody/session-cwd probe, and real MCP handshake/cwd passed; the process cwd is the session cwd; LLM requests=0`);
    console.log('[release-pack] separate installed native MCP session active-tool assertions passed; active registry inside the keys-launched child is NOT observed');
  }
} finally {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  await new Promise(resolve => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
  await rm(scratchRoot, { recursive: true, force: true });
}
