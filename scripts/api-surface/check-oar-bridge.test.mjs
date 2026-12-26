// Keep this check at root, outside package source and declaration build roots.
// It compares the published @botiverse/oar package types with BYOK runtime consumers.
// The SDK projection imports built protocol types, so run after `bun run build`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(import.meta.url);

test('the runtime SemVer comparator loads in strip-only Node', () => {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    "import { compareRuntimeSemver } from './packages/runtime/src/runtime/compare-runtime-semver.js'; " +
    "if (!(compareRuntimeSemver('0.2.1-rc.5', '0.2.1') < 0)) process.exitCode = 1;",
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('OAR suggested-versions re-export exposes the public npm API', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/worker/src/runtime/oar-suggested-versions.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.deepEqual(body.map(statement => {
    assert.equal(statement.type, 'ExportNamedDeclaration');
    return [statement.source?.value, statement.specifiers.map(({ local, exported }) => [local.name, exported.name])];
  }), [
    ['@botiverse/oar/suggested-versions', [
      ['SUGGESTED_VERSIONS_URL', 'SUGGESTED_RUNTIME_VERSIONS_URL'],
      ['suggestedVersions', 'suggestedRuntimeVersions'],
      ['parseSuggestedVersions', 'parseSuggestedRuntimeVersions'],
      ['checkSuggestedVersion', 'checkSuggestedVersion'],
    ]],
  ]);
});

test('published @botiverse/oar types match BYOK consumers', () => {
  const result = spawnSync(process.execPath, [
    path.join(path.dirname(require.resolve('typescript/package.json')), 'bin/tsc'),
    '--project', 'scripts/api-surface/tsconfig.oar-bridge.json',
    '--pretty', 'false',
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, [
    'Published OAR type drift: check scripts/api-surface/oar-bridge-types.ts.',
    result.error?.message,
    result.stdout,
    result.stderr,
  ].filter(Boolean).join('\n'));
});
