// ADR-066: the device's managed runtime accounts, their sign-ins and per-account quota reads.
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeAccounts, claudeKeychainService } from '../accounts/runtime-accounts';
import { RuntimeAccountStore } from '../accounts/account-store';
import { readClaudeAccountIdentity, readCodexAccountIdentity, sameAccount } from '../accounts/account-identity';
import {
  AccountRulesSyncError,
  projectClaudeAccountSettings,
  projectCodexAccountConfig,
  resolveUserRuntimeConfigDir,
  rewriteHookCommand,
  syncAccountUserRules,
} from '../accounts/account-rules';
import { formatToml, parseToml, TomlSyntaxError } from '../accounts/toml';
import { SignInSessions, type SignInProcess } from '../accounts/account-sign-in';
import { createCodexAgentHome } from '../../../worker/src/adapters/codex/agent-user-context.js';
import { accountEnvironment } from '../../../worker/src/runtime/runtime-readers.js';
import type { RuntimeAdapter } from '@byok-sdk/runtime/internal';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-accounts-')); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

class FakeLogin extends EventEmitter implements SignInProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdin = new PassThrough();
  killed = false;
  constructor(readonly env: Readonly<Record<string, string>>) { super(); }
  kill(): boolean { this.killed = true; this.emit('exit', null); return true; }
  print(text: string): void { this.stdout.write(text); }
  exit(code: number): void { this.emit('exit', code); }
}

function adapter(id: string, accounts: boolean, usage = vi.fn(async (_options?: { configDir?: string }) => ({ kind: 'unsupported' as const }))): RuntimeAdapter {
  return {
    descriptor: {
      id, selectionModes: ['device-default'], requiresMcpToolsetToolObservation: false, readerResourceFolders: false,
      capabilities: { steer: false, resume: false, approvalInteractive: false },
      ...(accounts ? { accounts: { configDirEnv: id === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME' } } : {}),
    },
    detect: async () => ({ kind: 'unavailable', reason: 'test' }) as never,
    prepare: async () => { throw new Error('unused'); },
    runtimeEnvironment: async () => ({ env: { PATH: '/bin' }, report: { names: [], removed: [] } }),
    accountUsage: usage,
  } as unknown as RuntimeAdapter;
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const RUNNING = new Set(['starting', 'waiting', 'verifying']);
/** Waits until every sign-in ended and its account was recorded (file writes take more than a tick under load). */
const settled = (accounts: RuntimeAccounts) => vi.waitFor(() => {
  const open = accounts.view().flatMap(entry => [entry.default.signIn, entry.adding, ...entry.accounts.map(account => account.signIn)])
    .filter(signIn => signIn !== null && RUNNING.has(signIn.phase));
  if (open.length) throw new Error('a sign-in is still running');
});

function harness(options: { identity?: (configDir: string | undefined) => { email: string; organization?: string } | undefined; usage?: ReturnType<typeof vi.fn> } = {}) {
  const logins: FakeLogin[] = [];
  const removedKeychain: string[] = [];
  const accounts = new RuntimeAccounts({
    root,
    adapters: [adapter('claude', true, options.usage as never), adapter('agy', false)],
    executable: runtime => `/bin/${runtime}`,
    spawn: (_command, _args, env) => { const login = new FakeLogin(env); logins.push(login); return login; },
    identityReaders: { claude: async configDir => options.identity?.(configDir) },
    removeKeychainItems: async (_runtime, configDir) => { removedKeychain.push(configDir); },
  });
  return { accounts, logins, removedKeychain };
}

describe('RuntimeAccountStore', () => {
  it('persists accounts in order and reloads them', async () => {
    const store = new RuntimeAccountStore(root);
    await store.load();
    const a = await store.allocate('claude');
    const b = await store.allocate('claude');
    await store.add({ id: a.id, runtime: 'claude', identity: { email: 'a@example.com' } });
    await store.add({ id: b.id, runtime: 'claude', identity: { email: 'b@example.com' } });
    await store.update('claude', a.id, { label: '  Work  ', paused: true });
    await store.reorder('claude', [b.id, a.id]);
    const reread = new RuntimeAccountStore(root);
    await reread.load();
    expect(reread.list('claude').map(account => [account.id, account.label, account.paused])).toEqual([[b.id, '', false], [a.id, 'Work', true]]);
    expect(reread.configDir('claude', a.id)).toBe(path.join(root, 'claude', a.id, 'home'));
    await reread.remove('claude', a.id);
    expect(reread.list()).toHaveLength(1);
    await expect(fs.stat(path.dirname(reread.configDir('claude', a.id)))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a store file of another version', async () => {
    await fs.writeFile(path.join(root, 'accounts.json'), JSON.stringify({ version: 2, accounts: [] }));
    await expect(new RuntimeAccountStore(root).load()).rejects.toMatchObject({ code: 'account_store_invalid' });
  });
});

describe('account identity', () => {
  it('reads Claude Code oauthAccount from the directory, or ~/.claude.json for the default', async () => {
    const dir = path.join(root, 'claude-home');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'p@example.com', organizationUuid: 'org-1', organizationName: 'Org' } }));
    expect(await readClaudeAccountIdentity(dir)).toEqual({ email: 'p@example.com', organization: 'org-1', organizationName: 'Org' });
    await fs.writeFile(path.join(root, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'd@example.com' } }));
    expect(await readClaudeAccountIdentity(undefined, root)).toEqual({ email: 'd@example.com' });
    expect(await readClaudeAccountIdentity(path.join(root, 'missing'))).toBeUndefined();
  });

  it('decodes only the Codex id token identity claims', async () => {
    const claims = { email: 'c@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-1', chatgpt_plan_type: 'pro' } };
    const token = `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    await fs.writeFile(path.join(root, 'auth.json'), JSON.stringify({ tokens: { id_token: token, access_token: 'secret' } }));
    expect(await readCodexAccountIdentity(root)).toEqual({ email: 'c@example.com', organization: 'ws-1' });
  });

  it('matches accounts by email (any case) and organization', () => {
    expect(sameAccount({ email: 'A@x.com', organization: 'o' }, { email: 'a@x.com', organization: 'o' })).toBe(true);
    expect(sameAccount({ email: 'a@x.com', organization: 'o' }, { email: 'a@x.com', organization: 'p' })).toBe(false);
    expect(sameAccount(undefined, { email: 'a@x.com' })).toBe(false);
  });
});

describe('RuntimeAccounts sign-in', () => {
  it('adds a new account only after its login program succeeded', async () => {
    const { accounts, logins } = harness({ identity: dir => dir === undefined ? { email: 'default@example.com' } : { email: 'second@example.com' } });
    await accounts.load();
    const started = await accounts.signIn('claude', { kind: 'new' });
    expect(started).toMatchObject({ ok: true, phase: 'starting', runtime: 'claude' });
    const login = logins[0]!;
    const configDir = login.env.CLAUDE_CONFIG_DIR!;
    expect(configDir.startsWith(path.join(root, 'claude'))).toBe(true);
    expect(accounts.list('claude')).toEqual([]);
    login.print('Open https://claude.ai/oauth/authorize?code=1 \nPaste code here: ');
    await tick();
    expect(accounts.view()[0]!.adding).toMatchObject({ phase: 'waiting', url: 'https://claude.ai/oauth/authorize?code=1', needsCode: true });
    login.exit(0);
    await settled(accounts);
    const [added] = accounts.list('claude');
    expect(added).toMatchObject({ runtime: 'claude', identity: { email: 'second@example.com' }, paused: false });
    expect(accounts.configDir('claude', added!.id)).toBe(configDir);
    expect(accounts.view()[0]!.adding).toMatchObject({ phase: 'signedIn', accountId: added!.id });
  });

  it('refuses an account that is already added and removes its directory', async () => {
    const { accounts, logins, removedKeychain } = harness({ identity: () => ({ email: 'same@example.com' }) });
    await accounts.load();
    await accounts.signIn('claude', { kind: 'new' });
    const configDir = logins[0]!.env.CLAUDE_CONFIG_DIR!;
    logins[0]!.exit(0);
    await settled(accounts);
    expect(accounts.list()).toEqual([]);
    expect(accounts.view()[0]!.adding).toMatchObject({ phase: 'failed', error: 'duplicate' });
    await vi.waitFor(() => expect(removedKeychain).toEqual([configDir]));
    await vi.waitFor(() => expect(fs.stat(configDir)).rejects.toMatchObject({ code: 'ENOENT' }));
  });

  it('signs an account out when signing it in again lands on another account it already has', async () => {
    let next = 'first@example.com';
    const { accounts, logins, removedKeychain } = harness({ identity: dir => dir === undefined ? { email: 'default@example.com' } : { email: next } });
    await accounts.load();
    await accounts.signIn('claude', { kind: 'new' });
    logins[0]!.exit(0);
    await settled(accounts);
    const [first] = accounts.list('claude');
    const configDir = accounts.configDir('claude', first!.id)!;
    // Signing it in again with the default account's login replaces the folder's sign-in: it must not keep running as "first".
    next = 'default@example.com';
    await accounts.signIn('claude', { kind: 'account', id: first!.id });
    logins[1]!.exit(0);
    await settled(accounts);
    expect(accounts.list('claude')).toEqual([]);
    expect(accounts.configDir('claude', first!.id)).toBeUndefined();
    expect(accounts.view()[0]!.accounts).toEqual([]);
    expect(removedKeychain).toEqual([configDir]);
  });

  it("reads the default sign-in's identity where the runtime's own environment keeps it", async () => {
    const reads: (string | undefined)[][] = [];
    const custom = { ...adapter('claude', true), runtimeEnvironment: async () => ({ env: { PATH: '/bin', HOME: '/home/me', CLAUDE_CONFIG_DIR: '/home/me/claude-work' }, report: { names: [], removed: [] } }) } as unknown as RuntimeAdapter;
    const logins: FakeLogin[] = [];
    const accounts = new RuntimeAccounts({
      root, adapters: [custom], executable: () => '/bin/claude',
      spawn: (_c, _a, env) => { const login = new FakeLogin(env); logins.push(login); return login; },
      identityReaders: { claude: async (dir, home) => { reads.push([dir, home]); return { email: dir === '/home/me/claude-work' ? 'default@example.com' : 'new@example.com' }; } },
      removeKeychainItems: async () => {},
    });
    await accounts.load();
    await accounts.signIn('claude', { kind: 'new' });
    logins[0]!.exit(0);
    await settled(accounts);
    expect(reads).toContainEqual(['/home/me/claude-work', '/home/me']);
    expect(accounts.list('claude')).toHaveLength(1);
  });

  it('cleans up a cancelled new account and never registers it', async () => {
    const { accounts, logins } = harness({ identity: () => ({ email: 'x@example.com' }) });
    await accounts.load();
    const started = await accounts.signIn('claude', { kind: 'new' });
    if (!started.ok) throw new Error('not started');
    const configDir = logins[0]!.env.CLAUDE_CONFIG_DIR!;
    expect(accounts.cancelSignIn(started.sessionId)).toMatchObject({ ok: true, phase: 'cancelled' });
    expect(logins[0]!.killed).toBe(true);
    await settled(accounts);
    expect(accounts.list()).toEqual([]);
    await vi.waitFor(() => expect(fs.stat(configDir)).rejects.toMatchObject({ code: 'ENOENT' }));
  });

  it('signs the default account in without moving its directory, and refuses accounts on a single-account runtime', async () => {
    const { accounts, logins } = harness();
    await accounts.load();
    expect(await accounts.signIn('claude', { kind: 'default' })).toMatchObject({ ok: true, accountId: null });
    expect(logins[0]!.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(await accounts.signIn('agy', { kind: 'new' })).toMatchObject({ ok: false, code: 'unsupported' });
    expect(await accounts.signIn('agy', { kind: 'default' })).toMatchObject({ ok: true });
    expect(await accounts.signIn('claude', { kind: 'account', id: '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b' })).toMatchObject({ ok: false, code: 'account_not_found' });
    expect(accounts.view().map(entry => [entry.runtime, entry.multiple])).toEqual([['claude', true], ['agy', false]]);
  });

  it('removes an account with its keychain items and reads usage from its directory', async () => {
    const usage = vi.fn(async () => ({ kind: 'unsupported' as const }));
    const { accounts, logins, removedKeychain } = harness({ identity: dir => dir === undefined ? undefined : { email: 'u@example.com' }, usage });
    await accounts.load();
    await accounts.signIn('claude', { kind: 'new' });
    logins[0]!.exit(0);
    await settled(accounts);
    const [account] = accounts.list('claude');
    const configDir = accounts.configDir('claude', account!.id)!;
    await accounts.usage('claude', account!.id);
    await accounts.usage('claude', null);
    expect(usage.mock.calls).toEqual([[{ configDir }], [{}]]);
    await accounts.remove('claude', account!.id);
    expect(removedKeychain).toEqual([configDir]);
    expect(accounts.list()).toEqual([]);
    await expect(accounts.usage('claude', account!.id)).rejects.toMatchObject({ code: 'account_not_found' });
  });
});

describe('sign-in sessions', () => {
  it('reports only links on the runtime sign-in origins', async () => {
    let login!: FakeLogin;
    const sessions = new SignInSessions({ changed: () => {}, spawn: (_c, _a, env) => (login = new FakeLogin(env)) });
    const started = sessions.start({ runtime: 'codex', slot: 'codex', executable: '/bin/codex', env: {}, completed: async () => ({ accountId: null }), abandoned: async () => {} });
    expect(started.ok).toBe(true);
    login.print('Visit https://evil.example.com/x then https://auth.openai.com/codex/device and enter ABCD-12345 \n');
    expect(sessions.latest('codex')).toMatchObject({ phase: 'waiting', url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-12345' });
    sessions.close();
  });
});

describe('sign-in sessions (one-button sign-in)', () => {
  function sessions(options: { timeoutMs?: number } = {}) {
    const logins: FakeLogin[] = [];
    const spawned: { command: string; args: readonly string[] }[] = [];
    const ended: string[] = [];
    const store = new SignInSessions({
      changed: () => {},
      now: () => Date.parse('2026-12-07T12:00:00.000Z'),
      spawn: (command, args, env) => { spawned.push({ command, args }); const login = new FakeLogin(env); logins.push(login); return login; },
      ...options,
    });
    const start = (runtime: string, completed: () => Promise<{ accountId: string | null } | { error: 'no_identity' }> = async () => ({ accountId: null })) =>
      store.start({ runtime, slot: runtime, accountId: null, executable: `/bin/${runtime}`, env: { PATH: '/bin' }, completed, abandoned: async () => { ended.push(runtime); } });
    return { store, logins, spawned, ended, start };
  }

  it('reports the link and the code prompt, and hands a pasted code to the program', async () => {
    const { store, logins, spawned, start } = sessions();
    expect(start('claude')).toMatchObject({ ok: true, phase: 'starting', accountId: null, expiresAt: '2026-12-07T12:10:00.000Z' });
    expect(spawned).toEqual([{ command: '/bin/claude', args: ['auth', 'login', '--claudeai'] }]);
    const written: string[] = [];
    logins[0]!.stdin.on('data', chunk => written.push(String(chunk)));
    logins[0]!.print("If the browser didn't open, visit:\n\x1b[1mhttps://claude.ai/oauth/authorize?code=true&state=abc\x1b[0m\nPaste code here if prompted > ");
    const waiting = store.latest('claude');
    expect(waiting).toMatchObject({ phase: 'waiting', url: 'https://claude.ai/oauth/authorize?code=true&state=abc', needsCode: true });
    expect(store.submitCode(waiting!.sessionId, '  abc#def  ')).toMatchObject({ ok: true, phase: 'verifying' });
    await tick();
    expect(written).toEqual(['abc#def\n']);
    logins[0]!.exit(0);
    await tick();
    expect(store.latest('claude')).toMatchObject({ phase: 'signedIn' });
    expect(logins[0]!.killed).toBe(false);
  });

  it('waits for the whole link when the program prints it in pieces', () => {
    const { store, logins, start } = sessions();
    start('claude');
    logins[0]!.print('visit: https://claude.ai/oauth/authorize?client_id=abc');
    expect(store.latest('claude')).toMatchObject({ phase: 'starting' });
    logins[0]!.print('&state=xyz\n');
    expect(store.latest('claude')).toMatchObject({ phase: 'waiting', url: 'https://claude.ai/oauth/authorize?client_id=abc&state=xyz' });
    store.close();
  });

  it('keeps one sign-in per slot, and cancel stops the program', async () => {
    const { store, logins, ended, start } = sessions();
    const first = start('claude');
    if (!first.ok) throw new Error('expected a session');
    expect(store.running('claude')).toMatchObject({ sessionId: first.sessionId });
    expect(store.cancel(first.sessionId)).toMatchObject({ ok: true, phase: 'cancelled' });
    expect(logins[0]!.killed).toBe(true);
    expect(store.cancel(first.sessionId)).toMatchObject({ ok: false, code: 'no_session' });
    await tick();
    expect(ended).toEqual(['claude']);
  });

  it('fails a program that exits without a link or after one, and times out', async () => {
    const { store, logins, start } = sessions();
    start('claude');
    logins[0]!.exit(1);
    expect(store.latest('claude')).toMatchObject({ phase: 'failed', error: 'no_link' });
    start('codex');
    logins[1]!.print('https://auth.openai.com/oauth/authorize?x=1\n');
    logins[1]!.exit(1);
    expect(store.latest('codex')).toMatchObject({ phase: 'failed', error: 'exited' });

    const short = sessions({ timeoutMs: 5 });
    short.start('claude');
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(short.store.latest('claude')).toMatchObject({ phase: 'failed', error: 'timeout' });
  });

  it('refuses to start when the runtime environment cannot be read', async () => {
    const logins: FakeLogin[] = [];
    const accounts = new RuntimeAccounts({
      root,
      adapters: [{ ...adapter('claude', true), runtimeEnvironment: async () => { throw new Error('no login shell'); } } as RuntimeAdapter],
      executable: () => '/bin/claude',
      spawn: (_c, _a, env) => { const login = new FakeLogin(env); logins.push(login); return login; },
    });
    expect(await accounts.signIn('claude', { kind: 'default' })).toMatchObject({ ok: false, code: 'not_installed' });
    expect(await accounts.signIn('pi', { kind: 'default' })).toMatchObject({ ok: false, code: 'unsupported' });
    expect(logins).toEqual([]);
  });
});

describe('account environment', () => {
  it('sets the runtime variable to an absolute directory and refuses others', () => {
    const asRuntime = (a: RuntimeAdapter) => ({ descriptor: () => ({ id: a.descriptor.id, ...(a.descriptor.accounts === undefined ? {} : { accounts: a.descriptor.accounts }) }) as never });
    const claude = adapter('claude', true);
    expect(accountEnvironment(asRuntime(claude), { A: '1' }, '/x/home')).toEqual({ A: '1', CLAUDE_CONFIG_DIR: '/x/home' });
    expect(accountEnvironment(asRuntime(claude), { A: '1' }, undefined)).toEqual({ A: '1' });
    expect(() => accountEnvironment(asRuntime(claude), {}, 'relative')).toThrow(/absolute/);
    expect(() => accountEnvironment(asRuntime(adapter('agy', false)), {}, '/x')).toThrow(/several accounts/);
  });

  it('names the Claude keychain item after the directory hash', () => {
    expect(claudeKeychainService('/a/b')).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
    expect(claudeKeychainService('/a/b')).not.toBe(claudeKeychainService('/a/c'));
  });
});

describe('secondary account user rules (#3561)', () => {
  it('parses and deterministically formats TOML constructs and rejects malformed syntax', () => {
    const parsed = parseToml([
      '\uFEFF# comment',
      'sandbox_mode = "read-only"',
      'approval_policy = { granular = { sandbox_approval = true, rules = true, mcp_elicitations = false } }',
      'default_permissions = "mine"',
      'checked_at = 2026-12-24 12:30:00Z',
      'multiline = """',
      'line1 \\',
      '  line2"""',
      "literal = '''raw\\n'''",
      '__proto__ = "inert"',
      '',
      '[permissions.mine.filesystem]',
      '":minimal" = "read"',
      '"/etc" = "none"',
      '',
      '[sandbox_workspace_write]',
      'writable_roots = ["/tmp/a", "/tmp/b",]',
      'exclude_slash_tmp = true',
      '',
      '[[hooks.PreToolUse]]',
      'matcher = "Bash"',
    ].join('\n'));
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(parsed.sandbox_mode).toBe('read-only');
    expect(parsed.multiline).toBe('line1 line2');
    expect(parsed.literal).toBe('raw\\n');
    expect(parsed['__proto__']).toBe('inert');
    const projected = projectCodexAccountConfig(parsed);
    const formatted = formatToml(projected);
    expect(parseToml(formatted)).toEqual(projected);
    expect(formatted).not.toContain('__proto__');
    expect(formatted).not.toContain('checked_at');

    for (const bad of ['sandbox_mode = "unterminated', 'a = 1\na = 2', '[unterminated', 'a = 1 trailing', 'a = 01']) {
      expect(() => parseToml(bad)).toThrow(TomlSyntaxError);
    }
  });

  it('resolves the primary config directory from runtime env or home and rejects relative overrides', () => {
    expect(resolveUserRuntimeConfigDir('claude', { HOME: '/home/u' }, { platform: 'linux' })).toBe('/home/u/.claude');
    expect(resolveUserRuntimeConfigDir('claude', { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/etc/claude' }, { platform: 'linux' })).toBe('/etc/claude');
    expect(resolveUserRuntimeConfigDir('codex', { USERPROFILE: 'C:\\Users\\u' }, { platform: 'win32' })).toBe('C:\\Users\\u\\.codex');
    expect(() => resolveUserRuntimeConfigDir('claude', { CLAUDE_CONFIG_DIR: 'relative' }, { platform: 'linux' })).toThrow(AccountRulesSyncError);
    expect(() => resolveUserRuntimeConfigDir('codex', { CODEX_HOME: 'relative' }, { platform: 'linux' })).toThrow(AccountRulesSyncError);
  });

  it('validates projected Claude rule shapes and strips login and model fields', () => {
    expect(projectClaudeAccountSettings({
      permissions: { deny: ['Bash(rm *)'], ask: ['Bash(git push *)'], allow: ['Bash(npm test)'] },
      sandbox: { enabled: true },
      hooks: { PreToolUse: [] },
      disableAllHooks: false,
      model: 'claude-opus-4-6',
      apiKeyHelper: '/bin/key',
      forceLoginOrgUUID: 'org-1',
      env: { ANTHROPIC_API_KEY: 'sk-ant-secret' },
    })).toEqual({
      permissions: { deny: ['Bash(rm *)'], ask: ['Bash(git push *)'], allow: ['Bash(npm test)'] },
      sandbox: { enabled: true },
      hooks: { PreToolUse: [] },
      disableAllHooks: false,
    });
    expect(() => projectClaudeAccountSettings([])).toThrow(AccountRulesSyncError);
    expect(() => projectClaudeAccountSettings({ permissions: 'bad' })).toThrow(AccountRulesSyncError);
    expect(() => projectClaudeAccountSettings({ disableAllHooks: 'yes' })).toThrow(AccountRulesSyncError);
  });

  it('rewrites primary config-dir references in projected hook commands without corrupting escapes, literals or sibling vars', () => {
    expect(rewriteHookCommand('sh "$CLAUDE_CONFIG_DIR/hooks/guard.sh"', 'CLAUDE_CONFIG_DIR', '/home/Jane Doe/.claude', 'linux'))
      .toBe('sh "/home/Jane Doe/.claude/hooks/guard.sh"');
    expect(rewriteHookCommand('sh $CLAUDE_CONFIG_DIR/scripts/guard.sh', 'CLAUDE_CONFIG_DIR', '/home/Jane Doe/.claude', 'linux'))
      .toBe("sh '/home/Jane Doe/.claude'/scripts/guard.sh");
    expect(rewriteHookCommand('sh "${CLAUDE_CONFIG_DIR:-${HOME}/.claude}/hooks/guard.sh"', 'CLAUDE_CONFIG_DIR', '/home/u/.claude', 'linux'))
      .toBe('sh "/home/u/.claude/hooks/guard.sh"');
    expect(rewriteHookCommand('echo "$CLAUDE_CONFIG_DIR_EXTRA" "\\$CLAUDE_CONFIG_DIR" \'$CLAUDE_CONFIG_DIR\'', 'CLAUDE_CONFIG_DIR', '/home/u/.claude', 'linux'))
      .toBe('echo "$CLAUDE_CONFIG_DIR_EXTRA" "\\$CLAUDE_CONFIG_DIR" \'$CLAUDE_CONFIG_DIR\'');
    expect(rewriteHookCommand('"%CLAUDE_CONFIG_DIR%\\hooks\\guard.cmd"', 'CLAUDE_CONFIG_DIR', 'C:\\Users\\Jane Doe\\.claude', 'win32'))
      .toBe('"C:\\Users\\Jane Doe\\.claude\\hooks\\guard.cmd"');
    expect(rewriteHookCommand('& "$env:CODEX_HOME\\hooks\\guard.ps1" ${env:CODEX_HOME}\\bin', 'CODEX_HOME', 'C:\\Users\\Jane Doe\\.codex', 'win32'))
      .toBe('& "C:\\Users\\Jane Doe\\.codex\\hooks\\guard.ps1" "C:\\Users\\Jane Doe\\.codex"\\bin');
  });

  it('does not overwrite primary config when user and account dirs are the same path', async () => {
    const dir = path.join(root, 'same-claude');
    await fs.mkdir(dir);
    const original = JSON.stringify({ model: 'keep-me', permissions: { deny: ['Bash(rm *)'] } });
    await fs.writeFile(path.join(dir, 'settings.json'), original);
    await syncAccountUserRules('claude', { CLAUDE_CONFIG_DIR: dir }, dir);
    expect(await fs.readFile(path.join(dir, 'settings.json'), 'utf8')).toBe(original);
  });

  it('composes Codex secondary account rules with agentUserContext excluded without leaking primary auth, and safe removal keeps primary rules', async () => {
    const primary = path.join(root, 'primary-codex');
    const storeRoot = path.join(root, 'store');
    const scratch = path.join(root, 'scratch');
    const agentHome = path.join(root, 'agent-home');
    await Promise.all([
      fs.mkdir(path.join(primary, 'rules'), { recursive: true }),
      fs.mkdir(scratch, { recursive: true }),
      fs.mkdir(agentHome, { recursive: true }),
    ]);
    await fs.writeFile(path.join(primary, 'auth.json'), JSON.stringify({ tokens: { access_token: 'primary-secret' } }));
    await fs.writeFile(path.join(primary, 'config.toml'), 'sandbox_mode = "read-only"\nmodel = "primary-model"\n');
    await fs.writeFile(path.join(primary, 'hooks.json'), JSON.stringify({ PreToolUse: [] }));
    await fs.writeFile(path.join(primary, 'rules', 'default.rules'), 'prefix_rule(pattern=["rm"], decision="forbidden")\n');

    const store = new RuntimeAccountStore(storeRoot);
    await store.load();
    const allocated = await store.allocate('codex');
    await fs.writeFile(path.join(allocated.configDir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'secondary-token' } }));
    await store.add({ id: allocated.id, runtime: 'codex', identity: { email: 'second@example.com' } });

    await syncAccountUserRules('codex', { CODEX_HOME: primary }, allocated.configDir);
    const ownedHome = await createCodexAgentHome({ CODEX_HOME: allocated.configDir }, scratch, agentHome);
    expect(await fs.readFile(path.join(ownedHome, 'auth.json'), 'utf8')).toBe(JSON.stringify({ tokens: { access_token: 'secondary-token' } }));
    expect(parseToml(await fs.readFile(path.join(ownedHome, 'config.toml'), 'utf8'))).toEqual({ sandbox_mode: 'read-only' });
    expect(await fs.readFile(path.join(ownedHome, 'rules', 'default.rules'), 'utf8')).toContain('forbidden');

    await store.remove('codex', allocated.id);
    // Removing the managed account must never delete the user's primary rules directory.
    expect(await fs.readFile(path.join(primary, 'rules', 'default.rules'), 'utf8')).toContain('forbidden');
  });
});
