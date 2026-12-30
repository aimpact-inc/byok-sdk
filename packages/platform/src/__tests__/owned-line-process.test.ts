import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawn, type SpawnOptions } from 'node:child_process';
import { createOwnedLineProcessSpawn, spawnOwnedLineProcess } from '../runtime/owned-line-process';
import { sessionCredentialRedactor } from '../../../worker/src/runtime/credential-redactor.js';
import { __hostExitBackstopForTests, attachOwnedProcessGroupLedger } from '../adapters/process-tree';
import { createOwnedTerminalSpawn } from '../../../worker/src/adapters/owned-terminal-spawn.js';
import { PiRpcClient } from '../../../worker/src/adapters/pi/rpc-client.js';
import { McpStdioClient } from '@byok-sdk/runtime/internal';
import { spawnStartError } from '../system-tool.js';
import { createSessionKernel } from '@botiverse/oar/kernel';
type SpawnLineProcess = typeof spawnOwnedLineProcess;
type LineProcess = ReturnType<SpawnLineProcess>;

// Pass-through spy: every spawn below, including MCP's direct one, is observable.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
/** Walks message, stack, cause and every nested own property, not only their string forms. */
const carriesSecret = (value: unknown, depth = 0): boolean => typeof value === 'string' ? value.includes('fake-key')
  : depth < 5 && typeof value === 'object' && value !== null && Object.getOwnPropertyNames(value).some(key => carriesSecret((value as Record<string, unknown>)[key], depth + 1));
const checkedSpawn: SpawnLineProcess = spawnOwnedLineProcess;
const live: LineProcess[] = [];
afterEach(async () => { for (const child of live.splice(0)) { child.kill(); await child.exited.catch(() => {}); } vi.unstubAllEnvs(); });
function firstLine(child: LineProcess): Promise<string> {
  return new Promise(resolve => child.onLine(resolve));
}

async function stderrDiagnostic(chunks: readonly string[], stderrRedactor?: ReturnType<typeof sessionCredentialRedactor>): Promise<string> {
  const native = Promise.withResolvers<ReturnType<typeof spawn>>();
  const child = createOwnedLineProcessSpawn({
    stderrRedactor,
    spawnFn(command, args, options) {
      const process = spawn(command, args, options);
      native.resolve(process);
      return process;
    },
  })(process.execPath, ['-e', 'process.stdin.resume()'], { env: {} });
  live.push(child);
  await child.spawned;
  const processChild = await native.promise;
  for (const chunk of chunks) processChild.stderr!.emit('data', Buffer.from(chunk));
  processChild.stdin!.end();
  expect(await child.exited).toBe(0);
  const [, diagnostic] = child.exitError().message.split('; stderr: ');
  expect(diagnostic).toBeDefined();
  return diagnostic!;
}

const SHAPE_TOKENS = [
  ['key', ['s', 'k-', 'synthetic_long_key_material_0123456789']],
  ['JWT', ['e', 'yJ', 'synthetic_header.', 'synthetic_payload.', 'synthetic_signature_0123456789']],
] as const;

describe('BYOK owned line process', () => {
  it('passes exactly the filtered env through spawn and into a real child', async () => {
    vi.stubEnv('BYOK_S2A_UNRELATED_SECRET', 'must not inherit');
    const spawnFn = vi.fn((command: string, args: readonly string[], options: SpawnOptions) => spawn(command, args, options));
    const env = { BYOK_S2A_ALLOWED: 'yes' };
    const child = createOwnedLineProcessSpawn({ spawnFn })(process.execPath, ['-e', 'console.log(JSON.stringify(process.env))'], { env }); live.push(child);
    const line = firstLine(child); await child.spawned;
    expect(spawnFn.mock.calls[0]![2]?.env).toBe(env);
    const observed = JSON.parse(await line);
    // Node's macOS spawn implementation adds this platform baseline independently of caller env.
    if (process.platform === 'darwin') delete observed.__CF_USER_TEXT_ENCODING;
    expect(observed).toEqual(env);
    expect(observed).not.toHaveProperty('BYOK_S2A_UNRELATED_SECRET');
    expect(await child.exited).toBe(0);
  });

  it('kills and reaps through existing owned-tree authority, with one exit callback and late readback', async () => {
    let pid = 0;
    const spawnFn = vi.fn((command: string, args: readonly string[], options: SpawnOptions) => { const child = spawn(command, args, options); pid = child.pid ?? 0; return child; });
    const child = createOwnedLineProcessSpawn({ spawnFn })(process.execPath, ['-e', 'console.log("ready"); setInterval(()=>{},1000)'], { env: {} }); live.push(child);
    const line = firstLine(child); const onExit = vi.fn(); child.onExit(onExit);
    await child.spawned; await line;
    expect(__hostExitBackstopForTests.registeredPids()).toContain(pid);
    child.kill(); child.kill(); await child.exited;
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(__hostExitBackstopForTests.registeredPids()).not.toContain(pid);
    if (process.platform !== 'win32') expect(() => process.kill(-pid, 0)).toThrow();
    const late = vi.fn(); child.onExit(late); await Promise.resolve(); expect(late).toHaveBeenCalledTimes(1);
    expect(() => child.write('after close')).toThrow('not writable');
  });

  it('preserves split UTF-8 lines and reports actual exit status', async () => {
    const child = checkedSpawn(process.execPath, ['-e', 'const b=Buffer.from("你好\\n");process.stdout.write(b.subarray(0,2));setTimeout(()=>{process.stdout.write(b.subarray(2));process.exitCode=7},10)'], { env: {} }); live.push(child);
    const line = firstLine(child); const exited = vi.fn(); child.onExit(exited);
    await child.spawned; expect(await line).toBe('你好'); expect(await child.exited).toBe(7); expect(exited).toHaveBeenCalledWith(7);
  });

  // The ledger records POSIX process groups only.
  it.skipIf(process.platform === 'win32')('returns the output and exit status of a command that ends while its adoption is still being recorded', async () => {
    const recorded = Promise.withResolvers<void>();
    const gone = Promise.withResolvers<void>();
    const detach = attachOwnedProcessGroupLedger({ adopted: () => recorded.promise, disposed: async () => gone.resolve() });
    try {
      const child = checkedSpawn(process.execPath, ['-e', 'console.log("1.2.3")'], { env: {} }); live.push(child);
      const line = firstLine(child); const onExit = vi.fn(); child.onExit(onExit);
      await gone.promise; await new Promise(resolve => setImmediate(resolve));
      expect(onExit).not.toHaveBeenCalled();
      recorded.resolve();
      await child.spawned;
      expect(await line).toBe('1.2.3'); expect(await child.exited).toBe(0); expect(child.exitedOnItsOwn).toBe(true);
    } finally { recorded.resolve(); detach(); }
  });

  it('decodes split stderr bytes and redacts the full credential before limiting and trimming the tail', async () => {
    const key = 'fixture-🗝-stderr-key ';
    const credentials = sessionCredentialRedactor({});
    credentials.addExplicit(key);
    let native!: ReturnType<typeof spawn>;
    const child = createOwnedLineProcessSpawn({
      stderrRedactor: credentials,
      spawnFn: (command, args, options) => { native = spawn(command, args, options); return native; },
    })(process.execPath, ['-e', 'process.stdin.resume()'], { env: {} });
    live.push(child);
    await child.spawned;
    const bytes = Buffer.from(key);
    const split = Buffer.byteLength('fixture-') + 1;
    native.stderr!.emit('data', Buffer.concat([Buffer.alloc(64 * 1024 + 20, 'x'), bytes.subarray(0, split)]));
    native.stderr!.emit('data', bytes.subarray(split));
    native.stdin!.end();
    expect(await child.exited).toBe(0);
    const diagnostic = child.exitError().message.split('; stderr: ')[1];
    expect(diagnostic === 'x'.repeat(64 * 1024 - '[redacted]'.length) + '[redacted]').toBe(true);
  });

  it.each(SHAPE_TOKENS.flatMap(([shape, chunks]) => [false, true].map(withRedactor => ({ shape, chunks, withRedactor }))))(
    'redacts a split $shape before the 64 KiB cut with explicit redactor=$withRedactor', async ({ chunks, withRedactor }) => {
      const credentials = withRedactor ? sessionCredentialRedactor({}) : undefined;
      const marker = '\nlast diagnostic line';
      const padding = ' ' + 'p'.repeat(64 * 1024 - 17 - marker.length) + marker;
      const token = chunks.join('');
      const stream = ['x'.repeat(4096) + ':', ...chunks, padding];
      expect(stream.join('').slice(-64 * 1024)).toBe(token.slice(-16) + padding);
      const diagnostic = await stderrDiagnostic(stream, credentials);
      expect(diagnostic.includes(token.slice(-16))).toBe(false);
      expect(diagnostic === 'xxxxx:[redacted]' + padding).toBe(true);
    },
  );

  it('keeps word boundaries across chunks and flushes unmatched token prefixes', async () => {
    const longKey = SHAPE_TOKENS[0][1].join('');
    const jwt = SHAPE_TOKENS[1][1].join('');
    await expect(stderrDiagnostic(['x', longKey, ' x', jwt, ':', longKey, '.', jwt, ' / sk-', 'short eyJ', 'hello']))
      .resolves.toBe('x' + longKey + ' x' + jwt + ':[redacted].[redacted] / sk-short eyJhello');
    await expect(stderrDiagnostic(['eyJincomplete.', 'second-part.', ' / sk-'])).resolves.toBe('eyJincomplete.second-part. / sk-');
  });

  it('drains oversized JWT candidates through the signature using bounded pending state', async () => {
    const longSegment = 'h'.repeat(16 * 1024);
    const oversized = await stderrDiagnostic(['ey', 'J', longSegment.slice(0, 8192), longSegment.slice(8192), '.payload.', 'signature', '.end']);
    expect(oversized === '[redacted].end').toBe(true);
    await expect(stderrDiagnostic(['eyJ', longSegment.slice(0, -20), '.body.', 'signature / ', 'eyJsmall.payload.', 'signature']))
      .resolves.toBe('[redacted] / [redacted]');
  });

  it('rejects NUL-bearing spawn input on every client spawn before starting it, naming only the slot', async () => {
    const secret = 'fake-key\0tail';
    const cases: Array<{ command: string; args: string[]; env: Record<string, string>; cwd?: string; message: string; inherited?: boolean }> = [
      { command: process.execPath, args: [], env: {}, cwd: secret, message: 'spawn cwd contains a NUL byte' },
      { command: `/bin/${secret}`, args: [], env: {}, message: 'spawn command contains a NUL byte' },
      { command: process.execPath, args: ['-e', secret], env: {}, message: 'spawn argument 1 contains a NUL byte' },
      { command: process.execPath, args: [], env: { [secret]: '' }, message: 'spawn env variable name contains a NUL byte' },
      { command: process.execPath, args: [], env: { BYOK_TEST_KEY: secret }, message: 'spawn env variable BYOK_TEST_KEY contains a NUL byte' },
      // Node reads inherited enumerable keys too; MCP copies own keys only, so it is not handed one.
      { command: process.execPath, args: [], env: Object.create({ BYOK_TEST_KEY: secret }), message: 'spawn env variable BYOK_TEST_KEY contains a NUL byte', inherited: true },
    ];
    for (const { command, args, env, cwd = '.', message, inherited } of cases) {
      vi.mocked(spawn).mockClear();
      const entries: Array<[string, () => unknown]> = [
        ['line', () => createOwnedLineProcessSpawn()(command, args, { env, cwd })],
        ['terminal', () => createOwnedTerminalSpawn()(command, args, { cwd, env, shell: false })],
        ['pi rpc', () => new PiRpcClient({ command, args, cwd, env })],
        ...(inherited ? [] : [['mcp', () => new McpStdioClient({ command, args }, { env, cwd }).connect()] as [string, () => unknown]]),
      ];
      for (const [entry, start] of entries) {
        const error = await (async () => { try { await start(); } catch (caught) { return caught as Error; } })();
        expect.soft(error?.message, entry).toBe(entry === 'mcp' ? `MCP server failed to spawn: ${message}` : message);
        expect.soft(carriesSecret(error), entry).toBe(false);
      }
      expect.soft(vi.mocked(spawn), message).not.toHaveBeenCalled();
    }
    // A synchronous Node rejection keeps its code, without the raw exception.
    await expect(new McpStdioClient({ command: '' }, { env: {} }).connect()).rejects.toThrow(/^MCP server failed to spawn: ERR_INVALID_ARG_VALUE$/);
  });

  it('drops malformed terminal env names and provider credentials before spawn', () => {
    const spawnFn = vi.fn((_command: string, _args: readonly string[], _options: SpawnOptions) => {
      throw Object.assign(new Error('fixture spawn refusal'), { code: 'EINVAL' });
    });
    const start = createOwnedTerminalSpawn({ spawnFn });
    const env = { 'CURSOR_API_KEY=fake-key': 'value\0tail', CURSOR_API_KEY: 'session-key', VALID_TERMINAL_ENV: 'kept' };
    expect(() => start(process.execPath, [], { cwd: '.', env, shell: false })).toThrow(/^spawn failed: EINVAL$/);
    expect(spawnFn.mock.calls[0]?.[2].env).toEqual({ VALID_TERMINAL_ENV: 'kept' });
  });

  it.each([undefined, null, 42, { toString: () => 'fake-key-object' }, Symbol('fake-key')])('uses fixed text for a non-string spawn code (%s)', (code) => {
    const source = Object.assign(new Error('spawn /bin/fake-key failed'), { code, cause: 'fake-key' });
    expect(carriesSecret(source)).toBe(true);
    const error = spawnStartError(source);
    expect(error).toMatchObject({ message: 'spawn failed: unknown', code: undefined });
    expect(carriesSecret(error)).toBe(false);
  });

  it.each(['ERR_INVALID_ARG_VALUE', undefined])('sanitizes synchronous spawn throws on every client entry (code %s)', async (code) => {
    const source = Object.assign(new Error('fake-key synchronous failure'), { code, path: 'fake-key', spawnargs: ['fake-key'], cause: 'fake-key' });
    const entries: Array<[string, () => unknown]> = [
      ['line', () => createOwnedLineProcessSpawn()(process.execPath, [], { env: {} })],
      ['terminal', () => createOwnedTerminalSpawn()(process.execPath, [], { cwd: '.', env: {}, shell: false })],
      ['pi rpc', () => new PiRpcClient({ command: process.execPath, args: [], cwd: '.', env: {} })],
      ['mcp', () => new McpStdioClient({ command: process.execPath }, { env: {} }).connect()],
    ];
    expect(carriesSecret(source)).toBe(true);
    for (const [entry, start] of entries) {
      vi.mocked(spawn).mockClear().mockImplementationOnce(() => { throw source; });
      const error = await (async () => { try { await start(); } catch (caught) { return caught as Error; } })();
      expect.soft(error?.message, entry).toBe(entry === 'mcp' ? `MCP server failed to spawn: ${code ?? 'unknown'}` : `spawn failed: ${code ?? 'unknown'}`);
      expect.soft(carriesSecret(error), entry).toBe(false);
      if (entry !== 'mcp') expect.soft(error, entry).toMatchObject({ code });
      expect.soft(spawn, entry).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects spawn failure with only its code on every client spawn and still settles its exit receipt', async () => {
    const command = '/nonexistent/byok-s2a-binary', args = ['--token=fake-key-2065'];
    const child = checkedSpawn(command, args, { env: {} }); live.push(child);
    const exited = child.exited.catch(error => error); const onExit = vi.fn(); child.onExit(onExit);
    const pi = new PiRpcClient({ command, args, cwd: '.', env: {} });
    const piClosed = new Promise<void>(resolve => vi.mocked(spawn).mock.results.at(-1)!.value.once('close', () => resolve()));
    const errors = [await child.spawned.catch(error => error), await exited, await createOwnedTerminalSpawn()(command, args, { cwd: '.', env: {}, shell: false }).spawned.catch(error => error),
      await piClosed.then(() => pi.terminalError), await new McpStdioClient({ command, args }, { env: {} }).connect().catch(error => error)];
    // Node's own error carries the arguments in `spawnargs`; nothing nested may.
    expect(errors.filter(error => carriesSecret(error))).toEqual([]);
    expect(errors.slice(0, 4)).toEqual(Array(4).fill(expect.objectContaining({ message: 'spawn failed: ENOENT', code: 'ENOENT' })));
    expect(errors[4]).toMatchObject({ message: 'MCP server failed to start: spawn failed: ENOENT' });
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});

describe('session credential redactor', () => {
  it('retains and delivers the redacted record, and swallows observer errors', () => {
    const secret = `sk-${'x'.repeat(4096)}`;
    const { redactValue } = sessionCredentialRedactor({ env: { OPENAI_API_KEY: secret } });
    const native = { type: 'item/agentMessage/delta', native: { delta: secret }, events: [] };
    const kernel = createSessionKernel('root', redactValue);
    const observer = vi.fn(() => { throw new Error('consumer failed'); });
    kernel.rawEvents(observer);
    const frame = kernel.frame(native);
    expect(frame.body.native).toEqual({ delta: '[redacted]' });
    expect(native.native.delta).toBe(secret);
    expect(kernel.records()).toEqual([frame]);
    expect(observer).toHaveBeenCalledWith(frame);
  });

  it.each(['session env', 'MCP stdio env'])('redacts AWS_BEARER_TOKEN_BEDROCK and each ANTHROPIC_CUSTOM_HEADERS value from the %s, raw and encoded once or twice', where => {
    const bearer = 'bedrock"bearer\\token';
    const header = 'custom"header\\secret';
    const token = 'header"bearer\\token';
    // An RFC 6750 token may begin with `/`; the path rule does not apply to an authorization token.
    const slashToken = '/abcdefghijklmnop';
    const env = { AWS_BEARER_TOKEN_BEDROCK: bearer, ANTHROPIC_CUSTOM_HEADERS: `X-Api-Key: ${header}\nAuthorization: Bearer ${token}\nProxy-Authorization: Bearer ${slashToken}` };
    const { redact } = sessionCredentialRedactor(where === 'session env' ? { env } : { mcpServers: [{ name: 'local', command: '/fixture/server', env }] });
    const escape = (value: string) => JSON.stringify(value).slice(1, -1);
    for (const secret of [bearer, header, token, slashToken]) {
      for (const form of [secret, escape(secret), escape(escape(secret))]) expect(redact(`echo ${form} end`)).toBe('echo [redacted] end');
    }
  });
});
