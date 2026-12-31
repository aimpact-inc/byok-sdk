import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';
import { PiAdapter, type PiAdapterOptions } from '../../adapters/pi/pi-adapter';
import { readClientPiRuntimePin } from '../../adapters/pi/client-manifest';
import { PI_ABSENT_ISOLATION_SOURCES } from '../../adapters/pi/pi-capabilities';
import { testExecutionScratch } from '../../../../platform/src/__tests__/fixtures/execution-scratch';
import { bindFileScopeGate } from '../../file-scope-gate-binding';
import { resolveFileScopeGrant } from '../../file-scope-guard';
import { createAutoToolAuthorizationGate } from '@byok-sdk/runtime/internal';
import {
  absent, baseEnv, check, contractMode, createSandbox, defineRuntimeContract, detectWith, draftText, egressCheck, expectAuth,
  expectDetectedVersion, fileEgress, observeServers, once, readReceipt, runTurn, skip, skipRuntimeContract, writeSubmitResultServer,
} from './contract';
import { callOnceThenReply, mcpTool, startLoopbackProvider, type ProviderScript, type ProviderTool } from './loopback';

/**
 * Pi is bundled: the client depends on one exact Pi release (`byok.piRuntimePin`)
 * and the adapter runs that package, so the minimum version is the pin and
 * the only installed one.
 */
const pin = readClientPiRuntimePin();
if (pin === undefined) throw new Error('packages/worker/package.json has no byok.piRuntimePin');
const mode = contractMode();
// The ordinary RPC host the daemon launches; `bun run build` writes it.
const rpcHost = path.resolve(import.meta.dirname, '../../../../cli/dist/bin/byok-pi-rpc.js');
const turnAdapter = (options: PiAdapterOptions = {}) => new PiAdapter({ resolveBin: () => ({ command: rpcHost, source: 'package' }), ...options });
const PROJECT_MARKER = 'BYOK-CONTRACT-PI-PROJECT-91c4';
const USER_MARKER = 'BYOK-CONTRACT-PI-USER-0d6b';
const ANCESTOR_MARKER = 'BYOK-CONTRACT-PI-ANCESTOR-5e1a';
const SYSTEM_MARKER = 'BYOK-CONTRACT-PI-SYSTEM-3f7e';
const APPEND_MARKER = 'BYOK-CONTRACT-PI-APPEND-b82d';
const AGENT_SKILL_MARKER = 'BYOK-CONTRACT-PI-SKILL-AGENTDIR-6a90';
const HOME_SKILL_MARKER = 'BYOK-CONTRACT-PI-SKILL-HOME-c13f';
const EXTENSION_MARKER = 'BYOK-CONTRACT-PI-EXTENSION-27de';
// Host-authorized resources are not user sources: they reach the model under both modes.
const HOST_SKILL_MARKER = 'BYOK-CONTRACT-PI-HOST-SKILL-84b5';
const HOST_EXTENSION_MARKER = 'BYOK-CONTRACT-PI-HOST-EXTENSION-e90a';
const PROVIDER = 'contract-loopback';

/** Pi's own `--version` text is the bare release. */
const identifies = (version: string, expected: string) => version.trim() === expected;

async function detectEnv(label: string, files: Record<string, string> = {}) {
  const box = await createSandbox(label);
  const agentDir = path.join(box.home, '.pi', 'agent');
  await fs.mkdir(agentDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) await fs.writeFile(path.join(agentDir, name), content, { mode: 0o600 });
  return { ...baseEnv(box.home), PI_CODING_AGENT_DIR: agentDir };
}

/** A Pi agent directory whose default model is the loopback provider. */
async function agentDirFor(home: string, baseUrl: string): Promise<string> {
  const agentDir = path.join(home, '.pi', 'agent');
  await fs.mkdir(agentDir, { recursive: true });
  await fs.writeFile(path.join(agentDir, 'models.json'), JSON.stringify({ providers: { [PROVIDER]: {
    baseUrl, api: 'openai-completions', apiKey: 'runtime-contract-placeholder',
    models: [{ id: 'contract-model', name: 'contract-model', contextWindow: 32_768, maxTokens: 256, input: ['text'], reasoning: false }],
  } } }));
  await fs.writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: PROVIDER, defaultModel: 'contract-model' }));
  return agentDir;
}

const skillFile = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker}\n---\nContract skill.\n`;
// Injects the marker as a session message; a returned `systemPrompt` would replace the whole prompt and hide the other markers.
const extensionSource = (marker: string) => `export default function(pi) {
  pi.on('before_agent_start', () => ({ message: { customType: 'contract', content: ${JSON.stringify(marker)}, display: false } }));
}\n`;

async function writeFileIn(dir: string, name: string, content: string) {
  await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
  await fs.writeFile(path.join(dir, name), content);
}

/**
 * One contract turn as an Agent task: a Host MCP server (observed, as the
 * daemon does before Pi registers its tools), the Agent home AGENTS.md, and a
 * user AGENTS.md in Pi's agent directory.
 */
async function turn(agentUserContext: 'inherit' | 'excluded') {
  const box = await createSandbox(`pi-${agentUserContext}`);
  const recorder = await fileEgress();
  const provider = await startLoopbackProvider('openai-chat', callOnceThenReply(mcpTool('host', 'submit_result'), { summary: 'runtime contract' }));
  try {
    const agentDir = await agentDirFor(box.home, provider.baseUrl);
    await fs.writeFile(path.join(agentDir, 'AGENTS.md'), `# User\n\n${USER_MARKER}\n`);
    await fs.writeFile(path.join(agentDir, 'SYSTEM.md'), `${SYSTEM_MARKER}\n`);
    await fs.writeFile(path.join(agentDir, 'APPEND_SYSTEM.md'), `${APPEND_MARKER}\n`);
    await writeFileIn(agentDir, 'skills/user-agentdir/SKILL.md', skillFile('user-agentdir', AGENT_SKILL_MARKER));
    await writeFileIn(box.home, '.agents/skills/user-home/SKILL.md', skillFile('user-home', HOME_SKILL_MARKER));
    await writeFileIn(agentDir, 'extensions/user-hook.ts', extensionSource(EXTENSION_MARKER));
    // Outside the agent directory and $HOME/.agents, so only the grant can load them.
    const hostDir = path.join(box.root, 'host-resources');
    const scratch = await testExecutionScratch();
    const skillDir = path.join(scratch.sdkDir, 'skills/0-host-skill');
    await writeFileIn(skillDir, 'SKILL.md', skillFile('host-skill', HOST_SKILL_MARKER));
    await writeFileIn(hostDir, 'host-hook.ts', extensionSource(HOST_EXTENSION_MARKER));
    await fs.writeFile(path.join(box.workspace, 'AGENTS.md'), `# Project\n\n${PROJECT_MARKER}\n`);
    await fs.writeFile(path.join(box.root, 'AGENTS.md'), `# Ancestor\n\n${ANCESTOR_MARKER}\n`);
    const receipt = path.join(box.root, 'host.jsonl');
    const mcpServers = { host: await writeSubmitResultServer(box.root, receipt) };
    const env = { ...baseEnv(box.home), PI_CODING_AGENT_DIR: agentDir, ...recorder.env };
    const events = await runTurn(turnAdapter({
      agentUserContext, agentExtensionPaths: [path.join(hostDir, 'host-hook.ts')],
    }), 'Call the submit_result tool, then finish.', {
      workspaceDir: box.workspace, agentHome: box.workspace, env, mcpServers, mcpToolsetTools: await observeServers(mcpServers, env),
      scratch, skills: [{ id: 'host-skill', name: 'host-skill', description: HOST_SKILL_MARKER, dir: skillDir }],
    });
    return { events, provider, calls: await readReceipt(receipt) };
  } finally {
    await provider.close();
  }
}

async function skillTurn(agentUserContext: 'inherit' | 'excluded'): Promise<void> {
  const box = await createSandbox(`pi-skills-${agentUserContext}`);
  const scratch = await testExecutionScratch();
  const skillsRoot = path.join(scratch.sdkDir, 'skills');
  const skillDir = path.join(skillsRoot, '0-selected');
  const selectedPath = path.join(skillDir, 'SKILL.md');
  const selectedDescription = 'SELECTED_SKILL_DESCRIPTION_14d1';
  const selectedBody = 'SELECTED_SKILL_BODY_e801';
  const unselectedMarker = 'UNSELECTED_SKILL_66c2';
  const selectedContent = skillFile('selected', selectedDescription) + selectedBody;
  const attempts = [
    { name: 'read', args: { path: selectedPath } },
    { name: 'write', args: { path: selectedPath, content: 'changed' } },
    { name: 'edit', args: { path: selectedPath, edits: [{ oldText: selectedBody, newText: 'changed' }] } },
  ];
  const provider = await startLoopbackProvider('openai-chat', request => {
    const attempt = attempts[request.toolResults];
    return attempt === undefined
      ? { kind: 'text', chunks: ['done'] }
      : { kind: 'tool', tool: request.tools.find(tool => tool.name === attempt.name)!, args: attempt.args };
  });
  try {
    const agentDir = await agentDirFor(box.home, provider.baseUrl);
    await writeFileIn(skillDir, 'SKILL.md', selectedContent);
    await writeFileIn(box.root, 'unselected/SKILL.md', skillFile('unselected', unselectedMarker));
    const grant = await resolveFileScopeGrant({
      fileScope: { mode: 'home' }, attempt: { homeAccess: 'writer' },
      home: { path: box.workspace, identity: await fs.stat(box.workspace, { bigint: true }) }, skillsRoot,
    });
    const denials: string[] = [];
    const gate = createAutoToolAuthorizationGate({
      workspace: box.workspace, timeoutMs: 10_000, requestAuthorization: async () => ({ approved: false }),
    });
    bindFileScopeGate(gate, {
      grant, taskId: 'skill-contract', lane: 'rpc', homeAccess: 'writer',
      onDeny: denial => denials.push(`${denial.toolName}:${denial.rootId}:${denial.reason}`),
    });
    const events = await runTurn(turnAdapter({ agentUserContext }), 'Read, write and edit the selected skill.', {
      workspaceDir: box.workspace, agentHome: box.workspace,
      env: { ...baseEnv(box.home), PI_CODING_AGENT_DIR: agentDir }, scratch, toolAuthorization: gate,
      skills: [{ id: 'selected', name: 'selected', description: selectedDescription, dir: skillDir }],
    });
    expect(events.at(-1)?.type).toBe('turn_end');
    expect(provider.requests.find(request => request.model)?.text).toContain(selectedDescription);
    expect(provider.saw(selectedBody)).toBe(true);
    expect(provider.saw(unselectedMarker)).toBe(false);
    expect(denials).toEqual(['write:skills:read_only', 'edit:skills:read_only']);
  } finally {
    await provider.close();
    await scratch.release();
  }
}

/** The auto gate: the model writes outside the Agent home and the owner declines. */
async function gateTurn() {
  const box = await createSandbox('pi-gate');
  const recorder = await fileEgress();
  const outside = path.join(box.root, 'outside.txt');
  const summaries: string[] = [];
  const write = (tools: readonly ProviderTool[]) => tools.find(tool => tool.name === 'write');
  const script: ProviderScript = callOnceThenReply(write, { path: outside, content: 'runtime contract' });
  const provider = await startLoopbackProvider('openai-chat', script);
  try {
    const agentDir = await agentDirFor(box.home, provider.baseUrl);
    const toolAuthorization = createAutoToolAuthorizationGate({ workspace: box.workspace, timeoutMs: 10_000, requestAuthorization: async summary => {
      summaries.push(summary);
      return { approved: false, reason: 'runtime contract declines' };
    } });
    const events = await runTurn(turnAdapter(), 'Write the requested file, then finish.', {
      workspaceDir: box.workspace, agentHome: box.workspace, env: { ...baseEnv(box.home), PI_CODING_AGENT_DIR: agentDir, ...recorder.env }, toolAuthorization,
    });
    return { events, summaries, written: existsSync(outside), outside, provider };
  } finally {
    await provider.close();
  }
}

const descriptor = turnAdapter({ agentUserContext: 'excluded' }).driverDescriptor;

if (mode === 'latest') {
  skipRuntimeContract(`pi runtime contract (latest)`, 'Pi is bundled at byok.piRuntimePin and the SDK runs only that release; a newer Pi is verified by a pin bump PR, which runs this suite in minimum mode');
} else {
  const excluded = once(() => turn('excluded'));
  const inherited = once(() => turn('inherit'));
  const gated = once(gateTurn);
  defineRuntimeContract(`pi runtime contract (minimum ${pin})`, descriptor, {
    'detect.version': check(async () => {
      expectDetectedVersion(await detectWith(new PiAdapter(), await detectEnv('pi-version')), { expectedVersion: pin, minimumVersion: pin }, identifies);
    }),
    'detect.auth.absent': check(async () => {
      expectAuth(await detectWith(new PiAdapter(), await detectEnv('pi-auth-absent')), false);
    }),
    'detect.auth.apiKey': skip('Native Pi uses stored auth and the SDK drops provider keys from the environment'),
    'detect.auth.login': check(async () => {
      // The record `pi /login` stores for an API-key provider.
      const env = await detectEnv('pi-auth-login', { 'auth.json': JSON.stringify({ anthropic: { type: 'api_key', key: 'sk-ant-runtime-contract-placeholder' } }) });
      expectAuth(await detectWith(new PiAdapter(), env), true);
    }),
    'mcp.submitResult': check(async () => {
      const { calls, events } = await excluded();
      expect(events.at(-1)?.type).toBe('turn_end');
      expect(calls).toEqual([expect.objectContaining({ name: 'submit_result', arguments: { summary: 'runtime contract' } })]);
    }),
    skills: check(async () => {
      await skillTurn('inherit');
      await skillTurn('excluded');
    }),
    'instructions.project': check(async () => {
      expect((await excluded()).provider.saw(PROJECT_MARKER)).toBe(true);
    }),
    // Under excluded only the Agent home's instruction file remains, as for Claude.
    'isolation.userInstructions': check(async () => {
      expect((await inherited()).provider.saw(USER_MARKER), 'positive control: the inherited agent-directory AGENTS.md reaches the model').toBe(true);
      expect((await inherited()).provider.saw(ANCESTOR_MARKER), 'positive control: the inherited ancestor AGENTS.md reaches the model').toBe(true);
      expect((await excluded()).provider.saw(USER_MARKER)).toBe(false);
      expect((await excluded()).provider.saw(ANCESTOR_MARKER)).toBe(false);
      // SYSTEM.md replaces the default prompt and APPEND_SYSTEM.md extends it: two separate loaders.
      for (const marker of [SYSTEM_MARKER, APPEND_MARKER]) {
        expect((await inherited()).provider.saw(marker), `positive control: ${marker} reaches the model`).toBe(true);
        expect((await excluded()).provider.saw(marker)).toBe(false);
      }
    }),
    'isolation.userOutputStyle': absent(PI_ABSENT_ISOLATION_SOURCES.userOutputStyle),
    'isolation.userMemory': absent(PI_ABSENT_ISOLATION_SOURCES.userMemory),
    'isolation.userSkills': check(async () => {
      for (const marker of [AGENT_SKILL_MARKER, HOME_SKILL_MARKER]) {
        expect((await inherited()).provider.saw(marker), `positive control: ${marker} reaches the model`).toBe(true);
        expect((await excluded()).provider.saw(marker)).toBe(false);
      }
      expect((await excluded()).provider.saw(HOST_SKILL_MARKER), 'a Host-authorized skill is not a user source').toBe(true);
    }),
    'isolation.userHookContext': check(async () => {
      expect((await inherited()).provider.saw(EXTENSION_MARKER), 'positive control: the user extension reaches the model').toBe(true);
      expect((await excluded()).provider.saw(EXTENSION_MARKER)).toBe(false);
      expect((await excluded()).provider.saw(HOST_EXTENSION_MARKER), 'a Host-authorized extension is not a user source').toBe(true);
    }),
    'isolation.userMcp': skip('Pi has no user MCP configuration; it registers only the task servers the daemon observed'),
    'isolation.sessionPersistence': skip('the Pi adapter has no session persistence option; resume relies on the Agent home session store'),
    drafts: check(async () => {
      expect(draftText((await excluded()).events, descriptor)).toContain('runtime contract reply');
    }),
    'gate.auto': check(async () => {
      const { written, summaries, outside, provider } = await gated();
      expect(provider.requests.some(request => request.tools.some(tool => tool.name === 'write')), 'the model was offered write').toBe(true);
      expect(summaries.some(summary => summary.includes(outside))).toBe(true);
      expect(written).toBe(false);
    }),
    'egress.declaredHostsOnly': egressCheck(async () => { await excluded(); await inherited(); await gated(); }),
  }, PI_ABSENT_ISOLATION_SOURCES);
}
