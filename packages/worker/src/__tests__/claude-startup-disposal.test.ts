import { inertScratch } from '../../../platform/src/__tests__/fixtures/inert-scratch';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClaudeAdapter, type SpawnFn } from '../adapters/claude/claude-adapter';
import { RuntimeStartupDisposalFailure } from '@byok-sdk/runtime';
import { RuntimeExecutionFailure } from '@byok-sdk/runtime/internal';
import { startPreparedOperation, type PreparedOperationResources } from './fixtures/prepared-operation';

const CLAUDE_TARGET = { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } } as const;

const tree = vi.hoisted(() => ({ adopt: vi.fn(async () => {}), dispose: vi.fn(async () => {}), terminate: vi.fn(async () => {}) }));
vi.mock('../../../platform/src/platform/process-tree', () => ({
  adoptOwnedProcessTree: tree.adopt, disposeOwnedProcessTree: tree.dispose,
  requestOwnedProcessTreeTermination: tree.terminate, withOwnedProcessTree: (options: unknown) => options,
}));
const settingsWrite = vi.hoisted(() => vi.fn());
vi.mock('node:fs', async load => {
  const real = await load<typeof import('node:fs')>();
  return { ...real, writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
    if (path.basename(String(args[0])) === 'claude-settings.json') settingsWrite(args[0]);
    else real.writeFileSync(...args);
  } };
});
// This suite isolates ownership after admission. Filesystem effects are inert
// doubles; no real directory is changed.

const configDir = '/inert-fixture/task-owned-mcp';
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function observe<T>(promise: Promise<T>) {
  const state: { status: 'pending' | 'fulfilled' | 'rejected'; value?: T; error?: unknown } = { status: 'pending' };
  void promise.then(value => { state.status = 'fulfilled'; state.value = value; }, error => { state.status = 'rejected'; state.error = error; });
  return state;
}
function containsCause(actual: unknown, expected: unknown): boolean {
  return actual === expected || (actual instanceof Error && (
    containsCause(actual.cause, expected) || (actual instanceof AggregateError && actual.errors.some(error => containsCause(error, expected)))
  ));
}
const children: { emit(event: string, ...args: unknown[]): boolean }[] = [];
function childFixture() {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  children.push(child);
  // The owned line process adopts the tree on the child's own 'spawn' event.
  const spawnFn = vi.fn(() => { queueMicrotask(() => child.emit('spawn')); return child; }) as unknown as SpawnFn;
  return { child, spawnFn, init: (id = 'wrong-session') => child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: id }) + '\n') };
}
function resources(): PreparedOperationResources {
  return {
    scratch: inertScratch(configDir), workspaceDir: '/inert-workspace', env: {},
    mcpServers: { byokagentmessage: { command: '/inert-mcp' } },
  };
}
function start(spawnFn: SpawnFn, overrides: Partial<PreparedOperationResources> = {}) {
  const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: 'inert-claude', source: 'path' }), spawnFn });
  return startPreparedOperation(adapter, { target: CLAUDE_TARGET, instruction: 'hello', sessionRef: 'requested-session' }, { ...resources(), ...overrides });
}

const realMkdtemp = fs.mkdtemp.bind(fs);
const realChmod = fs.chmod.bind(fs);
const realWriteFile = fs.writeFile.bind(fs);
const realRm = fs.rm.bind(fs);
let configRm: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<void>>>;
let configWriteFile: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<void>>>;

beforeEach(() => {
  vi.resetAllMocks();
  configRm = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
  configWriteFile = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
  vi.spyOn(fs, 'mkdtemp').mockImplementation((prefix, options) => {
    if (String(prefix).includes('byok-ipc-')) return realMkdtemp(prefix, options as never);
    return Promise.resolve(configDir);
  });
  vi.spyOn(fs, 'chmod').mockImplementation((target, mode) => {
    if (String(target).startsWith(configDir)) return Promise.resolve(undefined);
    return realChmod(target, mode);
  });
  vi.spyOn(fs, 'writeFile').mockImplementation((target, data, options) => {
    if (String(target).startsWith(configDir)) return configWriteFile(target, data, options);
    return realWriteFile(target, data, options as never);
  });
  vi.spyOn(fs, 'rm').mockImplementation((target, options) => {
    if (String(target).startsWith(configDir)) return configRm(target, options);
    return realRm(target, options);
  });
});
afterEach(() => { for (const child of children.splice(0)) child.emit('close', 1, null); vi.restoreAllMocks(); });

describe('Claude failed-start resource ownership', () => {
  it('does not report resume mismatch or remove config before process disposal settles', async () => {
    const fixture = childFixture();
    const disposal = deferred();
    tree.dispose.mockReturnValue(disposal.promise);
    const result = observe(start(fixture.spawnFn));
    await vi.waitFor(() => expect(fixture.spawnFn).toHaveBeenCalledTimes(1));
    fixture.init();
    await vi.waitFor(() => expect(tree.dispose).toHaveBeenCalledTimes(1));
    expect(result.status).toBe('pending');
    expect(configRm).not.toHaveBeenCalled();
    fixture.child.emit('close', 1, null);
    await flush(); expect(result.status).toBe('pending');
    disposal.resolve();
    await vi.waitFor(() => expect(result.status).toBe('rejected'));
    expect(result.error).toBeInstanceOf(RuntimeExecutionFailure);
    expect(result.error).toMatchObject({ retry: 'non-retryable' });
    expect((result.error as Error).message).toMatch(/different session id/);
    expect(configRm).toHaveBeenCalledWith(configDir, { recursive: true, force: true });
  });

  it('retains resume mismatch and disposal failure, then coalesces cleanup retries', async () => {
    const fixture = childFixture();
    const failure = new Error('tree still alive');
    tree.dispose.mockRejectedValueOnce(failure);
    const result = observe(start(fixture.spawnFn));
    await vi.waitFor(() => expect(fixture.spawnFn).toHaveBeenCalledTimes(1));
    fixture.init();
    await vi.waitFor(() => expect(result.status).toBe('rejected'));
    expect(result.error).toBeInstanceOf(RuntimeStartupDisposalFailure);
    expect(containsCause(result.error, failure)).toBe(true);
    expect(configRm).not.toHaveBeenCalled();
    const receipt = result.error as RuntimeStartupDisposalFailure;
    expect(receipt.cause).toBeInstanceOf(AggregateError);
    expect((receipt.cause as AggregateError).errors[0]).toMatchObject({ phase: 'start', message: expect.stringMatching(/different session id/) });
    const disposal = deferred();
    tree.dispose.mockReturnValue(disposal.promise);
    const first = receipt.retryDisposal();
    const second = receipt.retryDisposal();
    await flush();
    expect(tree.dispose).toHaveBeenCalledTimes(2);
    expect(configRm).not.toHaveBeenCalled();
    disposal.resolve(); await Promise.all([first, second]);
    await receipt.retryDisposal();
    expect(configRm).toHaveBeenCalledTimes(1);
  });

  it('retries failed config cleanup without repeating successful process disposal', async () => {
    const fixture = childFixture();
    const cleanupError = new Error('config removal refused');
    configRm.mockRejectedValueOnce(cleanupError);
    const result = observe(start(fixture.spawnFn));
    await vi.waitFor(() => expect(fixture.spawnFn).toHaveBeenCalledTimes(1));
    fixture.init();
    await vi.waitFor(() => expect(result.status).toBe('rejected'));
    expect(result.error).toBeInstanceOf(RuntimeStartupDisposalFailure);
    expect(containsCause(result.error, cleanupError)).toBe(true);
    const receipt = result.error as RuntimeStartupDisposalFailure;
    await Promise.all([receipt.retryDisposal(), receipt.retryDisposal()]);
    await receipt.retryDisposal();
    expect(tree.dispose).toHaveBeenCalledTimes(1);
    expect(configRm).toHaveBeenCalledTimes(2);
  });

  it('keeps an adapter adoption failure and config owned until a successful disposal retry', async () => {
    const fixture = childFixture();
    const adoptionError = new Error('adoption refused');
    const disposalError = new Error('disposal failed');
    tree.adopt.mockRejectedValue(adoptionError);
    tree.dispose.mockRejectedValue(disposalError);
    const failure = await start(fixture.spawnFn).catch(error => error);
    expect(failure).toBeInstanceOf(RuntimeStartupDisposalFailure);
    expect(containsCause(failure, adoptionError)).toBe(true);
    expect(containsCause(failure, disposalError)).toBe(true);
    expect(configRm).not.toHaveBeenCalled();
    tree.dispose.mockResolvedValue(undefined);
    await (failure as RuntimeStartupDisposalFailure).retryDisposal();
    expect(configRm).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['MCP config', (original: Error) => { configWriteFile.mockRejectedValueOnce(original); }],
    ['settings', (original: Error) => { settingsWrite.mockImplementationOnce(() => { throw original; }); }],
  ])('cleans allocated config when the %s cannot be written before the spawn', async (_name, refuse) => {
    const fixture = childFixture();
    const original = new Error('pre-spawn failure');
    refuse(original);
    const failure = await start(fixture.spawnFn).catch(error => error);
    expect(failure).toBeInstanceOf(RuntimeExecutionFailure);
    expect(containsCause(failure, original)).toBe(true);
    expect(fixture.spawnFn).not.toHaveBeenCalled();
    expect(configRm).toHaveBeenCalledWith(configDir, { recursive: true, force: true });
  });

  it.each(['ENOENT', 'EACCES', undefined])('retains a pre-spawn cleanup failure and sanitized spawn error (code %s) for an idempotent retry', async (code) => {
    const canary = 'private-spawn-input';
    const original = Object.assign(new Error(`spawn refused: ${canary}`), {
      code, path: `/inert/${canary}`, spawnargs: [canary], env: { TOKEN: canary }, cwd: `/inert/${canary}`, cause: new Error(canary),
    });
    expect(inspect(original, { depth: null })).toContain(canary);
    const cleanupError = new Error('config removal refused');
    const spawnFn = (() => { throw original; }) as SpawnFn;
    configRm.mockRejectedValueOnce(cleanupError);
    const failure = await start(spawnFn).catch(error => error);
    expect(failure).toBeInstanceOf(RuntimeStartupDisposalFailure);
    expect(failure.cause).toBeInstanceOf(AggregateError);
    const startupError = (failure.cause as AggregateError).errors[0];
    expect(startupError).toBeInstanceOf(RuntimeExecutionFailure);
    expect(startupError.cause).toMatchObject({ message: `spawn failed: ${code ?? 'unknown'}`, code });
    for (const field of ['path', 'spawnargs', 'env', 'cwd', 'cause']) expect(startupError.cause).not.toHaveProperty(field);
    expect(containsCause(failure, original)).toBe(false);
    expect(inspect(failure, { depth: null })).not.toContain(canary);
    expect(containsCause(failure, cleanupError)).toBe(true);
    await failure.retryDisposal(); await failure.retryDisposal();
    expect(configRm).toHaveBeenCalledTimes(2);
    expect(tree.dispose).not.toHaveBeenCalled();
  });
});
