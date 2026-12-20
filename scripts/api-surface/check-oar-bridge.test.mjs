// Keep this check at root, outside package source and declaration build roots.
// It compares the private JS/declaration bridge with vendor and SDK source types.
// The SDK projection imports built protocol types, so run after `bun run build`.
// The bridge is outside the API golden. New type exports need explicit checks.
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

test('OAR host seam JS bridge re-exports the checked vendored host scope API', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/client/src/runtime/oar-host.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.deepEqual(body.map(statement => {
    assert.equal(statement.type, 'ExportNamedDeclaration');
    return [statement.source?.value, statement.specifiers.map(({ local, exported }) => [local.name, exported.name])];
  }), [
    ['../../vendor/oar/shared/byok-host.js', [
      ['runWithByokOarHost', 'runWithByokOarHost'],
      ['currentByokHost', 'currentByokHost'],
      ['requireByokHost', 'requireByokHost'],
    ]],
  ]);
});

test('OAR JS bridge re-exports the checked vendored codexSession and SessionNotFoundError', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/client/src/runtime/codex-session-runtime.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.equal(body.length, 8, 'OAR JS bridge must have exactly eight checked re-exports');
  const reexports = body.map((statement) => {
    assert.equal(statement.type, 'ExportNamedDeclaration');
    return [
      statement.source?.value,
      statement.specifiers.map(({ local, exported }) => [local.name, exported.name]),
    ];
  });
  assert.deepEqual(reexports, [
    ['../../vendor/oar/runtimes/codex/app-server-client.js', [['startAppServerClient', 'startAppServerClient']]],
    ['../../vendor/oar/runtimes/codex/session.js', [['codexSession', 'codexSession']]],
    ['../../vendor/oar/contracts/session-not-found-error.js', [['SessionNotFoundError', 'SessionNotFoundError']]],
    ['../../vendor/oar/contracts/session-unavailable-error.js', [['SessionUnavailableError', 'SessionUnavailableError']]],
    ['../../vendor/oar/contracts/runtime-failure-error.js', [['RuntimeFailureError', 'RuntimeFailureError']]],
    ['../../vendor/oar/contracts/errors.js', [['UnsupportedOptionError', 'UnsupportedOptionError']]],
    ['../../vendor/oar/contracts/model-confirmation-error.js', [['ModelConfirmationError', 'ModelConfirmationError']]],
    ['../../vendor/oar/runtimes/codex/session.js', [['codexSessionCapabilities', 'codexSessionCapabilities']]],
  ]);
});

test('the runtime SemVer comparator loads in strip-only Node', () => {
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    "import { compareRuntimeSemver } from './packages/client/src/runtime/compare-runtime-semver.js'; " +
    "if (!(compareRuntimeSemver('0.2.1-rc.5', '0.2.1') < 0)) process.exitCode = 1;",
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('OAR suggested-versions bridge re-exports the checked vendored API', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/client/src/runtime/oar-suggested-versions.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.deepEqual(body.map(statement => {
    assert.equal(statement.type, 'ExportNamedDeclaration');
    return [statement.source?.value, statement.specifiers.map(({ local, exported }) => [local.name, exported.name])];
  }), [
    ['../../vendor/oar/suggested-versions.js', [
      ['SUGGESTED_VERSIONS_URL', 'SUGGESTED_RUNTIME_VERSIONS_URL'],
      ['suggestedVersions', 'suggestedRuntimeVersions'],
      ['parseSuggestedVersions', 'parseSuggestedRuntimeVersions'],
      ['checkSuggestedVersion', 'checkSuggestedVersion'],
    ]],
  ]);
});

test('OAR process-tree JS bridge re-exports the checked vendored functions', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/client/src/runtime/oar-process-tree.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  assert.deepEqual(body.map(statement => {
    assert.equal(statement.type, 'ExportNamedDeclaration');
    return [statement.source?.value, statement.specifiers.map(({ local, exported }) => [local.name, exported.name])];
  }), [
    ['../../vendor/oar/shared/executable/process-tree.js', [
      ['descendantsOf', 'descendantsOf'], ['killEntries', 'killEntries'], ['observeProcessTable', 'observeProcessTable'],
      ['parseProcessPs', 'parseProcessPs'], ['readProcessTable', 'readProcessTable'],
    ]],
    ['../../vendor/oar/shared/executable/pipe-close.js', [['PIPE_CLOSE_MS', 'PIPE_CLOSE_MS'], ['closePipesAfterExit', 'closePipesAfterExit']]],
    ['../../vendor/oar/shared/executable/query.js', [['withQueryDeadline', 'withQueryDeadline']]],
  ]);
});

test('ACP JS bridge re-exports the checked vendored and BYOK values', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/client/src/runtime/acp-session-runtime.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const imports = body.filter(s => s.type === 'ImportDeclaration').map(s => [
    s.source.value,
    s.specifiers.map(({ imported, local }) => [imported.name, local.name]),
  ]);
  assert.deepEqual(imports, [
    ['../../vendor/oar/runtimes/antigravity/session.js', [['antigravityAcpProfile', 'antigravityAcpProfile']]],
    ['../../vendor/oar/runtimes/grok/options.js', [['grokSessionCapabilities', 'oarGrokSessionCapabilities']]],
    ['../../vendor/oar/runtimes/opencode/options.js', [['opencodeSessionCapabilities', 'oarOpencodeSessionCapabilities']]],
  ]);
  const reexports = body.filter(s => s.type === 'ExportNamedDeclaration' && s.source !== null).map((statement) => [
    statement.source.value,
    statement.specifiers.map(({ local, exported }) => [local.name, exported.name]),
  ]);
  assert.deepEqual(reexports, [
    ['../../vendor/oar/shared/acp/errors.js', [['AcpError', 'AcpError']]],
    ['../../vendor/oar/contracts/session-not-found-error.js', [['SessionNotFoundError', 'SessionNotFoundError']]],
    ['../../vendor/oar/contracts/runtime-failure-error.js', [['RuntimeFailureError', 'RuntimeFailureError']]],
    ['../../vendor/oar/contracts/errors.js', [['UnsupportedOptionError', 'UnsupportedOptionError']]],
    ['../../vendor/oar/contracts/model-confirmation-error.js', [['ModelConfirmationError', 'ModelConfirmationError']]],
    ['../../vendor/oar/runtimes/grok/session.js', [['grokSession', 'grokSession']]],
    ['../../vendor/oar/runtimes/antigravity/session.js', [['antigravitySession', 'antigravitySession']]],
    ['../../vendor/oar/runtimes/opencode/session.js', [['opencodeSession', 'opencodeSession']]],
    ['./cursor-acp-profile.js', [['cursorSession', 'cursorSession']]],
    ['./cursor-list-models.js', [['cursorListModels', 'cursorListModels']]],
    ['../../vendor/oar/contracts/session-unavailable-error.js', [['SessionUnavailableError', 'SessionUnavailableError']]],
    ['../../vendor/oar/runtimes/grok/list-models.js', [['grokListModels', 'grokListModels']]],
    ['../../vendor/oar/runtimes/grok/account-usage.js', [['grokAccountUsage', 'grokAccountUsage']]],
    ['../../vendor/oar/runtimes/antigravity/list-models.js', [['antigravityListModels', 'antigravityListModels']]],
  ]);
  const localExports = body.filter(s => s.type === 'ExportNamedDeclaration' && s.source === null)
    .flatMap(s => s.declaration.declarations.map(d => d.id.name));
  assert.deepEqual(localExports, ['antigravitySessionCapabilities', 'grokSessionCapabilities', 'opencodeSessionCapabilities']);
});

test('OAR dsh JS bridge re-exports the checked vendored values', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/client/src/runtime/dsh-session-runtime.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const reexports = body.map((statement) => {
    assert.equal(statement.type, 'ExportNamedDeclaration');
    return [
      statement.source?.value,
      statement.specifiers.map(({ local, exported }) => [local.name, exported.name]),
    ];
  });
  assert.deepEqual(reexports, [
    ['../../vendor/oar/runtimes/dsh/mcp.js', [['dshMcpConfigs', 'dshMcpConfigs']]],
    ['../../vendor/oar/runtimes/dsh/session.js', [['dshSession', 'dshSession']]],
    ['../../vendor/oar/contracts/session-not-found-error.js', [['SessionNotFoundError', 'SessionNotFoundError']]],
    ['../../vendor/oar/contracts/runtime-failure-error.js', [['RuntimeFailureError', 'RuntimeFailureError']]],
    ['../../vendor/oar/contracts/errors.js', [['UnsupportedOptionError', 'UnsupportedOptionError']]],
    ['../../vendor/oar/contracts/model-confirmation-error.js', [['ModelConfirmationError', 'ModelConfirmationError']]],
    ['../../vendor/oar/contracts/session-unavailable-error.js', [['SessionUnavailableError', 'SessionUnavailableError']]],
    ['../../vendor/oar/runtimes/dsh/session.js', [['dshSessionCapabilities', 'dshSessionCapabilities']]],
  ]);
});

test('OAR failure JS bridge re-exports the checked vendored failure tables', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/client/src/runtime/oar-failure-runtime.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const reexports = body.map((statement) => {
    assert.equal(statement.type, 'ExportNamedDeclaration');
    return [
      statement.source?.value,
      statement.specifiers.map(({ local, exported }) => [local.name, exported.name]),
    ];
  });
  assert.deepEqual(reexports, [
    ['../../vendor/oar/shared/failure-class.js', [['failureFromStatus', 'failureFromStatus']]],
  ]);
});

test('OAR Claude JS bridge re-exports the checked stream-json session and Claude projection', () => {
  const source = readFileSync(path.join(repoRoot, 'packages/client/src/runtime/claude-session-runtime.js'), 'utf8');
  const { body } = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
  const reexports = body.map((statement) => {
    assert.equal(statement.type, 'ExportNamedDeclaration');
    return [statement.source?.value, statement.specifiers.map(({ local, exported }) => [local.name, exported.name])];
  });
  assert.deepEqual(reexports, [
    ['../../vendor/oar/shared/stream-json/session.js', [['streamJsonSession', 'streamJsonSession']]],
    ['../../vendor/oar/runtimes/claude/projection.js', [
      ['claudeProjectionProfile', 'claudeProjectionProfile'], ['initialClaudeProjection', 'initialClaudeProjection'], ['resumedClaudeProjection', 'resumedClaudeProjection'],
    ]],
    ['../../vendor/oar/shared/credential-redactor.js', [['sessionCredentialRedactor', 'sessionCredentialRedactor']]],
    ['../../vendor/oar/shared/stream-json/session.js', [['claudeSessionCapabilities', 'claudeSessionCapabilities']]],
    ['../../vendor/oar/runtimes/claude/service-tier.js', [
      ['claudeServiceTierSettings', 'claudeServiceTierSettings'],
      ['claudeServiceTierRefusal', 'claudeServiceTierRefusal'],
      ['claudeServiceTierEvents', 'claudeServiceTierEvents'],
    ]],
  ]);
});

test('OAR declaration bridge matches the vendor types and BYOK consumers', () => {
  const result = spawnSync(process.execPath, [
    path.join(path.dirname(require.resolve('typescript/package.json')), 'bin/tsc'),
    '--project', 'scripts/api-surface/tsconfig.oar-bridge.json',
    '--pretty', 'false',
  ], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, [
    'OAR declaration bridge drift: check scripts/api-surface/oar-bridge-types.ts.',
    result.error?.message,
    result.stdout,
    result.stderr,
  ].filter(Boolean).join('\n'));
});
