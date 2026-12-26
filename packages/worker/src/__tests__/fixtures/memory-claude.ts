import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { claudeRuntime } from '@botiverse/oar/runtimes/claude';
import type { ClaudeRelayChannel, NpmClaudeSession, NpmClaudeSessionOptions } from '../../adapters/claude/npm-driver.js';

const CONTROLLED_RELAY_SCRIPT = fileURLToPath(new URL('./controlled-claude-relay.mjs', import.meta.url));
const isolatedClaude = claudeRuntime.withPlacement('isolated');

/** An in-memory Claude stdio: written frames are captured, stdout lines and the exit are driven by the test. A write of the `refuse` request subtype throws, or its acknowledgement rejects later or never settles. */
export function memoryClaude(refuse?: string, how: 'throw' | 'reject' | 'hang' = 'throw') {
  const lines: Array<(line: string) => void> = [];
  const exits: Array<(code: number | null) => void> = [];
  const written: Array<{ type?: string; request_id: string; request: { subtype: string }; response?: Record<string, unknown> }> = [];
  let resolveExit!: (code: number | null) => void;
  let kills = 0;
  let disposals = 0;
  let pendingDisposal: Promise<void> | undefined;
  let disposeGate: Promise<void> | undefined;
  let releaseDisposeGate: (() => void) | undefined;
  const refused = (text: string) => refuse !== undefined && JSON.parse(text).request?.subtype === refuse;
  const take = (text: string) => {
    if (refused(text)) throw new Error(`stdin refused ${refuse}`);
    written.push(JSON.parse(text));
  };
  const child = {
    spawned: Promise.resolve(), exited: new Promise<number | null>(resolve => { resolveExit = resolve; }),
    onLine: (handler: (line: string) => void) => { lines.push(handler); },
    onExit: (handler: (code: number | null) => void) => { exits.push(handler); },
    write: take,
    writeAcknowledged: (text: string): Promise<void> => {
      if (refused(text) && how === 'reject') return Promise.reject(new Error(`stdin refused ${refuse}`));
      if (refused(text) && how === 'hang') return new Promise(() => {});
      take(text); return Promise.resolve();
    },
    kill: () => { kills += 1; },
    dispose: (): Promise<void> => {
      if (pendingDisposal === undefined) {
        disposals += 1;
        pendingDisposal = disposeGate === undefined ? Promise.resolve() : disposeGate;
      }
      return pendingDisposal;
    },
    observeDescendants: () => {}, exitedOnItsOwn: true, exitError: () => new Error('exited'),
  };
  return {
    child, written,
    kills: () => kills,
    disposals: () => disposals,
    holdDispose: () => {
      disposeGate = new Promise<void>(resolve => { releaseDisposeGate = resolve; });
      return () => { releaseDisposeGate?.(); };
    },
    send: (frame: object) => { for (const handler of lines) handler(JSON.stringify(frame)); },
    sendBurst: (frames: readonly object[]) => {
      for (const frame of frames) {
        const text = JSON.stringify(frame);
        for (const handler of lines) handler(text);
      }
    },
    exit: (code: number | null) => { for (const handler of exits) handler(code); resolveExit(code); },
  };
}

export interface ControlledRelayEvent {
  readonly event: string;
  readonly id?: number;
  readonly line?: string;
  readonly args?: readonly string[];
}

export interface ControlledRelayOptions {
  readonly autoConnect?: boolean;
  readonly holdToByok?: boolean;
  readonly holdToOar?: boolean;
  readonly ignoreSigterm?: boolean;
}

/** Deterministic, sleep-free control plane over a real published OAR `claudeRuntime` isolated relay process. */
export async function createControlledClaudeRelay(options: ControlledRelayOptions = {}) {
  const dir = process.platform === 'win32'
    ? await fs.mkdtemp(path.join(process.env.TEMP ?? '.', 'byok-ctrl-'))
    : await fs.mkdtemp('/tmp/byok-ctrl-');
  const ctrlPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\byok-ctrl-${randomUUID()}`
    : path.join(dir, 'ctrl.sock');
  let command = CONTROLLED_RELAY_SCRIPT;
  if (process.platform === 'win32') {
    command = path.join(dir, 'relay.cmd');
    await fs.writeFile(command, `@"${process.execPath}" "${CONTROLLED_RELAY_SCRIPT}" %*\r\n`);
  }

  let ctrlSocket: net.Socket | undefined;
  const events: ControlledRelayEvent[] = [];
  const waiters: Array<(event: ControlledRelayEvent) => boolean> = [];
  let nextCmdId = 1;
  let lastSession: NpmClaudeSession | undefined;

  const pushEvent = (event: ControlledRelayEvent) => {
    events.push(event);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i]!(event)) waiters.splice(i, 1);
    }
  };

  const server = net.createServer(socket => {
    ctrlSocket = socket;
    let buf = '';
    const decoder = new StringDecoder('utf8');
    socket.on('data', chunk => {
      buf += decoder.write(chunk);
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const raw of lines) {
        if (!raw) continue;
        pushEvent(JSON.parse(raw) as ControlledRelayEvent);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(ctrlPath, () => resolve());
  });

  const waitForEvent = (predicate: (event: ControlledRelayEvent) => boolean, label = 'relay event'): Promise<ControlledRelayEvent> => {
    const existing = events.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const check = (event: ControlledRelayEvent): boolean => {
        if (!predicate(event)) return false;
        resolve(event);
        return true;
      };
      waiters.push(check);
      void Promise.resolve().then(() => {
        if (server.listening === false && ctrlSocket?.destroyed) {
          reject(new Error(`controlled relay closed while waiting for ${label}`));
        }
      });
    });
  };

  const waitForNewEvent = (predicate: (event: ControlledRelayEvent) => boolean): Promise<ControlledRelayEvent> =>
    new Promise(resolve => {
      waiters.push(event => {
        if (!predicate(event)) return false;
        resolve(event);
        return true;
      });
    });

  const sendCommand = async (cmd: Record<string, unknown>, awaitAck = true): Promise<void> => {
    await waitForEvent(e => e.event === 'started', 'started');
    const id = nextCmdId++;
    const ack = awaitAck ? waitForNewEvent(e => e.event === 'ack' && e.id === id) : Promise.resolve(undefined);
    ctrlSocket!.write(`${JSON.stringify({ ...cmd, id })}\n`);
    await ack;
  };

  const openSession = async (channel: ClaudeRelayChannel, oarOptions: NpmClaudeSessionOptions): Promise<NpmClaudeSession> => {
    const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const env: Record<string, string | null> = {
      ...Object.fromEntries(Object.keys(process.env).map(key => [key, null] as const)),
      PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
      ...(process.platform === 'win32' && process.env.SystemRoot !== undefined ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(channel.home === undefined ? {} : { [homeKey]: channel.home }),
      ...(channel.claudeConfigDir === undefined ? {} : { CLAUDE_CONFIG_DIR: channel.claudeConfigDir }),
      BYOK_ACP_PIPE: channel.pipe,
      BYOK_ACP_NONCE: channel.nonce,
      BYOK_TEST_RELAY_CTRL: ctrlPath,
      BYOK_TEST_RELAY_AUTO_CONNECT: options.autoConnect === false ? '0' : '1',
      BYOK_TEST_RELAY_HOLD_TO_BYOK: options.holdToByok === true ? '1' : '0',
      BYOK_TEST_RELAY_HOLD_TO_OAR: options.holdToOar === true ? '1' : '0',
      BYOK_TEST_RELAY_IGNORE_SIGTERM: options.ignoreSigterm === true ? '1' : '0',
    };
    const session = await isolatedClaude.session(
      { kind: 'available', via: 'executable', command, ...(channel.version === undefined ? {} : { version: channel.version }) },
      { ...oarOptions, env },
    );
    lastSession = session;
    return session;
  };

  return {
    openSession,
    get session() { return lastSession; },
    events,
    waitForEvent,
    waitForNewEvent,
    connect: () => sendCommand({ cmd: 'connect' }),
    setHoldToByok: (value: boolean) => sendCommand({ cmd: 'holdToByok', value }),
    flushToByok: (count?: number) => sendCommand({ cmd: 'flushToByok', ...(count === undefined ? {} : { count }) }),
    setHoldToOar: (value: boolean) => sendCommand({ cmd: 'holdToOar', value }),
    flushToOar: (count?: number) => sendCommand({ cmd: 'flushToOar', ...(count === undefined ? {} : { count }) }),
    setIgnoreSigterm: (value: boolean) => sendCommand({ cmd: 'ignoreSigterm', value }),
    exit: (code = 0) => sendCommand({ cmd: 'exit', code }, false),
    async cleanup() {
      ctrlSocket?.destroy();
      await new Promise<void>(resolve => {
        if (!server.listening) { resolve(); return; }
        server.close(() => resolve());
      });
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
