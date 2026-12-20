import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import { openPrivatePipe } from '../../util/private-unix-socket.js';
import { createRequire } from 'node:module';
import type { acpClientRequests } from '../../runtime/acp-terminal.js';
import type { AcpRecord, AcpPermissionRequest, AcpPermissionResponse, RawAcpSession, StartAcpSession } from '../../runtime/acp-session-runtime.js';
import type { spawnOwnedLineProcess } from '../../runtime/owned-line-process.js';
import type { ByokOarHost } from '../../runtime/oar-host.js';
import { createJsonlLineDecoder } from '../../util/jsonl-lines.js';
import { oarStartClassifier, runtimeStartFailure, type OarStartErrorClasses } from '../runtime-start-failure.js';
import { objectRecord as record } from '../shared-rules.js';

type Profile = 'grok' | 'antigravity';

interface Driver {
  minVersion: string;
  errors: OarStartErrorClasses;
  sessionCapabilities(command: string): { images?: boolean; steer?: boolean };
  openSession(endpoint: { pipe: string; nonce: string; geminiHome?: string }, options: Omit<Parameters<StartAcpSession>[1], 'env'>): Promise<RawAcpSession>;
  observe(raw: RawAcpSession, receive: (record: AcpRecord) => void, exit: () => void): void;
}

// Keep the installed ESM entries lazy, including for relocated or compiled Hosts.
function loadClientEntry(entry: string) {
  const manifest = createRequire(import.meta.url).resolve('@byok-sdk/client/package.json');
  return createRequire(manifest)('./dist/' + entry + '.js');
}

function driver(profile: Profile): Driver {
  return loadClientEntry('adapters/npm-acp/driver')[profile];
}

export function agyMinimumVersion(): string { return driver('antigravity').minVersion; }

export function acpCapabilities(profile: Profile, command: string) {
  const { steer, images } = driver(profile).sessionCapabilities(command);
  return { ...(steer === undefined ? {} : { steer }), ...(images === undefined ? {} : { images }) };
}

type Agent = ReturnType<typeof spawnOwnedLineProcess>;
interface AcpHost {
  cwd: string;
  env: NodeJS.ProcessEnv;
  permission(request: AcpPermissionRequest): AcpPermissionResponse;
  requests?: {
    sent(frame: Record<string, unknown>): Record<string, unknown> | undefined;
    received(frame: Record<string, unknown>): void;
  };
  spawnTerminal: ByokOarHost['spawnTerminal'];
  spawnAgent(args: string[]): Agent;
  failed(error: unknown): void;
  redact<T>(value: T): T;
}

/** Authenticate the SDK's relay before accepting a command or forwarding any protocol data. */
export async function openCommandPipe(
  accept: (socket: Socket, args: string[]) => ((line: string) => void) | undefined,
  failed: (error: unknown) => void,
) {
  const nonce = randomUUID();
  const endpoint = await openPrivatePipe(socket => {
    const fail = (error: unknown) => { socket.destroy(); failed(error); };
    socket.on('error', fail);
    let receive: ((line: string) => void) | undefined;
    const decoder = createJsonlLineDecoder({
      onLine(line) {
        if (receive) return receive(line);
        const frame = record(JSON.parse(line));
        if (frame?.nonce !== nonce || !Array.isArray(frame.args) || !frame.args.every(arg => typeof arg === 'string')) {
          throw new Error('Invalid runtime transport handshake');
        }
        receive = accept(socket, frame.args);
        if (!receive) decoder.stop();
      },
    });
    socket.on('data', chunk => {
      try { decoder.push(chunk); } catch (error) { fail(error); }
    });
  });
  return { ...endpoint, nonce };
}

/** A private, single-use stdio connection keeps the real CLI under the SDK's process owner. */
export class NpmAcpTransport {
  constructor(private readonly profile: Profile) {}
  private effortOption?: string;
  private effortId?: unknown;
  private refusedEffort = false;
  private endpoint?: Awaited<ReturnType<typeof openCommandPipe>>;
  private client?: ReturnType<typeof acpClientRequests>;
  private closed = false;

  async start(host: AcpHost, options: Omit<Parameters<StartAcpSession>[1], 'env' | 'cwd'>, session: {
    bind(raw: RawAcpSession): void;
    ready(id: string): void;
    record(record: AcpRecord): void;
    exited(reason: string): void;
    halted?: Error;
  }) {
    const runtime = driver(this.profile);
    this.endpoint = await openCommandPipe((socket, args) => {
      const child = host.spawnAgent(args);
      const fail = (error: unknown) => { socket.destroy(); if (!this.closed) host.failed(error); };
      this.attach(child, socket, host, fail);
      return line => this.send(child, line, host, fail);
    }, error => { if (!this.closed) host.failed(error); });
    const raw = await runtime.openSession({
      pipe: this.endpoint.pipe, nonce: this.endpoint.nonce,
      geminiHome: this.profile === 'antigravity' ? host.env.GEMINI_HOME : undefined,
    }, { cwd: host.cwd, ...options });
    session.bind(raw);
    session.ready(raw.id);
    runtime.observe(raw, record => session.record(record), () => session.exited(this.profile + ' ACP transport exited'));
    if (session.halted) throw session.halted;
  }

  startFailure(error: unknown, exitedOnItsOwn: boolean) {
    return runtimeStartFailure(error, {
      classify: this.refusedEffort
        ? () => ({ retry: 'non-retryable', failure: { class: 'invalid_request' } })
        : oarStartClassifier(driver(this.profile).errors),
      exitedOnItsOwn, runtime: this.profile === 'grok' ? 'grok' : 'agy',
    });
  }

  private send(child: Agent, line: string, host: AcpHost, fail: (error: unknown) => void) {
    const frame = record(JSON.parse(line));
    if (!frame) throw new Error('Invalid ACP transport frame');
    // The public open error drops the native option id. Correlate the refusal on the wire.
    if (this.effortOption && frame.method === 'session/set_config_option' && record(frame.params)?.configId === this.effortOption) {
      this.effortId = frame.id;
    }
    const changed = host.requests?.sent(frame);
    if (changed) line = JSON.stringify(changed);
    void child.spawned.then(() => child.write(line + '\n')).catch(fail);
  }

  private attach(child: Agent, socket: Socket, host: AcpHost, fail: (error: unknown) => void) {
    const { acpClientRequests }: typeof import('../../runtime/acp-terminal.js') = loadClientEntry('runtime/acp-terminal');
    const client = this.client = acpClientRequests(host.cwd, host.env, host.spawnTerminal, this.profile === 'grok', host.permission, reply => {
      if (!this.closed && !socket.destroyed) child.write(reply);
    });
    child.onLine(text => {
      if (this.closed || socket.destroyed) return;
      const message = record(JSON.parse(text));
      if (!message) throw new Error('Invalid ACP frame');
      const handled = client.handle(message);
      if (handled) { void handled.catch(fail); return; }
      // The ACP thought_level category is stable. Its option id depends on the CLI and model.
      const options = record(message.result)?.configOptions;
      if (Array.isArray(options)) {
        const effort = options.map(record).find(option => option?.category === 'thought_level');
        if (typeof effort?.id === 'string') this.effortOption = effort.id;
      }
      if (message.id !== undefined && message.method === undefined && message.id === this.effortId) {
        this.refusedEffort = record(message.error)?.code === -32602;
        this.effortId = undefined;
      }
      host.requests?.received(message);
      // OAR never receives the native environment. Protect its values before OAR retains frames.
      const clean = host.redact(message);
      socket.write((clean === message ? text : JSON.stringify(clean)) + '\n');
    });
    child.onExit(() => socket.end());
  }

  async dispose() {
    this.closed = true;
    try { await this.endpoint?.dispose(); }
    finally { await this.client?.dispose(); }
  }
}
