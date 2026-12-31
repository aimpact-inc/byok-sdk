// #1104: the embedded Host (server + daemon + Pi adapter in one process) that the
// packaging consistency lane bundles as single-file ESM, single-file CJS and a
// Node SEA, relocates next to only the manifest's files, and runs.
//
// One executable, its role decided before anything else runs:
//   __byok_sdk_helper <kind>  the SDK-reserved helpers (Pi host lanes, MCP helpers); the SDK's
//                             relays and model reader arrive the same way, named in the environment
//   pi-provider-launcher ...  the keys custody launcher, re-entered as the Host's own command
//   acp, --version ...        the fake OpenCode and Antigravity CLI (fake-acp-cli.ts)
//   host                      pairEmbedded, start, whenOpen, dispatch one Pi task to an offline model, report;
//                             a SEA also reads the Antigravity models and dispatches one OpenCode task
//
// The SDK assets ship beside the bundle or executable, as copySdkPackagingAssets
// writes them. The model is an OpenAI-compatible endpoint inside this process.
// The provider profile has auth_mode 'none', so no OS credential store is read.
import { createServer, type Server } from 'node:http';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { type EmbeddedHost, listenLoopback, openEmbeddedHost } from '@byok-sdk/host/node';
import { resolveSdkHosting, runSdkReservedHelperCommand } from '@byok-sdk/cli';
import { bundledSdkHelperHost } from '@byok-sdk/platform';
import { AgyAdapter } from '@byok-sdk/worker/agy';
import { createRuntimes } from '@byok-sdk/worker';
import { parsePiProviderLauncherOptions, runPiProviderLauncher } from '@byok-sdk/cli';
import { SqliteProviderProfileStore, openDevice } from '@byok-sdk/device';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { exactProviderProfileBinding, parseModelProviderProfile } from '@byok-sdk/runtime';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';
import { FAKE_CLI_MODEL, FAKE_CLI_REPLY, runFakeAcpCli } from './fake-acp-cli.js';

type Work = Parameters<EmbeddedHost['runs']['submit']>[1];
type AttemptId = Parameters<EmbeddedHost['runs']['terminal']>[1];

const MARKER = 'BYOK_EMBEDDED_HOST';
const PRODUCT_ID = 'byok-packaging-embedded';
const LAUNCHER_COMMAND = 'pi-provider-launcher';
const MODEL_REPLY = 'embedded host packaging reply';
const AGENT = { agentId: 'packaging-agent', profileRevision: '1' } as const;
const EGRESS_POLICY = {
  policyRevision: 'default-v1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 256 * 1024 },
  reliable: { maxPendingEventsPerAgent: 256, maxPendingBytesPerAgent: 4 * 1024 * 1024, maxPendingBytesPerTenant: 16 * 1024 * 1024 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
} as const;

/** One streamed chat completion: the reply text, then stop. */
function fakeModel(requests: string[]): Server {
  return createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push(`${request.method} ${request.url}`);
      const base = { id: 'packaging', object: 'chat.completion.chunk', created: 0, model: 'packaging-model' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: MODEL_REPLY }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
      ].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
    });
  });
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, what: string, ms = 60_000): Promise<T> {
  for (const deadline = Date.now() + ms; ;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** The product's asset root: the directory of the bundle, or of the SEA executable. */
function assetRoot(): string {
  const helperHost = bundledSdkHelperHost();
  return path.dirname(helperHost.entry ?? helperHost.executable);
}

async function host(): Promise<void> {
  const helperHost = bundledSdkHelperHost();
  // A bundle that Node runs takes the relays and the reader from an installed client, which this directory has not.
  const compiled = helperHost.entry === undefined;
  const openCode = compiled && process.platform !== 'linux';
  const hosting = resolveSdkHosting({ assetRoot: assetRoot(), helperHost });
  const root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-emb-')));
  const requests: string[] = [];
  const model = fakeModel(requests);
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  const modelPort = (model.address() as { port: number }).port;
  const byok = await openEmbeddedHost({ productId: PRODUCT_ID, path: path.join(root, 'server.sqlite'), keepMs: 604_800_000n });
  // One run, one identity: the port store lives in memory.
  let port: number | null = null;
  const listener = await listenLoopback({ portStore: { read: async () => port, claim: async candidate => (port ??= candidate) },
    createHandler: () => byok.fetch });
  const serverUrl = listener.serverUrl;
  const profileDbPath = path.join(root, 'providers.sqlite');
  const profiles = new SqliteProviderProfileStore({ path: profileDbPath });
  const now = new Date().toISOString();
  await profiles.save(parseModelProviderProfile({
    adapter: 'openai_compatible', auth_mode: 'none', base_url: `http://127.0.0.1:${modelPort}/v1`, capabilities: [],
    created_at: now, updated_at: now, display_name: 'Packaging fixture', enabled: true, kind: 'model', model: 'packaging-model',
    profile_ref: 'packaging', provider_kind: 'custom',
    pi_model: { contextWindow: 8192, maxTokens: 1024, reasoning: false, thinkingLevel: 'off',
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsUsageInStreaming: true, maxTokensField: 'max_tokens' } },
  }));
  const profile = await profiles.get('packaging');
  await profiles.close();
  if (profile === undefined) throw new Error('packaging provider profile could not be read back');
  const binding = exactProviderProfileBinding(profile);
  const providerProfile = { ...binding, requiredCapabilities: [...binding.requiredCapabilities] };
  const storeDir = path.join(root, 'store');
  const runtimes = createRuntimes({
    runtimeAllowlist: openCode ? ['pi', 'opencode'] : ['pi'],
    ...hosting.adapters,
    runtimes: { ...hosting.adapters.runtimes, ...(openCode ? { opencode: { executable: process.execPath, models: [FAKE_CLI_MODEL] } } : {}) },
    piByokLauncher: { command: helperHost.executable, args: [...(helperHost.entry === undefined ? [] : [helperHost.entry]), LAUNCHER_COMMAND],
      profileDbPath, sessionDir: path.join(root, 'sessions') },
  });
  const device = await openDevice({
    rootPath: storeDir,
    settings: { productId: PRODUCT_ID, deviceName: 'packaging-host', serverUrl },
    runtimes: runtimes.map(runtime => ({ runtime })),
    providerSecrets: new InMemoryKeyStore(),
    engine: {
      localAgentRelease: { version: '0.0.0-packaging' }, productName: 'BYOK Packaging', productId: PRODUCT_ID, deviceName: 'packaging-host', serverUrl,
      storeDir, storage: { scratchRoot: path.join(root, 'scratch') },
      agentHome: { hostStorageRoot: path.join(root, 'home') }, agentEgress: { policy: EGRESS_POLICY },
      runtimeAllowlist: openCode ? ['pi', 'opencode'] : ['pi'], ...hosting.daemon,
      // OpenCode runs only with this consent.
      runWithoutAsking: openCode,
    },
    engineOverrides: { deviceCredentials: new InMemoryDeviceCredentialBackend() },
  });
  try {
    const { installation: deviceId } = await device.pairEmbedded({
      pairing: { createPairingCode: () => byok.createPairingCode() },
      machines: { list: () => byok.app.listMachines(byok.tenant) },
    });
    await device.start();
    await device.whenOpen({ signal: AbortSignal.timeout(60_000) });
    const run = async (target: Work['offer']['target'], expected: string) => {
      const id = randomUUID() as Work['run'];
      await byok.runs.submit(byok.tenant, {
        run: id, installation: deviceId as Work['installation'], home: { access: 'writer' }, wait: 60_000n, retry: { delays: [], failures: false },
        offer: { instruction: 'reply once', session: { mode: 'fresh' }, agentRef: AGENT, egressPolicy: EGRESS_POLICY,
          terminalProjection: { mode: 'none' }, target },
      }, BigInt(Date.now()));
      const { envelope } = await until(async () => (await byok.runs.terminal(byok.tenant, `${id}.1` as AttemptId)) ?? undefined, 'end of the run');
      const reply = 'finalMessage' in envelope.payload ? envelope.payload.finalMessage : undefined;
      return { ok: envelope.type === 'task.complete' && reply === expected, end: envelope.type, result: envelope.payload };
    };
    const pi = await run({ lane: 'harness', harnessId: 'pi', selection: { mode: 'byok-profile', providerProfile } }, MODEL_REPLY);
    const agyModels = compiled ? await new AgyAdapter({ resolveBin: () => ({ command: process.execPath, source: 'env' }),
      nativeAssetRoot: hosting.adapters.nativeAssetRoot }).listModels() : undefined;
    const openCodeTask = openCode ? await run({ lane: 'harness', harnessId: 'opencode', selection: { mode: 'device-default' } }, FAKE_CLI_REPLY) : undefined;
    const ok = pi.ok && (openCodeTask?.ok ?? true);
    console.log(`${MARKER} ${JSON.stringify({ ok, pi, agyModels, openCode: openCodeTask,
      modelRequests: requests, helperHost: compiled ? 'executable' : 'node-entry',
      agentMemoryMcp: device.status().agentMemoryMcp,
      lifecycle: device.connection.lifecycle() })}`);
    if (!ok) process.exitCode = 1;
  } finally {
    await device.close();
    await listener.close();
    await byok.close();
    model.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  if (await runSdkReservedHelperCommand()) return;
  // A SEA repeats its executable as argv[1], so product arguments start at 2 in every format.
  const args = process.argv.slice(2);
  if (args[0] === LAUNCHER_COMMAND) {
    process.exitCode = await runPiProviderLauncher(parsePiProviderLauncherOptions(args.slice(1)), { createSecretStore: () => new InMemoryKeyStore() });
    return;
  }
  if (args[0] === 'host') return host();
  if (await runFakeAcpCli(args)) return;
  throw new Error(`unknown command ${JSON.stringify(args[0])}`);
}

main().catch((error: unknown) => {
  console.log(`${MARKER} ${JSON.stringify({ ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) })}`);
  // A failed smoke may leave listeners open; the report is already written.
  process.exit(1);
});
