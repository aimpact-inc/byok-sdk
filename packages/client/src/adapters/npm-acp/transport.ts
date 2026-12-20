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

/** A private, single-use stdio connection keeps the real CLI under the SDK's process owner. */
export class NpmAcpTransport {
  constructor(private readonly profile: Profile) {}
  private effortOption?: string;
  private effortId?: unknown;
  private refusedEffort = false;
  private readonly nonce = randomUUID();
  private endpoint?: Awaited<ReturnType<typeof openPrivatePipe>>;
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
    this.endpoint = await openPrivatePipe(socket => this.connect(socket, host));
    const raw = await runtime.openSession({
      pipe: this.endpoint.pipe, nonce: this.nonce,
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

  private connect(socket: Socket, host: AcpHost) {
    const fail = (error: unknown) => {
      socket.destroy();
      if (!this.closed) host.failed(error);
    };
    socket.on('error', fail);
    let agent: Agent | undefined;
    const decoder = createJsonlLineDecoder({
      onLine: line => {
        const frame = record(JSON.parse(line));
        if (!frame) throw new Error('Invalid ACP transport frame');
        if (!agent) {
          if (frame.nonce !== this.nonce || !Array.isArray(frame.args) || !frame.args.every(arg => typeof arg === 'string')) {
            throw new Error('Invalid ACP transport handshake');
          }
          agent = host.spawnAgent(frame.args);
          this.attach(agent, socket, host, fail);
          return;
        }
        // The public open error drops the native option id. Correlate the refusal on the wire.
        if (this.effortOption && frame.method === 'session/set_config_option' && record(frame.params)?.configId === this.effortOption) {
          this.effortId = frame.id;
        }
        const changed = host.requests?.sent(frame);
        if (changed) line = JSON.stringify(changed);
        const child = agent;
        void child.spawned.then(() => child.write(line + '\n')).catch(fail);
      },
    });
    socket.on('data', chunk => {
      try { decoder.push(chunk); } catch (error) { fail(error); }
    });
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
