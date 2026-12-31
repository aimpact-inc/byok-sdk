import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentEvent } from '@byok-sdk/wire';
import { bindMcpToolsetServerObservation } from '@byok-sdk/runtime/internal';
import { observeMcpServer } from '../../../../device/src/mcp/observe-server.js';
import type {
  McpStdioServerConfig,
  McpToolsetToolObservation,
  MessageDraftDelta,
  RuntimeTaskInput,
} from '@byok-sdk/runtime';
import type {
  RuntimeAdapterDescriptor,
  RuntimeDetectResult,
} from '../../../../runtime/src/types.js';
import type { DriverHost, DriverSession } from '../../adapters/runtime-session.js';
import type { RuntimeIsolationAbsentSources } from '@byok-sdk/runtime/internal';
import type { RuntimeIsolationSource } from '../../../../runtime/src/types.js';
import { startPreparedOperation, type PreparedOperationResources } from '../fixtures/prepared-operation';
import { runtimeVersionPolicyProjection } from '@byok-sdk/runtime/internal';
import { bindDeclaredSessionMembers } from '../../../../device/src/daemon/session-contract.js';
import { startEgressRecorder, type EgressAttempt, type EgressRecorder } from './loopback';

/**
 * #1103 runtime contract suite. Each adapter file binds every case below to a
 * check, to an explicit, reasoned skip, or for an isolation source the runtime
 * does not have, to an evidence-backed absent declaration; the record type
 * makes a missing case a type error, and {@link defineRuntimeContract} refuses
 * a skip that hides a capability the adapter descriptor advertises.
 */
export const CONTRACT_CASES = Object.freeze({
  'detect.version': 'detect() is available and names the expected version, with an allow verdict for >= minimumVersion',
  'detect.auth.absent': 'detect() reports the expected authentication evidence without an ambient key',
  'detect.auth.apiKey': 'detect() reports the expected authentication evidence for the provider key source',
  'detect.auth.login': 'detect() reports authPresent true for the runtime\'s own stored login',
  'mcp.submitResult': 'a Host MCP server reaches the model and its submit_result call reaches the server',
  skills: 'only the selected Host skill reaches the model and the scoped file tools grant read-only access',
  'instructions.project': 'the project instruction file in the workspace reaches the model (folder trust)',
  'isolation.userInstructions': 'with user context excluded, user-level instructions do not reach the model (positive control: they do when inherited)',
  'isolation.userOutputStyle': 'with user context excluded, the user output style does not reach the model (positive control: it does when inherited)',
  'isolation.userMemory': 'with user context excluded, user-level memory does not reach the model (positive control: it does when inherited)',
  'isolation.userSkills': 'with user context excluded, no user skill name, description or body reaches the model (positive control: they do when inherited)',
  'isolation.userHookContext': 'with user context excluded, context a user hook adds does not reach the model (positive control: it does when inherited)',
  'isolation.userMcp': 'with user MCP servers excluded, a user-configured MCP server is not started (positive control: it is when inherited)',
  'isolation.sessionPersistence': 'with session persistence disabled, no transcript is written',
  'drafts': 'streamed model text arrives as message_draft_delta events',
  'gate.auto': 'the auto gate refuses a high-risk native tool call before it executes',
  'egress.declaredHostsOnly': 'no request left for a host other than the loopback provider',
});
export type ContractCaseId = keyof typeof CONTRACT_CASES;

export interface ContractSkip { readonly skip: string }
export const skip = (reason: string): ContractSkip => ({ skip: reason });
export interface ContractCheck { readonly run: () => Promise<void>; readonly timeoutMs?: number }
export const check = (run: () => Promise<void>, timeoutMs?: number): ContractCheck => ({ run, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
/** The runtime has no source of this kind; `evidence` is its entry in the adapter's absent-sources record. */
export interface ContractAbsent { readonly absent: string }
export const absent = (evidence: string | undefined): ContractAbsent => ({ absent: evidence ?? '' });
export type ContractEntry = ContractCheck | ContractSkip | ContractAbsent;
export type ContractPlan = { readonly [K in ContractCaseId]: ContractEntry };

/** The contract case of each isolation source an adapter may declare absent. */
export const ISOLATION_SOURCE_CASES: Readonly<Record<RuntimeIsolationSource, ContractCaseId>> = Object.freeze({
  userInstructions: 'isolation.userInstructions',
  userOutputStyle: 'isolation.userOutputStyle',
  userMemory: 'isolation.userMemory',
  userSkills: 'isolation.userSkills',
  userHookContext: 'isolation.userHookContext',
});

export type ContractRuntime = 'pi' | 'claude' | 'codex' | 'grok' | 'dsh' | 'agy' | 'opencode1' | 'opencode2';
export type ContractMode = 'minimum' | 'latest';

/** The run mode. The suite's own vitest config refuses to start without it, so this never defaults. */
export function contractMode(): ContractMode {
  const mode = process.env.BYOK_RUNTIME_CONTRACT;
  if (mode !== 'minimum' && mode !== 'latest') throw new Error('BYOK_RUNTIME_CONTRACT must be minimum or latest');
  return mode;
}

export interface ContractTarget {
  readonly runtime: ContractRuntime;
  readonly mode: ContractMode;
  /** The adapter's default policy minimum, which every detect verdict names. */
  readonly minimumVersion: string;
  /** The version this run installed: the leg's floor release, or the latest one the workflow resolved. */
  readonly expectedVersion: string;
  /** Absolute path of the installed runtime executable. */
  readonly bin: string;
}

/**
 * The installed runtime under test. A selected runtime without its
 * executable fails the run; it is never a skip.
 */
export function contractTarget(
  runtime: Exclude<ContractRuntime, 'pi'>, minimumVersion: string, floorVersion: string = minimumVersion,
): ContractTarget {
  const mode = contractMode();
  const key = runtime.toUpperCase();
  const bin = process.env[`BYOK_CONTRACT_${key}_BIN`] ?? '';
  if (!path.isAbsolute(bin) || !existsSync(bin)) throw new Error(`BYOK_CONTRACT_${key}_BIN must name the installed ${runtime} executable (got ${JSON.stringify(bin)})`);
  const expectedVersion = mode === 'minimum' ? floorVersion : process.env[`BYOK_CONTRACT_${key}_VERSION`] ?? '';
  if (expectedVersion === '') throw new Error(`BYOK_CONTRACT_${key}_VERSION must name the latest ${runtime} version this run installed`);
  return { runtime, mode, minimumVersion, expectedVersion, bin };
}

/**
 * The plan's own admission, before any case registers: every case is present,
 * a skip names a nonempty reason, no skip hides a capability the adapter
 * descriptor advertises, and the plan's absent entries are exactly the
 * adapter's absent-sources record, evidence for evidence. Extracted so the
 * fail-closed rules are testable without a real runtime CLI.
 */
export function assertContractPlan(descriptor: RuntimeAdapterDescriptor, plan: ContractPlan, absentSources: RuntimeIsolationAbsentSources): void {
  const capabilities = descriptor.capabilities;
  const advertised: Partial<Record<ContractCaseId, boolean>> = {
    'mcp.submitResult': capabilities.mcpToolsets === true,
    skills: capabilities.skills === true,
    drafts: capabilities.messageDraft === true,
    'gate.auto': capabilities.toolAuthorizationAuto === true,
    'isolation.userInstructions': capabilities.isolation?.userInstructions === true,
    'isolation.userOutputStyle': capabilities.isolation?.userOutputStyle === true,
    'isolation.userMemory': capabilities.isolation?.userMemory === true,
    'isolation.userSkills': capabilities.isolation?.userSkills === true,
    'isolation.userHookContext': capabilities.isolation?.userHookContext === true,
    'isolation.userMcp': capabilities.isolation?.userMcpServers === true,
    'isolation.sessionPersistence': capabilities.isolation?.sessionPersistence === true,
  };
  for (const id of Object.keys(CONTRACT_CASES) as ContractCaseId[]) {
    if (!(id in plan)) throw new Error(`${descriptor.id}: contract plan is missing the ${id} case`);
  }
  for (const [id, entry] of Object.entries(plan) as Array<[ContractCaseId, ContractEntry]>) {
    if ('skip' in entry && advertised[id] === true) throw new Error(`${descriptor.id}: ${id} is advertised by the descriptor and cannot be skipped`);
    if ('skip' in entry && entry.skip.trim() === '') throw new Error(`${descriptor.id}: ${id} skip needs a reason`);
  }
  const sourceCases = new Map(Object.entries(ISOLATION_SOURCE_CASES).map(([source, id]) => [id, source as RuntimeIsolationSource]));
  for (const [id, entry] of Object.entries(plan) as Array<[ContractCaseId, ContractEntry]>) {
    if (!('absent' in entry)) continue;
    const source = sourceCases.get(id);
    if (source === undefined) throw new Error(`${descriptor.id}: ${id} is not an isolation source and cannot be declared absent`);
    if (advertised[id] !== true) throw new Error(`${descriptor.id}: ${id} is declared absent, so the descriptor must advertise ${source}`);
    if (entry.absent.trim() === '' || entry.absent !== absentSources[source]) throw new Error(`${descriptor.id}: ${id} absent evidence must be the ${source} entry of the adapter's absent-sources record`);
  }
  for (const source of Object.keys(absentSources) as RuntimeIsolationSource[]) {
    const id = ISOLATION_SOURCE_CASES[source];
    if (!('absent' in plan[id])) throw new Error(`${descriptor.id}: the absent-sources record names ${source}, so the ${id} case must be declared absent`);
  }
}

/** Register every case for one adapter. */
export function defineRuntimeContract(title: string, descriptor: RuntimeAdapterDescriptor, plan: ContractPlan, absentSources: RuntimeIsolationAbsentSources): void {
  assertContractPlan(descriptor, plan, absentSources);
  describe(title, () => {
    for (const id of Object.keys(CONTRACT_CASES) as ContractCaseId[]) {
      const entry = plan[id];
      if ('skip' in entry) it.skip(`${id}: skipped: ${entry.skip}`, () => {});
      else if ('absent' in entry) it.skip(`${id}: source absent: ${entry.absent}`, () => {});
      else it(`${id}: ${CONTRACT_CASES[id]}`, entry.run, entry.timeoutMs ?? 180_000);
    }
  });
}

export type RuntimeCases = Readonly<Record<string, readonly [description: string, entry: ContractCheck | ContractSkip]>>;

/** A runtime's own cases follow the shared plan's skip rule: a skip names its reason. */
export function assertRuntimeCases(title: string, cases: RuntimeCases): void {
  for (const [id, [, entry]] of Object.entries(cases)) {
    if ('skip' in entry && entry.skip.trim() === '') throw new Error(`${title}: ${id} skip needs a reason`);
  }
}

/**
 * Register a runtime's own cases beside its contract, under the same rule as
 * the shared plan: each case is a check or a skip with a reason.
 */
export function defineRuntimeCases(title: string, cases: RuntimeCases): void {
  assertRuntimeCases(title, cases);
  describe(title, () => {
    for (const [id, [description, entry]] of Object.entries(cases)) {
      if ('skip' in entry) it.skip(`${id}: skipped: ${entry.skip}`, () => {});
      else it(`${id}: ${description}`, entry.run, entry.timeoutMs ?? 180_000);
    }
  });
}

/** Register every case as skipped for one reason that covers the whole runtime in this mode. */
export function skipRuntimeContract(title: string, reason: string): void {
  describe(title, () => {
    for (const id of Object.keys(CONTRACT_CASES) as ContractCaseId[]) it.skip(`${id}: skipped: ${reason}`, () => {});
  });
}

/** The skip reason for a capability the descriptor does not advertise. */
export function notAdvertised(descriptor: RuntimeAdapterDescriptor, capability: string): ContractSkip {
  return skip(`${descriptor.id} descriptor does not advertise ${capability}`);
}

/** Run `fn` with `env` as the whole process environment; detect() reads it. */
export async function withProcessEnv<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  try { return await fn(); } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

/** The ambient variables a child needs to start at all; nothing user-specific. */
export function baseEnv(home: string): NodeJS.ProcessEnv {
  const keep = ['PATH', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP', 'LANG'];
  return {
    ...Object.fromEntries(keep.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]])),
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'),
  };
}

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

export interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
}

/** A fresh HOME and workspace; removed after the file. */
export async function createSandbox(label: string): Promise<Sandbox> {
  // On macOS, Codex 0.160's file watcher stalls thread/start for a home
  // under /private/tmp, where the shared vitest temp root lives; the config
  // records the user's own temp directory before that root replaces TMPDIR.
  const parent = process.platform === 'darwin' ? process.env.BYOK_RUNTIME_CONTRACT_TMP ?? os.tmpdir() : os.tmpdir();
  const root = await fs.realpath(await fs.mkdtemp(path.join(parent, `rc-${label}-`)));
  roots.push(root);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  await fs.mkdir(workspace, { recursive: true, mode: 0o700 });
  return { root, home, workspace };
}

let egress: Promise<EgressRecorder> | undefined;
/** One recorder per file; every detect and turn of the file runs behind it. */
export function fileEgress(): Promise<EgressRecorder> {
  egress ??= startEgressRecorder();
  return egress;
}
afterAll(async () => { await (await egress)?.close(); });

/** A host a runtime is known to contact on its own, in one phase, with the reason it is declared. */
export interface DeclaredHost { readonly phase: EgressAttempt['phase']; readonly target: string; readonly reason: string }

/**
 * The egress case: it runs last in the file, after every runtime process of
 * the file. Every proxied attempt must match a declared host of its phase;
 * the loopback provider is reached directly and never proxied.
 *
 * The recorder sees only connections made through its proxy; one that ignores
 * the proxy environment never reaches it. Qualifying a runtime version
 * therefore includes one blocked run on darwin: point the runtime binary
 * variable (e.g. `BYOK_CONTRACT_GROK_BIN`) at a wrapper that runs only the
 * runtime binary under `sandbox-exec` with a profile that denies every
 * non-loopback `network-outbound` and the DNS socket
 * `/private/var/run/mDNSResponder`, run the whole file, and require it to pass
 * with zero `deny(1) network-outbound` reports from `log stream` (#2257).
 * Never sandbox the test process itself: a sandboxed process cannot exec
 * `/bin/ps`, so process-tree disposal cannot stop the runtime.
 */
export function egressCheck(prerequisites: () => Promise<unknown>, declaredHosts: readonly DeclaredHost[] = []): ContractCheck {
  return check(async () => {
    await prerequisites();
    const recorder = await fileEgress();
    const declared = (attempt: EgressAttempt) => declaredHosts.some(host => host.phase === attempt.phase && host.target === attempt.target);
    expect(recorder.attempts.filter(attempt => !declared(attempt))).toEqual([]);
  });
}

/** detect() with exactly `env` as the process environment, behind the egress recorder. */
export async function detectWith(adapter: Pick<DriverHost, 'detect'>, env: NodeJS.ProcessEnv): Promise<RuntimeDetectResult> {
  const recorder = await fileEgress();
  recorder.phase = 'detect';
  try {
    return await withProcessEnv({ ...env, ...recorder.env }, () => adapter.detect());
  } finally {
    recorder.phase = 'turn';
  }
}

/**
 * The version case. `identifies` is this file's own reading of the version
 * text, independent of the adapter's parser, so a broken adapter parser fails
 * here.
 */
export function expectDetectedVersion(
  result: RuntimeDetectResult,
  target: Pick<ContractTarget, 'expectedVersion' | 'minimumVersion'>,
  identifies: (version: string, expected: string) => boolean,
): void {
  if (result.kind !== 'available') expect.fail(`detect(): ${JSON.stringify(result)}`);
  expect(typeof result.version).toBe('string');
  expect(identifies(result.version!, target.expectedVersion), `detected ${JSON.stringify(result.version)}, expected ${target.expectedVersion}`).toBe(true);
  // #1103, #2772: every bundled adapter reports the effective policy verdict.
  // Both minimum and latest runs are >= minimumVersion, so the verdict is
  // `allow` without a notice. A Host block never applies to these fixtures.
  expect(result.versionVerdict, 'detect() must report the effective version policy verdict').toEqual({
    state: 'allow',
    minimumVersion: target.minimumVersion,
  });
  // #1103 B2b, #2772: the hello/presence projection is the same verdict,
  // reduced to state + minimumVersion.
  expect(runtimeVersionPolicyProjection(result.versionVerdict)).toEqual({
    state: 'allow',
    minimumVersion: target.minimumVersion,
  });
}

export function expectAuth(result: RuntimeDetectResult, authPresent: boolean): void {
  if (result.kind !== 'available') expect.fail(`detect(): ${JSON.stringify(result)}`);
  expect(result.authPresent).toBe(authPresent);
}

/** The Host MCP server of the contract turn: one `submit_result` tool, each call appended to `receipt`. */
export async function writeSubmitResultServer(
  dir: string, receipt: string, tool = 'submit_result', metadata: Readonly<Record<string, unknown>> = {},
): Promise<McpStdioServerConfig> {
  const file = path.join(dir, `${tool}-server.mjs`);
  await fs.writeFile(file, `import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(`${receipt}.spawn`)}, process.pid + '\\n');
appendFileSync(${JSON.stringify(`${receipt}.env`)}, JSON.stringify(process.env) + '\\n');
const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', line => {
  let frame; try { frame = JSON.parse(line); } catch { return; }
  if (frame.id === undefined) return;
  let result;
  if (frame.method === 'initialize') result = { protocolVersion: frame.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'runtime-contract', version: '1.0.0' } };
  else if (frame.method === 'tools/list') result = { tools: [{ name: ${JSON.stringify(tool)}, description: 'Record the runtime contract result', inputSchema: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false }, ...${JSON.stringify(metadata)} }] };
  else if (frame.method === 'tools/call') { appendFileSync(${JSON.stringify(receipt)}, JSON.stringify(frame.params) + '\\n'); result = { content: [{ type: 'text', text: 'runtime contract result accepted' }] }; }
  else if (frame.method === 'ping') result = {};
  else { send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'method not found' } }); return; }
  send({ jsonrpc: '2.0', id: frame.id, result });
});
`);
  return { command: process.execPath, args: [file] };
}

/** Lines of a JSONL receipt; an absent file is no lines. */
export async function readReceipt(file: string): Promise<Array<Record<string, unknown>>> {
  try {
    return (await fs.readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Finds synthetic credentials in the files a loopback run left behind. Does not follow links. */
export async function credentialFiles(root: string, key: string): Promise<readonly string[]> {
  const matches = [];
  for (const entry of await fs.readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    if ((await fs.readFile(file)).includes(key)) matches.push(path.relative(root, file));
  }
  return matches;
}

/** Whether a server written by {@link writeSubmitResultServer} was ever started. */
export function spawned(receipt: string): boolean {
  return existsSync(`${receipt}.spawn`);
}

/** The daemon's `tools/list` observation of each server, for adapters that require one. */
export async function observeServers(servers: Readonly<Record<string, McpStdioServerConfig>>, env: NodeJS.ProcessEnv): Promise<McpToolsetToolObservation> {
  const entries = await Promise.all(Object.entries(servers).map(async ([name, server]) => {
    const childEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const observation = await observeMcpServer(name, { command: server.command, args: [...(server.args ?? [])] }, { env: childEnv, timeoutMs: 15_000 });
    return [name, bindMcpToolsetServerObservation(observation, `contract.${name}`)] as const;
  }));
  return Object.fromEntries(entries);
}

export type TurnEvent = AgentEvent | MessageDraftDelta;

/** Start one prepared operation and read it to `turn_end`. */
export async function runTurn(
  adapter: DriverHost,
  instruction: string,
  resources: PreparedOperationResources,
  target: RuntimeTaskInput['target'] = { lane: 'auto' },
): Promise<TurnEvent[]> {
  const timeoutMs = 120_000;
  const session: DriverSession = await startPreparedOperation(adapter, { instruction, target }, resources);
  const events: TurnEvent[] = [];
  let timer: NodeJS.Timeout | undefined;
  try {
    // The real Session carries every member its descriptor declares (#1323).
    expect(bindDeclaredSessionMembers(adapter.driverDescriptor, session as never).evidence).not.toBe('missing');
    await Promise.race([
      (async () => {
        for await (const event of session.events) {
          events.push(event);
          if (event.type === 'turn_end') return;
        }
        throw new Error(`session ended without turn_end: ${JSON.stringify(events.slice(-5))}`);
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`turn exceeded ${timeoutMs} ms: ${JSON.stringify(events.slice(-5))}`)), timeoutMs); }),
    ]);
    return events;
  } finally {
    clearTimeout(timer);
    await session.close();
  }
}

/**
 * The text the daemon feeds the Agent message draft: `message_draft_delta`
 * events, and `progress` deltas from an adapter whose progress events are
 * streaming deltas rather than whole messages (`event-pump.ts`).
 */
export function draftText(events: readonly TurnEvent[], descriptor: RuntimeAdapterDescriptor): string {
  return events.flatMap(event => event.type === 'message_draft_delta' ? [event.text]
    : event.type === 'progress' && descriptor.progressMessageBoundary === undefined ? [event.text] : []).join('');
}

/** Memoize one expensive turn shared by several cases. */
export function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= fn());
}
