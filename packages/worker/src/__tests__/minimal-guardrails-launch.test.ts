import { daemonMemoryInstruction, freshTestAgentRef, testAgentHomeConfig } from '../../../device/src/__tests__/fixtures/test-agent';
import { testScratchRoot } from "../../../platform/src/__tests__/fixtures/execution-scratch";
import { spawn as realSpawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createEnvelope } from '@byok-sdk/wire';
import { ClaudeAdapter } from '../adapters/claude/claude-adapter';
import type { SpawnFn } from '../adapters/claude/claude-adapter';
import { CodexAdapter, type CodexAdapterOptions } from '../adapters/codex/codex-adapter';
import { windowsSandboxConfig } from '../adapters/codex/windows-sandbox';
import { PiAdapter } from '../adapters/pi/pi-adapter';
import { type Daemon, createDaemonWithAdapters } from '@byok-sdk/device/internal';

import { observationOf } from '../../../runtime/src/__tests__/fixtures/mcp-observation';
import { startPreparedOperation, type PreparedOperationResources } from './fixtures/prepared-operation';
import { StubRuntimeAdapter } from './fixtures/stub-adapter';
import { TestServer } from '../../../device/src/__tests__/fixtures/test-server';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../../device/src/daemon/agent-egress-policy.js';
import { FRESH_OFFER } from '../../../device/src/__tests__/fixtures/fresh-offer';
import type { DriverSession } from '../adapters/runtime-session.js';

/**
 * Minimal guardrails: no PermissionPolicy reaches a runtime. The user's own
 * rules decide, and only their consent on this device (`withoutAsking`) turns
 * the questions of a runtime off. Each adapter still projects the task's MCP
 * servers. The daemon accepts an offer that carries no policy. Each adapter
 * inherits the user's own agent configuration: Claude MCP config, Pi extensions and
 * skills, and the Codex sandbox and approval policy.
 */

const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const CLAUDE_NATIVE = fileURLToPath(new URL('./fixtures/claude-native-interactions.mjs', import.meta.url));
const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const FAKE_PI = fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url));

const sessions: DriverSession[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  directories.push(directory);
  return directory;
}

async function resources(env: NodeJS.ProcessEnv): Promise<PreparedOperationResources> {
  return {
    workspaceDir: await tempDir('byok-minimal-guardrails-'),
    env,
    mcpServers: { acme: { command: process.execPath, args: ['/opt/acme/fake-mcp.mjs'] } },
    mcpToolsetTools: observationOf({ acme: ['find_leads'] }),
  };
}

function capturing(argv: string[][]): SpawnFn {
  return ((command: string, args: readonly string[] = [], options: object = {}) => {
    argv.push([...args]);
    return realSpawn(command, [...args], options);
  }) as unknown as SpawnFn;
}

async function drainTurn(session: DriverSession): Promise<void> {
  for await (const event of session.events) if (event.type === 'turn_end') return;
}

describe('Claude launch', () => {
  const permissionArgs = (args: readonly string[]) => args.filter((arg, index) =>
    arg.includes('permission') || args[index - 1]?.startsWith('--permission'));
  async function launch(extra: Partial<PreparedOperationResources>): Promise<{ args: string[]; allow: string[] | undefined }> {
    const argv: string[][] = [];
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FAKE_CLAUDE, source: 'path' }), spawnFn: capturing(argv) });
    sessions.push(await startPreparedOperation(adapter, { target: { lane: 'auto' }, instruction: 'say hi' }, { ...await resources(process.env), ...extra }));
    const args = argv[0]!;
    if (!args.includes('--settings')) return { args, allow: undefined };
    const settings = JSON.parse(await fs.readFile(args[args.indexOf('--settings') + 1]!, 'utf8')) as { permissions: { allow: string[] } };
    return { args, allow: settings.permissions.allow };
  }

  it('leaves the user\'s own rules in charge: a task writes in its folder, and reads the home and the shared folders', async () => {
    const home = await tempDir('byok [home] (1)-');
    const run = path.join(home, '.byok', 'runs', 'adapter-unit-test');
    await fs.mkdir(run, { recursive: true });
    const { args, allow } = await launch({
      workspaceDir: run, reader: { canonicalHome: home }, resourceFolders: ['/shared/write'], readOnlyFolders: ['/shared/read only'],
      ...(process.platform === 'win32' ? { resourceFolders: ['D:\\shared\\write'] } : {}),
    });
    expect(permissionArgs(args)).toEqual(['--permission-prompts', 'none', '--permission-mode', 'acceptEdits']);
    // Only a write folder becomes a working directory, where `acceptEdits` allows changes.
    expect(args).not.toContain('/shared/read only');
    if (process.platform === 'win32') expect(allow).toContain('Read(//d/shared/write/**)');
    else expect(allow).toEqual(['mcp__acme__*', 'WebSearch', 'WebFetch',
      `Read(/${home.replace('[home]', '\\[home\\]')}/**)`, 'Read(//shared/write/**)', 'Read(//shared/read only/**)']);
  });

  // Another agent can have written settings or an .mcp.json into the Agent home.
  it.each([
    ['CLAUDE.md, as Claude itself does', { 'AGENTS.md': 'Of AGENTS.', 'CLAUDE.md': 'Of CLAUDE.' }, 'Of CLAUDE.'],
    ['AGENTS.md', { 'AGENTS.md': 'Of AGENTS.' }, 'Of AGENTS.'],
    ['nothing without a file', {}, undefined],
  ])('reads only the settings of the user in an Agent home and passes its instructions from %s', async (_name, files, text) => {
    const home = await tempDir('byok-minimal-guardrails-claude-home-');
    for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(home, name), body);
    for (const withoutAsking of [false, true]) {
      const { args } = await launch({ workspaceDir: home, agentHome: home, withoutAsking });
      expect(args).toContain('--setting-sources=user');
      const at = args.indexOf('--append-system-prompt-file');
      expect(at === -1 ? undefined : await fs.readFile(args[at + 1]!, 'utf8')).toBe(text);
      expect(args.includes('--system-prompt-snapshot')).toBe(text !== undefined);
    }
    expect((await launch({})).args).not.toContain('--setting-sources=user');
  });

  it('gives a read-only turn the tools it keeps, web pages and every file included', async () => {
    const { args, allow } = await launch({ disableNativeWriteTools: true });
    expect(permissionArgs(args)).toEqual(['--permission-prompts', 'none', '--permission-mode', 'default']);
    expect(allow).toEqual(['mcp__acme__*', 'WebSearch', 'WebFetch', 'Read', 'Skill']);
  });

  it('skips permissions when the user lets agents run without asking, with no tool list and the MCP config mounted', async () => {
    const argv: string[][] = [];
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FAKE_CLAUDE, source: 'path' }), spawnFn: capturing(argv) });
    const session = await startPreparedOperation(adapter, { target: { lane: 'auto' }, instruction: 'say hi' }, { ...await resources(process.env), withoutAsking: true });
    sessions.push(session);

    const args = argv[0] ?? [];
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--permission-mode');
    expect(args).not.toContain('--tools');
    expect(args).not.toContain('--allowedTools');
    expect(args).not.toContain('--permission-prompt-tool');
    expect(args).toContain('--mcp-config');
    expect(args).not.toContain('--strict-mcp-config');
  });

  it('passes per-offer native tool denials to Claude Code', async () => {
    const argv: string[][] = [];
    const adapter = new ClaudeAdapter({ resolveBin: () => ({ command: FAKE_CLAUDE, source: 'path' }), spawnFn: capturing(argv) });
    const session = await startPreparedOperation(adapter, { target: { lane: 'auto' }, instruction: 'coordinate' }, {
      ...await resources(process.env), disableNativeWriteTools: true,
    });
    sessions.push(session);
    const args = argv[0]!;
    const disallowedIndex = args.indexOf('--disallowed-tools');
    expect(disallowedIndex).toBeGreaterThanOrEqual(0);
    expect(args.slice(disallowedIndex + 1)).toEqual(expect.arrayContaining(['Write', 'Edit', 'Bash', 'Agent']));
    expect(args).toContain('--strict-mcp-config');
  });

  it('keeps the native interaction launch on the stdio prompt tool, without the skip flag', async () => {
    const directory = await tempDir('byok-minimal-guardrails-native-');
    const transcript = path.join(directory, 'transcript.jsonl');
    const adapter = new ClaudeAdapter({
      resolveBin: () => ({ command: CLAUDE_NATIVE, source: 'path' }),
      nativeInteractions: { onRequest: () => {} },
    });
    const session = await startPreparedOperation(adapter, { target: { lane: 'auto' }, instruction: 'native launch' }, {
      workspaceDir: directory,
      env: { ...process.env, CLAUDE_NATIVE_SCENARIO: 'turn-end', CLAUDE_NATIVE_TRANSCRIPT: transcript },
    });
    sessions.push(session);

    const frames = (await fs.readFile(transcript, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { argv?: string[] });
    const args = frames.find((frame) => frame.argv !== undefined)?.argv ?? [];
    expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('stdio');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--tools');
    expect(args).not.toContain('--allowedTools');
  });
});

describe('Codex launch', () => {
  it('passes MCP servers in the thread config without a per-tool grant', async () => {
    const argv: string[][] = [];
    const receiptDir = await tempDir('byok-minimal-guardrails-codex-');
    const receipt = path.join(receiptDir, 'frames.jsonl');
    const adapter = new CodexAdapter({
      resolveBin: () => ({ command: FAKE_CODEX, source: 'path' }),
      spawnFn: ((command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
        argv.push([...args]);
        return realSpawn(command, args, options);
      }) as typeof realSpawn,
    });
    const session = await startPreparedOperation(adapter, { target: { lane: 'auto' }, instruction: 'hello' }, await resources({
      PATH: process.env.PATH, HOME: os.homedir(), FAKE_CODEX_RPC_RECEIPT: receipt,
    }));
    sessions.push(session);
    await drainTurn(session);

    const args = argv[0] ?? [];
    expect(args.some((arg) => arg.includes('mcp_servers'))).toBe(false);
    expect(args.some((arg) => arg.includes('enabled_tools'))).toBe(false);
    expect(args.some((arg) => arg.includes('approval_mode'))).toBe(false);
    const frames = (await fs.readFile(receipt, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { method?: string; params?: { approvalPolicy?: string; config?: { mcp_servers?: Record<string, unknown> } } });
    const start = frames.find((frame) => frame.method === 'thread/start')?.params;
    expect(Object.keys(start?.config?.mcp_servers ?? {})).toContain('acme');
  });
});

describe('Codex sandbox', () => {
  const OF_USER = { approvalPolicy: 'on-request', approvalsReviewer: 'user' };
  const WORKING_FOLDER = { ...OF_USER, sandbox: 'workspace-write', config: { 'sandbox_workspace_write.exclude_slash_tmp': true } };

  async function launch(options: {
    readonly sandbox?: CodexAdapterOptions['sandbox'];
    readonly user?: Record<string, unknown>;
    readonly project?: Record<string, unknown>;
    readonly resume?: boolean;
    /** An Agent home with these files, by relative path. */
    readonly home?: Readonly<Record<string, string>>;
    readonly turn?: Pick<PreparedOperationResources, 'withoutAsking' | 'disableNativeWriteTools' | 'resourceFolders'>;
  }): Promise<{ argv: string[]; open: Record<string, unknown> }> {
    const { sandbox, user = {}, project = {}, resume = false, home, turn = {} } = options;
    const argv: string[][] = [];
    const workspaceDir = await tempDir('byok-minimal-guardrails-codex-sandbox-');
    for (const [file, text] of Object.entries(home ?? {})) {
      await fs.mkdir(path.dirname(path.join(workspaceDir, file)), { recursive: true });
      await fs.writeFile(path.join(workspaceDir, file), text);
    }
    const receipt = path.join(await tempDir('byok-minimal-guardrails-codex-receipt-'), 'frames.jsonl');
    const adapter = new CodexAdapter({
      resolveBin: () => ({ command: FAKE_CODEX, source: 'path' }),
      ...(sandbox === undefined ? {} : { sandbox }),
      spawnFn: ((command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
        argv.push([...args]);
        return realSpawn(command, args, options);
      }) as typeof realSpawn,
    });
    const session = await startPreparedOperation(adapter, { target: { lane: 'auto' }, instruction: 'hello', ...(resume ? { sessionRef: 'fake-thread-1' } : {}) }, {
      workspaceDir, ...(home === undefined ? {} : { agentHome: workspaceDir }), ...turn,
      env: { PATH: process.env.PATH, HOME: os.homedir(), FAKE_CODEX_RPC_RECEIPT: receipt,
        FAKE_CODEX_USER_CONFIG: JSON.stringify({ windows: { sandbox: 'elevated' }, ...user }), FAKE_CODEX_PROJECT_CONFIG: JSON.stringify(project) },
    });
    sessions.push(session);
    await drainTurn(session);
    const frames = (await fs.readFile(receipt, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { method?: string; params: Record<string, unknown> });
    return {
      argv: argv[0]!.filter((arg) => /^(?:sandbox_mode|projects|features\.shell_tool)=/u.test(arg)).map((arg) => arg.replaceAll(JSON.stringify(process.platform === 'win32' ? workspaceDir.toLowerCase() : workspaceDir), '<home>')),
      open: Object.fromEntries(Object.entries(frames.find((frame) => frame.method === (resume ? 'thread/resume' : 'thread/start'))!.params)
        .filter(([key]) => ['sandbox', 'approvalPolicy', 'approvalsReviewer', 'config', 'developerInstructions'].includes(key))),
    };
  }

  it.each<[string, Parameters<typeof launch>[0], Awaited<ReturnType<typeof launch>>]>([
    ['the working folder if the user chose no sandbox', {}, { argv: [], open: WORKING_FOLDER }],
    ['the sandbox of the user', { user: { sandbox_mode: 'read-only' } }, { argv: [], open: { ...OF_USER, sandbox: 'read-only' } }],
    ['the permission profile of the user', { user: { default_permissions: 'mine' } }, { argv: [], open: { ...OF_USER, config: { default_permissions: 'mine' } } }],
    ['the profile before the mode of the same file, as Codex does', { user: { sandbox_mode: 'danger-full-access', default_permissions: 'mine' } },
      { argv: [], open: { ...OF_USER, config: { default_permissions: 'mine' } } }],
    ['nothing that only the folder says', { project: { sandbox_mode: 'danger-full-access', approval_policy: 'never' } }, { argv: [], open: WORKING_FOLDER }],
    ['the reviewer of the user', { user: { approvals_reviewer: 'auto_review' } }, { argv: [], open: { ...WORKING_FOLDER, approvalsReviewer: 'auto_review' } }],
    ['the option of the Host', { sandbox: 'read-only' }, { argv: ['sandbox_mode="read-only"'], open: OF_USER }],
    ['nothing for inherit', { sandbox: 'inherit' }, { argv: [], open: OF_USER }],
    ['no sandbox and no questions when the user lets agents run without asking', { turn: { withoutAsking: true } },
      { argv: ['sandbox_mode="danger-full-access"'], open: { approvalPolicy: 'never' } }],
    ['the shared folders in both positions', { turn: { withoutAsking: true, resourceFolders: [os.tmpdir()] } },
      { argv: ['sandbox_mode="workspace-write"'], open: { sandbox: 'workspace-write', approvalPolicy: 'never' } }],
    ['reads only for a read-only turn', { turn: { disableNativeWriteTools: true } },
      { argv: ['sandbox_mode="read-only"', 'features.shell_tool=false'], open: { sandbox: 'read-only', approvalPolicy: 'never',
        // Such a turn turns the shell off, has only the servers of the task, and has no app or plugin of the user.
        config: { 'features.apps': false, 'features.plugins': false, 'features.shell_tool': false, mcp_servers: {} } } }],
    ['reads only and no shell on a read-only resume even when user config and withoutAsking allow more',
      { resume: true, user: { sandbox_mode: 'danger-full-access', features: { shell_tool: true } },
        turn: { disableNativeWriteTools: true, withoutAsking: true } },
      { argv: ['sandbox_mode="read-only"', 'features.shell_tool=false'], open: { sandbox: 'read-only', approvalPolicy: 'never',
        config: { 'features.apps': false, 'features.plugins': false, 'features.shell_tool': false, mcp_servers: {} } } }],
  ])('gives Codex %s', async (_name, options, expected) => {
    expect(await launch(options)).toEqual(expected);
  });

  it('gives Codex a Windows sandbox only where the user chose none and has a say', async () => {
    expect(windowsSandboxConfig({}, 'win32')).toEqual({ 'windows.sandbox': 'unelevated' });
    expect(windowsSandboxConfig({ windows: { sandbox: 'elevated' } }, 'win32')).toEqual({});
    expect(windowsSandboxConfig({ features: { elevated_windows_sandbox: true } }, 'win32')).toEqual({});
    expect(windowsSandboxConfig({}, 'linux')).toEqual({});
    const none = { windows: {} };
    expect((await launch({ user: none })).open).toEqual({ ...WORKING_FOLDER, config: { ...windowsSandboxConfig(none), ...WORKING_FOLDER.config } });
    expect((await launch({ user: none, sandbox: 'inherit' })).open).toEqual(OF_USER);
  });

  // Codex restores each value that a resume does not name from the saved session.
  it.each<[string, Parameters<typeof launch>[0], Record<string, unknown>]>([
    ['no choice', {}, WORKING_FOLDER],
    ['another profile', { user: { default_permissions: 'reads' } }, { ...OF_USER, config: { default_permissions: 'reads' } }],
    ['a sandbox and an approval policy', { user: { sandbox_mode: 'read-only', approval_policy: 'never' } }, { ...OF_USER, sandbox: 'read-only', approvalPolicy: 'never' }],
    ['a sandbox under inherit', { sandbox: 'inherit', user: { sandbox_mode: 'read-only' } }, { ...OF_USER, sandbox: 'read-only' }],
    ['an approval policy under the option of the Host', { sandbox: 'workspace-write', user: { approval_policy: 'never' } }, { ...OF_USER, sandbox: 'workspace-write', approvalPolicy: 'never' }],
    ['an approval policy with shared folders', { turn: { resourceFolders: [os.tmpdir()] }, user: { approval_policy: 'never' } }, { ...OF_USER, sandbox: 'workspace-write', approvalPolicy: 'never' }],
  ])('names the present values of the user on a resume: %s', async (_name, options, open) => {
    expect((await launch({ ...options, resume: true })).open).toEqual(open);
  });

  it.each<[string, Parameters<typeof launch>[0], Awaited<ReturnType<typeof launch>>]>([
    ['leaves out what an agent wrote there and hands the persona over', { user: { developer_instructions: 'Of the user.' }, home: { 'AGENTS.md': 'Persona.' } },
      { argv: ['projects={<home>={trust_level="untrusted"}}'], open: { ...WORKING_FOLDER, developerInstructions: 'Of the user.\n\nPersona.' } }],
    ['does the same when the user lets agents run without asking', { home: { 'AGENTS.md': 'Persona.' }, turn: { withoutAsking: true } },
      { argv: ['sandbox_mode="danger-full-access"', 'projects={<home>={trust_level="untrusted"}}'], open: { approvalPolicy: 'never', developerInstructions: 'Persona.' } }],
  ])('in an Agent home %s', async (_name, options, expected) => {
    expect(await launch(options)).toEqual(expected);
  });

  it('refuses an unknown sandbox value at construction', () => {
    expect(() => new CodexAdapter({ sandbox: 'yolo' as never })).toThrow(TypeError);
  });
});

describe('Pi launch', () => {
  it('passes no tool selection flags and writes a v14 launch config with unattended gate by default and no gate when withoutAsking is on', async () => {
    const argv: string[][] = [];
    const adapter = new PiAdapter({
      resolveBin: () => ({ command: FAKE_PI, source: 'env' }),
      spawnFn: ((_command: string, args: string[], options: Parameters<typeof realSpawn>[2]) => {
        argv.push([...args]);
        return realSpawn(FAKE_PI, args, options);
      }) as never,
    });
    const workspaceDir = await tempDir('byok-minimal-guardrails-pi-');
    const offSession = await startPreparedOperation(adapter, { target: { lane: 'auto' }, instruction: 'hello' }, {
      workspaceDir,
      env: process.env,
    });
    sessions.push(offSession);

    const offArgs = argv[0] ?? [];
    expect(offArgs).toContain('--mode');
    for (const flag of ['--tools', '--exclude-tools', '--no-tools', '--no-skills', '--no-extensions']) expect(offArgs).not.toContain(flag);
    const offConfig = JSON.parse(await fs.readFile(offArgs[offArgs.indexOf('--config') + 1]!, 'utf8')) as Record<string, unknown> & { mcp: Record<string, unknown> };
    expect(offConfig).toMatchObject({ format: 'byok.pi.rpc-launch', version: 14, disableNativeWriteTools: false, commandsRefused: true, credentialSource: 'pi-auth-store', agentUserContext: 'inherit', agentHome: null, fileScope: null });
    expect(offConfig.toolAuthorization).not.toBeNull();
    expect(offConfig).not.toHaveProperty('binding');
    expect(offConfig).not.toHaveProperty('policy');
    expect(offConfig.mcp).not.toHaveProperty('permissionMode');

    const onSession = await startPreparedOperation(adapter, { target: { lane: 'auto' }, instruction: 'hello' }, {
      workspaceDir,
      env: process.env,
      withoutAsking: true,
    });
    sessions.push(onSession);

    const onArgs = argv[1] ?? [];
    const onConfig = JSON.parse(await fs.readFile(onArgs[onArgs.indexOf('--config') + 1]!, 'utf8')) as Record<string, unknown> & { mcp: Record<string, unknown> };
    expect(onConfig).toMatchObject({ format: 'byok.pi.rpc-launch', version: 14, disableNativeWriteTools: false, commandsRefused: false, credentialSource: 'pi-auth-store', agentUserContext: 'inherit', agentHome: null, toolAuthorization: null, fileScope: null });
  });
});

describe('daemon admission', () => {
  let server: TestServer | undefined;
  let daemon: Daemon | undefined;

  afterEach(async () => {
    await daemon?.stop();
    await server?.close();
    daemon = undefined;
    server = undefined;
  });

  it('claims and starts an offer that carries no policy', async () => {
    server = await TestServer.start();
    const adapter = new StubRuntimeAdapter();
    daemon = createDaemonWithAdapters(
      { storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' }, productName: 'Test Product',
        productId: 'test-product',
        serverUrl: server.url,
        agentHome: testAgentHomeConfig(), agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
        storeDir: await tempDir('byok-minimal-guardrails-store-'),
      },
      [adapter],
    );
    await daemon.pair('pairing-code');
    await daemon.start();

    const offer = createEnvelope('task.offer', { target: { lane: 'auto' }, agentRef: freshTestAgentRef(), ...FRESH_OFFER,  instruction: 'no policy' }, { taskId: 'task-no-policy', seq: server.nextSeq() });
    expect('policy' in offer.payload).toBe(false);
    server.send(offer);

    await server.waitFor((envelope) => envelope.type === 'task.claim' && envelope.task_id === 'task-no-policy');
    await server.waitFor((envelope) => envelope.type === 'task.started' && envelope.task_id === 'task-no-policy');
    expect(server.received.some((envelope) => envelope.type === 'task.decline')).toBe(false);
    expect(adapter.startCalls).toHaveLength(1);
    expect(adapter.startCalls[0]?.task.instruction).toBe(daemonMemoryInstruction('no policy'));
    expect(adapter.startCalls[0]?.task).not.toHaveProperty('policy');
  });
});
