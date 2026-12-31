import { describe, expect, it, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, symlink, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { PiAdapter } from '../adapters/pi/pi-adapter';
import { DurableRecovery } from '../adapters/pi-durable/recovery';
import { pathToFileURL } from 'node:url';
import { durableToolDenial } from '../adapters/pi-durable/guard';
import { toRuntimeInfoCapabilities } from '../../../device/src/daemon/runtime-capabilities.js';
import { startPreparedOperation } from './fixtures/prepared-operation';
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
describe('durable parent recovery authority', () => {
  it('Windows admission is refused before durable resources or custody can be opened', async () => {
    vi.spyOn(process,'platform','get').mockReturnValue('win32');
    const adapter=new PiAdapter({durableLane:true});
    const result = await adapter.prepare({
      offer: { target: { lane: 'auto' }, instruction: 'unused' },
      descriptor: adapter.driverDescriptor,
      requiredToolsetIds: [],
    });
    expect(result).toMatchObject({kind:'reject',retryable:false});if(result.kind==='reject')expect(result.reason).toContain('Windows');
  });
  it('feature defaults off and enabled adapter advertises only the capabilities it provides', async () => {
    expect(new PiAdapter().driverDescriptor.capabilities.durableLane).toBeUndefined();
    expect(new PiAdapter({ durableLane: false }).driverDescriptor.capabilities.durableLane).toBeUndefined();
    expect(() => new PiAdapter({ durableLane: { replicaRoot: '/removed' } as never })).toThrow(/must be boolean/);
    const adapter = new PiAdapter({ durableLane: true });
    expect(adapter.driverDescriptor.capabilities).toMatchObject({ durableLane: true, steer: false, resume: false, toolAuthorizationAuto: true, preparedLane: false });
    // #1197: the durable worker refuses excluded user context, so neither its
    // descriptor nor the wire projection may claim the capability. The
    // ordinary RPC lane still provides it.
    expect(adapter.driverDescriptor.capabilities.isolation).toEqual({ userInstructions: false, userOutputStyle: false, userMemory: false, userSkills: false, userHookContext: false, userMcpServers: false, sessionPersistence: false });
    expect(toRuntimeInfoCapabilities(adapter.driverDescriptor.capabilities).isolation?.userInstructions).toBe(false);
    expect(new PiAdapter({ agentUserContext: 'excluded' }).driverDescriptor.capabilities.isolation?.userInstructions).toBe(true);
    expect(Object.isFrozen(adapter.driverDescriptor.capabilities.isolation)).toBe(true);
    expect((await adapter.prepare({ offer: { target: { lane: 'auto' } } } as never)).kind).toBe('reject');
  });

  it.skipIf(process.platform === 'win32')('refuses excluded user context on the durable lane before spawning', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'byok-durable-context-')); roots.push(root);
    const home = path.join(root, 'home'); await mkdir(home);
    const spawnFn = vi.fn(() => { throw new Error('must not spawn'); });
    const adapter = new PiAdapter({
      durableLane: true, agentUserContext: 'excluded',
      resolveBin: () => ({ command: process.execPath, source: 'env' }),
      spawnFn: spawnFn as never,
      validateProviderProfileBinding: async () => {},
      byokLauncher: { command: path.join(root, 'unused-launcher'), profileDbPath: path.join(root, 'unused-profiles'), sessionDir: path.join(root, 'sessions') },
    });
    // Real prepare, sealed Agent manifest and runtime-launch resources. The
    // lane restriction must reject before the custody launcher can be invoked.
    await expect(startPreparedOperation(adapter, {
      instruction: 'unused',
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'byok-profile', providerProfile: {
        profileRef: 'fixture', profileRevision: '1', profileHash: `sha256:${'a'.repeat(64)}`, requiredCapabilities: [],
      } } },
    }, { workspaceDir: home, agentHome: home, env: {} }))
      .rejects.toThrow('Pi Agent resources are supported only by the ordinary RPC lane');
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('commits respawn intent before returning permission and caps attempts at two', async () => {
    const writes: string[] = [];
    const recovery = new DurableRecovery({ ownsLease: () => true, record: async (kind, n) => { writes.push(`${kind}:${n}`); } });
    expect(await recovery.crash()).toBe(1); expect(writes).toEqual(['respawn-intent:1']);
    expect(await recovery.crash()).toBe(2); await expect(recovery.crash()).rejects.toThrow('refused');
  });
  it('never resumes a tool without a committed result, including journal failure before ACK', async () => {
    const recovery = new DurableRecovery({ ownsLease: () => true, record: async () => { throw new Error('fsync failed'); } });
    await expect(recovery.beforeTool('tool')).rejects.toThrow('fsync');
    await expect(recovery.crash()).rejects.toThrow('refused');
  });
  it('clears only committed tool intent and rejects result spoofing', async () => {
    const recovery = new DurableRecovery({ ownsLease: () => true, record: async () => {} });
    await expect(recovery.committedTool('unknown')).rejects.toThrow('no parent');
    await recovery.beforeTool('tool'); await recovery.committedTool('tool'); expect(await recovery.crash()).toBe(1);
  });
  it('refuses cancellation and lease loss even during journal append', async () => {
    let owned = true;
    const recovery = new DurableRecovery({ ownsLease: () => owned, record: async () => { owned = false; } });
    await expect(recovery.crash()).rejects.toThrow('lease ended');
  });
  it('normalizes @, Unicode spaces, tilde and file URLs before checking all path tools', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'byok-durable-spelling-')); roots.push(root);
    const home = path.join(root, 'home'), store = path.join(root, 'private store'); await mkdir(home); await mkdir(store);
    await symlink(store, path.join(home, 'alias'), 'junction');
    for (const name of ['read','write','edit']) for (const spelling of [
      `@${store}/file`, '@../private store/file', '@alias/file', `@${store.replace(/ /gu, '\u00A0')}/file`,
      pathToFileURL(path.join(store,'file')).href, `@${pathToFileURL(path.join(store,'file')).href}`,
    ]) expect(await durableToolDenial(name, {path:spelling}, home, store), `${name} ${spelling}`).toBeDefined();
    // No workspace containment: a tilde path outside the replica store is reachable.
    for (const spelling of ['~', '~/outside']) expect(await durableToolDenial('read', {path:spelling}, home, store), spelling).toBeUndefined();
    expect(await durableToolDenial('write', {path:'@inside\u00A0file'},home,store)).toBeUndefined();
    await symlink(store, path.join(home, 'quote\u2019file'), 'junction');
    await symlink(store, path.join(home, 'time\u202FAM.txt'), 'junction');
    expect(await durableToolDenial('read', {path: "@quote'file/secret"},home,store)).toBeDefined();
    expect(await durableToolDenial('read', {path:'@time AM.txt/secret'},home,store)).toBeDefined();
  });
  it('denies structured path escape and symlink alias, while declaring shell path freedom', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'byok-durable-guard-')); roots.push(root);
    const home = path.join(root, 'home'), store = path.join(root, 'store'); await mkdir(home); await mkdir(store);
    await symlink(store, path.join(home, 'alias'), 'junction');
    expect(await durableToolDenial('write', { path: 'ok/new.txt' }, home, store)).toBeUndefined();
    expect(await durableToolDenial('read', { path: '../store/file' }, home, store)).toBeDefined();
    expect(await durableToolDenial('edit', { path: 'alias/file' }, home, store)).toBeDefined();
    expect(await durableToolDenial('bash', { command: 'BYOK_TOKEN=x echo ok' }, home, store)).toBeDefined();
    expect(await durableToolDenial('bash', { command: 'cat /tmp/other' }, home, store)).toBeUndefined();
  });
});
