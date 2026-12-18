import { spawnSync } from 'node:child_process';
import * as rpcHost from '#byok-pi-runtime-host';
import * as preparedHost from '#byok-pi-runtime-host';
import * as runners from '../bin/sdk-reserved-helper-runners';
import { runSdkReservedHelper } from '../bin/sdk-reserved-helper-runners';
import { sdkDistributionManifest } from '../sdk-native-assets';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BYOK_SDK_HELPER_SUBCOMMAND, resolveSdkReservedHelperBin } from '../sdk-reserved-helper-host';
import { sdkReservedHelperArgumentCount } from '../sdk-reserved-helper-context';
import { runSdkReservedHelperCommand } from '../lifecycle/sdk-reserved-helper-command';
import { pinBunSubagentAssets } from '../adapters/pi/bundled-subagent-runtime';
import { preflightAgentMessageMcp } from '../daemon/agent-message-mcp-preflight';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

/**
 * Stands in for the allowlisted child environment `buildRuntimeEnvironment` produces
 * for the selected runtime — the preflight never sees `process.env` itself.
 */
const PROBE_BASE_ENV: Readonly<Record<string, string>> = { PATH: process.env.PATH ?? '' };

async function fixture(name: string, source: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-sdk-helper-'));
  roots.push(root);
  const file = path.join(root, name);
  await fs.writeFile(file, source, 'utf8');
  return file;
}

describe('SDK-reserved helper host composition', () => {
  it('keeps normal product argv untouched and resolves one explicit self-executable shape for all helpers', async () => {
    await expect(runSdkReservedHelperCommand(['status'])).resolves.toBe(false);
    await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, 'unknown'])).rejects.toThrow(/invalid/);
    for (const kind of ['agent-message-mcp', 'agent-result-mcp', 'agent-memory-mcp', 'agent-memory-describe'] as const) {
      expect(resolveSdkReservedHelperBin(kind, { mode: 'self-executable', executable: '/product/acme-agent' }))
        .toEqual({
          command: '/product/acme-agent',
          args: [BYOK_SDK_HELPER_SUBCOMMAND, kind],
          source: 'self-executable',
        });
    }
    expect(() => resolveSdkReservedHelperBin('agent-message-mcp', {
      mode: 'self-executable', executable: 'relative-product',
    })).toThrow(/absolute executable path/);
  });

  it('does not execute foreign runner paths, preloads, or malformed executable argv', async () => {
    const root = path.dirname(await fixture('node', 'unused executable'));
    const pkg = path.join(root, 'assets', 'pi-subagents');
    const bootstrap = path.join(pkg, 'src/runs/background/subagent-runner-bootstrap.js');
    const binary = path.join(pkg, 'src/runs/background/binary-bootstrap.js');
    const preload = path.join(pkg, 'runner-peer-preload.mjs');
    const supervisor = path.join(pkg, 'workflow-script-process.cjs');
    const worker = path.join(pkg, 'workflow-script-worker.cjs');
    const acorn = path.join(pkg, 'node_modules/acorn/dist/acorn.js');
    for (const file of [bootstrap, binary, preload, supervisor, worker, acorn]) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, 'throw new Error("foreign code executed");');
    }
    const foreign = await fixture('subagent-runner-bootstrap.js', 'throw new Error("foreign code executed");');
    const originalBuiltin = process.getBuiltinModule;
    vi.spyOn(process, 'getBuiltinModule').mockImplementation(((name: string) => name === 'node:sea'
      ? { isSea: () => true } : originalBuiltin(name)) as typeof originalBuiltin);
    const executable = process.execPath, argv = [...process.argv];
    const bun = Object.getOwnPropertyDescriptor(process.versions, 'bun');
    const scope = globalThis as { PI_BUNDLED_NODE?: boolean };
    const bundled = scope.PI_BUNDLED_NODE;
    try {
      process.execPath = path.join(root, 'node');
      const uri = (file: string) => pathToFileURL(file).href;
      for (const input of [
        ['--import', uri(preload), bootstrap, '/config.json'],
        ['--permission', '--allow-worker', `--allow-fs-read=${supervisor}`, `--allow-fs-read=${worker}`,
          `--allow-fs-read=${acorn}`, supervisor, acorn],
        ['--import', uri(preload), foreign, '/config.json'],
        ['--import', uri(foreign), bootstrap, '/config.json'],
        ['--import', uri(preload), bootstrap, 'relative.json'],
        ['--import', uri(preload), bootstrap, '/config.json', 'extra'],
        ['--permission', '--allow-worker', `--allow-fs-read=${supervisor}`, `--allow-fs-read=${foreign}`,
          `--allow-fs-read=${acorn}`, supervisor, acorn],
        ['--permission', '--allow-worker', `--allow-fs-read=${supervisor}`, `--allow-fs-read=${worker}`,
          `--allow-fs-read=${acorn}`, foreign, acorn],
      ]) await expect(runSdkReservedHelperCommand(input)).rejects.toThrow('invalid SDK Pi runner re-entry');
      Object.defineProperty(process.versions, 'bun', { value: '1.4.3', configurable: true });
      process.argv[1] = '/$bunfs/root/product';
      await fs.cp(pkg, path.join(root, 'pi-subagents'), { recursive: true });
      await fs.mkdir(path.join(root, 'pi-subagent-extensions'));
      const hostileRoot = path.dirname(foreign);
      const hostileBinary = path.join(hostileRoot, 'assets/pi-subagents/src/runs/background/binary-bootstrap.js');
      await fs.mkdir(path.dirname(hostileBinary), { recursive: true });
      await fs.writeFile(hostileBinary, 'throw new Error("foreign code executed");');
      vi.stubEnv('BYOK_PI_SUBAGENT_RUNTIME_DIR', hostileRoot);
      vi.stubEnv('PI_SUBAGENT_RUNNER_CONFIG', '/config.json');
      await expect(runSdkReservedHelperCommand(['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-session', '--mode', 'rpc', '--extension', hostileBinary])).rejects.toThrow('invalid SDK Pi runner re-entry');
      vi.stubEnv('PI_SUBAGENT_RUNNER_CONFIG', 'relative.json');
      const fixed = ['--no-extensions', '--no-skills', '--no-prompt-templates', '--no-session', '--mode', 'rpc', '--extension'];
      await expect(runSdkReservedHelperCommand([...fixed, binary])).rejects.toThrow('invalid SDK Pi runner re-entry');
      await expect(runSdkReservedHelperCommand([...fixed, foreign])).rejects.toThrow('invalid SDK Pi runner re-entry');
      expect(scope.PI_BUNDLED_NODE).toBe(bundled);
    } finally {
      process.execPath = executable; process.argv = argv;
      if (bun === undefined) delete (process.versions as { bun?: string }).bun;
      else Object.defineProperty(process.versions, 'bun', bun);
      vi.unstubAllEnvs();
    }
  });

  it.each(['bootstrap', 'extension', 'directory', 'replacement', 'missing-package', 'missing-extensions', 'missing-both', 'missing-with-symlink'] as const)('checks install-root Bun assets for %s', async kind => {
    const executable = await fixture('product', 'unused executable');
    const root = path.dirname(executable);
    const pkg = path.join(root, 'pi-subagents');
    const bootstrap = path.join(pkg, 'src/runs/background/binary-bootstrap.js');
    const extension = path.join(pkg, 'bundle/index.js');
    const gates = path.join(root, 'pi-subagent-extensions');
    await fs.mkdir(path.dirname(bootstrap), { recursive: true });
    await fs.mkdir(path.dirname(extension), { recursive: true });
    await fs.mkdir(gates);
    await fs.writeFile(bootstrap, 'export default function bootstrap() {}');
    await fs.writeFile(extension, 'export default function extension() {}');
    const foreign = await fixture('foreign.js', 'throw new Error("foreign code executed");');
    const original = process.execPath;
    try {
      process.execPath = executable;
      if (kind.startsWith('missing-')) {
        await fs.rm(kind === 'missing-extensions' ? gates : pkg, { recursive: true });
        if (kind === 'missing-both') await fs.rm(gates, { recursive: true });
        if (kind === 'missing-with-symlink') {
          await fs.rm(gates, { recursive: true }); await fs.symlink(path.dirname(foreign), gates, 'dir');
          expect(() => pinBunSubagentAssets()).toThrow('untrusted bundled subagent asset');
        } else expect(pinBunSubagentAssets()).toBeUndefined();
        return;
      }
      const trusted = pinBunSubagentAssets()!;
      expect(trusted.root).toBe(await fs.realpath(root));
      trusted.verify();
      if (kind === 'replacement') {
        await fs.writeFile(bootstrap + '.new', await fs.readFile(bootstrap));
        await fs.rename(bootstrap + '.new', bootstrap);
        expect(() => trusted.verify()).toThrow('untrusted bundled subagent asset');
      } else {
        const target = kind === 'bootstrap' ? bootstrap : kind === 'extension' ? extension : pkg;
        await fs.rm(target, { recursive: true });
        await fs.symlink(kind === 'directory' ? path.dirname(foreign) : foreign, target, kind === 'directory' ? 'dir' : 'file');
        expect(() => pinBunSubagentAssets()).toThrow('untrusted bundled subagent asset');
      }
    } finally { process.execPath = original; }
  });

  it('inserts an explicit interpreter entry before the same fixed helper prefix', () => {
    for (const kind of ['agent-message-mcp', 'agent-result-mcp', 'agent-memory-mcp', 'agent-memory-describe', 'pi-rpc', 'pi-prepared'] as const) {
      expect(resolveSdkReservedHelperBin(kind, {
        mode: 'self-executable', executable: '/runtime/bun', entry: '/release with spaces/sdk.js',
      })).toEqual({command:'/runtime/bun', args:['/release with spaces/sdk.js', BYOK_SDK_HELPER_SUBCOMMAND, kind], source:'self-executable'});
    }
    for (const entry of ['relative.js', '/bad\nentry.js', '/bad\u0000entry.js']) {
      expect(() => resolveSdkReservedHelperBin('pi-rpc', {mode:'self-executable', entry})).toThrow(/absolute single-line/);
    }
    expect(resolveSdkReservedHelperBin('pi-rpc').args[0]).toMatch(/bin[/\\]byok-pi-rpc\.js$/u);
    expect(resolveSdkReservedHelperBin('pi-prepared').args[0]).toMatch(/bin[/\\]byok-pi-prepared\.js$/u);
  });

  it('forwards variable Pi argv to the corresponding callable entry without invoking another kind', async () => {
    const rpc = vi.spyOn(rpcHost, 'runPiRpcHost').mockResolvedValue();
    const prepared = vi.spyOn(preparedHost, 'runPiPreparedHost').mockResolvedValue();
    const argv = ['--config', '/session with spaces/config.json', '--mode', 'rpc', '--no-skills'];
    await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, 'pi-rpc', ...argv])).resolves.toBe(true);
    // The reserved helper is the single-file re-entry, so the rpc host also
    // names the bundled packaging. The prepared host has no packaging: its
    // runtime identity is always the SDK pin.
    expect(rpc).toHaveBeenCalledExactlyOnceWith(argv, 'bundled');
    expect(prepared).not.toHaveBeenCalled();
    const preparedArgs = ['--config', '/session/prepared.json'];
    await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, 'pi-prepared', ...preparedArgs])).resolves.toBe(true);
    expect(prepared).toHaveBeenCalledExactlyOnceWith(preparedArgs);
    // The callable entry owns its usage check, including a missing config.
    await runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, 'pi-prepared']);
    expect(prepared).toHaveBeenLastCalledWith([]);
  });

  it('declares the bundled Pi runtime for a reserved command only, before the Pi host dispatch (#341)', async () => {
    const scope = globalThis as { PI_BUNDLED_NODE?: boolean };
    delete scope.PI_BUNDLED_NODE;
    try {
      await expect(runSdkReservedHelperCommand(['status'])).resolves.toBe(false);
      expect(scope.PI_BUNDLED_NODE).toBeUndefined();
      let declaredAtDispatch: boolean | undefined;
      vi.spyOn(rpcHost, 'runPiRpcHost').mockImplementation(async () => { declaredAtDispatch = scope.PI_BUNDLED_NODE; });
      await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, 'pi-rpc', '--config', '/x'])).resolves.toBe(true);
      expect(declaredAtDispatch).toBe(true);
    } finally {
      delete scope.PI_BUNDLED_NODE;
    }
  });

  it.each(['agent-message-mcp', 'agent-result-mcp', 'agent-memory-mcp', 'mcp-hub'] as const)('%s refuses an unusable context file', async (kind) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-context-'));
    roots.push(dir);
    const blank = path.join(dir, 'blank.json');
    await fs.writeFile(blank, '{}', { mode: 0o600 });
    await expect(runSdkReservedHelper(kind, [path.join(dir, 'missing.json')])).rejects.toThrow(/cannot read the MCP context file/);
    await expect(runSdkReservedHelper(kind, [dir])).rejects.toThrow(/cannot read the MCP context file/);
    await expect(runSdkReservedHelper(kind, [blank])).rejects.toThrow(/has no storeDir/);
    await expect(runSdkReservedHelper(kind, ['relative.json'])).rejects.toThrow(/must be absolute/);
  });

  it('rejects a malformed hub binding before opening stdio', async () => {
    const context = await fixture('bad-binding.json', JSON.stringify({
      storeDir: '/store', productId: 'fixture', contextToken: 'synthetic-token',
      binding: { catalogPath: '/catalog.json', attemptId: 'attempt', launchCwd: '/workspace',
        mcpEnv: {}, mcpServers: { fixture: { command: process.execPath, args: 'invalid' } } },
    }));
    await expect(runSdkReservedHelper('mcp-hub', [context])).rejects.toThrow('invalid hub binding');
  });

  it('retains exact MCP arity at both dispatch boundaries', async () => {
    for (const kind of ['agent-memory-describe'] as const) {
      await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, kind, '--config', '/x'])).rejects.toThrow(/invalid/);
      await expect(runSdkReservedHelper(kind, ['extra'])).rejects.toThrow(/do not accept arguments/);
    }
    for (const kind of ['agent-message-mcp', 'agent-result-mcp', 'agent-memory-mcp', 'mcp-hub'] as const) {
      await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, kind])).rejects.toThrow(/invalid/);
      await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, kind, '--config', '/x'])).rejects.toThrow(/invalid/);
      await expect(runSdkReservedHelper(kind)).rejects.toThrow(/exactly one context file/);
      await expect(runSdkReservedHelper(kind, ['/a', '/b'])).rejects.toThrow(/exactly one context file/);
    }
    await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND])).rejects.toThrow(/invalid/);
  });

  it('keeps prepared import side-effect free and gives callable and thin bin the same usage validation', async () => {
    const hostPath = path.resolve(import.meta.dirname, '../../dist/bin/pi-runtime-host.js');
    const binPath = path.resolve(import.meta.dirname, '../bin/byok-pi-prepared.ts');
    const caller = await fixture('prepared-caller.ts', `
      import { runPiPreparedHost } from ${JSON.stringify(hostPath)};
      console.log('imported');
      try { await runPiPreparedHost(['--config-digest='+'a'.repeat(64), '--config', 'relative']); }
      catch (error) { console.error(error.message); process.exitCode = 1; }
    `);
    const env = {PATH:process.env.PATH!, HOME:process.env.HOME!};
    const callable = spawnSync('bun', [caller], {env,encoding:'utf8',timeout:15_000});
    const thin = spawnSync('bun', [binPath, `--config-digest=${'a'.repeat(64)}`, '--config', 'relative'], {env,encoding:'utf8',timeout:15_000});
    expect(callable.status).toBe(78);
    expect(callable.stdout.trim()).toBe('imported');
    expect(callable.stderr).toBe('byok-pi-prepared: --config must be an absolute path\n');
    expect(thin.status).toBe(78);
    expect(thin.stderr).toBe('byok-pi-prepared: --config must be an absolute path\n');
  });

  it.each([
    { argv: ['--config', 'relative', '--mode', 'rpc'], reason: '--config must be an absolute path' },
    { argv: ['--config', '/config', '--mode', 'rpc', '--mode', 'rpc'], reason: 'duplicate argument --mode' },
    { argv: ['--unknown'], reason: 'unsupported argument --unknown' },
  ])('ordinary host renders non-digest usage: $reason', async ({ argv, reason }) => {
    const hostPath = path.resolve(import.meta.dirname, '../../dist/bin/pi-runtime-host.js');
    const binPath = path.resolve(import.meta.dirname, '../bin/byok-pi-rpc.ts');
    const caller = await fixture('rpc-usage-caller.ts', `
      import { runPiRpcHost } from ${JSON.stringify(hostPath)};
      try { await runPiRpcHost(process.argv.slice(2)); }
      catch (error) { console.error(error.stack); process.exitCode = 1; }
    `);
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME! };
    for (const entry of [caller, binPath]) {
      const result = spawnSync('bun', [entry, `--config-digest=${'a'.repeat(64)}`, ...argv], { env, encoding: 'utf8', timeout: 15_000 });
      expect(result.status).toBe(78);
      expect(result.stdout).toBe('');
      expect(result.stderr).toBe(`byok-pi-rpc: ${reason}\n`);
    }
  });

  it.each((['pi-rpc', 'pi-prepared'] as const).flatMap(kind => [
    { kind, label: 'missing', argv: [], reason: 'exactly one --config-digest=<sha256> is required' },
    { kind, label: 'duplicate', argv: [`--config-digest=${'a'.repeat(64)}`, `--config-digest=${'a'.repeat(64)}`], reason: 'exactly one --config-digest=<sha256> is required' },
    { kind, label: 'malformed', argv: [`--config-digest=${'A'.repeat(64)}`], reason: '--config-digest must contain 64 lowercase hexadecimal characters' },
  ]))('$kind reports $label digest usage identically from callable and thin bin', async ({ kind, argv, reason }) => {
    const exportName = kind === 'pi-rpc' ? 'runPiRpcHost' : 'runPiPreparedHost';
    const hostPath = path.resolve(import.meta.dirname, '../../dist/bin/pi-runtime-host.js');
    const binPath = path.resolve(import.meta.dirname, `../bin/byok-${kind}.ts`);
    const caller = await fixture(`${kind}-digest-caller.ts`, `
      import { ${exportName} } from ${JSON.stringify(hostPath)};
      console.log('imported');
      try { await ${exportName}(process.argv.slice(2)); }
      catch (error) { console.error(error.stack); process.exitCode = 1; }
    `);
    const env = { PATH: process.env.PATH!, HOME: process.env.HOME! };
    for (const [entry, expectedStdout] of [[caller, 'imported\n'], [binPath, '']] as const) {
      const result = spawnSync('bun', [entry, ...argv], { env, encoding: 'utf8', timeout: 15_000 });
      expect(result.status, `${kind} ${entry} ${argv.join(' ')}`).toBe(78);
      expect(result.stdout).toBe(expectedStdout);
      expect(result.stderr).toBe(`byok-${kind}: ${reason}\n`);
    }
  });

  /**
   * The registry refuses a non-absolute MCP server `command` for operator
   * configuration (`toolset-registry.ts`), but the reserved helpers never pass
   * through it — they are built here. Pinning the same property at the source
   * keeps the two from drifting apart silently: a helper resolved to a bare
   * name would reach the runtime as a PATH lookup, which is exactly what the
   * registry rule exists to prevent.
   */
  it('builds every reserved helper command absolute by construction, in both host modes', () => {
    for (const kind of ['agent-message-mcp', 'agent-result-mcp', 'agent-memory-mcp', 'agent-memory-describe'] as const) {
      const distScript = resolveSdkReservedHelperBin(kind);
      expect(distScript.source).toBe('dist-script');
      // `process.execPath` is the absolute path of the running executable,
      // unlike a bare `node` that a PATH lookup would have to resolve.
      expect(distScript.command).toBe(process.execPath);
      expect(path.isAbsolute(distScript.command)).toBe(true);
      expect(distScript.command.startsWith('-')).toBe(false);
      expect(distScript.args.every((arg) => path.isAbsolute(arg))).toBe(true);

      const selfExecutable = resolveSdkReservedHelperBin(kind, { mode: 'self-executable' });
      expect(selfExecutable.command).toBe(process.execPath);
      expect(path.isAbsolute(selfExecutable.command)).toBe(true);

      const hosted = resolveSdkReservedHelperBin(kind, {
        mode: 'self-executable', executable: '/product/acme-agent',
      });
      expect(path.isAbsolute(hosted.command)).toBe(true);
      expect(hosted.command.startsWith('-')).toBe(false);
      // The only way an operator-supplied executable enters this shape is
      // through the assertion, so a relative one can never become a command.
      expect(() => resolveSdkReservedHelperBin(kind, { mode: 'self-executable', executable: './acme-agent' }))
        .toThrow(/absolute executable path/);
      expect(() => resolveSdkReservedHelperBin(kind, { mode: 'self-executable', executable: 'acme-agent' }))
        .toThrow(/absolute executable path/);
    }
  });

  it('handshakes the exact message helper command before runtime admission', async () => {
    const helper = await fixture('helper.mjs', `
      import { createInterface } from 'node:readline';
      const reader = createInterface({ input: process.stdin, terminal: false });
      let initialized = false;
      const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      reader.on('line', (line) => {
        const request = JSON.parse(line);
        if (request.id === undefined || request.id === null) {
          if (request.method === 'notifications/initialized') initialized = true;
          return;
        }
        if (request.method === 'initialize') {
          reply(request.id, {
            protocolVersion: request.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'byok-message-helper', version: '0.0.0' },
          });
          return;
        }
        if (request.method === 'tools/list' && initialized) {
          reply(request.id, {
            tools: [{ name: 'send_agent_message', description: '', inputSchema: { type: 'object' } }],
          });
        }
      });
    `);
    await expect(preflightAgentMessageMcp({
      command: process.execPath,
      args: [helper],
    }, PROBE_BASE_ENV)).resolves.toBeUndefined();

    const broken = await fixture('broken.mjs', `process.stderr.write('unknown command\\n'); process.exit(2);`);
    await expect(preflightAgentMessageMcp({ command: process.execPath, args: [broken] }, PROBE_BASE_ENV))
      .rejects.toThrow(/exited before.*unknown command/s);
  });

  it('admits an exact helper whose single-file startup exceeds the former three-second bound', async () => {
    const delayedHelper = await fixture('delayed-helper.mjs', `
      import { createInterface } from 'node:readline';
      const reader = createInterface({ input: process.stdin, terminal: false });
      let initialized = false;
      const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      reader.on('line', (line) => {
        const request = JSON.parse(line);
        if (request.id === undefined || request.id === null) {
          if (request.method === 'notifications/initialized') initialized = true;
          return;
        }
        if (request.method === 'initialize') {
          reply(request.id, {
            protocolVersion: request.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'byok-message-helper', version: '0.0.0' },
          });
          return;
        }
        if (request.method === 'tools/list' && initialized) {
          // Slower than the former three-second bound, on purpose.
          setTimeout(() => reply(request.id, {
            tools: [{ name: 'send_agent_message', description: '', inputSchema: { type: 'object' } }],
          }), 3250);
        }
      });
    `);

    await expect(preflightAgentMessageMcp({
      command: process.execPath,
      args: [delayedHelper],
    }, PROBE_BASE_ENV)).resolves.toBeUndefined();
  });
});

// The published manifest is the dispatcher's contract: every listed kind is
// routed, and every other second argument is refused before any helper runs.
it('accepts exactly the manifest helper kinds and rejects every other kind', async () => {
  const runner = vi.spyOn(runners, 'runSdkReservedHelper').mockResolvedValue();
  const { reservedHelperKinds } = sdkDistributionManifest;
  expect(Object.keys(sdkDistributionManifest)).not.toContain('piSubagentHelperKinds');
  expect(sdkDistributionManifest.bins['byok-mcp-hub']).toEqual({
    package: '@byok-sdk/client', role: 'reserved-helper', kind: 'mcp-hub',
  });
  expect(reservedHelperKinds).toContain('mcp-hub');
  expect(resolveSdkReservedHelperBin('mcp-hub').args[0]).toMatch(/bin[/\\]byok-mcp-hub\.js$/u);
  for (const kind of reservedHelperKinds) {
    const argv = sdkReservedHelperArgumentCount(kind) === 1 ? ['/context.json'] : [];
    await expect(runSdkReservedHelperCommand([BYOK_SDK_HELPER_SUBCOMMAND, kind, ...argv])).resolves.toBe(true);
  }
  expect(runner.mock.calls.map(([kind]) => kind)).toEqual([...reservedHelperKinds]);
  // Pi subagent children run inside pi-subagents; nothing re-enters the helper host for them.
  for (const kind of [undefined, '', 'unknown', '__proto__', 'constructor', 'toString', 'hasOwnProperty',
    'agent-memory', 'pi-subagent', 'pi-subagent-print', 'pi-subagent-runner', 'Agent-message-mcp', 'agent-message-mcp ', 'pi-rpc\n']) {
    await expect(runSdkReservedHelperCommand(kind === undefined ? [BYOK_SDK_HELPER_SUBCOMMAND] : [BYOK_SDK_HELPER_SUBCOMMAND, kind]))
      .rejects.toThrow('invalid SDK-reserved helper command');
  }
  expect(runner).toHaveBeenCalledTimes(reservedHelperKinds.length);
});
