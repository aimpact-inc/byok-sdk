/**
 * The Worker on local workerd (`wrangler dev`), and devices that are processes of their own. Postgres and the S3 endpoint
 * come from {@link openSubstrate}.
 */
import { type ChildProcess, fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type AttemptId, type TenantId, tenantId } from '@byok-sdk/kernel';
import { type TurnId, type TurnView, turnId } from '@byok-sdk/bot-collaboration/next';
import type { ChildMessage, ParentMessage } from './device.child';
import { mainThread } from './host-scopes';
import {
  ADMIN_TOKEN, OWNER, POSTGRES_URL, REQUIRE_ENV, S3_ENDPOINT, type Substrate, botOf, configOf, openSubstrate, until, varsOf,
} from './substrate.test-support';
import { proxyDiagnostics } from './worker.test-diagnostics';
import { type WorkerEndpoint, openWorkerEndpoint, verifyWorkerIdentity } from './worker.test-endpoint';

const OPT_IN_ENV = 'BYOK_TEST_WORKER_DATAPLANE';
/** The suites run only when somebody asks for them and the services are up. */
export const RUN = process.env[OPT_IN_ENV] === '1' && POSTGRES_URL !== undefined && S3_ENDPOINT !== undefined;
if (process.env[REQUIRE_ENV] === '1' && !RUN) {
  throw new Error(`${REQUIRE_ENV}=1 but the Worker Host gate is unmet. To run it:\n`
    + `  export ${OPT_IN_ENV}=1\n  docker compose -f docker-compose.test.yml up -d --wait\n`
    + '  export BYOK_TEST_POSTGRES_URL=postgres://byok:byok@127.0.0.1:5433/byok_test\n  export BYOK_TEST_S3_ENDPOINT=http://127.0.0.1:9100');
}

const EXAMPLE_DIR = fileURLToPath(new URL('..', import.meta.url));
const WRANGLER_CONFIG = fileURLToPath(new URL('./wrangler.json', import.meta.url));

function wranglerEntry(): string {
  const require = createRequire(import.meta.url);
  const manifestPath = require.resolve('wrangler/package.json', { paths: [EXAMPLE_DIR] });
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { bin: Record<string, string> };
  return path.join(path.dirname(manifestPath), manifest.bin['wrangler']!);
}

/** One local workerd instance of the Worker. The devices reconnect to the same port after a restart. */
export interface WorkerInstance {
  readonly base: string;
  output(): string;
  /** The lines that the instance printed with `marker`. */
  lines(marker: string): string[];
  /** Resolves once the instance printed a line with `marker`. */
  waitForOutput(marker: string, timeoutMs?: number): Promise<void>;
  /** The instance is destroyed: SIGKILL to wrangler and workerd, with no grace and no cleanup in the Worker. */
  kill(): Promise<void>;
  /** Cuts every connection to the running instance and refuses new ones, until `reconnect`. */
  disconnect(): void;
  reconnect(): void;
  /** Ends the session, including its retained device listener. */
  dispose(): Promise<void>;
  restart(options?: Omit<WorkerOptions, 'persist'>): Promise<WorkerInstance>;
  passes(): Promise<{ readonly failures: number }>;
  /** Fires the cron trigger through wrangler's `--test-scheduled` route: it arms the clock and runs no pass. */
  armClock(): Promise<void>;
  admin<T>(route: string, body: unknown): Promise<T>;
  input(token: string, threadId: string, key: string, request: string): Promise<Response>;
  cancel(token: string, turnId: string): Promise<Response>;
}

export interface WorkerOptions {
  fault?: string;
  vars?: Record<string, string>;
  /**
   * The local storage dir of an earlier instance, which the caller removes. The clock's Durable Object storage, and so its
   * next alarm, survives the restart, as it does on Cloudflare. Without it the instance gets a new dir and removes it.
   */
  persist?: string;
}

export async function startWorker(substrate: Substrate, options: WorkerOptions = {}): Promise<WorkerInstance> {
  const endpoint = await openWorkerEndpoint();
  try { return await startWorkerGeneration(substrate, options, endpoint); }
  catch (error) { await endpoint.dispose(); throw error; }
}

async function startWorkerGeneration(substrate: Substrate, options: WorkerOptions, endpoint: WorkerEndpoint): Promise<WorkerInstance> {
  const base = endpoint.base;
  const identity = randomUUID();
  const persist = options.persist ?? mkdtempSync(path.join(tmpdir(), 'hw-persist-'));
  const vars: Record<string, string> = { ...varsOf(substrate), ...(options.fault ? { H_FAULT: options.fault } : {}), ...options.vars, H_TEST_INSTANCE: identity };
  let output = '';
  const child = spawn(process.execPath, [wranglerEntry(), 'dev', fileURLToPath(new URL('./worker.test-entry.ts', import.meta.url)), '--config', WRANGLER_CONFIG, '--port', '0', '--ip', '127.0.0.1', '--persist-to', persist,
    '--test-scheduled', '--show-interactive-dev-session=false', ...Object.entries(vars).flatMap(([name, value]) => ['--var', `${name}:${value}`])],
  { cwd: EXAMPLE_DIR, detached: true, env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1',
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_BYOK_PG: substrate.connectionString } });
  const waiters = new Set<() => void>();
  const onData = (chunk: Buffer) => { output += chunk.toString('utf8'); for (const wake of waiters) wake(); };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  // close drains both pipes so teardown cannot omit the last recovery warning.
  const closed = new Promise<void>(resolve => child.once('close', (exitCode, signal) => {
    const diagnostics = proxyDiagnostics(output);
    for (const line of diagnostics.recoveries) console.warn(`[worker-proxy recovery] ${line}`);
    for (const line of diagnostics.disconnects) console.warn(`[worker-proxy disconnect] ${line}`);
    console.log('[worker-proxy summary]', JSON.stringify({ base,
      recoveryWarnings: diagnostics.recoveries.length, disconnectLines: diagnostics.disconnects.length, exitCode, signal }));
    resolve();
  }));
  let killed: Promise<void> | undefined;
  let runtimePort: number;
  const kill = async () => {
    killed ??= (async () => {
      endpoint.disconnect();
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      // close waits for the child's stdio as well as exit; every runtime in its group was signalled.
      await closed;
      if (options.persist === undefined) rmSync(persist, { recursive: true, force: true });
      rmSync(path.join(path.dirname(WRANGLER_CONFIG), '.wrangler'), { recursive: true, force: true });
    })();
    await killed;
  };
  const authorized = (body: unknown, token: string): RequestInit => ({ method: 'POST', body: JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
  const instance: WorkerInstance = {
    base, output: () => output, kill,
    disconnect: () => endpoint.disconnect(),
    reconnect: () => endpoint.connect(runtimePort),
    async dispose() { try { await kill(); } finally { await endpoint.dispose(); } },
    async restart(next = {}) {
      await kill();
      try { return await startWorkerGeneration(substrate, { ...next, persist: options.persist }, endpoint); }
      catch (error) { await endpoint.dispose(); throw error; }
    },
    lines: marker => output.split('\n').filter(line => line.includes(marker)),
    waitForOutput: (marker, timeoutMs = 60_000) => new Promise((resolve, reject) => {
      const check = () => {
        if (output.includes(marker)) { waiters.delete(check); clearTimeout(timer); resolve(); }
      };
      const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`no "${marker}" in the Worker output:\n${output}`)); }, timeoutMs);
      waiters.add(check);
      check();
    }),
    async admin<T>(route: string, body: unknown): Promise<T> {
      const response = await fetch(`${base}${route}`, authorized(body, ADMIN_TOKEN));
      if (!response.ok) throw new Error(`${route}: HTTP ${response.status} ${await response.text()}`);
      return await response.json() as T;
    },
    passes: () => instance.admin('/host/passes', {}),
    async armClock() {
      const response = await fetch(`${base}/__scheduled?cron=*+*+*+*+*`);
      if (!response.ok) throw new Error(`/__scheduled: HTTP ${response.status} ${await response.text()}\n${output}`);
      await instance.waitForOutput('[clock] cron');
    },
    input: (token, threadId, key, request) => fetch(`${base}/host/input`, authorized({ threadId, key, request }, token)),
    cancel: (token, turnId) => fetch(`${base}/host/cancel`, authorized({ turnId }, token)),
  };
  try {
    runtimePort = await new Promise<number>((resolve, reject) => {
      const finish = (error?: Error, port?: number) => {
        clearTimeout(timer); waiters.delete(check); child.off('exit', onExit); child.off('error', onError);
        if (error) reject(error); else resolve(port!);
      };
      const check = () => {
        const match = /Ready on http:\/\/127\.0\.0\.1:(\d+)/u.exec(output);
        if (match && Number(match[1]) > 0) finish(undefined, Number(match[1]));
      };
      const onExit = () => finish(new Error(`wrangler dev exited before readiness:\n${output}`));
      const onError = (error: Error) => finish(error);
      const timer = setTimeout(() => finish(new Error(`wrangler dev never became ready:\n${output}`)), 120_000);
      child.once('exit', onExit); child.once('error', onError); waiters.add(check);
      if (child.exitCode !== null || child.signalCode !== null) onExit(); else check();
    });
    endpoint.connect(runtimePort);
    await verifyWorkerIdentity(base, identity);
  } catch (error) {
    await instance.dispose();
    throw error;
  }
  return instance;
}
/** One device process (`device.child.ts`), driven over IPC. */
export interface DeviceProcess {
  readonly deviceId: string;
  readonly root: string;
  readonly pid: number;
  /** The task ids whose runtime session started, in order, with their Agent ids. */
  readonly started: { taskId: string; agentId: string }[];
  waitForStart(taskId: string, timeoutMs?: number): Promise<void>;
  /** Ends the session, after it sent `artifact` when there is one. */
  finish(taskId: string, document: unknown, artifact?: { name: string; content: string }): Promise<void>;
  stop(): Promise<void>;
}

export async function startDevice(serverUrl: string, code: string): Promise<DeviceProcess> {
  const root = mkdtempSync(path.join(tmpdir(), 'hw-device-'));
  const require = createRequire(import.meta.url);
  const tsx = require.resolve('tsx', { paths: [EXAMPLE_DIR] });
  const child: ChildProcess = fork(fileURLToPath(new URL('./device.child.ts', import.meta.url)), [], {
    execArgv: ['--import', tsx], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const started: { taskId: string; agentId: string }[] = [];
  const waiters = new Set<(message: ChildMessage) => void>();
  child.on('message', (message: ChildMessage) => {
    if (message.type === 'started') started.push({ taskId: message.taskId, agentId: message.agentId });
    for (const wake of waiters) wake(message);
  });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const next = <T extends ChildMessage['type']>(type: T, match: (message: Extract<ChildMessage, { type: T }>) => boolean, timeoutMs: number) =>
    new Promise<Extract<ChildMessage, { type: T }>>((resolve, reject) => {
      const wake = (message: ChildMessage) => {
        if (message.type === 'error') { done(); reject(new Error(`device ${root}: ${message.message}`)); return; }
        if (message.type === type && match(message as Extract<ChildMessage, { type: T }>)) { done(); resolve(message as Extract<ChildMessage, { type: T }>); }
      };
      const timer = setTimeout(() => { done(); reject(new Error(`device ${root}: no ${type} within ${timeoutMs} ms`)); }, timeoutMs);
      const done = () => { waiters.delete(wake); clearTimeout(timer); };
      waiters.add(wake);
    });
  const send = (message: ParentMessage) => { child.send(message); };
  const ready = next('ready', () => true, 60_000);
  send({ type: 'pair', serverUrl, code, root });
  const { deviceId } = await ready;
  return {
    deviceId, root, pid: child.pid!, started,
    async waitForStart(taskId, timeoutMs = 60_000) {
      if (started.some(entry => entry.taskId === taskId)) return;
      await next('started', message => message.taskId === taskId, timeoutMs);
    },
    async finish(taskId, document, artifact) {
      const finished = next('finished', message => message.taskId === taskId, 30_000);
      send({ type: 'finish', taskId, document, artifact });
      await finished;
    },
    async stop() {
      if (child.exitCode === null) { send({ type: 'stop' }); await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 15_000))]); }
      if (child.exitCode === null) child.kill('SIGKILL');
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The attempts of a turn, the oldest first. The device names an attempt as its task. */
export const attemptsOf = ({ views }: Substrate, tenant: TenantId, turn: TurnId): Promise<readonly AttemptId[]> => views.attempts(tenant, OWNER, turn);

/** The first attempt of a turn, as soon as the Host has made it. */
export const firstAttempt = (substrate: Substrate, tenant: TenantId, turn: TurnId, timeoutMs?: number): Promise<AttemptId> =>
  until(async () => (await attemptsOf(substrate, tenant, turn))[0], timeoutMs);

/** The turn as an interface shows it. */
export async function viewOf({ views }: Substrate, tenant: TenantId, turn: TurnId): Promise<TurnView> {
  const { thread } = await views.locate(tenant, OWNER, { turn });
  const found = (await views.turns(tenant, OWNER, thread, 'newest')).items.find(view => view.turn.id === turn);
  if (!found) throw new Error(`The turn ${turn} is not one of the newest of its thread`);
  return found;
}

/** Waits until the turn has ended, and returns it. */
export const ended = (substrate: Substrate, tenant: TenantId, turn: TurnId): Promise<TurnView> => until(async () => {
  const view = await viewOf(substrate, tenant, turn);
  return view.end ? view : undefined;
});

/**
 * One scope with the Bot `main`, one device process and a Worker that a test can kill and start again. The new instance has
 * the same port, so the device finds it, and the same storage, so the clock keeps its alarm.
 */
export async function openHome(options: Omit<WorkerOptions, 'persist'> = {}) {
  const substrate = await openSubstrate();
  const home = tenantId(`worker-tenant-${randomUUID()}`);
  const persist = mkdtempSync(path.join(tmpdir(), 'hw-persist-'));
  let worker: WorkerInstance | undefined, device: DeviceProcess | undefined, token: string;
  try {
    token = await substrate.provision(home, configOf(botOf('main')));
    worker = await startWorker(substrate, { ...options, persist });
    const { code } = await worker.admin<{ code: string }>('/host/pairing-code', { scope: home });
    device = await startDevice(worker.base, code);
    await worker.admin('/host/bots', { scope: home });
  } catch (error) {
    await device?.stop();
    await worker?.dispose();
    await substrate.dispose();
    rmSync(persist, { recursive: true, force: true });
    throw error;
  }
  return {
    substrate, home, device, token,
    get worker() { return worker!; },
    /** Kills the instance and starts another one, with these options and no others. */
    async restart(next: Omit<WorkerOptions, 'persist'> = {}) {
      worker = await worker!.restart(next);
      return worker;
    },
    /** A message of the owner to the main thread. */
    async input(request = 'Hello from the Worker'): Promise<TurnId> {
      const response = await worker!.input(token, mainThread('main'), `k-${randomUUID()}`, request);
      if (response.status !== 200) throw new Error(`input: HTTP ${response.status} ${await response.text()}`);
      return turnId((await response.json() as { turnId: string }).turnId);
    },
    attempts: (turn: TurnId) => attemptsOf(substrate, home, turn),
    task: (turn: TurnId, timeoutMs?: number) => firstAttempt(substrate, home, turn, timeoutMs),
    turn: (turn: TurnId) => viewOf(substrate, home, turn),
    ended: (turn: TurnId) => ended(substrate, home, turn),
    /** The newest turns of the main thread, the oldest first. */
    async turns(): Promise<readonly TurnView[]> {
      return (await substrate.views.turns(home, OWNER, mainThread('main'), 'newest')).items;
    },
    async close() {
      await device?.stop();
      await worker?.dispose();
      await substrate.dispose();
      rmSync(persist, { recursive: true, force: true });
    },
  };
}
export type Home = Awaited<ReturnType<typeof openHome>>;
