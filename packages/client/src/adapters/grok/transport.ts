import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { createRequire } from 'node:module';
import type { RuntimeFailureClass } from '@byok-sdk/protocol';
import type { grokClientRequests } from '../../runtime/acp-terminal.js';
import type { AcpRecord, RawAcpSession, StartAcpSession } from '../../runtime/acp-session-runtime.js';
import type { spawnOwnedLineProcess } from '../../runtime/owned-line-process.js';
import type { ByokOarHost } from '../../runtime/oar-host.js';
import { createJsonlLineDecoder } from '../../util/jsonl-lines.js';
import type { OarStartErrorClasses } from '../runtime-start-failure.js';
import { objectRecord as record } from '../shared-rules.js';
import type { GrokTurnOutcome } from './projection.js';

interface Driver {
  errors: OarStartErrorClasses;
  sessionCapabilities(command: string): { images: boolean };
  openSession(endpoint: { pipe: string; nonce: string }, options: Omit<Parameters<StartAcpSession>[1], 'env'>): Promise<RawAcpSession>;
  observe(raw: RawAcpSession, receive: (record: AcpRecord) => void, exit: () => void): void;
}

// Keep the installed ESM entries lazy, including for relocated or compiled Hosts.
function loadClientEntry(entry: string) {
  const manifest = createRequire(import.meta.url).resolve('@byok-sdk/client/package.json');
  return createRequire(manifest)('./dist/' + entry + '.js');
}

export function grokDriver(): Driver {
  return loadClientEntry('adapters/grok/npm-driver');
}

type Agent = ReturnType<typeof spawnOwnedLineProcess>;
interface GrokHost {
  cwd: string;
  env: NodeJS.ProcessEnv;
  persona?: string;
  spawnTerminal: ByokOarHost['spawnTerminal'];
  spawnAgent(args: string[]): Agent;
  failed(error: unknown): void;
  redact<T>(value: T): T;
}

const retryTypes = new Map<string, RuntimeFailureClass>([
  ['auth', 'auth'], ['context_length', 'input_too_large'], ['rate_limited', 'rate_limited'], ['api', 'provider'],
]);

// ACP can publish the rejected prompt before a retry_state read in the same chunk.
// Retain only the structured evidence for the matching root request.
class GrokRequests {
  private effort?: unknown;
  private prompt?: { id: unknown; sessionId: unknown; retry?: RuntimeFailureClass };
  private failure?: RuntimeFailureClass | 'text';
  refusedEffort = false;

  sent(frame: Record<string, unknown>) {
    const params = record(frame.params);
    if (frame.method === 'session/set_config_option' && params?.configId === 'reasoning_effort') this.effort = frame.id;
    if (frame.method === 'session/prompt') {
      this.prompt = { id: frame.id, sessionId: params?.sessionId };
      this.failure = undefined;
    }
  }

  received(frame: Record<string, unknown>) {
    const prompt = this.prompt;
    if (frame.method === '_x.ai/session_notification' && prompt) {
      const params = record(frame.params);
      const update = record(params?.update);
      if (params?.sessionId === prompt.sessionId && record(params?._meta)?.isReplay !== true
        && update?.sessionUpdate === 'retry_state' && (update.type === 'failed' || update.type === 'exhausted')) {
        prompt.retry = typeof update.error_type === 'string' ? retryTypes.get(update.error_type) : undefined;
      }
    }
    if (frame.method !== undefined || frame.id === undefined) return;
    const error = record(frame.error);
    if (frame.id === this.effort) {
      this.refusedEffort = error?.code === -32602;
      this.effort = undefined;
    }
    if (!prompt || frame.id !== prompt.id) return;
    this.prompt = undefined;
    if (!error || error.code === -32000 || error.code === -32003) return;
    if (prompt.retry && prompt.retry !== 'provider') this.failure = prompt.retry;
    else if (!Number.isInteger(record(error.data)?.http_status)) this.failure = prompt.retry ?? 'text';
  }

  classify(turn: GrokTurnOutcome): GrokTurnOutcome {
    const failure = this.failure;
    this.failure = undefined;
    if (turn.kind !== 'failed' || !failure) return turn;
    return failure === 'text' ? { ...turn, fromText: true } : { ...turn, failure };
  }
}

/** A private, single-use stdio connection keeps the real CLI under the SDK's process owner. */
export class GrokTransport {
  readonly requests = new GrokRequests();
  private readonly server = createServer();
  private readonly nonce = randomUUID();
  private directory?: string;
  private socket?: Socket;
  private client?: ReturnType<typeof grokClientRequests>;
  private closed = false;

  async listen(host: GrokHost) {
    // macOS limits Unix socket paths to 103 bytes. mkdtemp creates a private directory.
    if (process.platform !== 'win32') this.directory = await mkdtemp('/tmp/byok-grok-');
    const pipe = this.directory ? this.directory + '/acp' : '\\\\.\\pipe\\byok-grok-' + randomUUID();
    this.server.maxConnections = 1;
    this.server.once('connection', socket => {
      this.socket = socket;
      this.server.close();
      this.connect(socket, host);
    });
    this.server.listen(pipe);
    await once(this.server, 'listening');
    return { pipe, nonce: this.nonce };
  }

  private connect(socket: Socket, host: GrokHost) {
    const fail = (error: unknown) => {
      socket.destroy();
      if (!this.closed) host.failed(error);
    };
    socket.on('error', fail);
    let agent: Agent | undefined;
    const decoder = createJsonlLineDecoder({
      onLine: line => {
        const frame = record(JSON.parse(line));
        if (!frame) throw new Error('Invalid Grok transport frame');
        if (!agent) {
          if (frame.nonce !== this.nonce || !Array.isArray(frame.args) || !frame.args.every(arg => typeof arg === 'string')) {
            throw new Error('Invalid Grok transport handshake');
          }
          agent = host.spawnAgent(frame.args);
          this.attach(agent, socket, host, fail);
          return;
        }
        this.requests.sent(frame);
        // Grok reads the Agent's rules on session/new. Do not put them on initialize or resume.
        const params = record(frame.params);
        if (host.persona !== undefined && frame.method === 'session/new' && params) {
          params._meta = { ...record(params._meta), rules: host.persona };
          line = JSON.stringify(frame);
        }
        const child = agent;
        void child.spawned.then(() => child.write(line + '\n')).catch(fail);
      },
    });
    socket.on('data', chunk => {
      try { decoder.push(chunk); } catch (error) { fail(error); }
    });
  }

  private attach(child: Agent, socket: Socket, host: GrokHost, fail: (error: unknown) => void) {
    const { grokClientRequests }: typeof import('../../runtime/acp-terminal.js') = loadClientEntry('runtime/acp-terminal');
    const client = this.client = grokClientRequests(host.cwd, host.env, host.spawnTerminal, reply => {
      if (!this.closed && !socket.destroyed) child.write(reply);
    });
    child.onLine(text => {
      if (this.closed || socket.destroyed) return;
      const message = record(JSON.parse(text));
      if (!message) throw new Error('Invalid Grok ACP frame');
      const handled = client.handle(message);
      if (handled) { void handled.catch(fail); return; }
      this.requests.received(message);
      // OAR never receives the native environment. Protect its values before OAR retains frames.
      const clean = host.redact(message);
      socket.write((clean === message ? text : JSON.stringify(clean)) + '\n');
    });
    child.onExit(() => socket.end());
  }

  async dispose() {
    this.closed = true;
    this.socket?.destroy();
    if (this.server.listening) this.server.close();
    if (this.directory) {
      await rmdir(this.directory);
      this.directory = undefined;
    }
    await this.client?.dispose();
  }
}
