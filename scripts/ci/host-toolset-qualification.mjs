import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { createEnvelope } from '../../packages/wire/dist/index.js';
import { readClientPiRuntimePin } from '../../packages/worker/src/adapters/pi/client-manifest';
import { MINIMUM_CODEX_VERSION } from '../../packages/worker/src/adapters/codex/codex-version';
import { openCliDevice } from '../../packages/cli/src/lifecycle/create-daemon';
import { testScratchRoot } from '../../packages/platform/src/__tests__/fixtures/execution-scratch';
import { FRESH_DAEMON_EGRESS, FRESH_OFFER } from '../../packages/device/src/__tests__/fixtures/fresh-offer';
import { freshTestAgentRef } from '../../packages/device/src/__tests__/fixtures/test-agent';
import { TestServer } from '../../packages/device/src/__tests__/fixtures/test-server';
import { baseEnv, createSandbox, fileEgress, withProcessEnv } from '../../packages/worker/src/__tests__/runtime-contract/contract';
import { CONTRACT_REPLY_CHUNKS, mcpTool, startLoopbackProvider } from '../../packages/worker/src/__tests__/runtime-contract/loopback';

if (process.env.GITHUB_ACTIONS !== 'true' || process.env.BYOK_HOST_TOOLSET_QUALIFICATION !== '1' ||
    process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('Run this contract in the Host toolset qualification workflow on macOS arm64');
}

const browser = installedPath('BYOK_HOST_TOOLSET_BROWSER');
const desktop = installedPath('BYOK_HOST_TOOLSET_DESKTOP');
const chrome = installedPath('BYOK_HOST_TOOLSET_CHROME');
const codex = installedPath('BYOK_CONTRACT_CODEX_BIN');
const providerKeyName = 'HOST_TOOLSET_CODEX_PROVIDER_KEY';
const placeholder = 'sk-runtime-contract-placeholder';
const open = 'agent_browser_open';
const profiles = 'agent_browser_tools_profiles';
const reply = { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS };
const terminalTypes = new Set(['task.complete', 'task.fail', 'task.decline', 'task.cancelled']);
const runFile = promisify(execFile);

function installedPath(name) {
  const value = process.env[name];
  if (!value || !isAbsolute(value)) throw new Error(`${name} must name an absolute executable path`);
  return value;
}

function browserMcp(socketDir, args = []) {
  // Codex owns the stdio child's environment. Set the short socket root in
  // the launch command so the native CLI receives it on both adapters.
  return {
    command: '/usr/bin/env',
    args: [`AGENT_BROWSER_SOCKET_DIR=${socketDir}`, 'AGENT_BROWSER_NO_VERSION_CHECK=1', browser, 'mcp', ...args],
  };
}

async function writeProviderConfig(runtime, box, baseUrl) {
  if (runtime === 'pi') {
    const dir = join(box.home, '.pi', 'agent');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'models.json'), JSON.stringify({ providers: { 'contract-loopback': {
      baseUrl, api: 'openai-completions', apiKey: placeholder,
      models: [{ id: 'contract-model', name: 'contract-model', contextWindow: 32_768, maxTokens: 256, input: ['text'], reasoning: false }],
    } } }));
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ defaultProvider: 'contract-loopback', defaultModel: 'contract-model' }));
    return { PI_CODING_AGENT_DIR: dir };
  }
  const dir = join(box.home, '.codex');
  await mkdir(dir);
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: placeholder, tokens: null, last_refresh: null }), { mode: 0o600 });
  await writeFile(join(dir, 'config.toml'), [
    'cli_auth_credentials_store = "file"', 'model = "contract-model"', 'model_provider = "contract"',
    '[features]', 'plugins = false', 'memories = false',
    '[model_providers.contract]', 'name = "contract"', `base_url = "${baseUrl}"`, 'wire_api = "responses"',
    `env_key = "${providerKeyName}"`, 'supports_websockets = false', '',
  ].join('\n'), { mode: 0o600 });
  return { CODEX_HOME: dir, [providerKeyName]: placeholder };
}

async function withDaemon(runtime, box, provider, mcpToolsets, run) {
  const server = await TestServer.start();
  const recorder = await fileEgress();
  const previousAttempts = recorder.attempts.length;
  try {
    const providerEnv = await writeProviderConfig(runtime, box, provider.baseUrl);
    // The SDK resolves this executable in the parent. Its child policy rejects BYOK_* names.
    const env = { ...baseEnv(box.home), ...recorder.env, ...providerEnv, ...(runtime === 'codex' ? { BYOK_CODEX_BIN: codex } : {}) };
    await withProcessEnv(env, async () => {
      const daemon = await openCliDevice({
        productName: 'Host toolset qualification', productId: 'host-toolset-qualification',
        deviceName: 'host-toolset-qualification', localAgentRelease: { version: '0.0.0-test' },
        serverUrl: server.url, storeDir: join(box.root, 'store'),
        storage: { scratchRoot: testScratchRoot() },
        agentHome: { hostStorageRoot: join(box.root, 'host') }, agentMemoryMcp: 'off',
        runtimeAllowlist: [runtime], codexSandbox: 'inherit',
        toolAuthorization: { default: 'all' }, agentEgress: FRESH_DAEMON_EGRESS,
        runtimeEnvironment: { base: 'allowlist', allow: [...Object.keys(providerEnv), ...Object.keys(recorder.env)] },
        mcpToolsets,
      });
      try {
        await daemon.pair('pairing-code');
        await daemon.start();
        await server.waitFor(event => event.type === 'conn.hello');
        const observed = daemon.status().runtimes.find(item => item.id === runtime);
        const expected = runtime === 'pi' ? readClientPiRuntimePin() : MINIMUM_CODEX_VERSION;
        expect(observed?.present, JSON.stringify(observed)).toBe(true);
        expect(observed.version?.trim().replace(/^codex-cli /, '')).toBe(expected);
        console.log(`${runtime} ${expected} on ${process.platform}/${process.arch}`);
        await run(server);
      } finally {
        await daemon.close();
      }
    });
    expect(recorder.attempts.slice(previousAttempts), 'runtime attempted outbound traffic through the recorder').toEqual([]);
  } finally {
    await server.close();
  }
}

async function offer(server, runtime, taskId, requiredToolsets) {
  server.send(createEnvelope('task.offer', {
    ...FRESH_OFFER, agentRef: freshTestAgentRef(), instruction: 'Run the synthetic Host toolset fixture.',
    target: { lane: 'harness', harnessId: runtime, selection: { mode: 'device-default' } }, requiredToolsets,
  }, { taskId, seq: server.nextSeq() }));
  const terminal = await server.waitFor(event => event.task_id === taskId && terminalTypes.has(event.type));
  expect(terminal.type, JSON.stringify(terminal.payload)).toBe('task.complete');
}

test('Pi exposes selected browser and desktop catalogs and excludes unselected catalogs', async () => {
  const box = await createSandbox('toolsets-pi');
  const provider = await startLoopbackProvider('openai-chat', () => reply);
  try {
    const browserServer = { ...browserMcp(testScratchRoot()), approveTools: [profiles] };
    const desktopServer = { command: desktop, args: ['mcp'] };
    await withDaemon('pi', box, provider, {
      browser: { mcpServers: { browser: browserServer } },
      desktop: { mcpServers: { desktop: desktopServer } },
      excluded: { mcpServers: { outsidebrowser: browserServer, outsidedesktop: desktopServer } },
    }, server => offer(server, 'pi', 'selected-catalogs', ['browser', 'desktop']));

    const requests = provider.requests.filter(request => request.model);
    expect(requests.length).toBeGreaterThan(0);
    const { tools } = requests[0];
    expect(mcpTool('browser', profiles)(tools)).toBeDefined();
    expect(mcpTool('browser', open)(tools)).toBeDefined();
    expect(mcpTool('desktop', 'desktop_snapshot')(tools)).toBeDefined();
    expect(mcpTool('desktop', 'desktop_screenshot')(tools)).toBeDefined();
    for (const request of requests) {
      expect(request.tools.some(tool => /outsidebrowser|outsidedesktop/.test(tool.namespace ?? tool.name))).toBe(false);
      expect(request.toolResults).toBe(0);
    }
    console.log('Pi: selected browser and desktop tools reached the model; excluded catalogs were absent. Pi exposed browser_open despite approveTools granting profiles only. Desktop received discovery only.');
  } finally {
    await provider.close();
  }
}, 120_000);

async function startNavigationFixture() {
  const hits = [];
  const server = createServer((request, response) => {
    hits.push(request.url);
    response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' })
      .end('<!doctype html><title>Host toolset qualification</title>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

test('Codex dispatches approved browser navigation and refuses the same ungranted tool', async ({ onTestFinished }) => {
  const box = await createSandbox('toolsets-codex');
  const socketDir = testScratchRoot();
  const config = join(box.root, 'browser.json');
  await writeFile(config, JSON.stringify({
    executablePath: chrome, session: 'qualify',
    headed: false, allowedDomains: ['127.0.0.1'], idleTimeout: '45s',
  }));
  const fixture = await startNavigationFixture();
  onTestFinished(() => fixture.close());
  const allowedPath = '/approved-navigation';
  const deniedPath = '/ungranted-navigation';
  let arm = 'approved';
  let attempted = false;
  let navigationRequested = false;
  let deniedOutput;
  const provider = await startLoopbackProvider('openai-responses', request => {
    const grant = mcpTool(arm, arm === 'approved' ? open : profiles)(request.tools);
    if (arm === 'ungranted') {
      expect(mcpTool(arm, open)(request.tools)).toBeUndefined();
      if (request.toolResults > 0) {
        deniedOutput = JSON.parse(request.text).input.find(item => item.type === 'function_call_output')?.output;
      }
    }
    if (grant === undefined || attempted) return reply;
    expect(grant.namespace).toBe(`mcp__${arm}`);
    attempted = true;
    if (arm === 'approved') navigationRequested = true;
    return {
      kind: 'tool', tool: { namespace: grant.namespace, name: open },
      args: { url: `${fixture.url}${arm === 'approved' ? allowedPath : deniedPath}`, webmcp: false },
    };
  });
  onTestFinished(() => provider.close());
  onTestFinished(async () => {
    if (!navigationRequested) return;
    // The browser daemon can outlive MCP. Report cleanup separately from the probe.
    const { env } = await fileEgress();
    await runFile(browser, ['--config', config, 'close'], {
      env: { ...baseEnv(box.home), ...env, AGENT_BROWSER_SOCKET_DIR: socketDir, AGENT_BROWSER_NO_VERSION_CHECK: '1' },
      timeout: 10_000,
    });
  });

  const browserServer = browserMcp(socketDir, ['--config', config]);
  await withDaemon('codex', box, provider, {
    approved: { mcpServers: { approved: { ...browserServer, approveTools: [open] } } },
    ungranted: { mcpServers: { ungranted: { ...browserServer, approveTools: [profiles] } } },
  }, async server => {
    await offer(server, 'codex', 'approved-navigation', ['approved']);
    expect(attempted, 'scripted provider emitted the granted call').toBe(true);
    expect(fixture.hits).toContain(allowedPath);
    console.log('Codex: the fixture received the approved navigation.');

    arm = 'ungranted';
    attempted = false;
    await offer(server, 'codex', 'ungranted-navigation', ['ungranted']);
    expect(attempted, 'scripted provider emitted the ungranted call').toBe(true);
    expect(JSON.stringify(deniedOutput)).toMatch(/unsupported call:.*agent_browser_open/);
  });
  expect(fixture.hits).not.toContain(deniedPath);
  console.log('Codex: the exact ungranted call was refused; the fixture received zero requests for it.');
}, 180_000);
