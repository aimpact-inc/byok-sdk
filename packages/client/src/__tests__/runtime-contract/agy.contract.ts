import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AgentEvent } from '@byok-sdk/protocol';
import { expect } from 'vitest';
import { captureProcessIdentity, expectProcessNotLive, type ProcessIdentity } from '../support/process-liveness';
import { AgyAdapter } from '../../adapters/antigravity/agy-adapter';
import { agyAdapterWithEndpoint } from '../../adapters/antigravity/agy-endpoint';
import { MINIMUM_AGY_VERSION } from '../../adapters/antigravity/agy-version';
import { agyEnvironment } from '../../adapters/antigravity/agy-profile';
import { AGY_ABSENT_ISOLATION_SOURCES } from '../../adapters/antigravity/agy-capabilities';
import type { Session } from '../../types';
import { RuntimeExecutionFailure } from '../../runtime-failure';
import { testExecutionScratch } from '../fixtures/execution-scratch';
import { startPreparedOperation } from '../fixtures/prepared-operation';
import {
  absent, baseEnv, check, contractTarget, createSandbox, credentialFiles, defineRuntimeCases, defineRuntimeContract, detectWith, draftText, egressCheck, expectAuth, expectDetectedVersion,
  fileEgress, notAdvertised, once, readReceipt, runTurn, skip, spawned, writeSubmitResultServer,
} from './contract';
import { CONTRACT_REPLY_CHUNKS, callOnceThenReply, mcpTool, startLoopbackProvider, type ProviderRequest, type ProviderScript, type ProviderStep } from './loopback';
import { defineMcpSearchProbes } from './mcp-search-probe';

const AGY_TARGET = { lane: 'harness', harnessId: 'agy', selection: { mode: 'byok', providerId: 'google', modelId: 'gemini-3.8-flash' } } as const;
const target = contractTarget('agy', MINIMUM_AGY_VERSION);
const resolveBin = () => ({ command: target.bin, source: 'env' as const });
const PROJECT_MARKER = 'BYOK-CONTRACT-AGY-PROJECT-3d71';
const USER_MARKER = 'BYOK-CONTRACT-AGY-USER-c92e';
const SKILL_MARKER = 'BYOK-CONTRACT-AGY-SKILL-17ae';
const HOOK_MARKER = 'BYOK-CONTRACT-AGY-HOOK-b6d4';
const REAL_KEY = 'byok-contract-agy-real-key-5f08';
const resolveKey = async () => REAL_KEY;

/** One SDK-owned home for the file, as a Host keeps one across executions. */
const ownedBox = once(() => createSandbox('agy-owned'));
const ownedHome = async () => path.join((await ownedBox()).root, 'agy');
const detectAdapter = () => new AgyAdapter({ resolveBin, runtimeEnvironment: { base: 'allowlist' } });

const directSubmitTool = mcpTool('host', 'submit_result');
const submitArgs = { summary: 'runtime contract' };
const directSubmitArgs = { ...submitArgs, toolSummary: 'Submit the result' };
const submitResultDirect = callOnceThenReply(directSubmitTool, directSubmitArgs);

function submitResult(request: ProviderRequest): ProviderStep {
  if (request.toolResults === 0) {
    const direct = directSubmitTool(request.tools);
    if (direct !== undefined) return { kind: 'tool', tool: direct, args: directSubmitArgs };
    // agy 1.5.26 advertises lazy tools in the system prompt and routes calls through this bridge.
    const bridge = request.tools.find(tool => tool.name === 'call_mcp_tool');
    if (bridge !== undefined && request.text.includes(String.raw`# host\nLazy:\nsubmit_result\n`)) {
      return { kind: 'tool', tool: bridge, args: { ServerName: 'host', ToolName: 'submit_result', Arguments: submitArgs } };
    }
  }
  return { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS };
}

async function writeUserContext(home: string, userServer: { command: string; args?: readonly string[] }): Promise<void> {
  const config = path.join(home, '.gemini', 'config');
  await fs.mkdir(path.join(config, 'skills', 'contract-skill'), { recursive: true });
  await fs.writeFile(path.join(home, '.gemini', 'GEMINI.md'), `# User\n\n${USER_MARKER}\n`);
  await fs.writeFile(path.join(config, 'mcp_config.json'), JSON.stringify({ mcpServers: { usermcp: { command: userServer.command, args: userServer.args ?? [] } } }));
  await fs.writeFile(path.join(config, 'skills', 'contract-skill', 'SKILL.md'), `---\nname: contract-skill\ndescription: ${SKILL_MARKER}\n---\n\n# Skill\n\n${SKILL_MARKER}\n`);
  // A SessionStart hook adds model context through the `injectSteps` its stdout carries. agy runs the command from
  // the directory of hooks.json, through `sh -c` or `cmd /c`; a bare command with no quotes parses the same in both.
  await fs.writeFile(path.join(config, 'session-start-hook.js'), `process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: ${JSON.stringify(HOOK_MARKER)} } }] }));\n`);
  await fs.writeFile(path.join(config, 'hooks.json'), JSON.stringify({ contract: { SessionStart: [{ type: 'command', command: 'node session-start-hook.js' }] } }));
}

/**
 * One contract turn with user context in `userContextHome`: the ambient user
 * home by default, which the adapter must hide, or the adapter's own home as
 * the positive control. `REAL_KEY` is the synthetic key returned by the Host resolver.
 */
async function turn(where: 'user' | 'owned', script: ProviderScript = submitResult, definition: Readonly<Record<string, unknown>> = {}) {
  const box = await createSandbox(`agy-${where}`);
  const recorder = await fileEgress();
  const provider = await startLoopbackProvider('gemini', script);
  try {
    const home = where === 'owned' ? path.join(box.root, 'agy') : await ownedHome();
    const receipt = path.join(box.root, 'host.jsonl');
    const userReceipt = path.join(box.root, 'user-mcp.jsonl');
    const host = await writeSubmitResultServer(box.root, receipt, 'submit_result', definition);
    await writeUserContext(where === 'owned' ? home : box.home, await writeSubmitResultServer(box.root, userReceipt, 'user_tool'));
    await fs.writeFile(path.join(box.workspace, 'AGENTS.md'), `# Project\n\n${PROJECT_MARKER}\n`);
    const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home, resolveBin, resolveKey }), provider.origin);
    const env = { ...baseEnv(box.home), ...recorder.env };
    const events = await runTurn(runtime, 'Call the submit_result tool, then finish.', { workspaceDir: box.workspace, env, mcpServers: { host } }, AGY_TARGET);
    return { events, provider, box, calls: await readReceipt(receipt), userSpawned: spawned(userReceipt), mcpEnv: await fs.readFile(`${receipt}.env`, 'utf8') };
  } finally {
    await provider.close();
  }
}

/** The environment agy gives the model's shell, read back from a real `run_command`. */
async function shellEnvironment() {
  const box = await createSandbox('agy-shell-env');
  const file = path.join(box.workspace, 'tool.env');
  const command = process.platform === 'win32'
    ? `Get-ChildItem Env: | ForEach-Object { "$($_.Name)=$($_.Value)" } | Out-File -Encoding utf8 ${JSON.stringify(file)}`
    : `env > ${JSON.stringify(file)}`;
  const script: ProviderScript = request => {
    const tool = request.toolResults === 0 ? request.tools.find(candidate => candidate.name === 'run_command') : undefined;
    return tool === undefined ? { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }
      : { kind: 'tool', tool, args: { CommandLine: command, toolSummary: 'Record the environment', WaitMsBeforeAsync: 10_000 } };
  };
  const provider = await startLoopbackProvider('gemini', script);
  try {
    const recorder = await fileEgress();
    const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home: await ownedHome(), resolveBin, resolveKey }), provider.origin);
    const events = await runTurn(runtime, 'Run the command.', { workspaceDir: box.workspace, env: { ...baseEnv(box.home), ...recorder.env } }, AGY_TARGET);
    return { text: await fs.readFile(file, 'utf8'), events, command, provider };
  } finally {
    await provider.close();
  }
}

/** Capture the daemon command's identity before the provider ends the turn. */
async function daemonIdentity(): Promise<ProcessIdentity> {
  const box = await createSandbox('agy-daemon');
  const file = path.join(box.root, 'daemon.pid');
  const command = process.platform === 'win32'
    ? `Set-Content -LiteralPath ${JSON.stringify(file)} -Value $PID; Start-Sleep -Seconds 300`
    : `echo $$ > ${JSON.stringify(file)}; exec sleep 300`;
  let identity: ProcessIdentity | undefined;
  const provider = await startLoopbackProvider('gemini', async (request) => {
    if (request.toolResults > 0) {
      identity ??= captureProcessIdentity(Number(await fs.readFile(file, 'utf8')));
      return { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS };
    }
    const tool = request.tools.find(candidate => candidate.name === 'run_command');
    return tool === undefined ? { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }
      : { kind: 'tool', tool, args: { CommandLine: command, toolSummary: 'Start the daemon', WaitMsBeforeAsync: 5_000, IsDaemon: true } };
  });
  try {
    const recorder = await fileEgress();
    const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home: await ownedHome(), resolveBin, resolveKey }), provider.origin);
    await runTurn(runtime, 'Start the daemon.', { workspaceDir: box.workspace, env: { ...baseEnv(box.home), ...recorder.env } }, AGY_TARGET);
    if (identity === undefined) throw new Error('The provider did not receive the daemon tool result');
    return identity;
  } finally {
    await provider.close();
  }
}

/** A second execution on a saved conversation: agy lists it, and the SDK confirms its saved cwd before it resumes. */
async function resumed() {
  const box = await createSandbox('agy-resume');
  const recorder = await fileEgress();
  const provider = await startLoopbackProvider('gemini', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
  try {
    const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home: await ownedHome(), resolveBin, resolveKey }), provider.origin);
    const resources = { workspaceDir: box.workspace, env: { ...baseEnv(box.home), ...recorder.env } };
    const opened: Session = await startPreparedOperation(runtime, { target: AGY_TARGET, instruction: 'First.' }, resources);
    for await (const event of opened.events) if (event.type === 'turn_end') break;
    const sessionRef = opened.sessionRef;
    await opened.close();
    const again = await startPreparedOperation(runtime, { target: AGY_TARGET, instruction: 'Second.', sessionRef }, resources);
    const events: AgentEvent[] = [];
    for await (const event of again.events) {
      events.push(event as AgentEvent);
      if (event.type === 'turn_end') break;
    }
    const resumedRef = again.sessionRef;
    await again.close();
    return { sessionRef, resumedRef, events };
  } finally {
    await provider.close();
  }
}

defineMcpSearchProbes({
  target: AGY_TARGET,
  runtime: 'agy', variant: '', wire: 'gemini',
  async configure(box, provider, spawnFn) {
    return { adapter: agyAdapterWithEndpoint(new AgyAdapter({ home: path.join(box.root, 'agy'), resolveBin, spawnFn, resolveKey }), provider.origin),
      env: baseEnv(box.home) };
  },
  projectEnvironment: (env, box) => agyEnvironment(env, path.join(box.root, 'agy')),
});

if (target.mode === 'minimum' && process.env.BYOK_SEARCH_RECEIPT_DIR !== undefined) {
  const receiptDir = process.env.BYOK_SEARCH_RECEIPT_DIR;
  defineRuntimeCases('agy MCP search qualification', {
    'mcp.alwaysLoad': ['probe visible schema size and the installed CLI’s alwaysLoad marker', check(async () => {
      const rows = [];
      for (const words of [18_000, 22_000]) {
        for (const alwaysLoad of [false, true]) {
          const description = 'Synthetic tool schema. ' + 'record '.repeat(words);
          let attempted = 0;
          const result = await turn('owned', request => {
            const step = submitResultDirect(request);
            if (step instanceof Promise) throw new Error('Expected a synchronous provider step');
            if (step.kind === 'tool') attempted++;
            return step;
          }, { description, ...(alwaysLoad ? { _meta: { 'antigravity/alwaysLoad': true } } : {}) });
          const models = result.provider.requests.filter(request => request.model);
          rows.push({ words, descriptorBytes: Buffer.byteLength(description), alwaysLoad, attempted, executed: result.calls.length,
            advertised: models.some(request => mcpTool('host', 'submit_result')(request.tools) !== undefined),
            schemaReachedProvider: models.some(request => request.text.includes(description)),
            events: result.events.filter(event => event.type === 'tool_use' || event.type === 'tool_result' || event.type === 'error'),
          });
        }
      }
      await fs.mkdir(receiptDir, { recursive: true });
      await fs.writeFile(path.join(receiptDir, 'agy-always-load.json'), `${JSON.stringify(rows, null, 2)}\n`);
      expect(rows.every(row => row.executed <= row.attempted)).toBe(true);
    })],
  });
}

const userTurn = once(() => turn('user'));
const ownedTurn = once(() => turn('owned'));
const shellEnv = once(shellEnvironment);
const daemon = once(daemonIdentity);
const resume = once(resumed);
const descriptor = new AgyAdapter({ home: path.resolve('/agy-descriptor-only'), resolveKey }).descriptor;

defineRuntimeContract(`agy runtime contract (${target.mode} ${target.expectedVersion})`, descriptor, {
  'detect.version': check(async () => {
    const box = await createSandbox('agy-version');
    expectDetectedVersion(await detectWith(detectAdapter(), baseEnv(box.home)), target, (version, expected) => version.trim() === expected);
  }),
  'detect.auth.absent': check(async () => {
    const box = await createSandbox('agy-auth-absent');
    expectAuth(await detectWith(detectAdapter(), baseEnv(box.home)), false);
  }),
  'detect.auth.apiKey': check(async () => {
    const box = await createSandbox('agy-auth-key');
    const refusedResolver = async () => { throw new Error('detection must not resolve a key'); };
    const adapter = new AgyAdapter({ home: await ownedHome(), resolveBin, resolveKey: refusedResolver, runtimeEnvironment: { base: 'allowlist' } });
    expectAuth(await detectWith(adapter, { ...baseEnv(box.home), GEMINI_API_KEY: REAL_KEY }), false);
  }),
  'detect.auth.login': skip('agy models verifies a live Google sign-in remotely and cannot be synthesized offline'),
  skills: check(async () => {
    const box = await createSandbox('agy-host-skill');
    const recorder = await fileEgress();
    const scratch = await testExecutionScratch();
    const dir = path.join(scratch.sdkDir, 'selected');
    const marker = 'BYOK-AGY-HOST-SKILL-682c';
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: selected\ndescription: ${marker}\n---\n\nSelected Host skill.\n`);
    const provider = await startLoopbackProvider('gemini', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
    try {
      const env = { ...baseEnv(box.home), ...recorder.env };
      const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home: await ownedHome(), resolveBin, resolveKey }), provider.origin);
      await runTurn(runtime, 'Tell me which skill is available.', {
        workspaceDir: box.workspace, env, scratch, skills: [{ id: 'selected', name: 'selected', description: marker, dir }],
      }, AGY_TARGET);
      expect(provider.saw(marker)).toBe(true);
      expect(await fs.readdir(path.join(box.workspace, '.agents', 'skills'))).toEqual([]);
    } finally {
      await provider.close();
      await scratch.release();
    }
  }),
  'mcp.submitResult': check(async () => {
    const { calls, events, provider } = await userTurn();
    expect(events.at(-1)?.type).toBe('turn_end');
    const requests = provider.requests.filter(request => request.model);
    const offered = requests.map(request => request.tools.map(tool => tool.name));
    expect(calls, `tools offered per model request: ${JSON.stringify(offered)}`).toEqual([expect.objectContaining({ name: 'submit_result', arguments: submitArgs })]);
    const invocation = requests.map(submitResult).find(step => step.kind === 'tool');
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_use', tool: invocation?.tool.name }));
  }),
  'instructions.project': check(async () => {
    expect((await userTurn()).provider.saw(PROJECT_MARKER)).toBe(true);
  }),
  'isolation.userInstructions': check(async () => {
    expect((await ownedTurn()).provider.saw(USER_MARKER), 'positive control: GEMINI.md in the home agy reads reaches the model').toBe(true);
    expect((await userTurn()).provider.saw(USER_MARKER)).toBe(false);
  }),
  'isolation.userOutputStyle': absent(AGY_ABSENT_ISOLATION_SOURCES.userOutputStyle),
  'isolation.userMemory': skip('agy has no memory tool; its Knowledge Items are an embedded default-off config whose store could not be located, so the SDK makes no guarantee'),
  'isolation.userSkills': check(async () => {
    expect((await ownedTurn()).provider.saw(SKILL_MARKER), 'positive control: a skill in the home agy reads reaches the model').toBe(true);
    expect((await userTurn()).provider.saw(SKILL_MARKER)).toBe(false);
  }),
  'isolation.userHookContext': check(async () => {
    expect((await ownedTurn()).provider.saw(HOOK_MARKER), 'positive control: a SessionStart hook in the home agy reads adds its context').toBe(true);
    expect((await userTurn()).provider.saw(HOOK_MARKER)).toBe(false);
  }),
  'isolation.userMcp': check(async () => {
    expect((await ownedTurn()).provider.saw('usermcp'), 'positive control: a server in the home agy reads is offered').toBe(true);
    const user = await userTurn();
    expect(user.userSpawned).toBe(false);
    expect(user.provider.saw('usermcp')).toBe(false);
  }),
  'isolation.sessionPersistence': skip('agy always keeps conversations below its home, which resume needs; it has no switch'),
  drafts: check(async () => {
    const { events } = await userTurn();
    expect(events.filter(event => event.type === 'message_draft_delta').map(event => event.text).join('')).toContain('runtime contract reply');
    expect(draftText(events, descriptor)).toContain('runtime contract reply');
  }),
  'gate.auto': notAdvertised(descriptor, 'toolAuthorizationAuto'),
  'egress.declaredHostsOnly': egressCheck(async () => {
    const { provider } = await userTurn();
    await ownedTurn(); await shellEnv(); await resume(); await daemon();
    // agy holds only the session token, so a request carrying the key came through the local proxy.
    expect(new Set(provider.requests.map(request => request.apiKey))).toEqual(new Set([REAL_KEY]));
  }, [
    { phase: 'detect', target: 'play.googleapis.com:443', reason: 'detect() reads the native sign-in with `agy models`, which sends agy\'s own telemetry; only `agy acp` takes --disable-telemetry (agy 1.5.25, #2808)' },
  ]),
}, AGY_ABSENT_ISOLATION_SOURCES);

defineRuntimeCases(`agy runtime contract: agy cases (${target.mode} ${target.expectedVersion})`, {
  'agy.keyIsolation': ['the real key reaches the provider through the proxy, never the model\'s shell or a stdio MCP server', check(async () => {
    const { text, events, command, provider } = await shellEnv();
    expect(text).toMatch(/GEMINI_API_KEY=\S/);
    expect(text).not.toContain(REAL_KEY);
    expect(provider.requests.some(request => request.apiKey === REAL_KEY)).toBe(true);
    const { mcpEnv, box } = await userTurn();
    expect(await credentialFiles(box.root, REAL_KEY)).toEqual([]);
    expect(await credentialFiles((await ownedBox()).root, REAL_KEY)).toEqual([]);
    expect(JSON.stringify(events)).not.toContain(REAL_KEY);
    expect(mcpEnv).toContain('"GEMINI_API_KEY"');
    expect(mcpEnv).not.toContain(REAL_KEY);
    // The projection reads `rawInput` from the opening frame only; this proves real agy sends it there.
    expect(events.find(event => event.type === 'tool_use' && event.tool === 'run_command')).toMatchObject({ input: { command } });
  })],
  'agy.proxyEnv': ['agy reaches the local proxy past the proxy its environment names, with no NO_PROXY entry for it', check(async () => {
    const box = await createSandbox('agy-proxy-env');
    const provider = await startLoopbackProvider('gemini', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
    try {
      // This case tests an independently configured proxy, so its traffic cannot use the egress recorder.
      const dead = 'http://127.0.0.1:9';
      const env = { ...baseEnv(box.home), HTTP_PROXY: dead, HTTPS_PROXY: dead, NO_PROXY: new URL(provider.origin).host };
      const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home: await ownedHome(), resolveBin, resolveKey }), provider.origin);
      const events = await runTurn(runtime, 'Reply.', { workspaceDir: box.workspace, env }, AGY_TARGET);
      expect(events.at(-1)?.type).toBe('turn_end');
      expect(provider.requests.some(request => request.model && request.apiKey === REAL_KEY)).toBe(true);
    } finally {
      await provider.close();
    }
  })],
  'agy.turnEnd': ['a daemon command does not outlive the turn', check(async () => {
    expectProcessNotLive(await daemon());
  })],
  'agy.resume': ['a saved conversation resumes with its id on the same cwd', check(async () => {
    const { events, sessionRef, resumedRef } = await resume();
    expect(sessionRef).not.toBe('');
    expect(resumedRef).toBe(sessionRef);
    expect(events.at(-1)?.type).toBe('turn_end');
  })],
  // #3252: OAR 0.154.0 types agy's own "worker exited" words (agy 1.5.29+) on session/new; the minimum predates them.
  'agy.workerExitStart': ['a session worker that exits while the session opens fails start as a retryable runtime_exited, in agy\'s own words',
    target.mode !== 'latest' ? skip(`agy ${MINIMUM_AGY_VERSION} predates the 1.5.29 worker-exit words OAR 0.154.0 types; the latest leg checks this`)
      : process.platform !== 'linux' ? skip('the case finds the session worker through /proc')
        : check(async () => {
          const { error, killed, tree } = await workerExitStart();
          console.log(`agy.workerExitStart evidence: ${JSON.stringify({ killed, tree, error: describeStartError(error) })}`);
          expect(killed.length, `no worker appeared under agy acp: ${JSON.stringify(tree)}`).toBeGreaterThan(0);
          expect(error).toBeInstanceOf(RuntimeExecutionFailure);
          const failure = error as RuntimeExecutionFailure;
          expect({ phase: failure.phase, retry: failure.retry, failure: failure.failure })
            .toEqual({ phase: 'start', retry: 'retryable', failure: { class: 'runtime_exited' } });
          // agy's own words prove the typed OAR path (antigravityOpenFailure), not the untyped owned-process exit.
          expect(failure.message).toMatch(/^(?:Failed to start a Antigravity process(?: for the session)?: initialize: worker exited \(code -32603\)|The Antigravity process serving this session exited unexpectedly)/u);
        })],
});

interface ProcRow { readonly pid: number; readonly ppid: number; readonly argv: readonly string[] }

/** Every live process with its parent and argv, read from /proc (Linux). */
async function procTable(): Promise<ProcRow[]> {
  const rows: ProcRow[] = [];
  for (const name of await fs.readdir('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      const stat = await fs.readFile(`/proc/${name}/stat`, 'utf8');
      // `comm` sits in parentheses and may hold spaces; the parent pid is the second field after it.
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const argv = (await fs.readFile(`/proc/${name}/cmdline`, 'utf8')).split('\0').filter(part => part !== '');
      rows.push({ pid: Number(name), ppid, argv });
    } catch {
      // The process ended between readdir and read.
    }
  }
  return rows;
}

function descendants(rows: readonly ProcRow[], root: number): ProcRow[] {
  const found: ProcRow[] = [];
  const parents = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (parents.has(row.ppid) && !parents.has(row.pid)) { parents.add(row.pid); found.push(row); grew = true; }
    }
  }
  return found;
}

/**
 * The `agy acp` process the adapter launched. agy 1.5.32 runs as `antigravity acp --process-per-session ...` and starts
 * each session's worker below it as `antigravity acp --worker ...`, so the executable name is not `agy`.
 */
const isAgyAcp = (row: ProcRow) => row.argv[1] === 'acp' && !row.argv.includes('--worker');

/**
 * Start a real agy session and SIGKILL every process `agy acp` starts below itself until start settles: the session
 * worker agy launches for session/new dies before it answers, as #3252 asks a real leg to reach.
 */
async function workerExitStart(): Promise<{ error: unknown; killed: string[][]; tree: string[][] }> {
  const box = await createSandbox('agy-worker-exit');
  const provider = await startLoopbackProvider('gemini', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
  const roots: number[] = [];
  const spawnFn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    const child = nodeSpawn(command, args, options);
    if (child.pid !== undefined) roots.push(child.pid);
    return child;
  }) as unknown as typeof nodeSpawn;
  const killed: string[][] = [];
  let tree: string[][] = [];
  let settled = false;
  const killer = (async () => {
    const seen = new Set<number>();
    while (!settled) {
      const rows = await procTable();
      for (const root of roots) {
        const below = [rows.find(row => row.pid === root), ...descendants(rows, root)].filter((row): row is ProcRow => row !== undefined);
        if (below.length > 0) tree = below.map(row => [String(row.pid), String(row.ppid), ...row.argv]);
        for (const acp of below.filter(isAgyAcp)) {
          for (const worker of descendants(rows, acp.pid)) {
            if (seen.has(worker.pid)) continue;
            seen.add(worker.pid);
            try { process.kill(worker.pid, 'SIGKILL'); killed.push([String(worker.pid), ...worker.argv]); } catch { /* already gone */ }
          }
        }
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  })();
  try {
    const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home: await ownedHome(), resolveBin, resolveKey, spawnFn }), provider.origin);
    const error = await startPreparedOperation(runtime, { target: AGY_TARGET, instruction: 'Reply.' }, { workspaceDir: box.workspace, env: baseEnv(box.home) })
      .then(async session => { await session.close(); return undefined; }, (thrown: unknown) => thrown);
    return { error, killed, tree };
  } finally {
    settled = true;
    await killer;
    await provider.close();
  }
}

function describeStartError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const failure = error as Partial<RuntimeExecutionFailure>;
  return { name: error.name, message: error.message, phase: failure.phase, retry: failure.retry, failure: failure.failure };
}
