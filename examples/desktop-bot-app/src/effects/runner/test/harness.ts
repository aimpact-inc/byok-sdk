/** Test harness: a fake MCP backend executable and the real runner role as a child process speaking JSON lines. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  EFFECTS_RUNNER_COMMAND, runnerToHostSchema,
  type BrowserSessionConfig, type DesktopSessionConfig, type HostToRunner, type RunnerToHost, type ToolCallReport,
} from '../../protocol.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(here, 'entry.ts');
const FAKE = path.join(here, 'fake-backend.mjs');

export interface LogEntry {
  readonly kind: 'start' | 'message' | 'reply' | 'eof';
  readonly pid?: number;
  readonly name?: string;
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly message?: { readonly method?: string; readonly params?: { readonly name?: string; readonly arguments?: Record<string, unknown> } };
}

export interface FakeBackend {
  readonly root: string;
  readonly executable: string;
  log(): LogEntry[];
  calls(): { readonly name: string; readonly arguments: Record<string, unknown> }[];
}

const backendRoots: string[] = [];
export function removeFakeBackends(): void {
  for (const root of backendRoots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
}

export function fakeBackend(scenario: Record<string, unknown>): FakeBackend {
  const root = mkdtempSync(path.join(tmpdir(), 'byok-fx-'));
  backendRoots.push(root);
  const scenarioPath = path.join(root, 'scenario.json');
  const logPath = path.join(root, 'backend.jsonl');
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const executable = path.join(root, scenario.server === 'cua-driver' ? 'cua-driver' : 'agent-browser');
  writeFileSync(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} ${JSON.stringify(scenarioPath)} ${JSON.stringify(logPath)} "$@"\n`);
  chmodSync(executable, 0o755);
  const log = () => existsSync(logPath)
    ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as LogEntry)
    : [];
  return {
    root, executable, log,
    calls: () => log().filter(entry => entry.message?.method === 'tools/call')
      .map(entry => ({ name: entry.message!.params!.name!, arguments: entry.message!.params!.arguments ?? {} })),
  };
}

export function browserConfig(backend: FakeBackend, session = 'bot-b1'): BrowserSessionConfig {
  const runtimeDir = process.platform === 'win32'
    ? path.join(backend.root, `rt-${session}`)
    : (() => {
        const shortRoot = mkdtempSync(path.join('/tmp', 'byok-fx-rt-'));
        backendRoots.push(shortRoot);
        return path.join(shortRoot, session);
      })();
  return {
    backend: 'agent-browser',
    executable: backend.executable,
    chromeExecutable: '/opt/chrome-for-testing/chrome',
    session,
    profileDir: path.join(backend.root, session, 'profile'),
    stateDir: path.join(backend.root, session, 'run'),
    runtimeDir,
  };
}

export function desktopConfig(backend: FakeBackend): DesktopSessionConfig {
  return {
    backend: 'cua-driver',
    executable: backend.executable,
    stateDir: path.join(backend.root, 'desktop', 'run'),
  };
}

/** A variable the runner must never hand to a backend. */
export const HOST_SECRET = 'BYOK_TEST_HOST_SECRET';

export type AuthorizePrompt = Extract<RunnerToHost, { type: 'authorize' }>;

export class Runner {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<number | null>;
  readonly #lines: string[] = [];
  readonly #waiters: ((line: string | undefined) => void)[] = [];
  #closed = false;
  stderr = '';

  /** `toolTimeoutMs` shortens every backend call's deadline so a test reaches a timeout quickly. */
  constructor(args: readonly string[] = [], options: { readonly toolTimeoutMs?: number } = {}) {
    this.child = spawn(process.execPath, ['--no-warnings', ENTRY, EFFECTS_RUNNER_COMMAND, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        [HOST_SECRET]: 'host-only',
        ...(options.toolTimeoutMs === undefined ? {} : { BYOK_TEST_TOOL_TIMEOUT_MS: String(options.toolTimeoutMs) }),
      },
    });
    this.child.stderr.on('data', chunk => { this.stderr += chunk; });
    createInterface({ input: this.child.stdout }).on('line', line => {
      const waiter = this.#waiters.shift();
      if (waiter) waiter(line);
      else this.#lines.push(line);
    }).on('close', () => {
      this.#closed = true;
      for (const waiter of this.#waiters.splice(0)) waiter(undefined);
    });
    this.exited = new Promise(resolve => this.child.once('exit', code => resolve(code)));
  }

  send(message: HostToRunner | Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async next(): Promise<RunnerToHost> {
    const line = this.#lines.shift() ?? (this.#closed ? undefined : await new Promise<string | undefined>(resolve => this.#waiters.push(resolve)));
    if (line === undefined) throw new Error(`the runner closed stdout; stderr: ${this.stderr}`);
    return runnerToHostSchema.parse(JSON.parse(line)) as RunnerToHost;
  }

  async open(config: BrowserSessionConfig | DesktopSessionConfig): Promise<RunnerToHost> {
    this.send({ type: 'open', config });
    return this.next();
  }

  async call(
    tool: string,
    args: Record<string, unknown> = {},
    options: {
      readonly callId?: string;
      readonly grants?: readonly string[];
      readonly onAuthorize?: (prompt: AuthorizePrompt) => { readonly approved: boolean; readonly reason?: string };
    } = {},
  ): Promise<{ readonly report: ToolCallReport; readonly prompts: readonly AuthorizePrompt[] }> {
    const callId = options.callId ?? `call-${Math.random().toString(36).slice(2)}`;
    const prompts: AuthorizePrompt[] = [];
    this.send({ type: 'call', callId, tool, arguments: args, grants: [...(options.grants ?? [])] });
    for (;;) {
      const message = await this.next();
      if (message.type === 'authorize') {
        prompts.push(message);
        const verdict = options.onAuthorize ? options.onAuthorize(message) : { approved: true };
        this.send({
          type: 'authorization',
          callId: message.callId,
          approved: verdict.approved,
          ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
        });
        continue;
      }
      if (message.type !== 'result') throw new Error(`expected result, got ${message.type}`);
      return { report: message.result, prompts };
    }
  }

  async close(): Promise<number | null> {
    this.send({ type: 'close' });
    return this.exited;
  }
}
