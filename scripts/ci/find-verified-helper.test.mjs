import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { findVerifiedRun, helperInputs } from './find-verified-helper.mjs';

test('every helper input exists', () => {
  for (const input of helperInputs) assert.ok(existsSync(new URL(`../../${input}`, import.meta.url)), input);
});

test('a run is reused only from main and only while no helper input changed since', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'verified-helper-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const commit = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
    git('add', '.'); git('commit', '--quiet', '-m', file);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet');
  const source = 'packages/platform/native/agent-memory-fs/src/main.rs';
  const before = commit(source, 'one');
  const built = commit(source, 'two');
  const artifact = (id, head_sha, created_at, run = {}, expired = false) =>
    ({ expired, created_at, workflow_run: { id, head_sha, head_branch: 'main', repository_id: 1, head_repository_id: 1, ...run } });
  const older = artifact(1, built, '2026-01-01T00:00:00Z');
  const newer = artifact(2, built, '2026-01-02T00:00:00Z');

  commit('packages/platform/scripts/check-agent-memory-helper-build.mjs', 'checked in every run');
  assert.equal(findVerifiedRun([older, newer], cwd), 2);
  assert.equal(findVerifiedRun([older, { ...newer, expired: true }], cwd), 1);
  assert.equal(findVerifiedRun([
    artifact(3, before, '2026-01-03T00:00:00Z'),
    artifact(4, built, '2026-01-04T00:00:00Z', { head_branch: 'topic' }),
    artifact(5, built, '2026-01-05T00:00:00Z', { head_repository_id: 2 }),
    artifact(6, 'f'.repeat(40), '2026-01-06T00:00:00Z'),
  ], cwd), undefined);

  commit(source, 'three');
  assert.equal(findVerifiedRun([older, newer], cwd), undefined);
});
