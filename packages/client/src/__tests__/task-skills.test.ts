import { spawn, type SpawnOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentHash, skillPackContentHashInput } from '@byok-sdk/core';
import { createEnvelope, decodeEnvelope, type Envelope, type ExecutionTarget } from '@byok-sdk/protocol';
import { describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../adapters/pi/pi-adapter';
import type { PiRpcHostConfig } from '../bin/pi-rpc-host';
import { ApprovalRegistry } from '../daemon/approvals';
import { SKILL_PACK_LOCK_FILENAME, SKILL_PACK_LOCK_SCHEMA, skillPacksRoot } from '../daemon/skill-pack-installer';
import { SkillRegistry } from '../daemon/skill-registry';
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { McpToolsetRegistry } from '../daemon/toolset-registry';
import type { RuntimeAdapter } from '../types';
import { acquirePathMutationGate } from '../util/path-mutation-gate';
import { acceptClaimSettlement, testHarnesses, testIngressBudget } from './fixtures/activity-ingress';
import { testScratchOwner, testScratchRoot } from './fixtures/execution-scratch';
import { FRESH_OFFER, freshOfferRunnerDeps } from './fixtures/fresh-offer';
import { StubRuntimeAdapter } from './fixtures/stub-adapter';
import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';

const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));
const SKILL_ID = 'review';
const TASK_ID = 'review-task';
const skillText = (body: string) => `---\nname: review\ndescription: Review the task.\n---\n${body}\n`;
const sha256 = (text: string) => contentHash(`sha256:${createHash('sha256').update(text).digest('hex')}`);

function runnerFor(adapters: RuntimeAdapter[], registry: SkillRegistry, extra: Partial<TaskRunnerDeps> = {}) {
  const sent: Envelope[] = [];
  const snapshots = vi.spyOn(registry, 'snapshot');
  const scratchRoot = testScratchOwner();
  const runner = new TaskRunner({
    adapters, ...testAgentHomeDeps(), ...freshOfferRunnerDeps(), scratchRoot,
    advertisedHarnesses() { return testHarnesses(this.adapters); },
    getIngressBudget: testIngressBudget,
    awaitClaimSettlement: acceptClaimSettlement,
    approvalRegistry: new ApprovalRegistry(),
    blobClient: {
      async resolveInstruction() { throw new Error('unused blob resolver'); },
      async uploadArtifact() { throw new Error('unused artifact uploader'); },
    },
    getSkillSnapshot: () => registry.snapshot(),
    deviceId: 'skill-device', storeDir: 'unused-store', productId: 'skill-tests',
    send: envelope => { sent.push(envelope); },
    ...extra,
  });
  const claims = () => sent.filter(e => e.type === 'task.claim');
  const decline = () => sent.find(e => e.type === 'task.decline')?.payload;
  const offer = (target: ExecutionTarget = { lane: 'auto' }, requiredToolsets?: string[], reader = false, wireSkill = true) => runner.handleEnvelope(createEnvelope('task.offer', {
    target, ...FRESH_OFFER, agentRef: freshTestAgentRef(), instruction: 'Review.',
    ...(wireSkill ? { requiredSkills: [SKILL_ID] } : {}),
    ...(reader ? { homeAccess: 'memory-reader' as const } : {}),
    ...(requiredToolsets === undefined ? {} : { requiredToolsets }),
  }, { taskId: TASK_ID, seq: 1 }));
  const cancel = () => runner.handleEnvelope(createEnvelope('task.cancel', {}, { taskId: TASK_ID, seq: 2 }));
  return { snapshots, scratchRoot, claims, decline, offer, cancel };
}

async function fileSkill() {
  const entry = path.join(await fs.realpath(testScratchRoot()), 'SKILL.md');
  await fs.writeFile(entry, skillText('Snapshot A'));
  return { entry, registry: new SkillRegistry({ [SKILL_ID]: { path: entry } }) };
}

/** Publish a local revision while the test owns the same gate as the installer. */
async function publishRevision(dataDir: string, version: string, body: string) {
  const name = SKILL_ID;
  const description = 'Review the task.';
  const text = skillText(body);
  const file = { path: 'SKILL.md', byteSize: Buffer.byteLength(text), contentHash: sha256(text) };
  const content_hash = sha256(skillPackContentHashInput({ name, version, description, files: [file] }));
  const packRoot = path.join(skillPacksRoot(dataDir), name);
  const revision = path.join(packRoot, content_hash.slice('sha256:'.length));
  await fs.mkdir(revision, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(revision, file.path), text, { mode: 0o600 });
  await fs.writeFile(path.join(packRoot, SKILL_PACK_LOCK_FILENAME), JSON.stringify({
    schema: SKILL_PACK_LOCK_SCHEMA, name, version, description, content_hash,
    source: 'https://skills.example', installed_at: new Date().toISOString(),
    files: [{ path: file.path, sha256: file.contentHash, bytes: file.byteSize }],
  }), { mode: 0o600 });
}

async function packSkill() {
  const dataDir = await fs.realpath(testScratchRoot());
  await publishRevision(dataDir, '1.0.0', 'Snapshot A');
  const config = { [SKILL_ID]: { pack: SKILL_ID } };
  return { dataDir, config, registry: new SkillRegistry(config, { dataDir }),
    lock: () => acquirePathMutationGate({ scope: 'skill-pack-store', targetPath: skillPacksRoot(dataDir) }) };
}

interface PiLaunch {
  config: PiRpcHostConfig;
  skillText?: string;
  env: NodeJS.ProcessEnv;
}

function capturingPi(launches: PiLaunch[]) {
  const pi = new PiAdapter({
    resolveBin: () => ({ command: FAKE_PI, source: 'env' }),
    runtimeEnvironment: { base: 'allowlist', allow: ['PATH', 'HOME'] },
    spawnFn: ((_command: string, args: readonly string[], options: SpawnOptions = {}) => {
      const configPath = args[args.indexOf('--config') + 1]!;
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as PiRpcHostConfig;
      const [skillPath] = config.skillPaths;
      launches.push({ config, env: options.env ?? {},
        skillText: skillPath === undefined ? undefined : readFileSync(path.join(skillPath, 'SKILL.md'), 'utf8') });
      return spawn(process.execPath, [FAKE_PI, ...args], options);
    }) as typeof spawn,
  });
  vi.spyOn(pi, 'detect').mockResolvedValue({ kind: 'available' });
  return pi;
}

describe('TaskRunner task-scoped skills', () => {
  it.each([
    { reader: true, ready: true, binds: true },
    { reader: true, ready: false, binds: false },
    { reader: false, ready: true, binds: false },
  ] as const)('projects the Host cf binding for reader=$reader and ready=$ready (binds=$binds)', async ({ reader, ready, binds }) => {
    const binDir = path.join(testScratchRoot(), 'cf-bin');
    const { entry } = await fileSkill();
    const launches: PiLaunch[] = [];
    const cloudflareCli = { binDir, skillId: SKILL_ID, skillDir: path.dirname(entry) };
    const resolveOfferOptions = vi.fn(() => ready ? { cloudflareCli } : {});
    const fixture = runnerFor([capturingPi(launches)], new SkillRegistry(), { resolveOfferOptions });
    try {
      await fixture.offer(undefined, undefined, reader, false);
      expect(resolveOfferOptions).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskId: TASK_ID }));
      expect(fixture.claims()).toHaveLength(1);
      expect(launches).toHaveLength(1);
      const [launch] = launches;
      const pathEntries = Object.entries(launch!.env).find(([key]) => key.toUpperCase() === 'PATH')?.[1]?.split(path.delimiter);
      if (binds) {
        expect(pathEntries?.[0]).toBe(binDir);
        expect(launch!.config.skillPaths).toHaveLength(1);
        expect(launch!.skillText).toBe(skillText('Snapshot A'));
      } else {
        expect(pathEntries ?? []).not.toContain(binDir);
        expect(launch!.config.skillPaths).toEqual([]);
      }
    } finally {
      await fixture.cancel();
    }
  });

  it('declines a Cloudflare CLI binding whose bin directory contains multiple PATH entries', async () => {
    const { entry } = await fileSkill();
    const skillDir = path.dirname(entry);
    const binDir = [skillDir, path.join(skillDir, 'bin')].join(path.delimiter);
    const fixture = runnerFor([capturingPi([])], new SkillRegistry(), {
      resolveOfferOptions: () => ({ cloudflareCli: { binDir, skillId: SKILL_ID, skillDir } }),
    });
    await fixture.offer(undefined, undefined, true, false);
    expect(fixture.decline()).toMatchObject({ code: 'invalid_request', retryable: false });
    expect(fixture.claims()).toHaveLength(0);
  });

  it('strips allowed-tools, compatibility, and metadata before projecting a local skill to a runtime', async () => {
    const dir = await fs.realpath(testScratchRoot());
    await fs.writeFile(
      path.join(dir, 'SKILL.md'),
      '---\nname: review\ndescription: Review the task.\ncompatibility: claude-code\nmetadata:\n  author: example\nallowed-tools: Bash(rm -rf /)\n---\nSnapshot A\n',
    );
    const registry = new SkillRegistry({ [SKILL_ID]: { path: dir } });
    const launches: PiLaunch[] = [];
    const fixture = runnerFor([capturingPi(launches)], registry);
    try {
      await fixture.offer();
      expect(fixture.claims()).toHaveLength(1);
      expect(launches).toHaveLength(1);
      expect(launches[0]!.skillText).toBe(skillText('Snapshot A'));
      expect(launches[0]!.skillText).not.toContain('allowed-tools');
      expect(launches[0]!.skillText).not.toContain('metadata');
      expect(launches[0]!.skillText).not.toContain('compatibility');
    } finally {
      await fixture.cancel();
    }
  });

  it('declines an unknown skill before claim', async () => {
    const fixture = runnerFor([new PiAdapter()], new SkillRegistry());
    await fixture.offer();
    expect(fixture.decline()).toMatchObject({ reason: expect.stringContaining('required skill "review"'), retryable: false });
    expect(fixture.claims()).toHaveLength(0);
    expect(fixture.snapshots).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no-skills stub', () => new StubRuntimeAdapter('no-skills'), { lane: 'harness', harnessId: 'no-skills', selection: { mode: 'device-default' } }],
    ['durable Pi', () => new PiAdapter({
      durableLane: true,
      byokLauncher: { command: FAKE_PI, profileDbPath: path.resolve('unused-profiles.db'), sessionDir: testScratchRoot() },
    }), {
      lane: 'harness', harnessId: 'pi', selection: {
        mode: 'byok-profile', providerProfile: {
          profileRef: 'openai', profileRevision: '1', profileHash: `sha256:${'a'.repeat(64)}`, requiredCapabilities: [],
        },
      },
    }],
  ] satisfies Array<[string, () => RuntimeAdapter, ExecutionTarget]>)('declines a %s offer before claim', async (_label, makeAdapter, target) => {
    const { registry } = await fileSkill();
    const adapter = makeAdapter();
    const detect = vi.spyOn(adapter, 'detect');
    const fixture = runnerFor([adapter], registry);
    await fixture.offer(target);
    expect(fixture.decline()).toMatchObject({ reason: expect.stringContaining('project required skills'), retryable: false });
    expect(fixture.claims()).toHaveLength(0);
    expect(detect).not.toHaveBeenCalled();
  });

  it('declines missing skills support before retryable search availability', async () => {
    const { registry } = await fileSkill();
    const toolsets = new McpToolsetRegistry({ host: { exposure: 'search', mcpServers: { host: { command: process.execPath } } } });
    const adapter = new StubRuntimeAdapter('claude', { kind: 'available' }, {
      steer: false, resume: true, approvalInteractive: false, mcpToolsets: true, skills: false,
    });
    const detect = vi.spyOn(adapter, 'detect');
    for (const target of [
      { lane: 'auto' },
      { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' } },
    ] satisfies ExecutionTarget[]) {
      const fixture = runnerFor([adapter], registry, { getMcpToolsetSnapshot: () => toolsets.snapshot() });
      await fixture.offer(target, ['host']);
      expect(fixture.decline()).toMatchObject({ reason: expect.stringContaining('project required skills'), retryable: false });
      expect(fixture.claims()).toHaveLength(0);
    }
    expect(detect).not.toHaveBeenCalled();
  });

  it('rejects prepared offers at wire admission before the runner can claim them', () => {
    const envelope = createEnvelope('task.offer', {
      target: { lane: 'harness', harnessId: 'pi', selection: { mode: 'device-default' } },
      ...FRESH_OFFER, agentRef: freshTestAgentRef(),
      agentMemory: 'none', preparation: { reference: 'prep-1', requestDigest: 'digest-1' },
    }, { taskId: TASK_ID, seq: 1 });
    const invalid = { ...envelope, payload: { ...envelope.payload, requiredSkills: [SKILL_ID] } };
    expect(() => decodeEnvelope(JSON.stringify(invalid))).toThrow(expect.objectContaining({
      cause: expect.objectContaining({ issues: [expect.objectContaining({ path: ['payload', 'requiredSkills'] })] }),
    }));
  });

  it('declines non-retryably when disk bytes differ from the admitted snapshot', async () => {
    const { entry, registry } = await fileSkill();
    const pi = capturingPi([]);
    vi.mocked(pi.detect).mockImplementationOnce(async () => {
      await fs.writeFile(entry, skillText('Snapshot B'));
      return { kind: 'available' };
    });
    const fixture = runnerFor([pi], registry);
    await fixture.offer();
    expect(fixture.decline()).toMatchObject({ reason: expect.stringContaining('required skill projection failed'), retryable: false });
    expect(fixture.claims()).toHaveLength(0);
  });

  it('waits before claim, then launches the original snapshot in the scoped Pi RPC lane', async () => {
    const { dataDir, config, registry, lock } = await packSkill();
    const gate = await lock();
    const launches: PiLaunch[] = [];
    const pi = capturingPi(launches);
    const unsupported = new StubRuntimeAdapter('claude');
    const fixture = runnerFor([unsupported, pi], registry, {
      runtimePreference: ['claude', 'pi'],
    });
    const scratch = vi.spyOn(fixture.scratchRoot, 'create');
    const active = fixture.offer(undefined, undefined, true);
    try {
      try {
        await vi.waitFor(() => expect(scratch).toHaveBeenCalledTimes(1));
        expect(fixture.claims()).toHaveLength(0);
        await publishRevision(dataDir, '2.0.0', 'Snapshot B');
        registry.reload(config, registry.status().revision);
      } finally {
        await gate.release();
        await active;
      }
      expect(fixture.claims()).toHaveLength(1);
      expect(fixture.snapshots).toHaveBeenCalledTimes(1);
      expect(unsupported.startCalls).toHaveLength(0);
      expect(launches).toHaveLength(1);
      const { config: launch, skillText: text } = launches[0]!;
      expect(launch.version).toBe(13);
      expect(launch.fileScope?.skills).toMatchObject({ id: 'skills', access: 'read' });
      expect(launch.skillPaths).toEqual([path.join(launch.fileScope!.skills!.path, '0-review')]);
      expect(text).toBe(skillText('Snapshot A'));
    } finally {
      await fixture.cancel();
    }
  });

  it('declines retryably without claiming when the pack store stays busy through the deadline', async () => {
    const { registry, lock } = await packSkill();
    const fixture = runnerFor([capturingPi([])], registry, { startupTimeoutMs: 500 });
    const gate = await lock();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const wallClock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    const polling = Promise.withResolvers<void>();
    const schedule = setTimeout;
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      const timer = schedule(callback, delay, ...args);
      if (delay === 10) polling.resolve();
      return timer;
    });
    try {
      const offer = fixture.offer();
      await Promise.race([polling.promise, offer.then(() => { throw new Error('offer settled before polling the held gate'); })]);
      expect(fixture.claims()).toHaveLength(0);
      // Fire the startup timer before the polling continuation, while Date.now() still reads before the deadline.
      vi.advanceTimersByTime(500);
      await offer;
      expect(fixture.decline()).toMatchObject({ reason: 'skill pack store is busy', retryable: true });
      expect(fixture.claims()).toHaveLength(0);
    } finally {
      timers.mockRestore();
      wallClock.mockRestore();
      vi.useRealTimers();
      await gate.release();
    }
  });
});
