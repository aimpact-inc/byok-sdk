import { unlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SkillRegistry, SkillRegistryError } from '@byok-sdk/client';
import clientPackage from '@byok-sdk/client/package.json' with { type: 'json' };
import {
  compilePluginProfile, CompositionGenerationPublisher, pluginCapabilityDigest, pluginSnapshotStoreParticipant,
  snapshotPluginBundle, type CompiledPluginProfile,
} from '@byok-sdk/client/plugin-profile';
import type { ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import { CONFIGURED_SKILLS_MAX_ITEMS } from '@byok-sdk/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { CLOUDFLARE_CLI_SKILL_ID } from '../../watch/cf-cli.ts';
import { desktopPluginPolicy } from '../plugins/policy.ts';
import { readSkillsLibrary, SkillsController, type SkillsDaemon, type SkillsUsePolicy } from './skills-controller.ts';
import { SkillsDamagedError, skillsFile, skillsStore, type SkillsFile } from './skills-store.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'skills-controller-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'daemon');
  await mkdir(dataDir);
  return { root, dataDir, store: skillsStore(skillsFile(root)) };
}

async function folder(root: string, id: string): Promise<string> {
  const dir = path.join(root, id);
  await mkdir(dir);
  await writeFile(path.join(dir, 'SKILL.md'), `---
name: ${id}
description: Example skill
---

Example instructions.
`);
  return dir;
}

const noUsers: SkillsUsePolicy = { bots: () => [], active: () => [] };

async function start(store: ReturnType<typeof skillsStore>, dataDir: string, policy = noUsers) {
  const library = await readSkillsLibrary(store);
  const registry = new SkillRegistry(library.verified, { dataDir });
  const daemon: SkillsDaemon = {
    status: () => ({ skills: registry.status() }),
    reloadSkills: (skills, revision) => registry.reload(skills, revision),
  };
  const changed = vi.fn();
  const controller = new SkillsController(daemon, store, library, changed);
  controller.bindPolicy(policy);
  return { library, registry, controller, changed };
}

/** A local plugin with one Skill, compiled as approved: the generation a plugin publish hands the Skills controller. */
async function pluginWithSkill(root: string, hostSkillIds: readonly string[]): Promise<{ readonly profile: CompiledPluginProfile; readonly empty: CompiledPluginProfile }> {
  const bundle = path.join(root, 'plugin');
  await mkdir(path.join(bundle, 'skills', 'summary'), { recursive: true });
  const manifest = {
    schemaVersion: '1.0', id: 'local.creator.notes', name: 'Notes', version: '0.1.0', engines: { byok: '>=0.57.0 <1.0.0' },
    requires: ['skillSelection'], skills: [{ id: 'summary', path: './skills/summary/SKILL.md' }],
  } as unknown as ByokPluginManifest;
  await writeFile(path.join(bundle, 'byok.plugin.json'), JSON.stringify(manifest));
  await writeFile(path.join(bundle, 'skills', 'summary', 'SKILL.md'), '---\nname: summary\ndescription: Summarize notes.\n---\n\nSummarize the notes.\n');
  const captured = await snapshotPluginBundle(bundle, { trustDomain: 'local-creator' });
  if (!captured.ok) throw new Error(`snapshot failed: ${JSON.stringify(captured.issues)}`);
  const policy = desktopPluginPolicy({
    productId: 'desktop-test', profileId: 'profile-1', hostByokVersion: clientPackage.version, hostStorageRoot: root,
    reviewedReadBindings: [], reviewedSnapshotBindings: [], reservedSkillIds: hostSkillIds, reservedToolsetIds: [], reservedReportKinds: [],
  });
  const compiled = compilePluginProfile([{
    snapshot: captured.snapshot, priority: 0,
    approvalGrant: {
      pluginId: manifest.id, approvedVersion: manifest.version, approvedContentDigest: captured.snapshot.contentDigest,
      approvedCapabilityDigest: pluginCapabilityDigest(manifest), approvedNetworkHosts: [], approvedSecretRefsByToolset: {},
      approvedSlotIds: [], approvalRevision: 'approval-1', approvedFilesystem: { pluginData: 'none', taskWorkspace: 'none' },
      approvedBotsByToolset: {}, enabledRoutineIds: [],
    },
  }], policy);
  const empty = compilePluginProfile([], policy);
  if (!compiled.ok || !empty.ok) throw new Error('compile failed');
  return { profile: compiled.profile, empty: empty.profile };
}

const pack = { pack: 'uninstalled-pack' };
const packed = (count: number): SkillsFile['skills'] =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`skill-${i}`, pack]));

describe.runIf(process.env.CI === 'true')('Host skills controller', () => {
  it('reserves the Cloudflare CLI skill id before any Host source is registered', async () => {
    const { root, store, dataDir } = await fixture();
    const { controller, registry, changed } = await start(store, dataDir);
    const id = CLOUDFLARE_CLI_SKILL_ID;
    const skillDir = await folder(root, id);
    const { revision: expectedRevision } = await controller.list();

    await expect(controller.add({ id, path: skillDir, expectedRevision }))
      .resolves.toMatchObject({ ok: false, code: 'invalid_skill_id' });
    expect(await store.read()).toEqual({ schemaVersion: 1, skills: {} });
    expect(registry.status().configuredSkills).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });

  it('loads verified sources, lists broken references and checks Bot selections', async () => {
    const { root, store, dataDir } = await fixture();
    const ready = await folder(root, 'ready');
    const missing = path.join(root, 'missing');
    const saved: SkillsFile = { schemaVersion: 1, skills: { ready: { path: ready }, missing: { path: missing }, pack } };
    await store.write(saved);
    const policy: SkillsUsePolicy = {
      ...noUsers,
      bots: () => [
        { id: 'bot', name: 'Writer', archived: false, skills: ['ready', 'missing'] },
        { id: 'archive', name: 'Old Writer', archived: true, skills: ['ready'] },
      ],
    };
    const { library, controller } = await start(store, dataDir, policy);
    expect(library.saved).toEqual(saved);
    expect(library.verified).toEqual({ ready: { path: ready } });
    expect(library.broken).toMatchObject([
      { id: 'missing', status: 'missing', code: 'path_not_found', message: expect.any(String) },
      { id: 'pack', status: 'missing', code: 'pack_not_installed', message: expect.any(String) },
    ]);

    const view = await controller.list();
    expect(view.skills).toMatchObject([
      { ...library.broken[0], source: { path: missing }, usedByBots: [{ id: 'bot', name: 'Writer' }] },
      { ...library.broken[1], source: pack, usedByBots: [] },
      { id: 'ready', source: { path: ready }, status: 'verified', name: 'ready', description: 'Example skill',
        contentHash: expect.any(String), usedByBots: [{ id: 'bot', name: 'Writer' }] },
    ]);
    await expect(controller.checkBotSkills([], view.revision)).resolves.toBeUndefined();
    await expect(controller.checkBotSkills(['ready'], view.revision)).resolves.toBeUndefined();
    await expect(controller.checkBotSkills(['ready', 'missing', 'pack', '__proto__'], view.revision)).resolves.toMatchObject({
      ok: false, code: 'skill_not_verified', ids: ['missing', 'pack', '__proto__'],
    });
  });

  it.each([
    ['over the SDK limit', () => packed(CONFIGURED_SKILLS_MAX_ITEMS + 1)],
    ['an invalid own id', () => ({ ['__proto__']: pack })],
    ['a structurally invalid source', () => ({ invalid: { path: 'relative' } })],
  ] as const)('refuses startup and reload with %s and preserves the saved file', async (_label, sources) => {
    const { store, dataDir } = await fixture();
    const { controller, registry } = await start(store, dataDir);
    const initial = await controller.list();
    const before = registry.status().revision;
    await store.write({ schemaVersion: 1, skills: sources() });
    const bytes = await readFile(store.file, 'utf8');
    await expect(readSkillsLibrary(store)).rejects.toBeInstanceOf(SkillsDamagedError);
    await expect(controller.reload()).rejects.toBeInstanceOf(SkillsDamagedError);
    expect(await readFile(store.file, 'utf8')).toBe(bytes);
    expect(await controller.list()).toEqual(initial);
    expect(registry.status().revision).toBe(before);
  });

  it('lists a saved UNC source as invalid and excludes it from the verified library', async () => {
    const { store, dataDir } = await fixture();
    const source = { path: '//server.invalid/share' };
    await store.write({ schemaVersion: 1, skills: { remote: source } });
    const { controller, library } = await start(store, dataDir);
    expect(library.verified).toEqual({});
    expect((await controller.list()).skills.find(skill => skill.id === 'remote'))
      .toMatchObject({ status: 'invalid', code: 'path_unsafe', source });
  });

  it('marks a saved folder with a new unsafe filename invalid and continues to load other skills', async () => {
    const { root, store, dataDir } = await fixture();
    const unsafe = await folder(root, 'unsafe');
    const ready = await folder(root, 'ready');
    const saved = { schemaVersion: 1, skills: { unsafe: { path: unsafe }, ready: { path: ready } } } as const;
    await store.write(saved);
    const policy: SkillsUsePolicy = { ...noUsers, bots: () => [{ id: 'bot', name: 'Bot', archived: false, skills: ['unsafe'] }] };
    const { controller, registry } = await start(store, dataDir, policy);
    await writeFile(path.join(unsafe, 'bad file.md'), 'content');
    const bytes = await readFile(store.file, 'utf8');
    const loaded = await readSkillsLibrary(store);
    expect(loaded.verified).toEqual({ ready: { path: ready } });
    expect(loaded.broken).toMatchObject([{ id: 'unsafe', status: 'invalid', code: 'path_unsafe' }]);
    await expect(controller.reload()).resolves.toMatchObject({ ok: true });
    expect(registry.status().configuredSkills).toEqual(['ready']);
    expect((await controller.list()).skills).toMatchObject([
      { id: 'ready', status: 'verified' },
      { id: 'unsafe', status: 'invalid', code: 'path_unsafe', usedByBots: [{ id: 'bot', name: 'Bot' }] },
    ]);
    expect(await readFile(store.file, 'utf8')).toBe(bytes);
  });

  it('updates the revision when saved sources or broken results change without an SDK revision change', async () => {
    const { root, store, dataDir } = await fixture();
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    await mkdir(first);
    await mkdir(second);
    await store.write({ schemaVersion: 1, skills: { local: { path: first } } });
    const { controller, registry } = await start(store, dataDir);
    const sdkRevision = registry.status().revision;
    const initial = await controller.list();
    await store.write({ schemaVersion: 1, skills: { local: { path: second } } });
    await controller.reload();
    const moved = await controller.list();
    expect(moved.skills).toMatchObject([{ id: 'local', code: 'entry_missing', source: { path: second } }]);
    expect(moved.revision).not.toBe(initial.revision);

    await rm(second, { recursive: true });
    await controller.reload();
    const missing = await controller.list();
    expect(missing.skills).toMatchObject([{ id: 'local', status: 'missing', code: 'path_not_found' }]);
    expect(missing.revision).not.toBe(moved.revision);
    expect(registry.status().revision).toBe(sdkRevision);
  });

  it('refuses a stale remove when a missing folder becomes invalid without an SDK revision change', async () => {
    const { root, store, dataDir } = await fixture();
    const local = path.join(root, 'local');
    const saved = { schemaVersion: 1, skills: { local: { path: local } } } as const;
    await store.write(saved);
    const { controller, registry, changed } = await start(store, dataDir);
    const before = await controller.list();
    const sdkRevision = registry.status().revision;
    expect(before.skills).toMatchObject([{ id: 'local', status: 'missing', code: 'path_not_found' }]);

    await mkdir(local);
    await controller.reload();
    const after = await controller.list();
    expect(after.skills).toMatchObject([{ id: 'local', status: 'invalid', code: 'entry_missing' }]);
    expect(after.revision).not.toBe(before.revision);
    expect(registry.status().revision).toBe(sdkRevision);
    expect(changed).toHaveBeenCalledOnce();
    await expect(controller.remove({ id: 'local', expectedRevision: before.revision }))
      .resolves.toMatchObject({ ok: false, code: 'skill_library_revision_conflict' });
    expect(await store.read()).toEqual(saved);
    expect(await controller.reload()).toEqual({ ok: true, library: after });
    expect(changed).toHaveBeenCalledOnce();
  });

  it('queues reads and selection checks until an add commits and retains entries that go missing', async () => {
    const { root, store, dataDir } = await fixture();
    const prior = await folder(root, 'prior');
    const added = await folder(root, 'added');
    await store.write({ schemaVersion: 1, skills: { prior: { path: prior } } });
    let enterWrite!: () => void;
    const writing = new Promise<void>(resolve => { enterWrite = resolve; });
    let releaseWrite!: () => void;
    const canWrite = new Promise<void>(resolve => { releaseWrite = resolve; });
    const { controller } = await start({ ...store, async write(next) {
      enterWrite();
      await canWrite;
      await store.write(next);
    } }, dataDir);
    const { revision } = await controller.list();
    await rm(prior, { recursive: true });
    const result = controller.add({ id: 'added', path: added, expectedRevision: revision });
    await Promise.race([result, writing]);
    const pendingList = controller.list();
    const pendingCheck = controller.checkBotSkills(['added']);
    releaseWrite();
    await expect(result).resolves.toMatchObject({ ok: true });
    await expect(pendingList).resolves.toMatchObject({ skills: [
      { id: 'added', status: 'verified' }, { id: 'prior', status: 'missing', code: 'path_not_found' },
    ] });
    await expect(pendingCheck).resolves.toBeUndefined();
    expect((await store.read()).skills).toEqual({ added: { path: added }, prior: { path: prior } });
  });

  it.each([
    { id: '__proto__', count: 0, code: 'invalid_skill_id' },
    { id: 'missing', count: 0, code: 'path_not_found' },
    { id: 'overflow', count: CONFIGURED_SKILLS_MAX_ITEMS, code: 'skill_library_full' },
    { id: 'skill-0', count: 1, code: 'skill_already_saved' },
  ])('refuses add with $code before writing the file', async ({ id, count, code }) => {
    const { root, store, dataDir } = await fixture();
    const saved = { schemaVersion: 1, skills: packed(count) } as const;
    await store.write(saved);
    const { controller, registry } = await start(store, dataDir);
    const initial = await controller.list();
    const sdkRevision = registry.status().revision;
    await expect(controller.add({ id, path: path.join(root, 'absent'), expectedRevision: initial.revision }))
      .resolves.toMatchObject({ ok: false, code });
    expect(await controller.list()).toEqual(initial);
    expect(await store.read()).toEqual(saved);
    expect(registry.status().revision).toBe(sdkRevision);
  });

  it('locates a missing folder for a skill a Bot uses, and refuses a folder that does not verify or an id not saved (#2704)', async () => {
    const { root, store, dataDir } = await fixture();
    const moved = path.join(root, 'old-place');
    await store.write({ schemaVersion: 1, skills: { local: { path: moved } } });
    const policy: SkillsUsePolicy = { ...noUsers, bots: () => [{ id: 'writer', name: 'Writer', archived: false, skills: ['local'] }] };
    const { controller, changed } = await start(store, dataDir, policy);
    const before = await controller.list();
    expect(before.skills).toMatchObject([{ id: 'local', status: 'missing', usedByBots: [{ id: 'writer' }] }]);

    await expect(controller.locate({ id: 'local', path: path.join(root, 'absent'), expectedRevision: before.revision }))
      .resolves.toMatchObject({ ok: false, code: 'path_not_found' });
    await expect(controller.locate({ id: 'other', path: moved, expectedRevision: before.revision }))
      .resolves.toMatchObject({ ok: false, code: 'skill_not_saved' });
    expect(await controller.list()).toEqual(before);
    expect((await store.read()).skills).toEqual({ local: { path: moved } });

    const found = await folder(root, 'new-place');
    const result = await controller.locate({ id: 'local', path: found, expectedRevision: before.revision });
    expect(result).toMatchObject({ ok: true, library: { skills: [{ id: 'local', status: 'verified', source: { path: found }, usedByBots: [{ id: 'writer' }] }] } });
    expect((await store.read()).skills).toEqual({ local: { path: found } });
    await expect(controller.checkBotSkills(['local'])).resolves.toBeUndefined();
    expect(changed).toHaveBeenCalledOnce();
    await expect(controller.locate({ id: 'local', path: found, expectedRevision: before.revision }))
      .resolves.toMatchObject({ ok: false, code: 'skill_library_revision_conflict' });
  });

  it('refuses adding a UNC path before saving it', async () => {
    const { store, dataDir } = await fixture();
    const { controller } = await start(store, dataDir);
    const { revision } = await controller.list();
    await expect(controller.add({ id: 'remote', path: '\\\\server.invalid\\share', expectedRevision: revision }))
      .resolves.toMatchObject({ ok: false, code: 'path_unsafe' });
    await expect(readFile(store.file)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('returns the registry refusal if the added skill changes before the daemon reloads it', async () => {
    const { root, store, dataDir } = await fixture();
    const dir = await folder(root, 'local');
    const { controller, registry, changed } = await start(store, dataDir);
    const before = await controller.list();
    const sdkRevision = registry.status().revision;
    const reload = registry.reload.bind(registry);
    const drift = vi.spyOn(registry, 'reload').mockImplementationOnce((config, revision) => {
      unlinkSync(path.join(dir, 'SKILL.md'));
      return reload(config, revision);
    });
    onTestFinished(() => { drift.mockRestore(); });
    await expect(controller.add({ id: 'local', path: dir, expectedRevision: before.revision }))
      .resolves.toMatchObject({ ok: false, code: 'entry_missing' });
    expect(registry.status().revision).toBe(sdkRevision);
    expect(await controller.list()).toEqual(before);
    expect(await store.read()).toEqual({ schemaVersion: 1, skills: {} });
    expect(changed).not.toHaveBeenCalled();
  });

  it('refuses stale revisions for both edits and selection checks', async () => {
    const { root, store, dataDir } = await fixture();
    const ready = await folder(root, 'ready');
    await store.write({ schemaVersion: 1, skills: { ready: { path: ready } } });
    const { controller, registry } = await start(store, dataDir);
    const initial = await controller.list();
    const initialSdkRevision = registry.status().revision;
    await writeFile(path.join(ready, 'notes.md'), 'new content');
    await controller.reload();
    expect(registry.status().revision).not.toBe(initialSdkRevision);
    const refusal = { ok: false, code: 'skill_library_revision_conflict' };
    await expect(controller.add({ id: 'new', path: ready, expectedRevision: initial.revision })).resolves.toMatchObject(refusal);
    await expect(controller.remove({ id: 'ready', expectedRevision: initial.revision })).resolves.toMatchObject(refusal);
    await expect(controller.checkBotSkills([], initial.revision)).resolves.toMatchObject(refusal);
  });

  it('refuses removal for live Bots and active intents, then removes an unused reference without touching its folder', async () => {
    const { root, store, dataDir } = await fixture();
    const local = await folder(root, 'local');
    await store.write({ schemaVersion: 1, skills: { local: { path: local } } });
    const bots = [
      { id: 'bot', name: 'Editor', archived: false, skills: ['local'] },
      { id: 'old', name: 'Reviewer', archived: true, skills: ['local'] },
    ];
    const active = [{ botId: 'old', skills: ['local'] }];
    const { controller } = await start(store, dataDir, { bots: () => bots, active: () => active });
    const { revision } = await controller.list();
    await expect(controller.remove({ id: 'unknown', expectedRevision: revision }))
      .resolves.toMatchObject({ ok: false, code: 'skill_not_saved' });
    await expect(controller.remove({ id: 'local', expectedRevision: revision })).resolves.toMatchObject({
      ok: false, code: 'skill_in_use', bots: [{ id: 'bot', name: 'Editor' }, { id: 'old', name: 'Reviewer' }],
    });
    expect((await store.read()).skills).toEqual({ local: { path: local } });
    bots[0]!.archived = true;
    active.pop();
    const entry = path.join(local, 'SKILL.md');
    const contents = await readFile(entry, 'utf8');
    await expect(controller.remove({ id: 'local', expectedRevision: revision })).resolves.toMatchObject({
      ok: true, library: { skills: [] },
    });
    expect((await store.read()).skills).toEqual({});
    expect(await readFile(entry, 'utf8')).toBe(contents);
  });

  it('refuses reload that drops a saved id still used by a Bot and accepts the unchanged file once unused', async () => {
    const { store, dataDir } = await fixture();
    await store.write({ schemaVersion: 1, skills: { pack } });
    const bots = [{ id: 'bot', name: 'Writer', archived: false, skills: ['pack'] }];
    const { controller } = await start(store, dataDir, { ...noUsers, bots: () => bots });
    const initial = await controller.list();
    const edited = '{ "schemaVersion": 1, "skills": {} }\n';
    await writeFile(store.file, edited);
    await expect(controller.reload()).resolves.toMatchObject({ ok: false, code: 'skill_in_use', bots: [{ id: 'bot', name: 'Writer' }] });
    expect(await controller.list()).toEqual(initial);
    bots[0]!.archived = true;
    await expect(controller.reload()).resolves.toMatchObject({ ok: true, library: { skills: [] } });
    expect(await readFile(store.file, 'utf8')).toBe(edited);
  });

  it('keeps the plugin Skills when the person edits the library, and the library Skills when plugins switch (#3411)', async () => {
    const { root, store, dataDir } = await fixture();
    const { controller, registry, changed } = await start(store, dataDir);
    const { profile, empty } = await pluginWithSkill(root, controller.hostSkillIds());
    const publisher = new CompositionGenerationPublisher([pluginSnapshotStoreParticipant(), controller.pluginSkillsParticipant()]);
    expect(await publisher.publish(profile)).toMatchObject({ ok: true });
    expect(registry.status().configuredSkills).toEqual(['local.creator.notes.summary']);
    expect(changed).toHaveBeenCalled();

    const ready = await folder(root, 'ready');
    const { revision } = await controller.list();
    await expect(controller.add({ id: 'ready', path: ready, expectedRevision: revision })).resolves.toMatchObject({ ok: true });
    expect([...registry.status().configuredSkills].sort()).toEqual(['local.creator.notes.summary', 'ready']);
    // The library lists only the person's own Skills.
    expect((await controller.list()).skills.map(skill => skill.id)).toEqual(['ready']);
    // A plugin Skill's name cannot be saved to the library.
    const taken = await folder(root, 'taken');
    await expect(controller.add({ id: 'local.creator.notes.summary', path: taken, expectedRevision: (await controller.list()).revision }))
      .resolves.toMatchObject({ ok: false, code: 'skill_already_saved' });

    expect(await publisher.publish(empty)).toMatchObject({ ok: true });
    expect(registry.status().configuredSkills).toEqual(['ready']);
    const { revision: next } = await controller.list();
    await expect(controller.remove({ id: 'ready', expectedRevision: next })).resolves.toMatchObject({ ok: true });
    expect(registry.status().configuredSkills).toEqual([]);
  });

  it.each([false, true])('keeps the committed state when write fails with rollback failure = %s', async rollbackFails => {
    const { root, store, dataDir } = await fixture();
    const prior = await folder(root, 'prior');
    const added = await folder(root, 'added');
    const saved = { schemaVersion: 1, skills: { prior: { path: prior } } } as const;
    await store.write(saved);
    const writeError = new Error('write failed');
    const { controller, registry } = await start({ ...store, async write() {
      if (rollbackFails) await rm(prior, { recursive: true });
      throw writeError;
    } }, dataDir);
    const initial = await controller.list();
    const result = controller.add({ id: 'added', path: added, expectedRevision: initial.revision });
    if (rollbackFails) {
      await expect(result).rejects.toBeInstanceOf(AggregateError);
      await expect(result).rejects.toMatchObject({ errors: [writeError, expect.any(SkillRegistryError)] });
      await expect(controller.checkBotSkills(['prior'])).resolves.toMatchObject({ code: 'skill_library_revision_conflict' });
    } else {
      await expect(result).rejects.toBe(writeError);
      expect(registry.status().configuredSkills).toEqual(['prior']);
    }
    expect(await controller.list()).toEqual(initial);
    expect(await store.read()).toEqual(saved);
  });
});
