import { existsSync } from 'node:fs';
import path from 'node:path';

function findOnPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const pathKey = platform === 'win32'
    ? Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    : 'PATH';
  const entries = (env[pathKey] ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  for (const dir of entries) {
    const candidate = (platform === 'win32' ? path.win32 : path.posix).join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** Resolves Node's `npm` CLI without using `.cmd` shims on Windows or Bun (ADR-058 D5, D7). */
export function npmNodeInvocation(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly args: readonly string[] } {
  if (platform !== 'win32') return { command: 'npm', args: [] };
  const shim = findOnPath('npm.cmd', env, platform);
  if (shim === undefined) throw new Error('npm.cmd was not found on PATH');
  const dir = path.win32.dirname(shim);
  const localNode = path.win32.join(dir, 'node.exe');
  const node = existsSync(localNode) ? localNode : findOnPath('node.exe', env, platform);
  if (node === undefined) throw new Error('node.exe was not found for npm');
  const entry = path.win32.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!existsSync(entry)) throw new Error('npm-cli.js was not found beside npm.cmd');
  return { command: node, args: [entry] };
}
