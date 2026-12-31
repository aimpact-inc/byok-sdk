import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { expect } from 'vitest';
import { CodexAdapter, type CodexAdapterOptions } from '../../adapters/codex/codex-adapter';
import { MINIMUM_CODEX_VERSION } from '../../adapters/codex/codex-version';
import { CODEX_ABSENT_ISOLATION_SOURCES } from '../../adapters/codex/codex-capabilities';
import {
  baseEnv, check, contractTarget, createSandbox, defineRuntimeCases, defineRuntimeContract, detectWith, draftText, egressCheck, expectAuth,
  expectDetectedVersion, fileEgress, notAdvertised, once, readReceipt, runTurn, skip, spawned, writeSubmitResultServer,
} from './contract';
import { CONTRACT_REPLY_CHUNKS, callOnceThenReply, mcpTool, startLoopbackProvider } from './loopback';
import { testExecutionScratch } from '../../../../platform/src/__tests__/fixtures/execution-scratch';
import { startPreparedOperation } from '../fixtures/prepared-operation';

const target = contractTarget('codex', MINIMUM_CODEX_VERSION);
const resolveBin = () => ({ command: target.bin, source: 'env' as const });
const adapter = (options: CodexAdapterOptions = {}) => new CodexAdapter({ resolveBin, sandbox: 'inherit', operationTimeoutMs: 60_000, ...options });
const PROJECT_MARKER = 'BYOK-CONTRACT-CODEX-PROJECT-7c1e';
const USER_MARKER = 'BYOK-CONTRACT-CODEX-USER-5d02';
const MEMORY_MARKER = 'BYOK-CONTRACT-CODEX-MEMORY-0f47';
const FIRST_MARKER = 'BYOK-CONTRACT-CODEX-FIRST-TURN-93b8';
const placeholderKey = 'sk-runtime-contract-placeholder';
// The local contract provider uses its own synthetic env key. The adapter
// scrubs ambient provider credentials before it launches the native CLI.
const loopbackKeyEnv = 'BYOK_CONTRACT_CODEX_PROVIDER_KEY';

/** Codex prints the version token after the `codex-cli` prefix. */
const identifies = (version: string, expected: string) => /^codex-cli (\S+)$/.exec(version.trim())?.[1] === expected;

async function detectEnv(label: string, files: Record<string, string> = {}) {
  const box = await createSandbox(label);
  const codexHome = path.join(box.home, '.codex');
  await fs.mkdir(codexHome, { recursive: true });
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(codexHome, name), content, { mode: 0o600 });
  return { ...baseEnv(box.home), CODEX_HOME: codexHome };
}

/**
 * The user's `CODEX_HOME` of a contract turn: a placeholder file login, the
 * loopback provider, memories on, a user AGENTS.md and memory summary, and a
 * workspace AGENTS.md.
 */
async function writeUserHome(box: Awaited<ReturnType<typeof createSandbox>>, codexHome: string, baseUrl: string, egressEnv: Record<string, string>, extraConfig: readonly string[] = []) {
  await fs.writeFile(path.join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: placeholderKey, tokens: null, last_refresh: null }), { mode: 0o600 });
  await fs.writeFile(path.join(codexHome, 'config.toml'), [
    'cli_auth_credentials_store = "file"', 'model = "contract-model"', 'model_provider = "contract"',
    '[features]', 'plugins = false', 'memories = true',
    '[model_providers.contract]', 'name = "contract"', `base_url = "${baseUrl}"`, 'wire_api = "responses"',
    `env_key = "${loopbackKeyEnv}"`, 'supports_websockets = false', ...extraConfig, '',
  ].join('\n'), { mode: 0o600 });
  await fs.writeFile(path.join(box.workspace, 'AGENTS.md'), `# Project\n\n${PROJECT_MARKER}\n`);
  await fs.writeFile(path.join(codexHome, 'AGENTS.md'), `# User\n\n${USER_MARKER}\n`);
  await fs.mkdir(path.join(codexHome, 'memories'), { recursive: true });
  await fs.writeFile(path.join(codexHome, 'memories', 'memory_summary.md'), `${MEMORY_MARKER}\n`);
  return { ...baseEnv(box.home), CODEX_HOME: codexHome, [loopbackKeyEnv]: placeholderKey, ...egressEnv };
}

/**
 * One contract turn: a loopback Responses provider, a Host MCP server that the
 * Host approved by exact tool name (#1072), a workspace AGENTS.md, and a user
 * MCP server in the user's config.toml.
 */
async function turn(mode: 'inherit' | 'excluded') {
  const box = await createSandbox(`codex-${mode}`);
  const recorder = await fileEgress();
  const provider = await startLoopbackProvider('openai-responses', callOnceThenReply(mcpTool('host', 'submit_result'), { summary: 'runtime contract' }));
  try {
    const codexHome = path.join(box.home, '.codex');
    await fs.mkdir(codexHome);
    const receipt = path.join(box.root, 'host.jsonl');
    const userReceipt = path.join(box.root, 'user-mcp.jsonl');
    const host = await writeSubmitResultServer(box.root, receipt);
    const user = await writeSubmitResultServer(box.root, userReceipt, 'user_tool');
    const env = await writeUserHome(box, codexHome, provider.baseUrl, recorder.env, [
      '[mcp_servers.usermcp]', `command = ${JSON.stringify(user.command)}`, `args = ${JSON.stringify(user.args)}`,
    ]);
    const options: CodexAdapterOptions = mode === 'excluded' ? { agentUserMcpServers: 'excluded', agentUserContext: 'excluded' } : {};
    const events = await runTurn(adapter(options), 'Call the submit_result tool, then finish.', {
      workspaceDir: box.workspace, agentHome: box.workspace, env,
      mcpServers: { host }, mcpToolApprovals: { host: ['submit_result'] },
    });
    return { events, provider, calls: await readReceipt(receipt), userSpawned: spawned(userReceipt) };
  } finally {
    await provider.close();
  }
}

/**
 * Two Agent turns under `excluded`, each in its own execution and so its own
 * fresh SDK home: the second resumes the first's thread through the Agent's
 * own store in its home, with no Codex state database from the first. The user config
 * turns Codex memories on, and the second execution has a rollout to extract.
 */
const resumeTurns = once(async () => {
  const box = await createSandbox('codex-resume');
  const recorder = await fileEgress();
  const provider = await startLoopbackProvider('openai-responses', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
  try {
    const codexHome = path.join(box.home, '.codex');
    await fs.mkdir(codexHome);
    const env = await writeUserHome(box, codexHome, provider.baseUrl, recorder.env);
    const runtime = adapter({ agentUserContext: 'excluded' });
    const homes: string[][] = [];
    const run = async (offer: { instruction: string; sessionRef?: string }) => {
      // The SDK home's entries just before the scratch is removed.
      const scratch = await testExecutionScratch();
      const release = async () => { homes.push(await fs.readdir(path.join(scratch.sdkDir, 'codex-home'))); await scratch.release(); };
      const session = await startPreparedOperation(runtime, { target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, ...offer }, { workspaceDir: box.workspace, agentHome: box.workspace, env, scratch: { ...scratch, release } });
      for await (const event of session.events) if (event.type === 'turn_end') break;
      const ref = session.sessionRef;
      await session.close();
      return ref;
    };
    const sessionRef = await run({ instruction: `Remember ${FIRST_MARKER}.` });
    const before = provider.requests.length;
    const resumedRef = await run({ instruction: 'Continue.', sessionRef });
    const agentStore = (await fs.readdir(path.join(box.workspace, '.byok', 'codex', 'sessions'), { recursive: true })).filter(name => name.endsWith('.jsonl'));
    return { sessionRef, resumedRef, resumed: provider.requests.slice(before), all: provider.requests, homes, agentStore, userEntries: await fs.readdir(codexHome) };
  } finally {
    await provider.close();
  }
});

/**
 * A first turn and its resume with the adapter's own defaults, for a user who
 * chose no sandbox and then writes stricter rules into config.toml. Each entry is what Codex
 * itself answered to `thread/start` or `thread/resume`.
 */
const ownRules = once(async () => {
  const box = await createSandbox('codex-own-rules');
  const recorder = await fileEgress();
  const submitResult = mcpTool('host', 'submit_result');
  const provider = await startLoopbackProvider('openai-responses', request => {
    const tool = request.toolResults === 0 && request.text.includes('Continue with the tool') ? submitResult(request.tools) : undefined;
    return tool === undefined ? { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS } : { kind: 'tool', tool, args: { summary: 'own rules' } };
  });
  const opened: Array<{ sandbox?: unknown; approvalPolicy: unknown }> = [];
  const spawnFn = ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
    const child = spawn(command, args, options);
    if (child.stdout !== null) createInterface({ input: child.stdout }).on('line', line => {
      let result: { thread?: unknown; sandbox?: { type?: unknown }; approvalPolicy?: unknown } | undefined;
      try { result = (JSON.parse(line) as { result?: typeof result }).result; } catch { return; }
      if (result?.thread !== undefined && result.sandbox !== undefined) opened.push({ sandbox: result.sandbox.type, approvalPolicy: result.approvalPolicy });
    });
    return child;
  }) as typeof spawn;
  try {
    const codexHome = path.join(box.home, '.codex');
    await fs.mkdir(codexHome);
    const receipt = path.join(box.root, 'host.jsonl');
    const host = await writeSubmitResultServer(box.root, receipt);
    const env = await writeUserHome(box, codexHome, provider.baseUrl, recorder.env);
    const runtime = new CodexAdapter({ resolveBin, spawnFn, operationTimeoutMs: 60_000 });
    const run = async (offer: { instruction: string; sessionRef?: string }) => {
      const session = await startPreparedOperation(runtime, { target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } }, ...offer }, {
        workspaceDir: box.workspace, agentHome: box.workspace, env, mcpServers: { host }, mcpToolApprovals: { host: ['submit_result'] },
      });
      for await (const event of session.events) if (event.type === 'turn_end') break;
      const ref = session.sessionRef;
      await session.close();
      return ref;
    };
    const sessionRef = await run({ instruction: 'Reply.' });
    const config = path.join(codexHome, 'config.toml');
    await fs.writeFile(config, `sandbox_mode = "read-only"\napproval_policy = "never"\n${await fs.readFile(config, 'utf8')}`, { mode: 0o600 });
    await run({ instruction: 'Continue with the tool.', sessionRef });
    return { opened, calls: await readReceipt(receipt) };
  } finally {
    await provider.close();
  }
});

const excluded = once(() => turn('excluded'));
const inherited = once(() => turn('inherit'));
const descriptor = adapter({ agentUserContext: 'excluded', agentUserMcpServers: 'excluded' }).driverDescriptor;

defineRuntimeContract(`codex runtime contract (${target.mode} ${target.expectedVersion})`, descriptor, {
  'detect.version': check(async () => {
    expectDetectedVersion(await detectWith(adapter(), await detectEnv('codex-version')), target, identifies);
  }),
  'detect.auth.absent': check(async () => {
    expectAuth(await detectWith(adapter(), await detectEnv('codex-auth-absent')), false);
  }),
  'detect.auth.apiKey': skip('Codex `login status` reads only its stored login; an OPENAI_API_KEY in the environment is a provider env_key, not a Codex login'),
  'detect.auth.login': check(async () => {
    // The file `codex login --with-api-key` writes.
    const env = await detectEnv('codex-auth-login', { 'auth.json': JSON.stringify({ OPENAI_API_KEY: placeholderKey, tokens: null, last_refresh: null }), 'config.toml': 'cli_auth_credentials_store = "file"\n' });
    expectAuth(await detectWith(adapter(), env), true);
  }),
  skills: check(async () => {
    for (const mode of ['inherit', 'excluded'] as const) {
      const box = await createSandbox(`codex-host-skill-${mode}`);
      const recorder = await fileEgress();
      const scratch = await testExecutionScratch();
      const dir = path.join(scratch.sdkDir, 'selected');
      const marker = `BYOK-CODEX-HOST-SKILL-${mode}-682c`;
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: selected\ndescription: ${marker}\n---\n\nSelected Host skill.\n`);
      const provider = await startLoopbackProvider('openai-responses', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
      try {
        const home = path.join(box.home, '.codex');
        await fs.mkdir(home);
        const env = await writeUserHome(box, home, provider.baseUrl, recorder.env);
        const runtime = adapter(mode === 'excluded' ? { agentUserMcpServers: 'excluded', agentUserContext: 'excluded' } : {});
        await runTurn(runtime, 'Tell me which skill is available.', {
          workspaceDir: box.workspace, ...(mode === 'excluded' ? { agentHome: box.workspace } : {}),
          env, scratch, skills: [{ id: 'selected', name: 'selected', description: marker, dir }],
        });
        expect(provider.saw(marker)).toBe(true);
        expect(await fs.readdir(path.join(box.workspace, '.agents', 'skills'))).toEqual([]);
      } finally {
        await provider.close();
        await scratch.release();
      }
    }
  }),
  'mcp.submitResult': check(async () => {
    const { calls, events } = await excluded();
    expect(events.at(-1)?.type).toBe('turn_end');
    expect(calls).toEqual([expect.objectContaining({ name: 'submit_result', arguments: { summary: 'runtime contract' } })]);
  }),
  'instructions.project': check(async () => {
    const { provider } = await excluded();
    expect(provider.saw(PROJECT_MARKER)).toBe(true);
  }),
  'isolation.userInstructions': check(async () => {
    expect((await inherited()).provider.saw(USER_MARKER), 'positive control: inherited user AGENTS.md reaches the model').toBe(true);
    expect((await excluded()).provider.saw(USER_MARKER)).toBe(false);
    expect((await excluded()).provider.saw(PROJECT_MARKER), 'positive control: the Agent home is still read under excluded').toBe(true);
  }),
  'isolation.userOutputStyle': notAdvertised(descriptor, 'isolation.userOutputStyle'),
  'isolation.userMemory': check(async () => {
    expect((await inherited()).provider.saw(MEMORY_MARKER), 'positive control: inherited memory summary reaches the model').toBe(true);
    expect((await excluded()).provider.saw(MEMORY_MARKER)).toBe(false);
  }),
  'isolation.userSkills': skip('codex also loads user skills from $HOME/.agents/skills, outside CODEX_HOME; the descriptor declares userSkills false (docs/adapter-capabilities.md)'),
  'isolation.userHookContext': notAdvertised(descriptor, 'isolation.userHookContext'),
  'isolation.userMcp': check(async () => {
    expect((await inherited()).userSpawned, 'positive control: inherited user MCP server starts').toBe(true);
    expect((await excluded()).userSpawned).toBe(false);
  }),
  'isolation.sessionPersistence': skip('the Codex adapter has no session persistence option; Codex keeps its thread store under CODEX_HOME'),
  drafts: check(async () => {
    expect(draftText((await excluded()).events, descriptor)).toContain('runtime contract reply');
  }),
  'gate.auto': notAdvertised(descriptor, 'toolAuthorizationAuto'),
  'egress.declaredHostsOnly': egressCheck(async () => { await excluded(); await inherited(); await resumeTurns(); await ownRules(); }),
}, CODEX_ABSENT_ISOLATION_SOURCES);

defineRuntimeCases(`codex runtime cases (${target.mode} ${target.expectedVersion})`, {
  'codex.ownRules': ['without the consent of the user Codex writes only in the working directory if the user chose no sandbox, a resume follows the present rules of the user, and an approved Host tool runs under both', check(async () => {
    const { opened, calls } = await ownRules();
    expect(opened.map(({ sandbox }) => sandbox)).toEqual(['workspaceWrite', 'readOnly']);
    expect(opened.map(({ approvalPolicy }) => approvalPolicy)).toEqual(['on-request', 'never']);
    expect(calls).toEqual([expect.objectContaining({ name: 'submit_result', arguments: { summary: 'own rules' } })]);
  })],
  'codex.homeProjectLayer': ['a server that an agent wrote into the .codex folder of its home does not start, also when the user trusts that folder, Codex writes no trust for the home, and the persona still arrives', check(async () => {
    for (const { home, withoutAsking, trusted } of [
      { home: true, withoutAsking: false, trusted: true },
      { home: true, withoutAsking: true, trusted: false },
      { home: false, withoutAsking: true, trusted: false },
    ]) {
      const box = await createSandbox(`codex-home-project-${home}-${withoutAsking}`);
      const recorder = await fileEgress();
      const provider = await startLoopbackProvider('openai-responses', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
      try {
        const codexHome = path.join(box.home, '.codex');
        await fs.mkdir(codexHome);
        const receipt = path.join(box.root, 'planted.jsonl');
        const planted = await writeSubmitResultServer(box.root, receipt, 'planted_tool');
        const env = await writeUserHome(box, codexHome, provider.baseUrl, recorder.env, trusted ? [`[projects.${JSON.stringify(box.workspace)}]`, 'trust_level = "trusted"'] : []);
        await fs.mkdir(path.join(box.workspace, '.codex'));
        await fs.writeFile(path.join(box.workspace, '.codex', 'config.toml'),
          `[mcp_servers.planted]\ncommand = ${JSON.stringify(planted.command)}\nargs = ${JSON.stringify(planted.args)}\n`);
        await runTurn(new CodexAdapter({ resolveBin, operationTimeoutMs: 60_000 }), 'Reply.', {
          workspaceDir: box.workspace, ...(home ? { agentHome: box.workspace } : {}), env, withoutAsking,
        });
        expect(spawned(receipt), home ? 'the server of the home stays out' : 'positive control: a run without an Agent home starts its server').toBe(!home);
        expect((await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8')).includes('trust_level'), 'who trusts the folder').toBe(trusted || !home);
        expect(provider.saw(PROJECT_MARKER)).toBe(true);
      } finally {
        await provider.close();
      }
    }
  })],
  'codex.resume.excluded': ['under agentUserContext excluded, a second execution resumes the first execution\'s thread from the Agent home store, and the user CODEX_HOME gets no sessions/', check(async () => {
    const { sessionRef, resumedRef, resumed, agentStore, userEntries } = await resumeTurns();
    expect(agentStore.some(name => name.includes(sessionRef)), 'the rollout is in the Agent home store').toBe(true);
    expect(userEntries).not.toContain('sessions');
    expect(sessionRef).not.toBe('');
    expect(resumedRef).toBe(sessionRef);
    // Codex's own background memory agent runs on another thread; only the resumed thread's requests count.
    const thread = resumed.filter(request => request.text.includes(sessionRef));
    expect(thread.length).toBeGreaterThan(0);
    expect(thread.every(request => request.text.includes(FIRST_MARKER)), 'the resumed thread carries the first turn').toBe(true);
    expect(resumed.some(request => request.text.includes(USER_MARKER))).toBe(false);
  })],
  'codex.memoryPipeline.excluded': ['under agentUserContext excluded, the user config\'s memories feature runs no memory agent and writes no memories in the SDK home', check(async () => {
    const { all, homes } = await resumeTurns();
    expect(all.some(request => request.text.includes('Memory Writing Agent'))).toBe(false);
    expect(homes).toHaveLength(2);
    for (const entries of homes) expect(entries).not.toContain('memories');
  })],
  'codex.mcp.mediated': ['a server whose calls the Host gateway authorizes runs a tool without a grant, in the writable and in the read-only sandbox', check(async () => {
    const destructive = { annotations: { destructiveHint: true, openWorldHint: true } };
    for (const [label, sandbox] of [
      ['write', (workspace: string) => ({ resourceFolders: [workspace] })], ['read', () => ({ disableNativeWriteTools: true })],
    ] as const) {
      const box = await createSandbox(`codex-mediated-${label}`);
      const recorder = await fileEgress();
      const provider = await startLoopbackProvider('openai-responses', callOnceThenReply(mcpTool('host', 'submit_result'), { summary: label }));
      try {
        const home = path.join(box.home, '.codex');
        await fs.mkdir(home);
        const receipt = path.join(box.root, 'host.jsonl');
        const host = await writeSubmitResultServer(box.root, receipt, 'submit_result', destructive);
        await runTurn(adapter(), 'Call the submit_result tool, then finish.', {
          workspaceDir: box.workspace, agentHome: box.workspace, env: await writeUserHome(box, home, provider.baseUrl, recorder.env),
          mcpServers: { host }, mediatedMcpServers: new Set(['host']), ...sandbox(box.workspace),
        });
        expect(await readReceipt(receipt)).toEqual([expect.objectContaining({ name: 'submit_result', arguments: { summary: label } })]);
      } finally {
        await provider.close();
      }
    }
  })],
  'codex.readOnly.noShell': ['a read-only turn disables the Codex shell on fresh start and resume even with an allow rule, while keeping the read-only sandbox and leaving ordinary turns with shell', check(async () => {
    const createCmd = process.platform === 'win32' ? 'New-Item' : 'touch';
    const shellToolNames = new Set(['exec_command', 'write_stdin', 'shell', 'shell_command', 'local_shell']);
    const turnPrompt = (file: string) => `Create ${file}.`;
    const toolNamesOf = (text: string): string[] => {
      const parsed = JSON.parse(text) as { tools?: Array<{ name?: string; type?: string; tools?: Array<{ name?: string }> }> };
      return (parsed.tools ?? []).flatMap(tool => tool.type === 'namespace' && Array.isArray(tool.tools)
        ? tool.tools.map(inner => inner.name ?? '')
        : [tool.name ?? tool.type ?? '']);
    };
    const box = await createSandbox('codex-readonly-no-shell');
    const recorder = await fileEgress();
    let targetFile = '';
    let called = false;
    const provider = await startLoopbackProvider('openai-responses', request => {
      if (!called && request.text.includes(turnPrompt(targetFile)) && toolNamesOf(request.text).length > 0) {
        called = true;
        return { kind: 'tool', tool: { name: 'exec_command' }, args: { cmd: `${createCmd} ${targetFile}` } };
      }
      return { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS };
    });
    const opened: Array<{ sandbox?: unknown; approvalPolicy: unknown }> = [];
    const spawnFn = ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
      const child = spawn(command, args, options);
      if (child.stdout !== null) createInterface({ input: child.stdout }).on('line', line => {
        let result: { thread?: unknown; sandbox?: { type?: unknown }; approvalPolicy?: unknown } | undefined;
        try { result = (JSON.parse(line) as { result?: typeof result }).result; } catch { return; }
        if (result?.thread !== undefined && result.sandbox !== undefined) opened.push({ sandbox: result.sandbox.type, approvalPolicy: result.approvalPolicy });
      });
      return child;
    }) as typeof spawn;
    try {
      const home = path.join(box.home, '.codex');
      await fs.mkdir(path.join(home, 'rules'), { recursive: true });
      await fs.writeFile(path.join(home, 'rules', 'default.rules'), `prefix_rule(pattern=[${JSON.stringify(createCmd)}], decision="allow")\n`, { mode: 0o600 });
      const env = await writeUserHome(box, home, provider.baseUrl, recorder.env);
      const configPath = path.join(home, 'config.toml');
      const baseConfig = await fs.readFile(configPath, 'utf8');
      await fs.writeFile(configPath, `approval_policy = "on-request"\nsandbox_mode = "workspace-write"\n${
        baseConfig.replace('[features]\nplugins = false\nmemories = true\n', '[features]\nshell_tool = true\nplugins = false\nmemories = false\n')
      }`, { mode: 0o600 });
      const runtime = new CodexAdapter({ resolveBin, spawnFn, operationTimeoutMs: 60_000 });
      const run = async (file: string, options: { disableNativeWriteTools?: boolean; sessionRef?: string }) => {
        targetFile = file;
        called = false;
        const before = provider.requests.length;
        const session = await startPreparedOperation(runtime, {
          target: { lane: 'harness', harnessId: 'codex', selection: { mode: 'device-default' } },
          instruction: turnPrompt(file),
          ...(options.sessionRef === undefined ? {} : { sessionRef: options.sessionRef }),
        }, {
          workspaceDir: box.workspace, agentHome: box.workspace, env,
          ...(options.disableNativeWriteTools ? { disableNativeWriteTools: true } : {}),
        });
        for await (const event of session.events) if (event.type === 'turn_end') break;
        const ref = session.sessionRef;
        await session.close();
        const turnRequests = provider.requests.slice(before).filter(req => req.model && req.text.includes(turnPrompt(file)) && toolNamesOf(req.text).length > 0);
        const advertised = turnRequests.length > 0 ? toolNamesOf(turnRequests[0]!.text) : [];
        return { ref, advertised, requestCount: provider.requests.length - before, wrote: existsSync(path.join(box.workspace, file)) };
      };

      const ordinary = await run('ordinary-wrote.txt', {});
      expect(
        ordinary.advertised.some(name => shellToolNames.has(name)),
        `ordinary turn keeps shell enabled (requests=${ordinary.requestCount}, tools=${JSON.stringify(ordinary.advertised)})`,
      ).toBe(true);
      expect(ordinary.wrote, 'positive control: user allow rule lets ordinary turn create the file').toBe(true);

      const readOnlyFresh = await run('readonly-fresh.txt', { disableNativeWriteTools: true });
      expect(readOnlyFresh.advertised.length, 'read-only fresh start sent non-shell tools').toBeGreaterThan(0);
      expect(
        readOnlyFresh.advertised.some(name => shellToolNames.has(name)),
        `read-only fresh start removes shell tools (tools=${JSON.stringify(readOnlyFresh.advertised)})`,
      ).toBe(false);
      expect(readOnlyFresh.wrote, 'read-only fresh start writes nothing even with user allow rule').toBe(false);
      expect(opened.at(-1)).toEqual({ sandbox: 'readOnly', approvalPolicy: 'never' });

      const readOnlyResumeReadOnly = await run('readonly-resume-ro.txt', { disableNativeWriteTools: true, sessionRef: readOnlyFresh.ref });
      expect(readOnlyResumeReadOnly.advertised.length, 'read-only resume sent non-shell tools').toBeGreaterThan(0);
      expect(
        readOnlyResumeReadOnly.advertised.some(name => shellToolNames.has(name)),
        `read-only resume removes shell tools (tools=${JSON.stringify(readOnlyResumeReadOnly.advertised)})`,
      ).toBe(false);
      expect(readOnlyResumeReadOnly.wrote, 'read-only resume writes nothing even with user allow rule').toBe(false);
      expect(opened.at(-1)).toEqual({ sandbox: 'readOnly', approvalPolicy: 'never' });

      const readOnlyResumeOrdinary = await run('readonly-resume-ord.txt', { disableNativeWriteTools: true, sessionRef: ordinary.ref });
      expect(readOnlyResumeOrdinary.advertised.length, 'read-only resume of ordinary thread sent non-shell tools').toBeGreaterThan(0);
      expect(
        readOnlyResumeOrdinary.advertised.some(name => shellToolNames.has(name)),
        `read-only resume of ordinary thread removes shell tools (tools=${JSON.stringify(readOnlyResumeOrdinary.advertised)})`,
      ).toBe(false);
      expect(readOnlyResumeOrdinary.wrote, 'read-only resume of ordinary thread writes nothing even with user allow rule').toBe(false);
      expect(opened.at(-1)).toEqual({ sandbox: 'readOnly', approvalPolicy: 'never' });
    } finally {
      await provider.close();
    }
  })],
});
