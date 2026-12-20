import { chmodSync, cpSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RequiredSkillsSchema } from '@byok-sdk/protocol';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import type { Daemon } from '../daemon/create-daemon.js';
import { SkillRegistry, SkillRegistryError, SkillRevisionConflictError } from '../daemon/skill-registry.js';
import {
  compilePluginProfile, CompositionGenerationPublisher, pluginDaemonSkillsParticipant, PluginDaemonSkillsError,
  pluginSnapshotDigest, pluginSnapshotStoreParticipant, snapshotPluginBundle, type CompilePluginProfileResult,
  type CompositionGenerationParticipant, type HostPluginPolicy, type PluginBundleSnapshot, type PluginSkillsDaemon,
} from '../plugin-profile/index.js';
import type { SkillSource } from '../types.js';
import {
  copyBundle, FIXTURES, grantFor, issuesOf, policyFor, profileOf, registryDaemon, snapshotOf, tempRoot, writeSkill,
  type TempRoot,
} from './plugin-profile-support.js';

const PLAYBOOK = 'local.creator.renewal-playbook';

let tmp: TempRoot;
beforeEach(() => {
  tmp = tempRoot();
});
afterEach(() => {
  tmp.cleanup();
});

/** A copy of the Skill library plugin, optionally edited, ready to capture. */
function library(edit?: (manifest: Record<string, any>) => void, prepare?: (directory: string) => void): string {
  const directory = copyBundle('skill-library', tmp.root, edit);
  prepare?.(directory);
  return directory;
}

function compile(snapshots: readonly PluginBundleSnapshot[], overrides: Partial<HostPluginPolicy> = {}): CompilePluginProfileResult {
  return compilePluginProfile(
    snapshots.map(snapshot => ({ snapshot, approvalGrant: grantFor(snapshot), priority: 0 })),
    policyFor(tmp.root, overrides),
  );
}

describe('plugin Skill content', () => {
  it('captures a Skill folder whole and points the daemon at each Skill in the store', async () => {
    const snapshot = await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator');
    expect(snapshot.files.map(file => file.path)).toEqual([
      'byok.plugin.json',
      'skills/glossary/LICENSE.txt', 'skills/glossary/SKILL.md',
      'skills/playbook/SKILL.md', 'skills/playbook/clauses.json', 'skills/playbook/notes.txt',
      'skills/playbook/rates.csv', 'skills/playbook/reference/terms.md',
      'skills/tone/SKILL.md',
    ]);
    const profile = profileOf(compile([snapshot]));
    const stored = path.join(profile.snapshotStoreRoot, snapshot.contentDigest, 'skills');
    expect(profile.daemonSkills).toEqual({
      [`${PLAYBOOK}.playbook`]: { path: path.join(stored, 'playbook') },
      [`${PLAYBOOK}.tone`]: { path: path.join(stored, 'tone', 'SKILL.md') },
      [`${PLAYBOOK}.glossary`]: { path: path.join(stored, 'glossary') },
    });
  });

  const write = (file: string, content: string | Uint8Array) => (directory: string) => writeFileSync(path.join(directory, file), content);
  const refused: readonly (readonly [string, (directory: string) => void, string, string, string])[] = [
    ['a script', write('skills/playbook/fetch.sh', 'curl https://example.com\n'), 'skill_executable_forbidden', '/skills/0', 'skills/playbook/fetch.sh'],
    ['a file with no plain-text extension', write('skills/playbook/reference/Makefile', 'all:\n'), 'skill_executable_forbidden', '/skills/0', 'skills/playbook/reference/Makefile'],
    ['Markdown that starts with #!', write('skills/playbook/reference/terms.md', '#!/bin/sh\necho hi\n'), 'skill_executable_forbidden', '/skills/0', 'skills/playbook/reference/terms.md'],
    ['a text file that starts with #! after a byte order mark', write('skills/glossary/LICENSE.txt', '\uFEFF#!/usr/bin/env node\n'), 'skill_executable_forbidden', '/skills/2', 'skills/glossary/LICENSE.txt'],
    ['a frontmatter field outside name, description and license',
      directory => writeSkill(path.join(directory, 'skills/glossary'), 'renewal-glossary', ['allowed-tools: Bash']),
      'skill_frontmatter_forbidden_field', '/skills/2', 'allowed-tools'],
    ['a SKILL.md with no frontmatter', write('skills/tone/SKILL.md', '# Renewal tone\n'), 'manifest_invalid_schema', '/skills/1', 'skills/tone/SKILL.md'],
    ['a SKILL.md with no description', write('skills/tone/SKILL.md', '---\nname: renewal-tone\n---\n'), 'manifest_invalid_schema', '/skills/1', 'description'],
    ['a SKILL.md that is not UTF-8', write('skills/playbook/SKILL.md', new Uint8Array([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0x0a])), 'manifest_invalid_schema', '/skills/0', 'skills/playbook/SKILL.md'],
  ];
  it.each(refused)('refuses a Skill holding %s', async (_, prepare, code, pointer, named) => {
    const snapshot = await snapshotOf(library(undefined, prepare), 'local-creator');
    const result = compile([snapshot]);
    expect(result).toMatchObject({ ok: false, status: 'invalid', failedPluginId: PLAYBOOK });
    expect(issuesOf(result)).toEqual([{ code, pointer }]);
    expect(result.ok ? '' : result.issues[0]!.detail).toContain(named);
  });

  it('counts every file under a Skill folder as the Skill\'s, whatever else declared it', async () => {
    const directory = library(manifest => {
      manifest.requires.push('mcpHub', 'runtime.byokNode');
      manifest.toolsets = [{ id: 'helper', transport: 'stdio', runtime: 'byok-node', entry: './skills/playbook/helper.mjs' }];
    }, write('skills/playbook/helper.mjs', 'export {};\n'));
    const result = compile([await snapshotOf(directory, 'local-creator')]);
    expect(issuesOf(result)).toEqual([{ code: 'skill_executable_forbidden', pointer: '/skills/0' }]);
  });

  it('refuses a Skill file marked executable while capturing, where the mode is visible', async () => {
    const marked = [['skills/playbook/reference/terms.md', 0o755, '/skills/0'], ['skills/tone/SKILL.md', 0o641, '/skills/1']] as const;
    for (const [file, mode, pointer] of marked) {
      const result = await snapshotPluginBundle(library(undefined, directory => chmodSync(path.join(directory, file), mode)), { trustDomain: 'local-creator' });
      expect(result).toMatchObject({ ok: false, issues: [{ code: 'skill_executable_forbidden', pointer }] });
      expect(result.ok ? '' : result.issues[0]!.detail).toContain(file);
    }
  });

  it('refuses links in or out of a Skill folder', async () => {
    const outside = path.join(tmp.root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'terms.md'), '# Somewhere else\n');
    const cases: readonly (readonly [(directory: string) => void, string])[] = [
      [directory => symlinkSync(path.join(outside, 'terms.md'), path.join(directory, 'skills/playbook/extra.md')), '/skills/0/path'],
      [directory => {
        rmSync(path.join(directory, 'skills/playbook/reference'), { recursive: true });
        symlinkSync(outside, path.join(directory, 'skills/playbook/reference'));
      }, '/skills/0/path'],
      // Inside the bundle, but outside the Skill folder.
      [directory => symlinkSync('../../tone/SKILL.md', path.join(directory, 'skills/playbook/reference/tone.md')), '/skills/0/path'],
      [directory => {
        const real = path.join(tmp.root, `glossary-${path.basename(directory)}`);
        cpSync(path.join(directory, 'skills/glossary'), real, { recursive: true });
        rmSync(path.join(directory, 'skills/glossary'), { recursive: true });
        symlinkSync(real, path.join(directory, 'skills/glossary'));
      }, '/skills/2/path'],
    ];
    for (const [prepare, pointer] of cases) {
      expect(await snapshotPluginBundle(library(undefined, prepare), { trustDomain: 'local-creator' }))
        .toMatchObject({ ok: false, issues: [{ code: 'manifest_path_escape', pointer }] });
    }
  });

  it('requires SKILL.md, when capturing and again when compiling the bytes', async () => {
    const missing = library(undefined, directory => rmSync(path.join(directory, 'skills/playbook/SKILL.md')));
    expect(await snapshotPluginBundle(missing, { trustDomain: 'local-creator' }))
      .toMatchObject({ ok: false, issues: [{ code: 'manifest_unresolved_reference', pointer: '/skills/0/path' }] });

    const snapshot = await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator');
    const files = snapshot.files.filter(file => file.path !== 'skills/playbook/SKILL.md');
    const assembled = { ...snapshot, files, contentDigest: pluginSnapshotDigest(files) };
    expect(issuesOf(compile([assembled]))).toEqual([{ code: 'manifest_unresolved_reference', pointer: '/skills/0/path' }]);
  });
});

describe('plugin Skill IDs and limits', () => {
  it('gives each routine global Skill IDs: its own first, then the plugin defaults, each once', async () => {
    const profile = profileOf(compile([await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator')]));
    expect(profile.routines.map(routine => [routine.routineId, routine.requiredSkills])).toEqual([
      [`${PLAYBOOK}/weekly-review`, [`${PLAYBOOK}.tone`, `${PLAYBOOK}.playbook`, `${PLAYBOOK}.glossary`]],
      [`${PLAYBOOK}/monthly-digest`, [`${PLAYBOOK}.playbook`, `${PLAYBOOK}.glossary`]],
    ]);
    for (const routine of profile.routines) {
      expect(RequiredSkillsSchema.safeParse(routine.requiredSkills).success).toBe(true);
      for (const skill of routine.requiredSkills ?? []) expect(profile.daemonSkills).toHaveProperty([skill]);
    }

    // With no defaults, a routine that names no Skill requires none, and says nothing.
    const optedOut = await snapshotOf(library(manifest => {
      for (const skill of manifest.skills) skill.defaultForPluginRoutines = false;
    }), 'local-creator');
    const [weekly, monthly] = profileOf(compile([optedOut])).routines;
    expect(weekly!.requiredSkills).toEqual([`${PLAYBOOK}.tone`, `${PLAYBOOK}.playbook`]);
    expect(monthly).not.toHaveProperty('requiredSkills');
  });

  it('keeps a routine within 16 Skills', async () => {
    const ids = Array.from({ length: 17 }, (_, index) => `s${index}`);
    const declare = (count: number) => (manifest: Record<string, any>) => {
      manifest.skills = ids.slice(0, count).map(id => ({ id, path: `./skills/many/${id}` }));
      manifest.routines = [{ ...manifest.routines[0], requiredSkills: ids.slice(0, count).reverse() }];
    };
    const writeAll = (directory: string) => ids.forEach(id => writeSkill(path.join(directory, 'skills/many', id), id));

    const sixteen = profileOf(compile([await snapshotOf(library(declare(16), writeAll), 'local-creator')]));
    expect(sixteen.routines[0]!.requiredSkills).toEqual(ids.slice(0, 16).reverse().map(id => `${PLAYBOOK}.${id}`));
    // A plugin declares at most 16 Skills and a routine requires only declared ones, so the merge never passes 16.
    const seventeen = await snapshotPluginBundle(library(declare(17), writeAll), { trustDomain: 'local-creator' });
    expect(seventeen.ok ? [] : seventeen.issues.map(issue => ({ code: issue.code, pointer: issue.pointer }))).toEqual([
      { code: 'manifest_invalid_schema', pointer: '/skills' },
      { code: 'manifest_invalid_schema', pointer: '/routines/0/requiredSkills' },
    ]);
  });

  it('counts the Host\'s own Skills toward the daemon\'s 64', async () => {
    const snapshot = await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator');
    const host = (count: number) => new Set(Array.from({ length: count }, (_, index) => `host.skill-${index}`));
    expect(compile([snapshot], { reservedHostSkillIds: host(61) })).toMatchObject({ ok: true });
    expect(issuesOf(compile([snapshot], { reservedHostSkillIds: host(62) })))
      .toEqual([{ code: 'skill_registry_capacity_exceeded', pointer: '/skills/2' }]);
  });
});

describe('pluginDaemonSkillsParticipant', () => {
  it('accepts the daemon a Host already has', () => {
    expectTypeOf<Daemon>().toExtend<PluginSkillsDaemon>();
  });

  /** One Host Skill of the Host's own, on disk. */
  function hostSkills(): Record<string, SkillSource> {
    const folder = path.join(tmp.root, 'host-skills', 'notes');
    writeSkill(folder, 'notes');
    return { 'host.notes': { path: folder } };
  }

  function publisherFor(
    daemon: PluginSkillsDaemon, host: () => Readonly<Record<string, SkillSource>>, ...after: CompositionGenerationParticipant[]
  ): CompositionGenerationPublisher {
    return new CompositionGenerationPublisher([
      pluginSnapshotStoreParticipant(), pluginDaemonSkillsParticipant({ daemon, hostSkills: host }), ...after,
    ]);
  }

  /** A participant listed after the Skills that can be told to fail its commit. */
  function late(fail: () => boolean): CompositionGenerationParticipant {
    return {
      name: 'late',
      async prepare() {
        return {
          commit: async () => {
            if (fail()) throw new Error('late cannot commit');
          },
          rollback: async () => {},
          discard: async () => {},
        };
      },
    };
  }

  /** The library plugin with one Skill's text changed: same access, new bytes. */
  async function edited(): Promise<PluginBundleSnapshot> {
    return snapshotOf(library(undefined, directory => writeFileSync(path.join(directory, 'skills/playbook/notes.txt'), 'Contract:\n')), 'local-creator');
  }

  it('reloads the Host\'s Skills and the generation\'s together, only at commit', async () => {
    const host = hostSkills();
    const registry = new SkillRegistry(host);
    const { daemon, reloads } = registryDaemon(registry);
    const reserved = { reservedHostSkillIds: new Set(Object.keys(host)) };
    const snapshot = await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator');
    const publisher = publisherFor(daemon, () => host);
    const initial = registry.status().revision;

    expect(await publisher.publish(profileOf(compile([snapshot], reserved)))).toMatchObject({ ok: true, generation: { sequence: 1 } });
    expect(reloads).toEqual([initial]);
    expect(registry.status().configuredSkills).toEqual([
      'host.notes', `${PLAYBOOK}.glossary`, `${PLAYBOOK}.playbook`, `${PLAYBOOK}.tone`,
    ]);
    const playbook = registry.snapshot().skills.get(`${PLAYBOOK}.playbook`);
    expect(playbook?.name).toBe('renewal-playbook');
    expect(playbook?.files.map(file => file.path)).toEqual(['SKILL.md', 'clauses.json', 'notes.txt', 'rates.csv', 'reference/terms.md']);

    // A generation without the plugin leaves the Host's own Skills.
    expect(await publisher.publish(profileOf(compile([], reserved)))).toMatchObject({ ok: true, generation: { sequence: 2 } });
    expect(registry.status().configuredSkills).toEqual(['host.notes']);
    expect(reloads).toHaveLength(2);
  });

  it('keeps the previous Skills when the registry refuses the reload', async () => {
    const host = hostSkills();
    const registry = new SkillRegistry(host);
    const { daemon } = registryDaemon(registry);
    const reserved = { reservedHostSkillIds: new Set(Object.keys(host)) };
    let current: Record<string, SkillSource> = host;
    const publisher = publisherFor(daemon, () => current);
    const first = await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator');
    expect(await publisher.publish(profileOf(compile([first], reserved)))).toMatchObject({ ok: true });
    const published = registry.status();

    // The Host's own Skill folder is gone by the next publish, so the registry refuses the whole set.
    current = { 'host.notes': { path: path.join(tmp.root, 'host-skills', 'gone') } };
    const second = await edited();
    const result = await publisher.publish(profileOf(compile([second], reserved)));
    expect(result).toMatchObject({ ok: false, reason: 'commit-failed', participant: 'daemon-skills', error: expect.any(SkillRegistryError) });
    expect(result).toMatchObject({ error: { code: 'path_not_found' } });
    expect(registry.status()).toEqual(published);
    expect(publisher.current?.sequence).toBe(1);
    // The new snapshot folder was removed with the failed generation.
    expect(readdirSync(path.join(tmp.root, 'snapshots'))).toEqual([first.contentDigest]);
  });

  it('keeps the previous Skills when the Host changed the daemon\'s Skills after prepare', async () => {
    const host = hostSkills();
    const registry = new SkillRegistry(host);
    const { daemon } = registryDaemon(registry);
    const drafts = path.join(tmp.root, 'host-skills', 'drafts');
    writeSkill(drafts, 'drafts');
    let interfere = false;
    // The Host's own Skill library reloads the daemon while the generation is between prepare and commit.
    const hostLibrary: CompositionGenerationParticipant = {
      name: 'host-library',
      async prepare() {
        if (interfere) registry.reload({ ...host, 'host.drafts': { path: drafts } }, registry.status().revision);
        return { commit: async () => {}, rollback: async () => {}, discard: async () => {} };
      },
    };
    const reserved = { reservedHostSkillIds: new Set(Object.keys(host)) };
    const publisher = publisherFor(daemon, () => host, hostLibrary);
    expect(await publisher.publish(profileOf(compile([await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator')], reserved))))
      .toMatchObject({ ok: true });

    interfere = true;
    const result = await publisher.publish(profileOf(compile([await edited()], reserved)));
    expect(result).toMatchObject({
      ok: false, reason: 'commit-failed', participant: 'daemon-skills', error: expect.any(SkillRevisionConflictError),
    });
    expect(publisher.current?.sequence).toBe(1);
    expect(registry.status().configuredSkills).toEqual(['host.drafts', 'host.notes']);
  });

  it('restores the previous Skills when a later participant cannot commit', async () => {
    const host = hostSkills();
    const registry = new SkillRegistry(host);
    const { daemon, reloads } = registryDaemon(registry);
    const reserved = { reservedHostSkillIds: new Set(Object.keys(host)) };
    let failing = false;
    const publisher = publisherFor(daemon, () => host, late(() => failing));
    expect(await publisher.publish(profileOf(compile([await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator')], reserved))))
      .toMatchObject({ ok: true });
    const published = registry.status();

    failing = true;
    expect(await publisher.publish(profileOf(compile([], reserved))))
      .toMatchObject({ ok: false, reason: 'commit-failed', participant: 'late' });
    expect(reloads).toHaveLength(3);
    expect(registry.status()).toEqual(published);
    expect(publisher.current?.sequence).toBe(1);
  });

  it('refuses Skills that cannot join the Host\'s own before reloading anything', async () => {
    const host = hostSkills();
    const registry = new SkillRegistry(host);
    const { daemon, reloads } = registryDaemon(registry);
    // Compiled before the Host took these IDs, so only the publish can notice.
    const profile = profileOf(compile([await snapshotOf(path.join(FIXTURES, 'skill-library'), 'local-creator')]));

    const clash = await publisherFor(daemon, () => ({ ...host, [`${PLAYBOOK}.tone`]: host['host.notes']! })).publish(profile);
    expect(clash).toMatchObject({ ok: false, reason: 'prepare-failed', participant: 'daemon-skills', error: expect.any(PluginDaemonSkillsError) });
    expect(clash).toMatchObject({ error: { code: 'manifest_cross_plugin_conflict' } });
    const many = Object.fromEntries(Array.from({ length: 62 }, (_, index) => [`host.skill-${index}`, { path: path.join(tmp.root, `unused-${index}`) }]));
    const full = await publisherFor(daemon, () => many).publish(profile);
    expect(full).toMatchObject({ ok: false, reason: 'prepare-failed', participant: 'daemon-skills', error: expect.any(PluginDaemonSkillsError) });
    expect(full).toMatchObject({ error: { code: 'skill_registry_capacity_exceeded' } });
    expect(reloads).toEqual([]);
    expect(registry.status().configuredSkills).toEqual(['host.notes']);
  });
});
