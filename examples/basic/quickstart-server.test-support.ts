// Runs the unmodified `server.ts` as its own process, as the README does.
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const exampleDir = path.dirname(fileURLToPath(import.meta.url));
const STOP_DEADLINE_MS = 5_000;

/** Start the unmodified `server.ts` with the example's tsx and resolve its listening URL. */
export function startExampleServer(storage: { BYOK_STORE?: string; BYOK_SQLITE_PATH?: string } = {}): Promise<{ child: ChildProcess; url: string }> {
  // PORT 0 is ephemeral, so parallel CI runs never collide on 8787.
  // tsx is loaded with --import rather than through its CLI wrapper: the wrapper
  // re-sends a signal when the child does not confirm it within 30 ms, which
  // kills a server that is shutting down gracefully (exit 143) on a loaded runner.
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: exampleDir,
    env: { ...process.env, PORT: '0', BYOK_STORE: undefined, BYOK_EXAMPLE_PRODUCT_ID: undefined, ...storage },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let output = '';
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /listening on http:\/\/localhost:(\d+)/.exec(output);
      if (match) resolve({ child, url: `http://127.0.0.1:${match[1]}` });
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.once('exit', (code) => reject(new Error(`example server exited early (${code}):\n${output}`)));
  });
}

/** SIGTERM the server and resolve with how it ended; kill it if it ignores the signal. */
export function stopExampleServer(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null; forced: boolean }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode, forced: false });
  }
  return new Promise((resolve) => {
    let forced = false;
    const force = setTimeout(() => {
      forced = true;
      child.kill('SIGKILL');
    }, STOP_DEADLINE_MS);
    child.once('exit', (code, signal) => {
      clearTimeout(force);
      resolve({ code, signal, forced });
    });
    child.kill('SIGTERM');
  });
}
