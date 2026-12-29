/**
 * A device from the command line: `node --import tsx src/device-runner.ts`.
 *
 * It prints one JSON object for each line, see {@link DeviceEvent}, and takes commands the same way, see
 * {@link RunnerCommand}.
 */
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { ReadStream } from 'node:tty';
import { parseArgs } from 'node:util';
import { type DeviceEvent, type RuntimeMode, createDeviceSession, deviceConfig } from './device-session.js';

/** `finish` ends a task of the stub with this result. The end of the input stops the device too. */
export type RunnerCommand =
  | { readonly type: 'finish'; readonly taskId: string; readonly document: unknown }
  | { readonly type: 'stop' };

export function runnerOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      'server-url': { type: 'string' }, 'pairing-code': { type: 'string' }, root: { type: 'string' }, runtime: { type: 'string' },
      'macos-keychain-path': { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const { 'server-url': serverUrl, 'pairing-code': code, root, runtime, 'macos-keychain-path': keychain } = values;
  if (!serverUrl || !code || !root || (runtime !== 'stub' && runtime !== 'real')) {
    throw new Error('required: --server-url --pairing-code --root --runtime stub|real');
  }
  if (!URL.canParse(serverUrl)) throw new Error('invalid server URL');
  const url = new URL(serverUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('server URL must be HTTP(S) without credentials, query or fragment');
  }
  return { config: deviceConfig(url.href, path.resolve(root), keychain), code, runtime: runtime as RuntimeMode };
}

export function runnerCommand(line: string): RunnerCommand {
  let command: unknown;
  try {
    command = JSON.parse(line);
  } catch {
    throw new Error('invalid command JSON');
  }
  if (command !== null && typeof command === 'object') {
    const { type, taskId, ...rest } = command as Record<string, unknown>;
    const names = Object.keys(command);
    if (type === 'stop' && names.length === 1) return { type };
    if (type === 'finish' && typeof taskId === 'string' && taskId.length > 0 && 'document' in rest && names.length === 3) {
      return { type, taskId, document: rest.document };
    }
  }
  throw new Error('expected a device control command');
}

/** Raw input stops the terminal from showing what somebody types, for example a secret in the wrong place. */
export function protectTerminalInput(input: Readable, stop: () => void): () => void {
  if (!(input instanceof ReadStream) || !input.isTTY) return () => {};
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  const controls = (data: Buffer) => { if (data.includes(3) || data.includes(4)) stop(); };
  input.on('data', controls);
  return () => {
    input.off('data', controls);
    input.setRawMode(wasRaw);
  };
}

/** `createSession` lets a test keep the key of the device in memory. */
export async function runDeviceRunner(
  args: string[], input: Readable, output: Writable, signal: AbortSignal, createSession = createDeviceSession,
): Promise<void> {
  const { config, code, runtime } = runnerOptions(args);
  const send = (event: DeviceEvent) => { output.write(`${JSON.stringify({ ...event, runtime })}\n`); };
  const device = createSession(config, runtime, send);
  const lines = createInterface({ input, crlfDelay: Infinity });
  // It reads before the device has paired, so that no command of a pipe is lost.
  const iterator = lines[Symbol.asyncIterator]();
  const close = () => lines.close();
  let hasDied = false;
  const unsubscribe = device.daemon.subscribe(event => {
    if (event.kind !== 'lifecycle' || (event.lifecycle.phase !== 'halted' && event.lifecycle.phase !== 'crashed')) return;
    hasDied = true;
    close();
  });
  signal.addEventListener('abort', close, { once: true });
  try {
    if (signal.aborted) return;
    await device.pair(code);
    while (!signal.aborted) {
      const next = await iterator.next();
      if (next.done) break;
      const command = runnerCommand(next.value);
      if (command.type === 'stop') break;
      await device.finish(command.taskId, command.document);
    }
    if (hasDied) throw new Error('daemon run ended unexpectedly');
  } finally {
    unsubscribe();
    signal.removeEventListener('abort', close);
    close();
    await device.stop();
  }
}

if (import.meta.main) {
  // The SDK logs to the console, and the output has only events.
  for (const method of ['log', 'info', 'debug'] as const) console[method] = console.error.bind(console);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let restoreInput = () => {};
  try {
    restoreInput = protectTerminalInput(process.stdin, stop);
    await runDeviceRunner(process.argv.slice(2), process.stdin, process.stdout, controller.signal);
  } catch {
    // The error can hold a secret of the Host or the content of a task.
    process.stderr.write('device-runner failed; check arguments, local custody, runtime and Host state.\n');
    process.exitCode = 1;
  } finally {
    restoreInput();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
