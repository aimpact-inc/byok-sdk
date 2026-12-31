import { testScratchRoot } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { getDocsPath, getExamplesPath, getReadmePath } from '@earendil-works/pi-coding-agent';
import { assemblePreparedPiToolSurface } from '../../../worker/src/adapters/pi/prepared-tools.js';
import { copyPiRuntimeAssets } from '@byok-sdk/worker';
import { createPiInputPreparationCompiler, resolvePinnedPiRuntimeIdentity } from '@byok-sdk/worker/internal';
import { resolveSdkReservedHelperBin } from '@byok-sdk/platform';
import {
  createPreparedToolSurfaceAssembler,
} from '../../../device/src/daemon/prepared-tool-surface.js';
import { McpToolsetRegistry } from '../../../device/src/daemon/toolset-registry.js';
import { McpStdioClient } from '@byok-sdk/runtime/internal';
import { bindMcpToolsetServerObservation } from '@byok-sdk/runtime/internal';
import { observeMcpServer } from '../../../device/src/mcp/observe-server.js';
import { INPUT_PREPARATION_ARTIFACT_FORMAT, INPUT_PREPARATION_VERSION } from '@byok-sdk/runtime/internal';
import { resolveBunBin } from '../../../platform/src/__tests__/support/test-bun-bin';
import { serializePiHostConfig } from '../../../worker/src/adapters/pi/runtime-host-binding.js';
import { sdkBundleImportMetaExemptions } from '../adapters/packaging';

const execFileAsync = promisify(execFile);
const BUN_BIN = resolveBunBin();
const CLIENT_DIST = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const WORKER_PI_DIST = fileURLToPath(new URL('../../../worker/dist/adapters/pi/pi-adapter.js', import.meta.url));
const PLATFORM_DIST = fileURLToPath(new URL('../../../platform/dist/index.js', import.meta.url));
const RUNTIME_DIST = fileURLToPath(new URL('../../../runtime/dist/index.js', import.meta.url));

/**
 * The bootstrap is a Acme-style single-file SDK consumer, not a copy of
 * resolution code. It configures the REAL adapter with `sdkHelperHost` and
 * captures its final spawn after the configuration was written. The same
 * artifact's other entry is the SDK's real reserved-helper dispatcher. No test
 * resolver, native shim, custom extension loader or argv0 dispatch exists.
 */
const BUNDLE_ENTRY_SOURCE = `
import fs from 'node:fs/promises';
import path from 'node:path';
import {readFileSync} from 'node:fs';
let sdk;
try {
  const [cliSdk, workerPi, platformSdk, runtimeSdk] = await Promise.all([
    import(${JSON.stringify(CLIENT_DIST)}),
    import(${JSON.stringify(WORKER_PI_DIST)}),
    import(${JSON.stringify(PLATFORM_DIST)}),
    import(${JSON.stringify(RUNTIME_DIST)}),
  ]);
  sdk = { ...cliSdk, ...workerPi, ...platformSdk, ...runtimeSdk };
} catch (error) {
  if(process.argv[2]==='capture'){
    const input=JSON.parse(await fs.readFile(process.argv[3],'utf8'));
    await fs.writeFile(input.report,JSON.stringify({stage:'sdk-module-load',error:String(error)}));
  }
  throw error;
}
if (process.argv[2] !== 'capture') {
  if (!await sdk.runSdkReservedHelperCommand(process.argv.slice(2))) throw new Error('not an SDK helper invocation');
} else {
  const input=JSON.parse(await fs.readFile(process.argv[3],'utf8'));
  let capture; let runtime; let stage='prepare';
  try {
    const adapter=new sdk.PiAdapter({sdkHelperHost:{mode:'self-executable',executable:process.execPath,entry:process.argv[1]},packageDir:input.piPackageDir,spawnFn:(command,args,options)=>{
      const configPath=args[args.indexOf('--config')+1];
      const configBytes=readFileSync(configPath,'utf8');
      capture={command,args,options,configPath,configBytes,config:JSON.parse(configBytes)};
      throw new Error('S2_CAPTURE_BEFORE_PROMPT');
    }});
    const prepared=await adapter.prepare({offer:{target:{lane:'runtime',runtimeId:'pi'},instruction:'Never sent'},
      descriptor:adapter.driverDescriptor,requiredToolsetIds:[],mcpServers:input.mcpServers,mcpToolsetTools:input.observation});
    if(prepared.kind!=='prepared') throw new Error(prepared.reason);
    const scratch=await sdk.createExecutionScratch({root:input.scratchRoot});
    stage='resolve';
    runtime=await prepared.operation.resolveRuntimeLaunch({kind:input.kind,cwd:input.cwd,env:input.env,
      scratch});
    stage='start';
    const manifest=sdk.sealRuntimeOperationManifest({...(input.kind==='prepared'?{agentMemory:'none'}:{}),taskId:'s2-'+input.kind,runtimeId:'pi',descriptor:adapter.driverDescriptor,
      requiredToolsetIds:[],requiredSkillIds:[],workspace:{workspaceDir:input.cwd},forwardedEnvironmentNames:Object.keys(runtime.env).sort()});
    await prepared.operation.start({scratch,kind:input.kind,...(input.kind==='prepared'?{preparation:input.preparation}:{instruction:'Never sent'}),
      manifest,runtimeLaunch:runtime,env:runtime.env,mcpEnv:input.mcpEnv,mcpServers:input.mcpServers,
      mcpToolsetTools:input.observation});
    throw new Error('unexpected prompt-capable start');
  } catch(error) {
    await fs.writeFile(input.report,JSON.stringify({stage,error:String(error),capture,
      launch:runtime===undefined?undefined:{command:runtime.command,entry:runtime.entry,fixedArgs:runtime.fixedArgs,cwd:runtime.cwd},env:runtime?.env}));
  } finally {await runtime?.release();}
}
`;

interface Capture {
  command: string; args: string[]; options: { cwd: string; env: Record<string, string> };
  configPath: string; configBytes: string; config: unknown;
}
interface Report {
  stage: string; error?: string; capture?: Capture;
  launch?: { command: string; entry: string; fixedArgs: string[]; cwd: string };
  env?: Record<string, string>;
}


/**
 * The official-Pi prepared host answers the FIRST stdin frame itself and
 * admits only `prompt_prepared` there (WP2: `bin/pi-prepared-host.ts`
 * `readFirstJsonlFrame` + `parsePreparedPromptCommand`); it enters the official
 * RPC loop only after a verified prepared prompt. So a `get_state` startup
 * probe is answered by the host's own typed refusal, which it can only write
 * after its whole static graph (official Pi included) loaded, the sealed
 * config verified, and the counted provider registered. That
 * refusal is the prepared entry's startup evidence; sending a real
 * `prompt_prepared` would reach the provider, which startup must never do.
 */
const PREPARED_FIRST_FRAME_REFUSAL = {
  code: 'prepared_input_invalid',
  error: 'the first frame of a prepared host must be prompt_prepared',
} as const;

async function rpcState(capture: Capture, entryKind: 'pi-rpc' | 'pi-prepared'): Promise<unknown> {
  await fs.mkdir(path.dirname(capture.configPath), { recursive: true });
  await fs.writeFile(capture.configPath, capture.configBytes);
  return await new Promise((resolve, reject) => {
    // Exact adapter capture, including argv, cwd and environment; never append
    // model flags or replace an entry to make a failed startup pass.
    const child = spawn(capture.command, capture.args, { ...capture.options, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = ''; let stdout = ''; let answer: unknown;
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.stderr.on('data', bytes => { stderr += String(bytes); });
    child.stdout.on('data', bytes => {
      stdout += String(bytes);
      for (const line of stdout.split('\n').slice(0, -1)) {
        try {
          const frame = JSON.parse(line);
          if (frame.type === 'response' && frame.id === 's2-state') {
            if (frame.success) answer = frame.data;
            else if (entryKind === 'pi-prepared' && frame.command === 'prompt_prepared'
              && frame.code === PREPARED_FIRST_FRAME_REFUSAL.code && frame.error === PREPARED_FIRST_FRAME_REFUSAL.error) {
              answer = { preparedFirstFrameRefusal: frame.code };
            } else stderr += JSON.stringify(frame);
            child.kill('SIGTERM');
          }
        } catch { /* Keep raw output for the startup diagnostic. */ }
      }
    });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      if (answer !== undefined) resolve(answer);
      else reject(new Error(`native startup exit=${code}: ${stderr}\n${stdout}`));
    });
    child.stdin.write(`${JSON.stringify({ type: 'get_state', id: 's2-state' })}\n`);
  });
}

/**
 * The S2 registry tripwire as one piece of machinery. Every registry attempt
 * the product child can make is routed here by its environment
 * (`npm_config_registry` / `BUN_CONFIG_DEFAULT_REGISTRY` both point at this
 * loopback listener) and recorded as the request URL. The containment case
 * above and the negative control below ride this same recording handler —
 * the control is what proves the zero-attempt assertions are reading a live
 * observation path. `record: false` models a recorder sink that is off: the
 * monitor still answers, but nothing is recorded.
 */
async function startRegistryTripwire(record = true) {
  const attempts: string[] = [];
  const server = createServer((request, response) => {
    if (record) attempts.push(request.url ?? '');
    response.writeHead(503).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, attempts };
}

/** Valid counted prepared input, made by the real assembler/compiler outside isolation. */
async function preparedFixture(root: string, cwd: string, env: Record<string, string>, providerUrl: string) {
  const script = path.join(root, 'mcp-fixture-server.mjs');
  await fs.copyFile(fileURLToPath(new URL('../../../device/src/__tests__/fixtures/mcp-fixture-server.mjs', import.meta.url)), script);
  const server = { command: process.execPath, args: [script, '{}'] };
  const registry = new McpToolsetRegistry({ 's2.echo.v1': { mcpServers: { fixture: server } } });
  const compiler = createPiInputPreparationCompiler(resolvePinnedPiRuntimeIdentity());
  const runtimeIdentity = `${compiler.runtime.packageName}@${compiler.runtime.packageVersion}+${compiler.runtime.closureDigest}.compiler-${compiler.runtime.compilerVersion}`;
  const assembled = await createPreparedToolSurfaceAssembler({ toolsetRegistry: registry, runtimeEnv: async () => env })
    .assemble({ agentMemory: 'none', requiredToolsets: ['s2.echo.v1'], runtimeIdentity });
  if (!assembled.ok) throw new Error(`fixture assembly failed: ${assembled.detail}`);
  const surface = assembled.surface;
  const observed = await observeMcpServer('fixture', server, { env, timeoutMs: 15_000 });
  const observation = { fixture: bindMcpToolsetServerObservation(observed, 's2.echo.v1') };
  const validation = await assemblePreparedPiToolSurface({ agentMemory: 'none', memory: null,
    observation, toolsetDefinitionRevisions: surface.toolsetDefinitionRevisions,
    servers: [{ serverName: 'fixture', toolsetId: 's2.echo.v1', command: server.command, args: server.args }],
    runtimeIdentity,
    expectedToolBindingDigest: surface.toolBindingDigest, expectedObservationDigest: surface.observationDigest,
    host: { call: async () => { throw new Error('fixture validation must not call a tool'); } } });
  if (!validation.ok) throw new Error(`invalid prepared fixture: ${validation.code}: ${validation.message}`);
  const model = { id: 'glm-4.6', name: 'Synthetic GLM 4.6 fixture', api: 'openai-completions' as const, provider: 'zai',
    baseUrl: providerUrl, reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192, maxTokens: 1024 };
  const binding = { inputIdentity: 's2-input', runtimeIdentity, policyIdentity: 's2-policy', profileRevision: 's2-profile' };
  // A startup-only fixture. No prompt_prepared frame is ever sent, but the
  // retained envelope is real, rather than bypassing the adapter's artifact guard.
  // The Host owns the whole system message on official Pi (`customPrompt`).
  const compiled = await compiler.compile({ snapshot: { prompt: { systemPrompt: 'Synthetic S2 containment fixture system message.' },
    messages: [{ role: 'user', content: 'Never sent', timestamp: 1 }], tools: surface.tools },
    model, options: { cacheRetention: 'none', maxTokens: 512 }, binding, toolExecutors: surface.toolExecutors });
  const artifactPath = path.join(root, 'prepared-artifact.json');
  await fs.writeFile(artifactPath, JSON.stringify({ format: INPUT_PREPARATION_ARTIFACT_FORMAT, version: INPUT_PREPARATION_VERSION,
    recordId: 's2-record', requestDigest: compiled.requestDigest, envelopeDigest: compiled.envelopeDigest,
    toolManifestDigest: compiled.toolManifestDigest, requestBody: compiled.requestBody, counterProjection: compiled.counterProjection,
    projection: compiled.projection, residual: [...compiled.residual], envelope: compiled.envelope }));
  return { model, runtime: compiler.runtime, mcpServers: { fixture: server }, observation,
    preparation: { agentMemory: 'none', memory: null, reference: { scopeId: 's2', agentRef: 's2', requestId: 's2', recordId: 's2-record' }, artifactPath,
      expected: { envelopeDigest: compiled.envelopeDigest, toolManifestDigest: compiled.toolManifestDigest, model, binding },
      toolBindingDigest: surface.toolBindingDigest, observationDigest: surface.observationDigest,
      toolsetDefinitionRevisions: surface.toolsetDefinitionRevisions }, cwd };
}

describe('Pi launch path — single-file product re-entry (sdkHelperHost)', () => {
  it.skipIf(BUN_BIN === undefined)(
    'resolves every Pi launch path inside the release, with no escape into the bun install cache and no auto-install',
    async () => {
      const bun = BUN_BIN!;
      const release = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-s2-release-')));
      const runDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-s2-run-')));
      const cacheDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-s2-cache-')));
      const tripwire = await startRegistryTripwire();
      const registry = tripwire.server; const registryAttempts = tripwire.attempts;
      let providerRequests = 0;
      const provider = createServer((_request, response) => { providerRequests++; response.writeHead(503).end(); });
      await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
      try {
        const registryUrl = `http://127.0.0.1:${(registry.address() as { port: number }).port}`;
        const providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;
        const home = path.join(runDir, 'empty-home'); await fs.mkdir(home);
        // Bootstrap alone uses --no-install and an explicit Bun cache. The
        // captured child environment instead isolates HOME, and we audit the
        // default cache too.
        const assetRoot = path.join(release, 'assets');
        // The product names its Pi asset root as packageDir; the SDK gives it to the Pi child (#1315).
        const env = { PATH: process.env.PATH ?? '', HOME: home, TMPDIR: runDir, npm_config_registry: registryUrl,
          PI_CODING_AGENT_DIR: path.join(runDir, 'agent') };
        const bootstrapEnv = { ...env, BUN_INSTALL_CACHE_DIR: cacheDir, BUN_CONFIG_DEFAULT_REGISTRY: registryUrl };
        const fixture = await preparedFixture(runDir, runDir, { PATH: env.PATH }, providerUrl);
        await fs.mkdir(env.PI_CODING_AGENT_DIR);
        await fs.writeFile(path.join(env.PI_CODING_AGENT_DIR, 'models.json'), JSON.stringify({ providers: { zai: {
          api: 'openai-completions', baseUrl: providerUrl, apiKey: 'synthetic-never-sent', models: [fixture.model] } } }));
        await fs.writeFile(path.join(env.PI_CODING_AGENT_DIR, 'settings.json'), JSON.stringify({ defaultProvider: 'zai', defaultModel: 'glm-4.6' }));
        await fs.writeFile(path.join(release, 'sdk-entry.ts'), BUNDLE_ENTRY_SOURCE);
        // The actual SDK root dispatcher remains the runtime entry (no test dispatch copy).
        const buildSource = `
          const result=await Bun.build({entrypoints:['./sdk-entry.ts'],target:'bun',format:'esm',
            outdir:'.',naming:'sdk-entry.js',sourcemap:'external'});
          if(!result.success) throw new AggregateError(result.logs,'S2 build failed');`;
        await execFileAsync(bun, ['--eval', buildSource], { cwd: release });
        const sourceMap = JSON.parse(await fs.readFile(path.join(release, 'sdk-entry.js.map'), 'utf8'));
        expect(sourceMap.sources.some((file: string) => file.endsWith('/pi-runtime-host.js'))).toBe(true);
        const bundle = path.join(release, 'sdk-entry.js');
        const interpreter = path.join(release, 'bun'); await fs.copyFile(bun, interpreter); await fs.chmod(interpreter, 0o555);
        await fs.chmod(bundle, 0o444);
        // The product build creates its Pi asset root with the SDK helper, from
        // the exact installed pin. No Node package implementation or
        // node_modules is copied; export template/vendor scripts are browser
        // export resources. Photon WASM is executable code, sealed here as a
        // component; its loader closure awaits native gate.
        for (const relative of await copyPiRuntimeAssets({ outDir: assetRoot, form: 'interpreter+bundle' })) {
          await fs.chmod(path.join(assetRoot, relative), 0o444);
        }
        const context = path.join(runDir, 'mcp helper context.json');
        await fs.writeFile(context, JSON.stringify({ storeDir: runDir, productId: 'fixture', contextToken: 'synthetic-token',
          mode: 'read', toolList: 'granted' }), { mode: 0o600 });
        const helperBin = resolveSdkReservedHelperBin('agent-memory-mcp', { mode: 'self-executable', executable: interpreter, entry: bundle });
        const helper = new McpStdioClient({ command: helperBin.command, args: [...helperBin.args, context] }, { cwd: runDir, env });
        try {
          await helper.connect();
          expect((await helper.listTools()).map(tool => tool.name)).toEqual(['memory_recall']);
        } finally {
          await helper.close();
        }
        const paths: Record<string, string> = {}; const tier1: string[] = []; const nativeBlockers: string[] = [];
        for (const kind of ['instruction', 'prepared'] as const) {
          const entryKind = kind === 'instruction' ? 'pi-rpc' : 'pi-prepared';
          const reportPath = path.join(runDir, `${kind}-report.json`);
          const inputPath = path.join(runDir, `${kind}-input.json`);
          await fs.writeFile(inputPath, JSON.stringify({ ...fixture, release, kind, env, piPackageDir: assetRoot, mcpEnv: { PATH: env.PATH },
            scratchRoot: testScratchRoot(), report: reportPath }));
          try { await execFileAsync(interpreter, ['--no-install', bundle, 'capture', inputPath], { cwd: runDir, env: bootstrapEnv, timeout: 20_000 }); }
          catch (error) {
            if (!existsSync(reportPath)) { nativeBlockers.push(`${entryKind} bootstrap failed before adapter evidence: ${String(error)}`); continue; }
          }
          const report = JSON.parse(await fs.readFile(reportPath, 'utf8')) as Report;
          if (report.stage === 'sdk-module-load') { nativeBlockers.push(`${entryKind} SDK/native graph load (Tier 1 unresolved): ${report.error}`); continue; }
          if (!report.capture || !report.launch || !report.env) { tier1.push(`${entryKind} ${report.stage}: ${report.error}`); continue; }
          // The adapter re-enters the product: its interpreter, its bundle,
          // then the SDK-reserved helper prefix for this entry.
          expect(report.capture.command).toBe(interpreter);
          expect(report.launch).toMatchObject({ command: interpreter, entry: bundle, fixedArgs: ['__byok_sdk_helper', entryKind] });
          expect(report.capture.args.slice(0, 3)).toEqual([bundle, '__byok_sdk_helper', entryKind]);
          expect(report.capture.options.cwd).toBe(report.launch.cwd);
          expect(report.capture.options.env.PI_PACKAGE_DIR).toBe(assetRoot);
          paths[`${entryKind}.command`] = report.launch.command;
          paths[`${entryKind}.entry`] = report.launch.entry;
          paths[`${entryKind}.PI_PACKAGE_DIR`] = report.capture.options.env.PI_PACKAGE_DIR!;
          try {
            const state = await rpcState(report.capture, entryKind);
            if (entryKind === 'pi-prepared') {
              expect(state).toEqual({ preparedFirstFrameRefusal: PREPARED_FIRST_FRAME_REFUSAL.code });
            } else {
              const rpc = state as { messageCount: number; model: { id: string } };
              expect(rpc.messageCount).toBe(0); expect(rpc.model.id).toBe(fixture.model.id);
            }
          } catch (error) {
            const detail = String(error);
            if (/installed pi closure could not be verified|Cannot find package|Could not resolve.*package/u.test(detail)) tier1.push(`${entryKind} startup resolution: ${detail}`);
            else nativeBlockers.push(`${entryKind}: ${detail}`);
          } finally { await fs.rm(path.dirname(report.capture.configPath), { recursive: true, force: true }); }
        }
        // These paths are real adapter outputs; fixture paths are never
        // substituted when resolution failed before a launch existed.
        const result = { paths };
        const escaped = Object.entries(result.paths)
          .filter(([, resolved]) =>
            !resolved.startsWith(release + path.sep) || resolved.includes(`${path.sep}install${path.sep}cache${path.sep}`))
          .map(([name, resolved]) => `${name} -> ${resolved}`);
        const childCache = path.join(home, '.bun', 'install', 'cache');
        console.info(JSON.stringify({ tier1, nativeBlockers, resolvedPaths: paths, escaped,
          bootstrapCache: await fs.readdir(cacheDir), childCache: existsSync(childCache) ? await fs.readdir(childCache) : [],
          registryAttempts, providerRequests }));
        expect(escaped, `Pi launch paths resolved outside the release ${release}`).toEqual([]);
        expect(await fs.readdir(cacheDir), 'the S2 launch path auto-installed into the bun cache').toEqual([]);
        // `@t@` is Bun's runtime transpiler cache, written when the host loads the pi-subagents asset sources; it holds no package.
        const installed = (existsSync(childCache) ? await fs.readdir(childCache) : []).filter(name => name !== '@t@');
        expect(installed, 'the actual host auto-installed into its isolated HOME cache').toEqual([]);
        // Bun 1.4.2 registry override was independently measured with two
        // loopback tripwires; this does not claim whole-network isolation.
        expect(registryAttempts, 'local registry tripwire observed an install attempt (not a whole-network isolation claim)').toEqual([]);
        expect(providerRequests, 'startup must never send a provider request').toBe(0);
        expect(tier1, 'Tier 1 real SDK bootstrap/launch resolution').toEqual([]);
        if (nativeBlockers.length === 0) expect(Object.keys(paths)).toHaveLength(6);
        expect(nativeBlockers, 'Tier 2 native startup blockers; not evidence that Tier 1 escaped or passed').toEqual([]);
      } finally {
        await Promise.all([new Promise<void>(resolve => registry.close(() => resolve())), new Promise<void>(resolve => provider.close(() => resolve()))]);
        await Promise.all([release, runDir, cacheDir].map(dir => fs.rm(dir, { recursive: true, force: true })));
      }
    }, 120_000,
  );

  // Active negative control for the registry tripwire above, and deliberately
  // NOT gated on BUN_BIN: on a runner without bun the case above skips, which
  // is exactly where the zero-attempt assertion would otherwise go unproven.
  // The control rides the real S2 observation chain instead of its own
  // listener: an isolated child process is spawned with the same registry env
  // wiring the product child gets (`npm_config_registry` /
  // `BUN_CONFIG_DEFAULT_REGISTRY` pointing at the loopback tripwire), it
  // deliberately commits one monitored violation — a real HTTP registry
  // attempt, the same violation class as the clipboard auto-install — and the
  // shared recording handler must capture it. The child interpreter is
  // process.execPath rather than the bun product bundle only because that
  // bundle is bun-gated; gating this control on bun would reopen the
  // vacuous-skip hole it exists to close. The chain under test — child env
  // wiring to loopback recording handler — is exactly what the zero-attempt
  // assertion depends on.
  it('registry tripwire is live: a spawned child violation is recorded through the real observation chain', async () => {
    const violation = '/negative-control/s2-registry-monitor';
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-s2-negative-control-')));
    // One deliberate registry attempt, read from the child's own environment —
    // never a parent-issued fetch.
    const childScript = path.join(dir, 'violation.mjs');
    await fs.writeFile(childScript, `const registry = process.env.npm_config_registry;
if (typeof registry !== 'string' || registry === '') { console.error('npm_config_registry is unset'); process.exit(2); }
const response = await fetch(registry + ${JSON.stringify(violation)});
await response.arrayBuffer();
`);
    const runChild = async (registryUrl: string) => {
      const child = spawn(process.execPath, [childScript], {
        cwd: dir,
        env: { PATH: process.env.PATH ?? '', npm_config_registry: registryUrl, BUN_CONFIG_DEFAULT_REGISTRY: registryUrl },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr?.on('data', bytes => { stderr += String(bytes); });
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on('error', reject);
        child.on('close', exitCode => resolve(exitCode));
      });
      clearTimeout(timer);
      return { code, stderr };
    };
    const live = await startRegistryTripwire();
    const sinkOff = await startRegistryTripwire(false);
    try {
      const liveUrl = `http://127.0.0.1:${(live.server.address() as { port: number }).port}`;
      const observed = await runChild(liveUrl);
      // The violation must really come from the child: it ran to completion
      // against the live monitor, and the shared handler recorded exactly one
      // entry — the request URL, the same recorded shape the zero-attempt
      // assertions above read.
      expect(observed.code, `the control child failed before its registry attempt: ${observed.stderr}`).toBe(0);
      expect(live.attempts, 'the real tripwire recorded the child violation').toEqual([violation]);
      // Raw stdout, not console.*: vitest captures console output from
      // passing tests, and this receipt must stay visible in a green run.
      process.stdout.write(`[wp5-s2 receipt] resolvedBunBin=${BUN_BIN ?? 'unset (suites skip)'} negativeControlRecorded=${JSON.stringify(live.attempts)}\n`);

      // Test-of-the-test: disable the recording path and the identical child
      // run must leave the control nothing to pass on. With the recorder sink
      // off the monitor still answers (child exit 0) but records nothing;
      // with the wiring pointed at an unreachable monitor the child fails its
      // attempt loudly and the live tripwire stays idle. Under either
      // disablement the `toEqual([violation])` assertion above would receive
      // [] and FAIL — the proof that this control rides the production
      // observation path rather than a listener of its own.
      const sinkOffUrl = `http://127.0.0.1:${(sinkOff.server.address() as { port: number }).port}`;
      const sinkOffRun = await runChild(sinkOffUrl);
      expect(sinkOffRun.code, `the control child failed before its registry attempt: ${sinkOffRun.stderr}`).toBe(0);
      expect(sinkOff.attempts, 'a served-but-unrecorded attempt leaves no observation').toEqual([]);
      const unreachable = await runChild('http://127.0.0.1:1');
      expect(unreachable.code, 'the child must fail loudly when the monitor is unreachable').not.toBe(0);
      expect(live.attempts, 'the live tripwire recorded nothing while the child was wired elsewhere').toEqual([violation]);
    } finally {
      await Promise.all([new Promise<void>(resolve => live.server.close(() => resolve())), new Promise<void>(resolve => sinkOff.server.close(() => resolve()))]);
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

/**
 * #701: a Host that bundles its whole CLI as one CommonJS file in a single
 * esbuild pass (no ESM pass first). The bundle must load the Pi host and run a
 * real RPC session through the SDK-reserved helper. The host offers the subagent
 * tool from the pi-subagents copy in the Pi asset root. CommonJS output has no `import.meta`; Pi reads
 * `import.meta.url` when it evaluates, so the Host defines it from `__filename`.
 *
 * #724: `import.meta.url` is the only property the Host defines. The bundle
 * (root, the adapters subpath and the selected host) must keep no other SDK
 * `import.meta` use: esbuild reports none, and every empty `import.meta` object
 * left in the output belongs to the reviewed third-party allowlist below.
 */
const CJS_ENTRY_SOURCE = `
import * as adapters from ${JSON.stringify(fileURLToPath(new URL('../../../worker/dist/index.js', import.meta.url)))};
import { runSdkReservedHelperCommand } from ${JSON.stringify(CLIENT_DIST)};
globalThis.__byokCjsAdapters = adapters;
runSdkReservedHelperCommand(process.argv.slice(2)).then(handled => {
  if (!handled) throw new Error('not an SDK helper invocation');
}).catch(error => { console.error(error); process.exitCode = 1; });
`;
/**
 * The reviewed third-party modules whose `import.meta` stays empty in a CommonJS bundle, with the reason each is
 * not reached (`sdkBundleImportMetaExemptions`, the packaging plugin's list).
 */
const CJS_EMPTY_IMPORT_META_ALLOWLIST = sdkBundleImportMetaExemptions.map(site => `/${site.package}/${site.file}`);

/** The source module of each empty `import.meta` object esbuild left in a bundle. */
function emptyImportMetaModules(bundle: string): string[] {
  const lines = bundle.split('\n');
  const modules = new Set<string>();
  lines.forEach((line, index) => {
    if (!/\bimport_meta\d* = \{\};/u.test(line)) return;
    let header = index;
    while (header >= 0 && !/^\/\/ \S+\.[cm]?[jt]s$/u.test(lines[header]!)) header--;
    modules.add(header < 0 ? '<unknown>' : lines[header]!.slice(3));
  });
  return [...modules].sort();
}

/**
 * #700: records which undici claims the two process-wide fetch dispatcher slots.
 * Pi depends on an exact npm undici. When that copy evaluates first, as it does
 * in a CommonJS bundle, it claims the slots and every global `fetch` then runs
 * through it. The host loads Node's built-in undici first so that Node's copy
 * keeps them, as it does in ESM. The preload runs before the bundle and notes the
 * frame that wrote each slot. A frame inside `node:internal/deps/undici` is Node's
 * copy. Any other frame is an npm copy. It reads no version string: Node's own
 * undici and Pi's pin can be the same version.
 */
const SLOT_OWNER_PRELOAD = `
const fs = require('node:fs');
const slots = new Map([[Symbol.for('undici.globalDispatcher.1'), 'slot 1'], [Symbol.for('undici.globalDispatcher.2'), 'slot 2']]);
const writes = [];
const define = Object.defineProperty;
Object.defineProperty = function (object, key, descriptor) {
  if (object === globalThis && slots.has(key)) writes.push({ slot: slots.get(key), writer: new Error().stack.split('\\n')[2].trim() });
  return define.call(this, object, key, descriptor);
};
process.on('exit', () => fs.writeFileSync(process.env.BYOK_TEST_SLOT_REPORT, JSON.stringify(writes)));
`;

async function expectNodeUndiciOwnsDispatcher(slotReport: string): Promise<void> {
  // Bun has no built-in undici, so the check applies to Node only.
  if (typeof process.versions.undici !== 'string') return;
  const writes = JSON.parse(await fs.readFile(slotReport, 'utf8')) as { slot: string; writer: string }[];
  expect([...new Set(writes.map(write => write.slot))].sort(), 'no undici claimed the dispatcher slots').toEqual(['slot 1', 'slot 2']);
  for (const write of writes) expect(write.writer, `${write.slot} was claimed by an npm undici`).toContain('node:internal/deps/undici');
}

describe('Pi host — single-pass CommonJS product bundle (#701)', () => {
  it('runs a Pi RPC session from the host', async () => {
    const { build } = await import('esbuild');
    const release = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-cjs-release-')));
    const toolNames: string[][] = [];
    const provider = createServer((request, response) => {
      let body = '';
      request.on('data', bytes => { body += String(bytes); });
      request.on('end', () => {
        const tools = (JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? [];
        toolNames.push(tools.map(tool => tool.function.name));
        response.writeHead(503).end();
      });
    });
    await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
    try {
      await fs.writeFile(path.join(release, 'entry.mjs'), CJS_ENTRY_SOURCE);
      const result = await build({
        entryPoints: [path.join(release, 'entry.mjs')], outfile: path.join(release, 'entry.cjs'),
        bundle: true, platform: 'node', format: 'cjs', metafile: true, logLevel: 'silent',
        define: { 'import.meta.url': '__product_import_meta_url' },
        banner: { js: "const __product_import_meta_url = require('node:url').pathToFileURL(__filename).href;" },
      });
      expect(result.errors).toEqual([]);
      expect(result.warnings.filter(warning => warning.id === 'empty-import-meta').map(warning => warning.location?.file)).toEqual([]);
      const emptyImportMeta = emptyImportMetaModules(await fs.readFile(path.join(release, 'entry.cjs'), 'utf8'));
      expect(emptyImportMeta.filter(module => !CJS_EMPTY_IMPORT_META_ALLOWLIST.some(allowed => module.endsWith(allowed)))).toEqual([]);
      for (const allowed of CJS_EMPTY_IMPORT_META_ALLOWLIST) expect(emptyImportMeta.filter(module => module.endsWith(allowed)), allowed).toHaveLength(1);
      const hosts = Object.keys(result.metafile.inputs).map(input => path.basename(input)).filter(name => name.startsWith('pi-runtime-host'));
      expect(hosts).toEqual(['pi-runtime-host.js']);
      await fs.rm(path.join(release, 'entry.mjs'));

      const assetRoot = path.join(release, 'assets');
      await copyPiRuntimeAssets({ outDir: assetRoot, form: 'interpreter+bundle' });
      const agentDir = path.join(release, 'agent');
      await fs.mkdir(agentDir);
      const model = { id: 'glm-4.6', name: 'Synthetic GLM 4.6 fixture', reasoning: false, input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
      const providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;
      await fs.writeFile(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { zai: {
        api: 'openai-completions', baseUrl: providerUrl, apiKey: 'synthetic-loopback-only', models: [model] } } }));
      await fs.writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({
        defaultProvider: 'zai', defaultModel: 'glm-4.6', retry: { enabled: false } }));

      const slotPreload = path.join(release, 'slot-owner.cjs');
      const slotReport = path.join(release, 'slot-owner.json');
      await fs.writeFile(slotPreload, SLOT_OWNER_PRELOAD);
      const cwd = path.join(release, 'workspace');
      await fs.mkdir(cwd);
      const launch = serializePiHostConfig({ format: 'byok.pi.rpc-launch', version: 14, disableNativeWriteTools: false, commandsRefused: false, credentialSource: 'pi-auth-store', cwd,
        agentUserContext: 'inherit', agentHome: null, skillPaths: [], agentExtensionPaths: [], toolAuthorization: null,
        fileScope: null, mcp: { mcpEnv: {}, mcpServers: {}, observation: {} } });
      const configPath = path.join(release, 'launch.json');
      await fs.writeFile(configPath, launch.bytes);
      const env = { PATH: process.env.PATH ?? '', HOME: release, TMPDIR: release,
        PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: assetRoot, BYOK_TEST_SLOT_REPORT: slotReport };
      const child = spawn(process.execPath, ['-r', slotPreload, path.join(release, 'entry.cjs'), '__byok_sdk_helper', 'pi-rpc',
        `--config-digest=${launch.digest}`, '--config', configPath, '--mode', 'rpc', '--provider', 'zai', '--model', 'glm-4.6'],
      { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', bytes => { stderr += String(bytes); });
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      child.stdin.write(`${JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Say hi' })}\n`);
      const deadline = Date.now() + 30_000;
      while (toolNames.length === 0 && Date.now() < deadline && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 50));
      child.stdin.end();
      await closed;
      expect(toolNames.length, stderr).toBeGreaterThan(0);
      for (const names of toolNames) {
        expect(names).toContain('read');
        expect(names).toContain('subagent');
      }

      // #700: the request above ran through Node's built-in undici, not through Pi's npm copy.
      await expectNodeUndiciOwnsDispatcher(slotReport);
    } finally {
      await new Promise<void>(resolve => provider.close(() => resolve()));
      await fs.rm(release, { recursive: true, force: true });
    }
  }, 60_000);
});

/**
 * #700: the other Pi helper kinds import the host at their own sites. Each runs the
 * ordinary-host bundle with no launch config: the host loads and evaluates Pi, then the
 * kind refuses before any provider request. The refusal text shows that Pi's module graph
 * ran, so a slot report that holds only Node's undici is not a skipped load.
 */
describe('Pi host — CommonJS product bundle loads Node undici for every Pi helper kind (#700)', () => {
  it.each([
    ['pi-rpc', [], /byok-pi-rpc: exactly one --config-digest=<sha256> is required/],
    ['pi-prepared', [], /byok-pi-prepared: exactly one --config-digest=<sha256> is required/],
    ['pi-durable', [], /byok-pi-durable: exactly one --config-digest=<sha256> is required/],
  ] as const)('%s', async (kind, tail, refusal) => {
    const { build } = await import('esbuild');
    const release = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'byok-cjs-kind-')));
    try {
      await fs.writeFile(path.join(release, 'entry.mjs'), CJS_ENTRY_SOURCE);
      const result = await build({
        entryPoints: [path.join(release, 'entry.mjs')], outfile: path.join(release, 'entry.cjs'),
        bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
        define: { 'import.meta.url': '__product_import_meta_url' },
        banner: { js: "const __product_import_meta_url = require('node:url').pathToFileURL(__filename).href;" },
      });
      expect(result.errors).toEqual([]);

      const agentDir = path.join(release, 'agent');
      await fs.mkdir(agentDir);
      const slotPreload = path.join(release, 'slot-owner.cjs');
      const slotReport = path.join(release, 'slot-owner.json');
      await fs.writeFile(slotPreload, SLOT_OWNER_PRELOAD);
      const env = { PATH: process.env.PATH ?? '', HOME: release, TMPDIR: release,
        PI_CODING_AGENT_DIR: agentDir, PI_PACKAGE_DIR: release, BYOK_TEST_SLOT_REPORT: slotReport };
      const refused = await execFileAsync(process.execPath,
        ['-r', slotPreload, path.join(release, 'entry.cjs'), '__byok_sdk_helper', kind, ...tail],
        { cwd: release, env, timeout: 30_000 }).then(() => undefined, (error: { stderr: string }) => error);
      expect(refused?.stderr, `${kind} must reach its refusal`).toMatch(refusal);
      await expectNodeUndiciOwnsDispatcher(slotReport);
    } finally {
      await fs.rm(release, { recursive: true, force: true });
    }
  }, 60_000);
});
