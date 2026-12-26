import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { buildRuntimeEnvironment } from '@byok-sdk/worker';
import brand from '../../brand.config.ts';
import { programResolver } from '../host/tools/scan.ts';

/** @brave/brave-search-mcp-server 2.2.0, package.json and all published JavaScript in dist, in sorted POSIX path order. */
const BRAVE_PACKAGE_SHA256 = '983e2b4ac694bbc3b68250ac8d7dc13a29830028b010b75099af5bf24c34ca58';

export interface ToolBinding {
  readonly toolsetId: string;
  readonly serverName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly keyName: string;
  readonly revision: string;
  readonly node: string;
}

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function packageDigest(root: string): Promise<string> {
  const files = ['package.json'];
  const pending = ['dist'];
  while (pending.length > 0) {
    const dir = pending.pop()!;
    if (files.length + pending.length > 100) throw new Error('Unexpected program layout');
    const folder = path.join(root, dir);
    if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid program folder');
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = dir + '/' + entry.name;
      if (entry.isDirectory()) pending.push(file);
      else if (entry.isSymbolicLink()) throw new Error('Unexpected link in program');
      else if (entry.name.endsWith('.js')) files.push(file);
    }
  }
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    const absolute = path.join(root, file);
    if (!(await lstat(absolute)).isFile()) throw new Error('Invalid program file');
    hash.update(file + '\0' + await digest(absolute) + '\n');
  }
  return hash.digest('hex');
}

/** Resolve independently in Settings, custody and the launcher. Never run a shim or program supplied by a scan. */
export async function braveBinding(): Promise<ToolBinding | undefined> {
  try {
    const { env } = await buildRuntimeEnvironment({ base: 'login-shell' });
    const resolve = programResolver(env);
    const bin = process.platform === 'win32'
      ? (env.PATH ?? env.Path ?? '').split(';').filter(dir => path.isAbsolute(dir))
          .map(dir => path.join(dir, 'node_modules', '@brave', 'brave-search-mcp-server', 'dist', 'index.js')).find(file => resolve(file))
      : resolve('brave-search-mcp-server');
    if (!bin) return undefined;
    const command = await realpath(bin);
    const root = path.dirname(path.dirname(command));
    if (command !== path.join(root, 'dist', 'index.js') || await packageDigest(root) !== BRAVE_PACKAGE_SHA256) return undefined;
    const sea = process.versions.bun === undefined && process.getBuiltinModule('node:sea').isSea();
    const runtime = sea ? resolve('node') : process.execPath;
    if (!runtime) return undefined;
    const node = await realpath(runtime);
    const binding = { toolsetId: 'brave-search-mcp', serverName: 'brave-search-mcp', command, args: [], keyName: 'BRAVE_API_KEY', node };
    const revision = createHash('sha256').update(JSON.stringify([
      brand.productId, binding, BRAVE_PACKAGE_SHA256, sea ? await digest(node) : process.version,
    ])).digest('hex');
    return { ...binding, revision };
  } catch {
    return undefined;
  }
}
