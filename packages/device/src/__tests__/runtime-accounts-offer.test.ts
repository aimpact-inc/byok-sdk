// ADR-066 D4: an offer's `target.account` runs in that account's configuration directory, and an account this device
// does not hold is refused rather than replaced by another sign-in.
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Envelope, type ExecutionTarget, createEnvelope } from '@byok-sdk/wire';
import { parseToml } from '../accounts/toml';

const execFileAsync = promisify(execFile);
import { TaskRunner } from '../daemon/task-runner';
import type { TaskRunnerDeps } from '../daemon/task-runner/deps';
import { ApprovalRegistry } from '../daemon/approvals';
import { forgetHost } from '../daemon/task-runner/host';
import { FRESH_OFFER, freshOfferRunnerDeps } from './fixtures/fresh-offer';
import { freshTestAgentRef, testAgentHomeDeps } from './fixtures/test-agent';
import { testScratchOwner } from '../../../platform/src/__tests__/fixtures/execution-scratch';
import { testHarnesses, testIngressBudget, acceptClaimSettlement } from './fixtures/activity-ingress';
import { StubRuntimeAdapter, StubSession } from '../../../worker/src/__tests__/fixtures/stub-adapter';
import type { BlobResolver } from '../daemon/blob-client';
import type { PreparedRuntimeOperation } from '@byok-sdk/runtime';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';

const ACCOUNT = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const unusedBlobClient: BlobResolver = {
  resolveInstruction: async () => { throw new Error('not used in this test'); },
  uploadArtifact: async () => { throw new Error('not used in this test'); },
};

function setup(options: { runtime?: 'claude' | 'codex'; accounts: boolean; configDir?: string; baseEnv?: Record<string, string> }) {
  const runtime = options.runtime ?? 'codex';
  const sent: Envelope[] = [];
  const stub = new StubRuntimeAdapter(runtime);
  const start = vi.fn<PreparedRuntimeOperation['start']>(async () => {
    const session = new StubSession('stub-session-account');
    session.emit({ type: 'turn_end' });
    return session;
  });
  const configDirEnv = runtime === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  const adapter: RuntimeAdapter = {
    descriptor: options.accounts ? { ...stub.descriptor, accounts: { configDirEnv } } : stub.descriptor,
    detect: () => stub.detect(),
    runtimeEnvironment: async () => ({
      ...(await stub.runtimeEnvironment()),
      env: { ...(await stub.runtimeEnvironment()).env, ...(options.baseEnv ?? { CODEX_HOME: '/home/person/.codex' }) },
    }),
    prepare: async () => ({ kind: 'prepared', operation: { start } }),
  };
  const accountConfigDir = vi.fn<NonNullable<TaskRunnerDeps['accountConfigDir']>>(() => options.configDir);
  const runner = new TaskRunner({ advertisedHarnesses() { return testHarnesses(this.adapters); },
    ...freshOfferRunnerDeps(),
    getIngressBudget: testIngressBudget, awaitClaimSettlement: acceptClaimSettlement,
    scratchRoot: testScratchOwner(),
    adapters: [adapter],
    accountConfigDir,
    ...testAgentHomeDeps(),
    deviceId: 'device-1',
    send: envelope => { sent.push(envelope); },
    blobClient: unusedBlobClient,
    storeDir: 'unused-store-dir',
    productId: 'unused-product-id',
    approvalRegistry: new ApprovalRegistry(),
  });
  let seq = 0;
  const offer = (target: ExecutionTarget) => runner.handleEnvelope(createEnvelope(
    'task.offer',
    { target, agentRef: freshTestAgentRef(), instruction: 'x', ...FRESH_OFFER },
    { taskId: `task-account-${++seq}`, seq },
  ));
  return { sent, start, runner, offer, accountConfigDir };
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('offer target.account (ADR-066)', () => {
  it('runs the named account from its configuration directory', async () => {
    const { sent, start, runner, offer, accountConfigDir } = setup({ accounts: true, configDir: '/store/accounts/codex/a/home' });
    await offer({ lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' }, account: ACCOUNT });
    expect(accountConfigDir).toHaveBeenCalledWith('codex', ACCOUNT);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]![0].env.CODEX_HOME).toBe('/store/accounts/codex/a/home');
    expect(sent.some(envelope => envelope.type === 'task.claim')).toBe(true);
    await runner.shutdownActiveTasks('test complete');
    forgetHost(runner);
  });

  it('runs the default sign-in when the offer names no account', async () => {
    const { start, runner, offer, accountConfigDir } = setup({ accounts: true, configDir: '/unused' });
    await offer({ lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } });
    expect(accountConfigDir).not.toHaveBeenCalled();
    expect(start.mock.calls[0]![0].env.CODEX_HOME).toBe('/home/person/.codex');
    await runner.shutdownActiveTasks('test complete');
    forgetHost(runner);
  });

  it('refuses an account this device does not hold', async () => {
    const { sent, start, runner, offer } = setup({ accounts: true });
    await offer({ lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' }, account: ACCOUNT });
    expect(start).not.toHaveBeenCalled();
    expect(sent.find(envelope => envelope.type === 'task.decline')?.payload).toMatchObject({
      reason: expect.stringContaining('account_unavailable'), retryable: false,
    });
    forgetHost(runner);
  });

  it('refuses an account on a runtime that runs one account only', async () => {
    const { sent, start, runner, offer, accountConfigDir } = setup({ accounts: false, configDir: '/unused' });
    await offer({ lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' }, account: ACCOUNT });
    expect(start).not.toHaveBeenCalled();
    expect(accountConfigDir).not.toHaveBeenCalled();
    expect(sent.some(envelope => envelope.type === 'task.decline')).toBe(true);
    forgetHost(runner);
  });

  it('projects Claude user rules fresh on each secondary-account offer without leaking logins or model settings (#3561)', async () => {
    const root = await makeTempDir('byok-offer-claude-rules-');
    const primary = path.join(root, '.claude');
    const secondary = path.join(root, 'accounts', 'claude', ACCOUNT, 'home');
    await Promise.all([
      fs.mkdir(path.join(primary, 'hooks'), { recursive: true }),
      fs.mkdir(path.join(primary, 'scripts'), { recursive: true }),
      fs.mkdir(secondary, { recursive: true }),
    ]);
    await fs.writeFile(path.join(primary, 'hooks', 'guard.sh'), 'printf "hook:%s" "$CLAUDE_CONFIG_DIR"\n');
    await fs.writeFile(path.join(primary, 'scripts', 'check.sh'), 'printf "script:%s" "$CLAUDE_CONFIG_DIR"\n');
    await fs.writeFile(path.join(root, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'primary@example.com' } }));
    await fs.writeFile(path.join(primary, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'primary-secret' } }));
    await fs.writeFile(path.join(secondary, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'second@example.com' } }));
    await fs.writeFile(path.join(secondary, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'second-secret' } }));
    await fs.writeFile(path.join(primary, 'settings.json'), JSON.stringify({
      model: 'claude-opus-4-6',
      apiKeyHelper: '/bin/primary-key-helper',
      forceLoginOrgUUID: 'org-primary',
      env: { ANTHROPIC_API_KEY: 'sk-ant-primary-only' },
      permissions: { deny: ['Bash(rm *)'], ask: ['Bash(git push *)'], allow: ['Bash(node make.cjs)'] },
      sandbox: { enabled: true },
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: 'sh "$CLAUDE_CONFIG_DIR/hooks/guard.sh"' },
            { type: 'command', command: 'sh "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/scripts/check.sh"' },
          ],
        }],
      },
      disableAllHooks: false,
    }));

    const { start, runner, offer } = setup({ runtime: 'claude', accounts: true, configDir: secondary, baseEnv: { HOME: root, USERPROFILE: root } });
    const target: ExecutionTarget = { lane: 'harness', harnessId: 'claude', selection: { mode: 'device-default' }, account: ACCOUNT };
    await offer(target);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]![0].env.CLAUDE_CONFIG_DIR).toBe(secondary);
    const projected = JSON.parse(await fs.readFile(path.join(secondary, 'settings.json'), 'utf8')) as {
      permissions: unknown;
      sandbox: unknown;
      hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }> };
      disableAllHooks: boolean;
    };
    expect(projected).toEqual({
      permissions: { deny: ['Bash(rm *)'], ask: ['Bash(git push *)'], allow: ['Bash(node make.cjs)'] },
      sandbox: { enabled: true },
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [
            { type: 'command', command: `sh "${primary}/hooks/guard.sh"` },
            { type: 'command', command: `sh "${primary}/scripts/check.sh"` },
          ],
        }],
      },
      disableAllHooks: false,
    });
    if (process.platform !== 'win32') {
      // Running the projected commands with CLAUDE_CONFIG_DIR pointed at the secondary account executes the primary scripts while preserving secondary env isolation.
      const hookRun = await execFileAsync('sh', ['-c', projected.hooks.PreToolUse[0]!.hooks[0]!.command], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: secondary },
      });
      const scriptRun = await execFileAsync('sh', ['-c', projected.hooks.PreToolUse[0]!.hooks[1]!.command], {
        env: { ...process.env, CLAUDE_CONFIG_DIR: secondary },
      });
      expect(hookRun.stdout).toBe(`hook:${secondary}`);
      expect(scriptRun.stdout).toBe(`script:${secondary}`);
    }
    expect(await fs.readFile(path.join(secondary, 'hooks', 'guard.sh'), 'utf8')).toContain('hook:');
    expect(await fs.readFile(path.join(secondary, '.claude.json'), 'utf8')).toContain('second@example.com');
    expect(await fs.readFile(path.join(secondary, '.credentials.json'), 'utf8')).toBe(JSON.stringify({ claudeAiOauth: { accessToken: 'second-secret' } }));

    // A user edit holds on the very next task; deleting the primary settings and hooks dir removes stale projections.
    await fs.writeFile(path.join(primary, 'settings.json'), JSON.stringify({ permissions: { deny: ['Write(secret.txt)'] } }));
    await offer(target);
    expect(JSON.parse(await fs.readFile(path.join(secondary, 'settings.json'), 'utf8'))).toEqual({ permissions: { deny: ['Write(secret.txt)'] } });

    await fs.unlink(path.join(primary, 'settings.json'));
    await fs.rm(path.join(primary, 'hooks'), { recursive: true });
    await offer(target);
    await expect(fs.stat(path.join(secondary, 'settings.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.join(secondary, 'hooks'))).rejects.toMatchObject({ code: 'ENOENT' });

    await runner.shutdownActiveTasks('test complete');
    forgetHost(runner);
  });

  it('projects Codex user sandbox, approval rules, hooks and rules/ fresh without leaking logins, providers or model (#3561)', async () => {
    const root = await makeTempDir('byok-offer-codex-rules-');
    const primary = path.join(root, '.codex');
    const secondary = path.join(root, 'accounts', 'codex', ACCOUNT, 'home');
    await Promise.all([
      fs.mkdir(path.join(primary, 'rules'), { recursive: true }),
      fs.mkdir(path.join(primary, 'hooks'), { recursive: true }),
      fs.mkdir(secondary, { recursive: true }),
    ]);
    await fs.writeFile(path.join(primary, 'auth.json'), JSON.stringify({ tokens: { access_token: 'primary-codex-secret' } }));
    await fs.writeFile(path.join(secondary, 'auth.json'), JSON.stringify({ tokens: { access_token: 'second-codex-secret' } }));
    await fs.writeFile(path.join(primary, 'hooks', 'guard.sh'), '#!/bin/sh\nexit 0\n');
    await fs.writeFile(path.join(primary, 'hooks.json'), JSON.stringify({
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'sh "$CODEX_HOME/hooks/guard.sh"' }] }],
    }));
    await fs.writeFile(path.join(primary, 'rules', 'default.rules'), 'prefix_rule(pattern=["rm"], decision="forbidden")\n');
    await fs.writeFile(path.join(primary, 'config.toml'), [
      'model = "gpt-5.4"',
      'model_provider = "custom"',
      'forced_chatgpt_workspace_id = "ws-primary"',
      'forced_login_method = "chatgpt"',
      'cli_auth_credentials_store = "keyring"',
      'sandbox_mode = "read-only"',
      'approval_policy = "on-request"',
      'approvals_reviewer = "user"',
      'default_permissions = "strict"',
      '',
      '[permissions.strict.filesystem]',
      '"/etc" = "none"',
      '',
      '[sandbox_workspace_write]',
      'network_access = false',
      'exclude_slash_tmp = true',
      '',
      '[windows]',
      'sandbox = "elevated"',
      '',
      '[features]',
      'memories = true',
      'plugins = true',
      'elevated_windows_sandbox = true',
      'hooks = true',
      '',
      '[model_providers.custom]',
      'experimental_bearer_token = "tok-primary-secret"',
      '',
      '[mcp_servers.private]',
      'command = "node"',
    ].join('\n'));

    const { start, runner, offer } = setup({ runtime: 'codex', accounts: true, configDir: secondary, baseEnv: { HOME: root, USERPROFILE: root } });
    const target: ExecutionTarget = { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' }, account: ACCOUNT };
    await offer(target);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]![0].env.CODEX_HOME).toBe(secondary);

    const projectedRaw = await fs.readFile(path.join(secondary, 'config.toml'), 'utf8');
    expect(parseToml(projectedRaw)).toEqual({
      sandbox_mode: 'read-only',
      approval_policy: 'on-request',
      approvals_reviewer: 'user',
      default_permissions: 'strict',
      permissions: { strict: { filesystem: { '/etc': 'none' } } },
      sandbox_workspace_write: { network_access: false, exclude_slash_tmp: true },
      windows: { sandbox: 'elevated' },
      features: { elevated_windows_sandbox: true, hooks: true },
    });
    for (const secret of ['gpt-5.4', 'ws-primary', 'keyring', 'tok-primary-secret', 'mcp_servers', 'memories', 'plugins']) {
      expect(projectedRaw).not.toContain(secret);
    }
    expect(await fs.readFile(path.join(secondary, 'auth.json'), 'utf8')).toBe(JSON.stringify({ tokens: { access_token: 'second-codex-secret' } }));
    expect(JSON.parse(await fs.readFile(path.join(secondary, 'hooks.json'), 'utf8'))).toEqual({
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `sh "${primary}/hooks/guard.sh"` }] }],
    });
    expect(await fs.readFile(path.join(secondary, 'hooks', 'guard.sh'), 'utf8')).toContain('exit 0');
    expect(await fs.readFile(path.join(secondary, 'rules', 'default.rules'), 'utf8')).toContain('forbidden');

    // Removing primary rules clears stale projections in the secondary folder on the next task.
    await fs.rm(path.join(primary, 'config.toml'));
    await fs.rm(path.join(primary, 'hooks.json'));
    await fs.rm(path.join(primary, 'hooks'), { recursive: true });
    await fs.rm(path.join(primary, 'rules'), { recursive: true });
    await offer(target);
    for (const name of ['config.toml', 'hooks.json', 'hooks', 'rules']) {
      await expect(fs.lstat(path.join(secondary, name))).rejects.toMatchObject({ code: 'ENOENT' });
    }

    await runner.shutdownActiveTasks('test complete');
    forgetHost(runner);
  });

  it.each([
    ['claude', 'settings.json', '{ malformed json'],
    ['codex', 'config.toml', 'sandbox_mode = "unterminated'],
  ] as const)('declines before claim when user %s %s is malformed (#3561)', async (runtime, file, broken) => {
    const root = await makeTempDir(`byok-offer-bad-${runtime}-`);
    const primary = path.join(root, runtime === 'claude' ? '.claude' : '.codex');
    const secondary = path.join(root, 'accounts', runtime, ACCOUNT, 'home');
    await Promise.all([fs.mkdir(primary, { recursive: true }), fs.mkdir(secondary, { recursive: true })]);
    await fs.writeFile(path.join(primary, file), broken);

    const { sent, start, runner, offer } = setup({ runtime, accounts: true, configDir: secondary, baseEnv: { HOME: root, USERPROFILE: root } });
    await offer({ lane: 'harness', harnessId: runtime, selection: { mode: 'device-default' }, account: ACCOUNT });
    expect(start).not.toHaveBeenCalled();
    const declined = sent.find(envelope => envelope.type === 'task.decline')?.payload as { reason?: string; retryable?: boolean } | undefined;
    expect(declined).toMatchObject({ reason: expect.stringContaining('account_rules_unavailable'), retryable: false });
    expect(declined?.reason).not.toContain(root);
    forgetHost(runner);
  });
});
