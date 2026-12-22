import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeCodexAppServerAccount } from '../adapters/codex/app-server-rpc.js';
import { runWithByokOarHost } from '../runtime/oar-host.js';
import { createSessionKernel } from '../../vendor/oar/shared/session-kernel.js';
import { sessionCredentialRedactor } from '../../vendor/oar/shared/credential-redactor.js';
import { sessionEnvironment } from '../../vendor/oar/shared/environment.js';
import { spawnLineProcess } from '../../vendor/oar/shared/executable/process.js';
import { runExecutable } from '../../vendor/oar/shared/executable/run.js';
import { runIsolated } from '../../vendor/oar/shared/executable/isolated.js';
import { resolveExecutable, resolveExecutableAll } from '../../vendor/oar/shared/executable/resolve.js';
import { spawnLoginProcess } from '../../vendor/oar/shared/login.js';
import { createAcpTerminalHost } from '../../vendor/oar/shared/acp/terminal.js';

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('BYOK Codex app-server account RPC probe', () => {
  it('passes exact filtered env, invocation args, launchArgs, and cwd and reads account/read', async () => {
    vi.stubEnv('BYOK_S1_UNRELATED_SECRET', 'must-not-leak');
    const captured: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined; cwd: string | undefined }[] = [];
    const env = Object.freeze({ PATH: process.env.PATH ?? '', FAKE_CODEX_AUTH: 'chatgpt' });
    const result = await probeCodexAppServerAccount({
      invocation: { command: FAKE_CODEX, args: [], executable: FAKE_CODEX },
      env,
      cwd: process.cwd(),
      launchArgs: ['-c', 'sandbox_mode="read-only"'],
      timeoutMs: 5_000,
      spawnFn: ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
        captured.push({ command, args: [...args], env: options?.env, cwd: typeof options?.cwd === 'string' ? options.cwd : undefined });
        return spawn(command, args, options);
      }) as typeof spawn,
    });
    expect(result).toMatchObject({ account: { type: 'chatgpt' } });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.args).toEqual(['app-server', '-c', 'sandbox_mode="read-only"', '--listen', 'stdio://']);
    expect(captured[0]!.env).toStrictEqual({ ...env });
    expect(captured[0]!.env).not.toHaveProperty('BYOK_S1_UNRELATED_SECRET');
  });

  it('fails closed when the app-server exits prematurely or the probe is aborted', async () => {
    const env = { PATH: process.env.PATH ?? '', FAKE_CODEX_CRASH_WITH_STDERR: '1' };
    await expect(probeCodexAppServerAccount({
      invocation: { command: FAKE_CODEX, args: [], executable: FAKE_CODEX },
      env,
      cwd: process.cwd(),
      launchArgs: [],
      timeoutMs: 5_000,
    })).rejects.toThrow();

    const controller = new AbortController();
    controller.abort();
    await expect(probeCodexAppServerAccount({
      invocation: { command: FAKE_CODEX, args: [], executable: FAKE_CODEX },
      env: { PATH: process.env.PATH ?? '' },
      cwd: process.cwd(),
      launchArgs: [],
      timeoutMs: 5_000,
      signal: controller.signal,
    })).rejects.toThrow('aborted');
  });
});

describe('OAR session kernel record redaction', () => {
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

describe('OAR BYOK host seam fail-closed invariants', () => {
  it('refuses OAR process, terminal, login and PATH resolution primitives outside runWithByokOarHost', async () => {
    expect(() => spawnLineProcess('fake', [], { env: {} })).toThrow(/BYOK OAR host scope required/);
    await expect(runExecutable('fake', [], { env: {}, timeoutMs: 1_000 })).rejects.toThrow(/BYOK OAR host scope required/);
    await expect(runIsolated('fake', [], { env: {}, timeoutMs: 1_000 })).rejects.toThrow(/BYOK OAR host scope required/);
    expect(() => createAcpTerminalHost('/workspace', {})).toThrow(/BYOK OAR host scope required/);
    expect(() => resolveExecutable('fake')).toThrow(/BYOK resolves executables/);
    expect(() => resolveExecutableAll('fake')).toThrow(/BYOK resolves executables/);
    expect(() => spawnLoginProcess('fake', [], {}, { onLine: () => {} })).toThrow(/BYOK does not spawn OAR login/);
  });

  it('never inherits ambient process.env through sessionEnvironment', () => {
    vi.stubEnv('BYOK_AMBIENT_SECRET', 'must-not-leak');
    expect(sessionEnvironment(undefined)).toEqual({});
    expect(sessionEnvironment({ EXPLICIT: '1' })).toEqual({ EXPLICIT: '1' });
  });
});

it('accounts for every vendored file and the maintained source deltas', () => {
  const root = path.resolve(import.meta.dirname, '../../vendor/oar');
  const manifest = JSON.parse(readFileSync(path.join(root, 'source-manifest.json'), 'utf8')) as {
    packageVersion: string;
    commit: string;
    fork: { repository: string; branch: string; commit: string };
    release: { ecosystem: string; name: string; version: string; integrity: string; gitCommit: string; provenance: string };
    files: Array<{ path: string; sourcePath: string; upstreamSha256?: string; vendoredSha256: string; added?: true; delta?: string }>;
  };
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/')).sort();
  expect(files).toEqual([...manifest.files.map(row => row.path), 'source-manifest.json', 'PROVENANCE.md'].sort());
  for (const row of manifest.files) {
    expect(createHash('sha256').update(readFileSync(path.join(root, row.path))).digest('hex'), row.path).toBe(row.vendoredSha256);
    if (row.added) expect(row.upstreamSha256).toBeUndefined();
    else if (!row.delta) expect(row.vendoredSha256).toBe(row.upstreamSha256);
    if (row.path.endsWith('.ts')) expect(row.sourcePath).toBe(`packages/oar/src/${row.path}`);
  }
  expect(manifest.release).toEqual({
    ecosystem: 'npm', name: '@botiverse/oar', version: '0.156.0',
    integrity: 'sha512-MpReX/xr3ZrxQnG0lAg1zuesODc/dOTPMf4EYYqZtANqvQvVN/4iwBCtG9F/XTGwuw8pxejXjkk2oNx5uwiEVQ==',
    gitCommit: 'b653157df49ef15ed3f4add42db9fed4099fe230',
    provenance: 'https://registry.npmjs.org/-/npm/v1/attestations/@botiverse%2foar@0.156.0',
  });
  expect(manifest.packageVersion).toBe(manifest.release.version);
  expect(manifest.commit).toBe(manifest.release.gitCommit);
  expect(manifest.fork).toEqual({ repository: 'https://github.com/Ancienttwo/oar', branch: 'byok/0.156.0', commit: '4b714b59e8c354d3fb9f47fb090e8985d6bf57e3' });
  expect(manifest.files.filter(row => row.delta).map(row => row.path).sort()).toEqual([
    'contracts/failure.ts',
    'contracts/records.ts',
    'contracts/session-options.ts',
    'runtimes/antigravity/environment.ts',
    'runtimes/claude/global-config.ts',
    'runtimes/claude/projection.ts',
    'runtimes/codex/app-server-client.ts',
    'runtimes/codex/failure.ts',
    'runtimes/codex/open.ts',
    'runtimes/codex/options.ts',
    'runtimes/codex/rpc-control.ts',
    'runtimes/codex/session.ts',
    'runtimes/codex/turn-processes.ts',
    'runtimes/dsh/bridge.ts',
    'runtimes/dsh/control.ts',
    'runtimes/dsh/launch.ts',
    'runtimes/dsh/list-models.ts',
    'runtimes/dsh/options.ts',
    'runtimes/dsh/profile-startup.ts',
    'runtimes/dsh/projection.ts',
    'runtimes/dsh/session.ts',
    'runtimes/dsh/version.ts',
    'shared/acp/client-app.ts',
    'shared/acp/config-updates.ts',
    'shared/acp/effort.ts',
    'shared/acp/failure.ts',
    'shared/acp/initialize.ts',
    'shared/acp/process.ts',
    'shared/acp/profile.ts',
    'shared/acp/projection.ts',
    'shared/acp/session.ts',
    'shared/acp/steer-request.ts',
    'shared/acp/terminal.ts',
    'shared/acp/token-usage.ts',
    'shared/acp/turns.ts',
    'shared/byok-host.ts',
    'shared/credential-redactor.ts',
    'shared/environment.ts',
    'shared/executable/isolated.ts',
    'shared/executable/process-tree.ts',
    'shared/executable/process.ts',
    'shared/executable/query.ts',
    'shared/executable/resolve.ts',
    'shared/executable/run.ts',
    'shared/executable/version.ts',
    'shared/executable/windows-process-table.ts',
    'shared/executable/windows-shim.ts',
    'shared/failure-class.ts',
    'shared/login.ts',
    'shared/record-retention.ts',
    'shared/redact-text.ts',
    'shared/session-credentials.ts',
    'shared/stream-json/permission.ts',
    'shared/stream-json/projection.ts',
    'shared/stream-json/session.ts',
  ]);
  expect(readFileSync(path.join(root, 'LICENSE'), 'utf8')).toContain('Apache License');
});
