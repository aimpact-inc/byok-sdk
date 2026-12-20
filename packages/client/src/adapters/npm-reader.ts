import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { ReaderInstallation, ReaderCommandOptions } from '../runtime/oar-reader-contract.js';
import type { RuntimeAccountUsage, RuntimeModelCatalog } from '../runtime/runtime-reader-types.js';

export interface ReaderResults {
  'agy.models': RuntimeModelCatalog;
  'agy.usage': RuntimeAccountUsage;
  'agy.auth': 'logged_in' | 'logged_out' | 'unknown';
  'claude.models': RuntimeModelCatalog;
  'opencode.models': RuntimeModelCatalog;
  'grok.models': RuntimeModelCatalog;
  'grok.usage': RuntimeAccountUsage;
}

export interface ReaderRequest {
  query: keyof ReaderResults;
  installation: ReaderInstallation;
  env: ReaderCommandOptions['env'];
  timeoutMs: number;
}

// Public OAR reads accept a deadline but no caller signal. Closing the IPC
// channel lets OAR synchronously reclaim native children on worker exit.
export function readNpmRuntime<K extends keyof ReaderResults>(query: K, installation: ReaderInstallation,
  { env, signal, timeoutMs }: ReaderCommandOptions, launch: typeof spawn = spawn): Promise<ReaderResults[K]> {
  signal?.throwIfAborted();
  const root = path.dirname(createRequire(import.meta.url).resolve('@byok-sdk/client/package.json'));
  // Compiled Hosts would re-enter their own application on process.execPath.
  const standalone = process.versions.bun ? Reflect.get(globalThis, 'Bun').isStandaloneExecutable
    : process.getBuiltinModule('node:sea').isSea();
  const execPath = standalone ? path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath;
  return new Promise((resolve, reject) => {
    const child = launch(execPath, [path.join(root, 'dist/adapters/npm-reader-worker.js')], {
      env: {}, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let result: ReaderResults[K] | undefined;
    const stop = () => { if (child.connected) child.disconnect(); };
    signal?.addEventListener('abort', stop, { once: true });
    child.once('message', (message: ReaderResults[K]) => { result = message; });
    child.once('error', error => {
      if (child.pid) stop();
      else {
        signal?.removeEventListener('abort', stop);
        reject(error);
      }
    });
    // Waiting for close after disconnect can leave a completed read pending.
    child.once('exit', code => {
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(signal.reason);
      else if (code !== 0 || !result) reject(new Error('runtime reader failed'));
      else resolve(result);
    });
    child.send({ query, installation, env, timeoutMs } satisfies ReaderRequest, error => {
      if (error) stop();
    });
  });
}
