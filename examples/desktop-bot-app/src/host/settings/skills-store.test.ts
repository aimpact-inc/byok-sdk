import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { SkillsDamagedError, skillsFile, skillsStore, type SkillsFile } from './skills-store.ts';

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'host-skills-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return { root, store: skillsStore(skillsFile(root)) };
}

describe.runIf(process.env.CI === 'true')('Host skills store', () => {
  it('returns an empty library without creating the file when it is missing', async () => {
    const { root, store } = await fixture();
    expect(await store.read()).toEqual({ schemaVersion: 1, skills: {} });
    expect(await readdir(root)).toEqual([]);
  });

  it('round-trips folder references and replaces the library on write', async () => {
    const { root, store } = await fixture();
    const file = path.join(root, 'host', 'skills.json');
    const next: SkillsFile = {
      schemaVersion: 1,
      skills: { local: { path: path.join(root, 'uninstalled-skill') } },
    };
    await store.write(next);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(next);
    expect(await skillsStore(file).read()).toEqual(next);

    const empty = { schemaVersion: 1, skills: {} } as const;
    await store.write(empty);
    expect(await skillsStore(file).read()).toEqual(empty);
  });

  it('passes through envelope contents for the SDK registry to validate', async () => {
    const { store } = await fixture();
    const persisted = { schemaVersion: 1, skills: { 'invalid ID': { path: 'relative', pack: '' } } };
    await mkdir(path.dirname(store.file));
    await writeFile(store.file, JSON.stringify(persisted));
    expect(await store.read()).toEqual(persisted);
  });

  it.each([
    ['invalid JSON', '{'],
    ['a non-object envelope', 'null'],
    ['an unsupported version', '{"schemaVersion":2,"skills":{}}'],
    ['a non-record library', '{"schemaVersion":1,"skills":[]}'],
    ['an extra envelope field', '{"schemaVersion":1,"skills":{},"extra":true}'],
  ])('rejects %s and preserves the file', async (_label, contents) => {
    const { store } = await fixture();
    await mkdir(path.dirname(store.file));
    await writeFile(store.file, contents);
    await expect(store.read()).rejects.toThrow(SkillsDamagedError);
    expect(await readFile(store.file, 'utf8')).toBe(contents);
  });

  it('propagates filesystem read errors other than a missing file', async () => {
    const { store } = await fixture();
    await mkdir(store.file, { recursive: true });
    await expect(store.read()).rejects.toMatchObject({ code: 'EISDIR' });
  });

  it('cleans up the temporary file when the replacement fails', async () => {
    const { store } = await fixture();
    await mkdir(store.file, { recursive: true });
    await expect(store.write({ schemaVersion: 1, skills: {} })).rejects.toThrow();
    expect(await readdir(path.dirname(store.file))).toEqual(['skills.json']);
  });
});
