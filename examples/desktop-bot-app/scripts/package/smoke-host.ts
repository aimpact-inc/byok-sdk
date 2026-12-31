// The packaged-app smoke Host (#1811, after the #1803 D0 probe): built as a SEA
// with the app's own recipe and run from inside the packaged resources/host/, so
// Pi, the Agent memory helper and (on Windows) koffi all load from the shipped
// asset root. Two Pi dispatches against an OpenAI-compatible endpoint inside this
// process, no provider key and no OS credential store:
//
// 1. Keys launcher lane (byok-profile selection): the model calls memory_recall,
//    then replies. Under a BYOK keys profile Pi registers no subagent tool.
// 2. Pi auth store lane (device-default selection, PI_CODING_AGENT_DIR passed): the
//    model asks for a background subagent, which the SEA refuses with
//    pi_background_unavailable (#1499 R2); the task still completes.
//
// The last stdout line is `BYOK_DESKTOP_SMOKE <json>`; ok needs both tasks
// complete with the reply, the memory_recall result and the refusal.
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { type EmbeddedHost, listenLoopback, openEmbeddedHost } from '@byok-sdk/host/node';
import { resolveSdkHosting, runSdkReservedHelperCommand } from '@byok-sdk/cli';
import { bundledSdkHelperHost } from '@byok-sdk/platform';
import { parsePiProviderLauncherOptions, runPiProviderLauncher } from '@byok-sdk/cli';
import { SqliteProviderProfileStore, openDevice } from '@byok-sdk/device';
import { createRuntimes } from '@byok-sdk/worker';
import { InMemoryKeyStore } from '@byok-sdk/platform';
import { exactProviderProfileBinding, parseModelProviderProfile } from '@byok-sdk/runtime';
import { InMemoryDeviceCredentialBackend } from '@byok-sdk/platform/testing';

type Work = Parameters<EmbeddedHost['runs']['submit']>[1];
type AttemptId = Parameters<EmbeddedHost['runs']['terminal']>[1];

const MARKER = 'BYOK_DESKTOP_SMOKE';
const PRODUCT_ID = 'byok-desktop-smoke';
const LAUNCHER_COMMAND = 'pi-provider-launcher';
const MODEL = 'smoke-model';
const MODEL_REPLY = 'desktop package smoke reply';
const AGENT = { agentId: 'smoke-agent', profileRevision: '1' } as const;
const EGRESS_POLICY = {
  policyRevision: 'default-v1',
  activity: { delivery: 'latest-value', maxCoalesceMs: 250, maxEventBytes: 256 * 1024 },
  reliable: { maxPendingEventsPerAgent: 256, maxPendingBytesPerAgent: 4 * 1024 * 1024, maxPendingBytesPerTenant: 16 * 1024 * 1024 },
  transfers: { workspace: 'disabled', transcript: 'disabled', artifact: 'disabled' },
} as const;

interface ChatRequest {
  readonly tools?: readonly { readonly function?: { readonly name?: string } }[];
  readonly messages?: readonly { readonly role?: string; readonly content?: unknown }[];
}

const text = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => (part as { text?: string }).text ?? '').join('') : JSON.stringify(content);

/**
 * A request that carries a tool result gets the reply. Otherwise the first tool
 * the D0 probe exercised wins: subagent (async, refused in a SEA), then memory_recall.
 */
function fakeModel(log: { requests: string[]; offeredTools: string[][]; toolResults: string[] }): Server {
  return createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      log.requests.push(`${request.method} ${request.url}`);
      let chat: ChatRequest;
      try {
        chat = JSON.parse(body) as ChatRequest;
      } catch {
        response.writeHead(400).end('invalid model request');
        return;
      }
      const tools = (chat.tools ?? []).map(tool => tool.function?.name ?? '');
      log.offeredTools.push(tools);
      const results = (chat.messages ?? []).filter(message => message.role === 'tool').map(message => text(message.content));
      const call = results.length ? undefined
        : tools.includes('subagent') ? { name: 'subagent', arguments: { agent: 'worker', task: 'reply once', async: true, context: 'fresh' } }
          : tools.includes('memory_recall') ? { name: 'memory_recall', arguments: { path: 'MEMORY.md' } } : undefined;
      log.toolResults.push(...results);
      const base = { id: 'smoke', object: 'chat.completion.chunk', created: 0, model: MODEL };
      const chunks = call
        ? [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_${log.requests.length}`, type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }]
        : [{ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: MODEL_REPLY }, finish_reason: null }] },
          { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n');
    });
  });
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, what: string, ms = 120_000): Promise<T> {
  for (const deadline = Date.now() + ms; ;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function smoke(): Promise<void> {
  const helperHost = bundledSdkHelperHost();
  const hosting = resolveSdkHosting({ assetRoot: path.dirname(helperHost.entry ?? helperHost.executable), helperHost });
  const root = await realpath(await mkdtemp(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'byok-desk-')));
  const log = { requests: [] as string[], offeredTools: [] as string[][], toolResults: [] as string[] };
  const model = fakeModel(log);
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`;
  // The Pi auth store lane: Pi's own models.json and settings name the endpoint.
  const agentDir = path.join(root, 'pi-agent');
  await mkdir(agentDir);
  await writeFile(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { smoke: { api: 'openai-completions', baseUrl, apiKey: 'synthetic-loopback-only',
    models: [{ id: MODEL, name: 'Smoke model', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }] } } }));
  await writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'smoke', defaultModel: MODEL, retry: { enabled: false } }));
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const byok = await openEmbeddedHost({ productId: PRODUCT_ID, path: path.join(root, 'host.sqlite'), keepMs: 604_800_000n });
  let port: number | null = null;
  const listener = await listenLoopback({ portStore: { read: async () => port, claim: async candidate => (port ??= candidate) },
    createHandler: () => byok.fetch });
  const profileDbPath = path.join(root, 'providers.sqlite');
  const profiles = new SqliteProviderProfileStore({ path: profileDbPath });
  const now = new Date().toISOString();
  await profiles.save(parseModelProviderProfile({
    adapter: 'openai_compatible', auth_mode: 'none', base_url: baseUrl, capabilities: [],
    created_at: now, updated_at: now, display_name: 'Desktop smoke', enabled: true, kind: 'model', model: MODEL,
    profile_ref: 'smoke', provider_kind: 'custom',
    pi_model: { contextWindow: 8192, maxTokens: 1024, reasoning: false, thinkingLevel: 'off',
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsUsageInStreaming: true, maxTokensField: 'max_tokens' } },
  }));
  const profile = await profiles.get('smoke');
  await profiles.close();
  if (profile === undefined) throw new Error('smoke provider profile could not be read back');
  const binding = exactProviderProfileBinding(profile);
  const providerProfile = { ...binding, requiredCapabilities: [...binding.requiredCapabilities] };
  const storeDir = path.join(root, 'store');
  const runtimes = createRuntimes({
    ...hosting.adapters,
    runtimes: { pi: { ...hosting.adapters.runtimes.pi, runtimeEnvironment: { pass: ['PI_CODING_AGENT_DIR'] } } },
    piByokLauncher: { command: helperHost.executable, args: [...(helperHost.entry === undefined ? [] : [helperHost.entry]), LAUNCHER_COMMAND],
      profileDbPath, sessionDir: path.join(root, 'sessions') },
  });
  const daemon = await openDevice({
    rootPath: storeDir,
    settings: { productId: PRODUCT_ID, deviceName: 'desktop-smoke', serverUrl: listener.serverUrl },
    runtimes: runtimes.map(runtime => ({ runtime })),
    providerSecrets: new InMemoryKeyStore(),
    engine: {
      localAgentRelease: { version: '0.0.0-desktop-smoke' }, productName: 'BYOK Desktop Smoke', productId: PRODUCT_ID, deviceName: 'desktop-smoke', serverUrl: listener.serverUrl,
      storeDir, storage: { scratchRoot: path.join(root, 'scratch') },
      agentHome: { hostStorageRoot: path.join(root, 'home') }, agentEgress: { policy: EGRESS_POLICY },
      runtimeAllowlist: ['pi'], ...hosting.daemon,
      // Leg 2 exercises the bundled pi-subagents SEA refusal, which loads only with runWithoutAsking.
      runWithoutAsking: true,
    },
    engineOverrides: { deviceCredentials: new InMemoryDeviceCredentialBackend() },
  });
  try {
    const { installation: deviceId } = await daemon.pairEmbedded({
      pairing: { createPairingCode: () => byok.createPairingCode() },
      machines: { list: () => byok.app.listMachines(byok.tenant) },
    });
    await daemon.start();
    await daemon.whenOpen({ signal: AbortSignal.timeout(120_000) });
    const run = async (target: Work['offer']['target']) => {
      const id = randomUUID() as Work['run'];
      await byok.runs.submit(byok.tenant, {
        run: id, installation: deviceId as Work['installation'], home: { access: 'writer' }, wait: 60_000n, retry: { delays: [], failures: false },
        offer: { instruction: 'reply once', session: { mode: 'fresh' }, agentRef: AGENT, egressPolicy: EGRESS_POLICY,
          terminalProjection: { mode: 'none' }, target },
      }, BigInt(Date.now()));
      const { envelope } = await until(async () => (await byok.runs.terminal(byok.tenant, `${id}.1` as AttemptId)) ?? undefined, 'the end of the run');
      const reply = 'finalMessage' in envelope.payload ? envelope.payload.finalMessage : undefined;
      return envelope.type === 'task.complete' ? { end: envelope.type, reply } : { end: envelope.type, result: envelope.payload };
    };
    const keys = await run({ lane: 'harness', harnessId: 'pi', selection: { mode: 'byok-profile', providerProfile } });
    const piAuth = await run({ lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } });
    const memory = log.toolResults.some(result => result.includes('"revision"'));
    const refused = log.toolResults.some(result => result.includes('pi_background_unavailable'));
    const ok = [keys, piAuth].every(task => task.end === 'task.complete' && task.reply === MODEL_REPLY) && memory && refused;
    console.log(`${MARKER} ${JSON.stringify({ ok, keys, piAuth, memory, refused, agentMemoryMcp: daemon.status().agentMemoryMcp,
      helperHost: helperHost.entry === undefined ? 'executable' : 'node-entry', execPath: process.execPath,
      modelRequests: log.requests.length, offeredTools: log.offeredTools, toolResults: log.toolResults })}`);
    if (!ok) process.exitCode = 1;
  } finally {
    await daemon.close();
    await listener.close();
    await byok.close();
    model.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  if (await runSdkReservedHelperCommand()) return;
  const args = process.argv.slice(2);
  if (args[0] === LAUNCHER_COMMAND) {
    process.exitCode = await runPiProviderLauncher(parsePiProviderLauncherOptions(args.slice(1)), { createSecretStore: () => new InMemoryKeyStore() });
    return;
  }
  if (args.length === 0) return smoke();
  throw new Error(`unknown command ${JSON.stringify(args[0])}`);
}

main().catch((error: unknown) => {
  console.log(`${MARKER} ${JSON.stringify({ ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) })}`);
  // A failed smoke may leave listeners open; the report is already written.
  process.exit(1);
});
