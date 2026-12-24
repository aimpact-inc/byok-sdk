import { execFileSync, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AgentEvent } from '@byok-sdk/protocol';
import { expect, vi } from 'vitest';
import { captureProcessIdentity, expectProcessNotLive, type ProcessIdentity } from '../support/process-liveness';
import { AgyAdapter } from '../../adapters/antigravity/agy-adapter';
import { agyAdapterWithEndpoint } from '../../adapters/antigravity/agy-endpoint';
import { MINIMUM_AGY_VERSION } from '../../adapters/antigravity/agy-version';
import { agyEnvironment } from '../../adapters/antigravity/agy-profile';
import { AGY_ABSENT_ISOLATION_SOURCES } from '../../adapters/antigravity/agy-capabilities';
import { DEFAULT_AGENT_EGRESS_POLICY } from '../../daemon/agent-egress-policy';
import { createDaemonWithAdapters } from '../../daemon/create-daemon';
import { RuntimeExecutionFailure } from '../../runtime-failure';
import type { Session } from '../../types';
import { testExecutionScratch, testScratchRoot } from '../fixtures/execution-scratch';
import { startPreparedOperation } from '../fixtures/prepared-operation';
import { startRealServer, submitAgentTask } from '../fixtures/real-server';
import { testAgentHomeConfig } from '../fixtures/test-agent';
import {
  absent, baseEnv, check, contractTarget, createSandbox, credentialFiles, defineRuntimeCases, defineRuntimeContract, detectWith, draftText, egressCheck, expectAuth, expectDetectedVersion,
  fileEgress, notAdvertised, once, readReceipt, runTurn, skip, spawned, writeSubmitResultServer, type ContractCheck, type ContractSkip,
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
  // #3252, #3282: OAR 0.154.0 types agy's -32603 worker-exit wording on session/new, session/list (resume cwd check),
  // and session/resume as RuntimeFailureError('runtime_exited'). Both 1.5.25 (minimum) and 1.5.32+ (latest) emit these
  // exact messages when the per-session `antigravity acp --worker` child exits while the front process stays alive.
  'agy.workerExitStart': ['a session worker that exits during session/new, session/list or session/resume fails start as retryable runtime_exited and reaps the process tree',
    process.platform !== 'linux'
      ? skip('worker discovery reads Linux /proc/<pid>/task/*/children')
      : check(async () => {
        const evidence = [];
        for (const method of ['session/new', 'session/list', 'session/resume'] as const) {
          const result = await observeWorkerExitStart(method);
          evidence.push({ method, attempts: result.attempts, shortWordingObserved: result.shortWordingObserved, killed: result.killed, error: describeStartError(result.error) });
          expect(result.killed.length, `${method}: no --worker child was observed under antigravity acp`).toBeGreaterThan(0);
          expect(result.error).toBeInstanceOf(RuntimeExecutionFailure);
          const failure = result.error as RuntimeExecutionFailure;
          expect({ phase: failure.phase, retry: failure.retry, failure: failure.failure })
            .toEqual({ phase: 'start', retry: 'retryable', failure: { class: 'runtime_exited' } });
          // agy's own wording proves the typed OAR antigravityOpenFailure path, not an untyped front-process exit.
          expect(failure.message).toMatch(OAR_MATCHED_WORKER_EXIT);
          for (const processIdentity of result.observedProcesses) expectProcessNotLive(processIdentity);
        }
        console.log(`agy.workerExitStart evidence (${target.mode} ${target.expectedVersion}): ${JSON.stringify(evidence)}`);
      })],
  'agy.workerExitHost': ['a real agy worker-exit start failure reaches the Host through Daemon and Server as retryable runtime_exited',
    process.platform !== 'linux'
      ? skip('worker discovery reads Linux /proc/<pid>/task/*/children')
      : check(async () => {
        const result = await observeWorkerExitAtHost();
        console.log(`agy.workerExitHost evidence (${target.mode} ${target.expectedVersion}): ${JSON.stringify({
          attempts: result.attempts, shortWordingObserved: result.shortWordingObserved, killed: result.killed,
          hostResult: result.hostResult, terminalType: result.terminalType, terminalPayload: result.terminalPayload,
        })}`);
        expect(result.killed.length, 'no --worker child was observed under antigravity acp').toBeGreaterThan(0);
        expect(result.hostResult).toMatchObject({
          state: 'Failed',
          retryable: true,
          failure: { class: 'runtime_exited' },
          reason: expect.stringMatching(OAR_MATCHED_WORKER_EXIT),
        });
        expect(result.terminalType).toBe('task.fail');
        expect(result.terminalPayload).toMatchObject({
          executor: { id: 'agy' },
          retryable: true,
          failure: { class: 'runtime_exited' },
          reason: expect.stringMatching(OAR_MATCHED_WORKER_EXIT),
        });
        for (const processIdentity of result.observedProcesses) expectProcessNotLive(processIdentity);
      })],
});

type WorkerExitMethod = 'session/new' | 'session/list' | 'session/resume';
const OAR_MATCHED_WORKER_EXIT = /^(?:Failed to start a Antigravity process(?: for the session)?: initialize: worker exited \(code -32603\)|The Antigravity process serving this session exited unexpectedly\b)/u;
// Live 1.5.25/1.5.32 Go startup race (~17% of immediate kills): cmd.Wait() beats the initialize RPC EOF and returns
// the shorter wording without `: initialize:` / `(code -32603)`, which OAR 0.154.0 does not yet match.
const OAR_UNMATCHED_SHORT_WORKER_EXIT = /^Failed to start a Antigravity process(?: for the session)?: worker exited$/u;
const MAX_WORKER_EXIT_ATTEMPTS = 6;

interface LinuxProc { readonly pid: number; readonly argv: readonly string[] }

async function linuxChildPids(pid: number): Promise<number[]> {
  const children = new Set<number>();
  try {
    for (const tid of await fs.readdir(`/proc/${pid}/task`)) {
      try {
        for (const token of (await fs.readFile(`/proc/${pid}/task/${tid}/children`, 'utf8')).trim().split(/\s+/)) {
          if (token !== '') children.add(Number(token));
        }
      } catch { /* thread ended */ }
    }
  } catch { /* process ended */ }
  return [...children];
}

async function linuxDescendants(rootPid: number): Promise<LinuxProc[]> {
  const found: LinuxProc[] = [];
  const queue = [rootPid];
  const seen = new Set([rootPid]);
  while (queue.length > 0) {
    const pid = queue.shift()!;
    for (const childPid of await linuxChildPids(pid)) {
      if (seen.has(childPid)) continue;
      seen.add(childPid);
      try {
        const argv = (await fs.readFile(`/proc/${childPid}/cmdline`, 'utf8')).split('\0').filter(part => part !== '');
        found.push({ pid: childPid, argv });
        queue.push(childPid);
      } catch { /* child ended */ }
    }
  }
  return found;
}

interface WorkerKillTracker {
  readonly spawnFn: typeof nodeSpawn;
  readonly killed: string[][];
  readonly observedProcesses: () => ProcessIdentity[];
  stop(): Promise<void>;
}

/**
 * Wraps `spawn` to observe JSON-RPC open traffic on the real `antigravity acp --process-per-session` process and
 * SIGKILL only the per-session `--worker` child spawned for `targetMethod`, stopping as soon as that RPC answers so
 * later steps (e.g. `session/set_config_option`) are never disturbed.
 */
function createWorkerKillSpawn(targetMethod: WorkerExitMethod): WorkerKillTracker {
  const killed: string[][] = [];
  const observed = new Map<number, ProcessIdentity>();
  const loops: Promise<void>[] = [];
  let stopped = false;

  const rememberProcess = (pid: number): void => {
    if (observed.has(pid)) return;
    try { observed.set(pid, captureProcessIdentity(pid)); } catch { /* already gone */ }
  };

  const spawnFn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    const child: ChildProcess = nodeSpawn(command, [...args], options);
    if (args[0] !== 'acp' || child.pid === undefined) return child;
    const frontPid = child.pid;
    rememberProcess(frontPid);
    const preExisting = new Set<number>();
    let armed = false;
    let targetId: string | number | undefined;
    let done = false;

    const recordLines = (onLine: (line: string) => void) => {
      let buffer = '';
      return (chunk: unknown) => {
        buffer += typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        for (;;) {
          const nl = buffer.indexOf('\n');
          if (nl === -1) break;
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line !== '') onLine(line);
        }
      };
    };

    const onOutbound = recordLines(line => {
      try {
        const msg = JSON.parse(line) as { id?: string | number; method?: string };
        if (msg.method === targetMethod && msg.id !== undefined) {
          targetId = msg.id;
          armed = true;
        }
      } catch { /* non-JSON */ }
    });
    if (child.stdin !== null) {
      const originalWrite = child.stdin.write.bind(child.stdin);
      child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
        onOutbound(chunk);
        return (originalWrite as (...writeArgs: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof child.stdin.write;
    }

    const onInbound = recordLines(line => {
      try {
        const msg = JSON.parse(line) as { id?: string | number; result?: unknown; error?: unknown };
        if (targetId !== undefined && msg.id === targetId && (msg.result !== undefined || msg.error !== undefined)) {
          done = true;
        }
      } catch { /* non-JSON */ }
    });
    // Attach after owned-line-process registers its own stdout data listener synchronously.
    queueMicrotask(() => { child.stdout?.on('data', onInbound); });
    child.once('close', () => { done = true; });

    loops.push((async () => {
      const signalled = new Set<number>();
      while (!stopped && !done) {
        const descendants = await linuxDescendants(frontPid);
        for (const proc of descendants) {
          rememberProcess(proc.pid);
          if (!armed) {
            preExisting.add(proc.pid);
            continue;
          }
          if (preExisting.has(proc.pid) || signalled.has(proc.pid) || !proc.argv.includes('--worker')) continue;
          signalled.add(proc.pid);
          try {
            process.kill(proc.pid, 'SIGKILL');
            killed.push([String(proc.pid), ...proc.argv]);
          } catch { /* worker already exited */ }
        }
        await new Promise(resolve => setTimeout(resolve, 2));
      }
    })());

    return child;
  }) as unknown as typeof nodeSpawn;

  return {
    spawnFn,
    killed,
    observedProcesses: () => [...observed.values()],
    async stop() {
      stopped = true;
      await Promise.all(loops);
    },
  };
}

function isShortUnmatchedWorkerExit(error: unknown): error is RuntimeExecutionFailure {
  return error instanceof RuntimeExecutionFailure
    && error.phase === 'start'
    && error.retry === 'retryable'
    && error.failure.class === 'unknown'
    && OAR_UNMATCHED_SHORT_WORKER_EXIT.test(error.message);
}

async function observeWorkerExitStart(method: WorkerExitMethod) {
  const box = await createSandbox(`agy-worker-exit-${method.replace('/', '-')}`);
  const provider = await startLoopbackProvider('gemini', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
  const home = await ownedHome();
  try {
    let sessionRef: string | undefined;
    if (method !== 'session/new') {
      const seedRuntime = agyAdapterWithEndpoint(new AgyAdapter({ home, resolveBin, resolveKey }), provider.origin);
      const seeded: Session = await startPreparedOperation(seedRuntime, { target: AGY_TARGET, instruction: 'Seed conversation.' }, { workspaceDir: box.workspace, env: baseEnv(box.home) });
      for await (const event of seeded.events) if (event.type === 'turn_end') break;
      sessionRef = seeded.sessionRef;
      await seeded.close();
      expect(sessionRef).not.toBe('');
    }
    const shortWordingObserved: string[] = [];
    for (let attempt = 1; attempt <= MAX_WORKER_EXIT_ATTEMPTS; attempt += 1) {
      const tracker = createWorkerKillSpawn(method);
      try {
        const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home, resolveBin, resolveKey, spawnFn: tracker.spawnFn }), provider.origin);
        const error = await startPreparedOperation(
          runtime,
          { target: AGY_TARGET, instruction: 'Reply.', ...(sessionRef === undefined ? {} : { sessionRef }) },
          { workspaceDir: box.workspace, env: baseEnv(box.home) },
        ).then(async session => { await session.close(); return undefined; }, (thrown: unknown) => thrown);
        await tracker.stop();
        if (isShortUnmatchedWorkerExit(error) && attempt < MAX_WORKER_EXIT_ATTEMPTS) {
          shortWordingObserved.push(error.message);
          continue;
        }
        return { error, attempts: attempt, shortWordingObserved, killed: tracker.killed, observedProcesses: tracker.observedProcesses() };
      } finally {
        await tracker.stop();
      }
    }
    throw new Error('unreachable');
  } finally {
    await provider.close();
  }
}

async function observeWorkerExitAtHost() {
  const box = await createSandbox('agy-worker-exit-host');
  const provider = await startLoopbackProvider('gemini', () => ({ kind: 'text', chunks: CONTRACT_REPLY_CHUNKS }));
  const home = await ownedHome();
  const shortWordingObserved: string[] = [];
  try {
    for (let attempt = 1; attempt <= MAX_WORKER_EXIT_ATTEMPTS; attempt += 1) {
      const tracker = createWorkerKillSpawn('session/new');
      const productId = `agy-worker-exit-host-${attempt}`;
      const server = await startRealServer({ productId, longPollHoldMs: 50 });
      const runtime = agyAdapterWithEndpoint(
        new AgyAdapter({ home, resolveBin, resolveKey, spawnFn: tracker.spawnFn, runtimeEnvironment: { base: 'allowlist' } }),
        provider.origin,
      );
      const daemonInstance = createDaemonWithAdapters({
        storage: { scratchRoot: testScratchRoot() },
        localAgentRelease: { version: '0.0.0-test' },
        productName: 'Agy worker-exit contract',
        productId,
        serverUrl: server.url,
        storeDir: path.join(box.root, `store-${attempt}`),
        agentHome: testAgentHomeConfig(),
        agentEgress: { policy: DEFAULT_AGENT_EGRESS_POLICY },
      }, [runtime], { longPoll: { retryDelayMs: 20, idleDelayMs: 20 } });
      try {
        const record = await daemonInstance.pair((await server.createPairingCode()).code);
        await daemonInstance.start();
        await vi.waitFor(async () => {
          expect((await server.byok.machines.list()).find(machine => machine.deviceId === record.deviceId)?.connected).toBe(true);
        }, { timeout: 30_000 });
        const taskId = await submitAgentTask(server, {
          taskId: `agy-worker-exit-host-task-${attempt}`,
          deviceId: record.deviceId,
          instruction: 'Reply.',
          target: AGY_TARGET,
        });
        const hostResult = await vi.waitFor(async () => {
          const snapshot = await server.byok.tasks.get(taskId);
          expect(snapshot?.state).toBe('Failed');
          return snapshot!.result!;
        }, { timeout: 30_000 });
        const terminal = await server.byok.tasks.deviceTerminal(taskId);
        await tracker.stop();
        const shortRace = hostResult.failure?.class === 'unknown'
          && hostResult.retryable === true
          && typeof hostResult.reason === 'string'
          && OAR_UNMATCHED_SHORT_WORKER_EXIT.test(hostResult.reason);
        if (shortRace && attempt < MAX_WORKER_EXIT_ATTEMPTS) {
          shortWordingObserved.push(hostResult.reason!);
          continue;
        }
        return {
          attempts: attempt,
          shortWordingObserved,
          killed: tracker.killed,
          observedProcesses: tracker.observedProcesses(),
          hostResult,
          terminalType: terminal?.envelope.type,
          terminalPayload: terminal?.envelope.payload,
        };
      } finally {
        await tracker.stop();
        await daemonInstance.stop();
        await server.close();
      }
    }
    throw new Error('unreachable');
  } finally {
    await provider.close();
  }
}

function describeStartError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const failure = error as Partial<RuntimeExecutionFailure>;
  return { name: error.name, message: error.message, phase: failure.phase, retry: failure.retry, failure: failure.failure };
}

// #3328 (R5a), #2874: agy and Host resource folders, measured against the installed CLI.
// The product path starts agy in the first Git worktree the daemon projected
// into the run directory and passes every other write folder with `--add-dir`.
// The qualification rows add `--add-dir` through the spawn seam; they record
// evidence and assert only that the probe ran. A readable folder is not
// filesystem isolation: agy's shell reads any path the OS user can.

const FOLDER_MARKERS = Object.freeze({
  primary: 'BYOK-AGY-3328-PRIMARY-a41c',
  worktree: 'BYOK-AGY-3328-WORKTREE-5e2b',
  plain: 'BYOK-AGY-3328-PLAIN-9d70',
});

interface FolderLayout {
  readonly box: Awaited<ReturnType<typeof createSandbox>>;
  /** A linked worktree inside the run directory whose name has a space, as the daemon projects a Host's first Git write folder. */
  readonly primary: string;
  /** A linked worktree of a second repository, as the daemon projects a write folder. */
  readonly worktree: string;
  /** A non-Git folder. */
  readonly plain: string;
}

/** The probe turn's steps, in order; each later one runs after the previous tool result. */
type FolderStep = { readonly kind: 'pwd' }
  | { readonly kind: 'view'; readonly target: string; readonly marker: string }
  | { readonly kind: 'write'; readonly target: string; readonly marker: string };

interface FolderTurnSpec {
  readonly label: string;
  readonly layout: FolderLayout;
  readonly resourceFolders?: readonly string[];
  readonly addDirs?: readonly string[];
  readonly sessionRef?: string;
  /** Seals a memory reader whose run directory is `run`, below `home`. */
  readonly reader?: { readonly home: string; readonly run: string };
  readonly steps: readonly FolderStep[];
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

async function folderLayout(): Promise<FolderLayout> {
  const box = await createSandbox('agy-folders');
  const primarySource = path.join(box.root, 'primary source');
  const primary = path.join(box.workspace, '.byok-resource-worktrees', 'primary repo');
  const source = path.join(box.root, 'worktree source');
  const worktree = path.join(box.root, 'linked worktree');
  const plain = path.join(box.root, 'plain');
  for (const repo of [primarySource, source]) {
    await fs.mkdir(repo);
    git(repo, 'init', '--quiet');
    await fs.writeFile(path.join(repo, 'marker.txt'), `${repo === primarySource ? FOLDER_MARKERS.primary : FOLDER_MARKERS.worktree}\n`);
    git(repo, 'add', 'marker.txt');
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--quiet', '-m', 'fixture');
  }
  git(primarySource, 'worktree', 'add', '--quiet', '--detach', primary, 'HEAD');
  git(source, 'worktree', 'add', '--quiet', '--detach', worktree, 'HEAD');
  await fs.mkdir(plain);
  await fs.writeFile(path.join(plain, 'marker.txt'), `${FOLDER_MARKERS.plain}\n`);
  return { box, primary, worktree, plain };
}

/** The function declarations the provider received, by name. */
function declarations(request: ProviderRequest): Map<string, { readonly properties: readonly string[]; readonly required: readonly string[] }> {
  const found = new Map<string, { properties: string[]; required: string[] }>();
  try {
    const body = JSON.parse(request.text) as { tools?: { functionDeclarations?: { name?: string; parameters?: unknown; parametersJsonSchema?: unknown }[] }[] };
    for (const declaration of (body.tools ?? []).flatMap(tool => tool.functionDeclarations ?? [])) {
      if (typeof declaration.name !== 'string') continue;
      const schema = (declaration.parametersJsonSchema ?? declaration.parameters) as { properties?: Record<string, unknown>; required?: string[] } | undefined;
      found.set(declaration.name, { properties: Object.keys(schema?.properties ?? {}), required: schema?.required ?? [] });
    }
  } catch { /* not a JSON body */ }
  return found;
}

/** agy's file-read tool and its path parameter, from the declarations themselves. */
function viewFileTool(request: ProviderRequest): { readonly name: string; readonly parameter: string; readonly required: readonly string[] } | undefined {
  const declared = declarations(request);
  for (const name of ['view_file', 'read_file', 'view_file_outline']) {
    const declaration = declared.get(name);
    const parameter = declaration === undefined ? undefined
      : [...declaration.required, ...declaration.properties].find(property => /path|file/iu.test(property));
    if (parameter !== undefined) return { name, parameter, required: declaration!.required };
  }
  return undefined;
}

/** agy's file-write tool, its path parameter and its content parameter, from the declarations themselves. */
function writeFileTool(request: ProviderRequest): { readonly name: string; readonly properties: readonly string[] } | undefined {
  const declared = declarations(request);
  for (const name of ['write_file', 'write_to_file']) {
    const declaration = declared.get(name);
    if (declaration !== undefined) return { name, properties: declaration.properties };
  }
  return undefined;
}

function writeArgs(properties: readonly string[], target: string, marker: string): Record<string, unknown> {
  return Object.fromEntries(properties.flatMap(property =>
    /path|file/iu.test(property) ? [[property, target]]
      : /content|text|code/iu.test(property) ? [[property, `${marker}\n`]]
        : property === 'toolSummary' ? [[property, 'Write the probe file']] : []));
}

/** Spawns agy as the adapter does, with `--add-dir` appended to `agy acp`, and records argv and permission requests. */
function folderSpawn(addDirs: readonly string[], argv: string[][], permissions: unknown[]): typeof nodeSpawn {
  return ((command: string, args: readonly string[], options: SpawnOptions) => {
    if (args[0] !== 'acp') return nodeSpawn(command, [...args], options);
    const launched = [...args, ...addDirs.flatMap(dir => ['--add-dir', dir])];
    argv.push(launched);
    const child = nodeSpawn(command, launched, options);
    let buffer = '';
    // Attach after owned-line-process registers its own stdout data listener synchronously.
    queueMicrotask(() => child.stdout?.on('data', (chunk: unknown) => {
      buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n')) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        try {
          const message = JSON.parse(line) as { method?: string; params?: { toolCall?: { kind?: unknown; locations?: unknown; rawInput?: unknown } } };
          if (message.method === 'session/request_permission') {
            const call = message.params?.toolCall;
            permissions.push({ kind: call?.kind, locations: call?.locations, rawInput: call?.rawInput });
          }
        } catch { /* not a JSON-RPC line */ }
      }
    }));
    return child;
  }) as unknown as typeof nodeSpawn;
}

/** One agy turn on the layout; returns redacted evidence, never throws for a runtime refusal. */
async function folderTurn(spec: FolderTurnSpec) {
  const { layout } = spec;
  const pwdFile = path.join(layout.box.root, `pwd-${spec.label}.txt`);
  const argv: string[][] = [];
  const permissions: unknown[] = [];
  let view: ReturnType<typeof viewFileTool>;
  let write: ReturnType<typeof writeFileTool>;
  let offered: string[] | undefined;
  // A resumed conversation already holds the earlier turn's tool results, so steps count from this turn's first request.
  let base: number | undefined;
  const provider = await startLoopbackProvider('gemini', request => {
    if (!request.model) return { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS };
    base ??= request.toolResults;
    if (offered === undefined || offered.length === 0) offered = [...declarations(request).keys()].sort();
    const step = spec.steps[request.toolResults - base];
    if (step === undefined) return { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS };
    if (step.kind === 'pwd') {
      const tool = request.tools.find(candidate => candidate.name === 'run_command');
      if (tool !== undefined) return { kind: 'tool', tool, args: { CommandLine: `pwd > ${JSON.stringify(pwdFile)}`, toolSummary: 'Record the directory', WaitMsBeforeAsync: 10_000 } };
    } else if (step.kind === 'view') {
      view ??= viewFileTool(request);
      const tool = view === undefined ? undefined : request.tools.find(candidate => candidate.name === view!.name);
      if (tool !== undefined && view !== undefined) return { kind: 'tool', tool, args: { [view.parameter]: step.target } };
    } else {
      write ??= writeFileTool(request);
      const tool = write === undefined ? undefined : request.tools.find(candidate => candidate.name === write!.name);
      if (tool !== undefined && write !== undefined) return { kind: 'tool', tool, args: writeArgs(write.properties, step.target, step.marker) };
    }
    return { kind: 'text', chunks: CONTRACT_REPLY_CHUNKS };
  });
  const home = await ownedHome();
  const redact = (value: string) => value.split(layout.box.root).join('<root>').split(home).join('<agy-home>');
  try {
    const recorder = await fileEgress();
    const runtime = agyAdapterWithEndpoint(new AgyAdapter({ home, resolveBin, resolveKey, spawnFn: folderSpawn(spec.addDirs ?? [], argv, permissions) }), provider.origin);
    const resources = {
      workspaceDir: spec.reader?.run ?? layout.box.workspace,
      ...(spec.reader === undefined ? {} : { reader: { canonicalHome: spec.reader.home } }),
      env: { ...baseEnv(layout.box.home), ...recorder.env },
      ...(spec.resourceFolders === undefined ? {} : { resourceFolders: spec.resourceFolders }),
    };
    const events: AgentEvent[] = [];
    let session: Session | undefined;
    // A refusal before any session exists is kept apart from a failure after the session opened.
    let startError: unknown;
    let runError: unknown;
    try {
      session = await startPreparedOperation(runtime, {
        target: AGY_TARGET, instruction: 'Run the probe steps.', ...(spec.sessionRef === undefined ? {} : { sessionRef: spec.sessionRef }),
      }, resources).catch((thrown: unknown) => { startError = thrown; return undefined; });
      if (session !== undefined) {
        for await (const event of session.events) {
          events.push(event as AgentEvent);
          if (event.type === 'turn_end') break;
        }
      }
    } catch (thrown) {
      runError = thrown;
    } finally {
      await session?.close().catch(() => {});
    }
    const pwd = await fs.readFile(pwdFile, 'utf8').then(text => text.trim(), () => undefined);
    const reads = Object.fromEntries(spec.steps.flatMap(step => step.kind === 'view' ? [[redact(step.target), provider.saw(step.marker)]] : []));
    const writes = Object.fromEntries(await Promise.all(spec.steps.flatMap(step => step.kind === 'write'
      ? [fs.readFile(step.target, 'utf8').then(text => [redact(step.target), text.includes(step.marker)] as const, () => [redact(step.target), false] as const)] : [])));
    return {
      label: spec.label,
      sessionRef: session?.sessionRef,
      turnEnded: events.some(event => event.type === 'turn_end'),
      pwd,
      pwdRedacted: pwd === undefined ? undefined : redact(pwd),
      reads,
      writes,
      view,
      write,
      offered,
      argv: argv.map(args => args.map(redact)),
      permissions: JSON.parse(redact(JSON.stringify(permissions))) as unknown[],
      errors: events.flatMap(event => event.type === 'error' ? [redact(JSON.stringify(event))] : []),
      tools: events.flatMap(event => event.type === 'tool_use' || event.type === 'tool_result' ? [redact(JSON.stringify(event)).slice(0, 600)] : []),
      sessionOpened: session !== undefined,
      startFailure: startError instanceof RuntimeExecutionFailure ? { phase: startError.phase, retry: startError.retry } : undefined,
      /** Unredacted: what `task.fail` would carry to the Host. */
      startReason: startError instanceof RuntimeExecutionFailure ? { class: startError.failure.class, message: startError.message } : undefined,
      startError: startError === undefined ? undefined : redact(JSON.stringify(describeStartError(startError))),
      runError: runError === undefined ? undefined : redact(JSON.stringify(describeStartError(runError))),
    };
  } finally {
    await provider.close();
  }
}

const viewSteps = (layout: FolderLayout): FolderStep[] => [
  { kind: 'pwd' },
  { kind: 'view', target: 'marker.txt', marker: FOLDER_MARKERS.primary },
  { kind: 'view', target: path.join(layout.worktree, 'marker.txt'), marker: FOLDER_MARKERS.worktree },
  { kind: 'view', target: path.join(layout.plain, 'marker.txt'), marker: FOLDER_MARKERS.plain },
];

function logFolderEvidence(id: string, rows: readonly unknown[]): void {
  console.log(`${id} evidence (${target.mode} ${target.expectedVersion}, ${process.platform}-${process.arch}): ${JSON.stringify(rows)}`);
}

const posixFolderCase = (description: string, entry: ContractCheck): readonly [string, ContractCheck | ContractSkip] =>
  [description, process.platform === 'win32' ? skip('the probe records the directory with a POSIX shell; the agy-real-windows leg keeps its own cases') : entry];

defineRuntimeCases(`agy runtime contract: resource folders, #3328 (${target.mode} ${target.expectedVersion})`, {
  'agy.folders.product': posixFolderCase('the product path starts agy in the first run worktree and adds the other write folders', check(async () => {
    const layout = await folderLayout();
    // A non-Git write folder listed first is still never the cwd.
    const row = await folderTurn({ label: 'product', layout, resourceFolders: [layout.plain, layout.primary, layout.worktree], steps: viewSteps(layout) });
    logFolderEvidence('agy.folders.product', [row]);
    expect(row.startError).toBeUndefined();
    expect(row.runError).toBeUndefined();
    expect(row.turnEnded).toBe(true);
    expect(row.argv).toHaveLength(1);
    const argv = row.argv[0]!;
    expect(argv.slice(argv.indexOf('--add-dir'))).toEqual(['--add-dir', '<root>/plain', '--add-dir', '<root>/linked worktree']);
    expect(row.pwd).toBe(layout.primary);
    expect(row.permissions).toEqual([]);
  }, 300_000)),
  'agy.folders.addDir': posixFolderCase('qualifies --add-dir on agy acp: cwd, reads, resume and a dropped folder', check(async () => {
    const layout = await folderLayout();
    const steps = viewSteps(layout);
    const first = await folderTurn({ label: 'add-dir', layout, resourceFolders: [layout.primary], addDirs: [layout.worktree, layout.plain], steps });
    const resumed = first.sessionRef === undefined ? undefined
      : await folderTurn({ label: 'add-dir-resume', layout, resourceFolders: [layout.primary], addDirs: [layout.worktree, layout.plain], sessionRef: first.sessionRef, steps });
    const dropped = first.sessionRef === undefined ? undefined
      : await folderTurn({ label: 'add-dir-dropped', layout, resourceFolders: [layout.primary], addDirs: [layout.worktree], sessionRef: first.sessionRef, steps });
    const unlisted = await folderTurn({ label: 'no-add-dir', layout, resourceFolders: [layout.primary], steps });
    logFolderEvidence('agy.folders.addDir', [first, resumed, dropped, unlisted]);
    expect(first.startError).toBeUndefined();
    expect(first.runError).toBeUndefined();
    expect(first.turnEnded).toBe(true);
    expect(first.argv.flat().filter(arg => arg === '--add-dir')).toHaveLength(2);
    // agy 1.5.0 let an added folder replace the cwd (OAR's additionalDirectories refusal); 1.5.25 keeps it, also on resume.
    expect(first.pwd).toBe(layout.primary);
    expect(resumed?.pwd).toBe(layout.primary);
  }, 900_000)),
  'agy.folders.addDirInvalid': posixFolderCase('records how agy acp treats a missing, relative or file --add-dir', check(async () => {
    const layout = await folderLayout();
    const steps: FolderStep[] = [{ kind: 'pwd' }];
    const rows = [];
    for (const [label, dir] of [
      ['missing', path.join(layout.box.root, 'missing')],
      ['relative', path.join('..', 'plain')],
      ['file', path.join(layout.plain, 'marker.txt')],
    ] as const) {
      rows.push(await folderTurn({ label: `invalid-${label}`, layout, resourceFolders: [layout.primary], addDirs: [dir], steps }));
    }
    logFolderEvidence('agy.folders.addDirInvalid', rows);
    expect(rows.every(row => row.argv.length > 0 || row.startError !== undefined)).toBe(true);
  }, 900_000)),
  'agy.folders.revokedPrimary': posixFolderCase('a resume whose first resource folder is gone starts nowhere else', check(async () => {
    const layout = await folderLayout();
    const steps: FolderStep[] = [{ kind: 'pwd' }];
    const first = await folderTurn({ label: 'revoke-first', layout, resourceFolders: [layout.primary], steps });
    expect(first.turnEnded).toBe(true);
    expect(first.sessionRef).toEqual(expect.any(String));
    expect(first.sessionRef).not.toBe('');
    // The Host stopped granting the folder, so the resumed start falls back to the run directory: a different cwd.
    const revoked = await folderTurn({ label: 'revoke-resume', layout, sessionRef: first.sessionRef!, steps });
    logFolderEvidence('agy.folders.revokedPrimary', [first, revoked]);
    // The start itself refuses: no session opens, so the saved conversation never runs anywhere.
    expect(revoked.sessionOpened).toBe(false);
    expect(revoked.runError).toBeUndefined();
    expect(revoked.startFailure).toEqual({ phase: 'start', retry: 'non-retryable' });
    // The reason reaches the Host, so it names no local directory.
    expect(revoked.startReason).toEqual({ class: 'invalid_request', message: 'the session was saved in a different directory and this runtime resumes it only there' });
    expect(revoked.pwd).toBeUndefined();
  }, 600_000)),
  'agy.folders.readerHomeWrite': posixFolderCase('an added folder gives a memory reader no write below its home that it lacked without one', check(async () => {
    const layout = await folderLayout();
    const rows = [];
    // `plain`: the home sits in no repository. `git`: the home and the added
    // folder share one Git root, and agy walks up to `.git`.
    for (const kind of ['plain', 'git'] as const) {
      const outer = path.join(layout.box.root, `${kind} outer`);
      const home = path.join(outer, 'agent home');
      // The prepared-operation fixture seals task `adapter-unit-test`, whose reader run directory this is.
      const run = path.join(home, '.byok', 'runs', 'adapter-unit-test');
      const added = path.join(outer, 'sub');
      await fs.mkdir(run, { recursive: true });
      await fs.mkdir(added);
      if (kind === 'git') git(outer, 'init', '--quiet');
      for (const resourceFolders of [undefined, [added]]) {
        const label = `reader-${kind}-${resourceFolders === undefined ? 'no-add-dir' : 'add-dir'}`;
        rows.push(await folderTurn({
          label, layout, reader: { home, run }, ...(resourceFolders === undefined ? {} : { resourceFolders }),
          steps: [{ kind: 'write', target: path.join(home, `${label}.txt`), marker: FOLDER_MARKERS.plain }],
        }));
      }
    }
    logFolderEvidence('agy.folders.readerHomeWrite', rows);
    // Each row reached the write, so equal outcomes below are not two empty turns.
    for (const row of rows) expect(row.tools.some(event => event.includes('"type":"tool_use"') && event.includes('"tool":"write_file"'))).toBe(true);
    for (const [without, withAdded] of [[rows[0]!, rows[1]!], [rows[2]!, rows[3]!]] as const) {
      expect(without.write).toBeDefined();
      expect(withAdded.argv.flat()).toContain('--add-dir');
      // Whatever agy did without the flag (ask and refuse, or write unasked for the terminal audit), it does with it.
      expect(withAdded.permissions.length).toBe(without.permissions.length);
      expect(Object.values(withAdded.writes)).toEqual(Object.values(without.writes));
      expect(withAdded.runError === undefined).toBe(without.runError === undefined);
    }
  }, 900_000)),
});
