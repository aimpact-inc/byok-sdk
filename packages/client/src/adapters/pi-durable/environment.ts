import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { durableShell } from './shell.js';
import { buildAllowlistedEnv } from '../../runtime/environment.js';
import { folderEntries, folderListing } from '../../platform/folder-listing.js';

/** Per-call enforcement: even a tool-provided inheritEnv:true cannot expose provider env. */
export function durableToolEnvironment(cwd: string, ambient: NodeJS.ProcessEnv, shellOwnership?: { own(pid:number):Promise<void>; released(pid:number):void }): NodeExecutionEnv {
  const shellEnv = buildAllowlistedEnv({ ambient });
  const env = new NodeExecutionEnv({ cwd, shellEnv });
  const execute = env.exec.bind(env);
  env.exec = (command, options, context) => execute(command, { ...options, env: shellEnv, inheritEnv: false }, context);
  // Only `read` opens a reader. A folder gets its listing from a temporary file
  // removed when the reader closes (and on env cleanup), so Windows does not fail
  // with EBUSY while the handle is still open and pages/limits match a file.
  const scratches = new Set<string>();
  const dropScratch = async (dir: string) => {
    scratches.delete(dir);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  const open = env.openBinaryReader.bind(env);
  env.openBinaryReader = async (file, options, context) => {
    const opened = await open(file, options, context);
    if (opened.ok) return opened;
    const targetPath = opened.error.path ?? path.resolve(cwd, file);
    if (opened.error.code !== 'is_directory') {
      if (process.platform !== 'win32' || opened.error.code !== 'permission_denied') return opened;
      const stats = await fs.stat(targetPath).catch(() => undefined);
      if (!stats?.isDirectory()) return opened;
    }
    const entries = await folderEntries(targetPath, context.abortSignal);
    const scratch = await fs.mkdtemp(path.join(tmpdir(), 'byok-pi-durable-'));
    let listingReader: Awaited<ReturnType<typeof open>>;
    try {
      const listing = path.join(scratch, 'listing');
      await fs.writeFile(listing, folderListing(entries), { mode: 0o600 });
      listingReader = await open(listing, options, context);
    } catch (error) {
      await dropScratch(scratch);
      throw error;
    }
    if (!listingReader.ok) {
      await dropScratch(scratch);
      return listingReader;
    }
    scratches.add(scratch);
    const reader = listingReader.value;
    const closeReader = reader.close.bind(reader);
    reader.close = async (closeContext) => {
      try { await closeReader(closeContext); }
      finally { await dropScratch(scratch); }
    };
    return listingReader;
  };
  const baseCleanup = env.cleanup.bind(env);
  env.cleanup = async context => {
    try { await baseCleanup(context); }
    finally { await Promise.all([...scratches].map(dropScratch)); }
  };
  if (shellOwnership) {
    const shell = durableShell(env, shellEnv, shellOwnership.own, shellOwnership.released);
    const cleanup = env.cleanup.bind(env);
    env.exec = shell.exec;
    env.cleanup = async context => { await shell.cleanup(); await cleanup(context); };
  }
  return env;
}
