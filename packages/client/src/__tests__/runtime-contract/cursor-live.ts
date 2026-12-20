import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CursorAdapter } from '../../adapters/cursor/cursor-adapter.js';
import { observeOwnedProcessTable } from '../../adapters/process-tree.js';
import { raceDeadline } from '../../adapters/session-kit.js';
import { objectRecord } from '../../adapters/shared-rules.js';
import { createExecutionScratch } from '../../daemon/retention/scratch.js';
import { isRuntimeExecutionFailure } from '../../runtime-failure.js';
import { descendantsOf } from '../../runtime/process-table.js';
import { sealRuntimeOperationManifest, type RuntimeAdapterPreparedOperation, type RuntimeOperationInstructionStartInput, type Session } from '../../types.js';
import { createJsonlLineDecoder } from '../../util/jsonl-lines.js';
import { setPosixGateRootForTests } from '../../util/path-mutation-gate.js';
import { createPrivateTempDir, ensureSecureDir } from '../../util/secure-dir.js';

const instruction = 'Reply with exactly BYOK_CURSOR_QUALIFICATION_OK. Do not use any tools.';
const question = 'Invoke your native ask_question tool now with a single-select question asking the user to choose Option A or Option B. Wait for the answer before replying with text.';
const pidFile = 'cursor-qualification.pid';
const shellCommand = `node -e "require('node:fs').writeFileSync('${pidFile}',String(process.pid));setTimeout(()=>{},120000)"`;
const cleanupPrompt = `Use your shell tool to run this exact command in the current workspace, then wait for it to finish:\n${shellCommand}`;
const target = { lane: 'harness', harnessId: 'cursor', selection: { mode: 'device-default' } } as const;
const mcpRefusal = 'Cursor refuses credentialed task MCP servers';
const turnTimeoutMs = 90_000;
const closeTimeoutMs = 15_000;

function frame(line: string) {
  try { return objectRecord(JSON.parse(line)); }
  catch { return undefined; }
}

/** Record only the probe's ACP evidence. The report never includes raw frames. */
function observeQuestion(child: ChildProcess): () => 'not-offered' | 'skipped' | 'fail' {
  const pending = new Set<string | number>();
  let promptId: string | number | undefined;
  let stopped = false;
  let stopReason: unknown;
  let requested = false;
  let toolObserved = false;
  let failed = false;
  const input = child.stdin!;
  const lines = createJsonlLineDecoder({ maxLineBytes: 1024 * 1024, onLine(line) {
    const message = frame(line);
    if (message?.jsonrpc !== '2.0' || promptId === undefined || stopped) return;
    if (message.method === 'cursor/ask_question') {
      requested = true;
      if (typeof message.id === 'string' || typeof message.id === 'number') pending.add(message.id);
      else failed = true;
    } else if (message.method === 'session/request_permission') {
      failed = true;
    } else if (message.method === 'session/update') {
      const update = objectRecord(objectRecord(message.params)?.update);
      if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
        toolObserved ||= objectRecord(update.rawInput)?._toolName === 'askQuestion';
      }
    } else if (message.method === undefined && message.id === promptId) {
      stopped = true;
      stopReason = objectRecord(message.result)?.stopReason;
    }
  } });
  child.stdout!.on('data', chunk => lines.push(chunk));
  input.write = new Proxy(input.write, { apply(write, stream, args) {
    const message = typeof args[0] === 'string' ? frame(args[0]) : undefined;
    if (message?.jsonrpc === '2.0' && (typeof message.id === 'string' || typeof message.id === 'number')) {
      if (message.method === 'session/prompt') promptId = message.id;
      if (message.method === undefined && !stopped && pending.delete(message.id)) {
        const outcome = objectRecord(objectRecord(message.result)?.outcome);
        failed ||= message.error !== undefined || outcome?.outcome !== 'skipped';
      }
    }
    return Reflect.apply(write, stream, args);
  } });
  return () => {
    if (failed || pending.size > 0) return 'fail';
    if (requested && (stopReason === 'end_turn' || stopReason === 'cancelled')) return 'skipped';
    if (!requested && !toolObserved && stopReason === 'end_turn') return 'not-offered';
    return 'fail';
  };
}

async function completed(session: Session): Promise<boolean> {
  let reply = '';
  for await (const event of session.events) {
    if (event.type === 'progress' && reply.length < 128) reply += event.text.slice(0, 128);
    if (event.type === 'turn_end') return reply.trim() === 'BYOK_CURSOR_QUALIFICATION_OK';
  }
  return false;
}

async function questionTurn(session: Session): Promise<'completed' | 'refused' | 'fail'> {
  try {
    for await (const event of session.events) if (event.type === 'turn_end') return 'completed';
  } catch (error) {
    if (isRuntimeExecutionFailure(error) && error.phase === 'run' && error.retry === 'non-retryable' &&
      (error.message === 'Cursor ended turn after unapproved cursor/ask_question request' || error.message === 'Cursor cancelled the turn')) {
      return 'refused';
    }
  }
  return 'fail';
}

async function observeLiveTree(root: ChildProcess, workspace: string, signal: AbortSignal) {
  const pid = root.pid;
  while (pid !== undefined && root.exitCode === null && root.signalCode === null) {
    signal.throwIfAborted();
    const value = await readFile(path.join(workspace, pidFile), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (/^[1-9]\d*$/u.test(value)) {
      const { table } = observeOwnedProcessTable();
      const cli = table.get(pid);
      const descendants = descendantsOf(table, pid).filter(entry => !entry.zombie);
      if (cli && !cli.zombie && descendants.some(entry => entry.pid === Number(value))) return [cli, ...descendants];
    }
    await delay(200, undefined, { signal });
  }
  throw new Error('Cursor exited before the shell canary was observed');
}

type QuestionNotOffered = `not offered by backend (Cursor CLI ${string})`;
type Check = 'pass' | 'fail' | 'not-run' | QuestionNotOffered;
const checks: Record<'authenticatedDetection' | 'admission' | 'credentialedMcpRefusal' | 'authenticatedTurn' |
  'askQuestion' | 'processTreeCleanup' | 'scratchCleanup', Check> = {
  authenticatedDetection: 'not-run', admission: 'not-run', credentialedMcpRefusal: 'not-run',
  authenticatedTurn: 'not-run', askQuestion: 'not-run', processTreeCleanup: 'not-run', scratchCleanup: 'not-run',
};
const report = { platform: process.platform, arch: process.arch, version: null as string | null, checks };

async function check(name: keyof typeof report.checks, run: () => Promise<boolean | QuestionNotOffered>): Promise<boolean> {
  report.checks[name] = 'fail';
  try {
    const result = await run();
    if (result) report.checks[name] = result === true ? 'pass' : result;
  } catch {
    // Provider errors can contain account details, tokens, or raw CLI output.
  }
  return report.checks[name] !== 'fail';
}

async function qualify(root: string): Promise<void> {
  let child: ChildProcess | undefined;
  let questionEvidence: ReturnType<typeof observeQuestion> | undefined;
  const spawnFn = ((command: string, args: readonly string[], options: SpawnOptions) => {
    child = spawn(command, args, options);
    questionEvidence = observeQuestion(child);
    return child;
  }) as typeof spawn;
  // Detection and implicit admission probes call this policy themselves. Use
  // its output for operation.start too so no launch inherits the login shell.
  const adapter = new CursorAdapter({ spawnFn, runtimeEnvironment: { base: 'allowlist', allow: ['DBUS_SESSION_BUS_ADDRESS'] } });
  if (!await check('authenticatedDetection', async () => {
    const detected = await adapter.detect();
    if (detected.kind !== 'available') return false;
    report.version = detected.version ?? null;
    return detected.authPresent === true;
  })) return;

  const offer = { instruction, target };
  const prepare = { offer, descriptor: adapter.descriptor, requiredToolsetIds: [] };
  let prepared: RuntimeAdapterPreparedOperation | undefined;
  await check('admission', async () => {
    const result = await adapter.prepare(prepare);
    if (result.kind !== 'prepared') return false;
    prepared = result;
    return true;
  });
  if (prepared === undefined) return;
  const operation = prepared.operation;
  const cwd = path.join(root, 'work');
  await mkdir(cwd);
  const { env } = await adapter.runtimeEnvironment();
  const manifest = sealRuntimeOperationManifest({
    taskId: 'cursor-qualification', runtimeId: 'cursor', descriptor: adapter.descriptor,
    selection: target.selection, requiredToolsetIds: [], requiredSkillIds: [], cwd,
    workspace: { workspaceDir: cwd }, forwardedEnvironmentNames: Object.keys(env).sort(),
  });
  const startSession = (input: RuntimeOperationInstructionStartInput) =>
    raceDeadline(operation.start(input), turnTimeoutMs + closeTimeoutMs, () => new Error('Cursor qualification startup timed out'));
  const closeSession = (session: Session) =>
    raceDeadline(session.close(), closeTimeoutMs, () => new Error('Cursor qualification cleanup timed out'));

  async function withStart<T>(prompt: string, run: (input: RuntimeOperationInstructionStartInput) => Promise<T>): Promise<T> {
    const scratch = await createExecutionScratch({ root });
    try {
      return await run({ kind: 'instruction', instruction: prompt, manifest, scratch, env, mcpEnv: {}, signal: AbortSignal.timeout(turnTimeoutMs) });
    } finally {
      await scratch.release();
    }
  }

  let sessionClosed = true;
  async function withSession<T>(prompt: string, run: (session: Session) => Promise<T>): Promise<T> {
    return withStart(prompt, async input => {
      sessionClosed = false;
      const session = await startSession(input);
      try { return await raceDeadline(run(session), turnTimeoutMs, () => new Error('Cursor qualification turn timed out')); }
      finally {
        await closeSession(session);
        sessionClosed = true;
      }
    });
  }

  if (!await check('credentialedMcpRefusal', async () => {
    for (const mcpServers of [
      { canary: { command: 'cursor-qualification-canary', env: { QUALIFICATION_CANARY: 'synthetic' } } },
      { canary: { type: 'http' as const, url: 'http://127.0.0.1:1/mcp', headers: { Authorization: 'Bearer synthetic' } } },
    ]) {
      const declined = await adapter.prepare({ ...prepare, mcpServers });
      if (declined.kind !== 'reject' || declined.retryable || declined.reason !== mcpRefusal) return false;
      const refused = await withStart(instruction, async input => {
        try {
          const session = await startSession({ ...input, mcpServers });
          await closeSession(session);
          return false;
        } catch (error) {
          return isRuntimeExecutionFailure(error) && error.phase === 'start' && error.retry === 'non-retryable' && error.message === mcpRefusal;
        }
      });
      if (!refused || child !== undefined) return false;
    }
    return true;
  })) return;
  if (!await check('authenticatedTurn', () => withSession(instruction, completed))) return;
  await check('askQuestion', () => withSession(question, async (session): Promise<boolean | QuestionNotOffered> => {
    const turn = await questionTurn(session);
    const evidence = questionEvidence?.();
    if (evidence === 'skipped') return turn === 'refused';
    if (evidence === 'not-offered' && turn === 'completed' && report.version !== null) {
      return `not offered by backend (Cursor CLI ${report.version})`;
    }
    return false;
  }));
  if (!sessionClosed) return;
  await check('processTreeCleanup', async () => {
    const live = await withSession(cleanupPrompt, async () => {
      if (!child) throw new Error('Cursor qualification process was not launched');
      return observeLiveTree(child, cwd, AbortSignal.timeout(60_000));
    });
    const { table, unreadable } = observeOwnedProcessTable();
    return live.every(({ pid, start }) => {
      const current = table.get(pid);
      return !unreadable?.has(pid) && (current === undefined || current.start !== start || current.zombie === true);
    });
  });
}

let root: string | undefined;
try {
  const parent = process.platform === 'darwin' ? '/private/tmp' : process.platform === 'linux' ? '/tmp' : tmpdir();
  // A short POSIX root leaves room for the adapter's 83-character CURSOR_DATA_DIR limit.
  root = await createPrivateTempDir(await realpath(parent), 'byok-cq-');
  await ensureSecureDir(root);
  // This disposable store has its own lock namespace, like the client test suite.
  if (process.platform === 'darwin') setPosixGateRootForTests(path.join(root, 'gate'));
  await qualify(root);
} catch {
  // The check statuses are the sole diagnostic output.
} finally {
  setPosixGateRootForTests(undefined);
  const scratchRoot = root;
  if (scratchRoot !== undefined) await check('scratchCleanup', async () => {
    await rm(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
    return true;
  });
}
const exitCode = Object.values(report.checks).every(status => status !== 'fail' && status !== 'not-run') ? 0 : 1;
await new Promise<void>(resolve => process.stdout.write(`${JSON.stringify(report)}\n`, () => resolve()));
// If disposal failed, an open ACP pipe can keep this CLI alive. Exiting runs
// the SDK's owned-tree host-exit handler after the report has been flushed.
process.exit(exitCode);
