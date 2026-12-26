import path from 'node:path';
import { clientPackageRoot } from './pi/client-manifest.js';

/** The SDK's own processes behind the npm OAR runtimes: the relays OAR starts in place of a CLI, and the reader worker. */
const SCRIPTS = {
  'acp-relay': 'npm-acp/relay-entry',
  'opencode-relay': 'opencode/relay-entry',
  reader: 'npm-reader-worker',
} as const;
export type NpmChildRole = keyof typeof SCRIPTS;

const ROLE = 'BYOK_SDK_NPM_CHILD';

/** A Node SEA or a Bun standalone executable. Its `process.execPath` starts the product, not a script. */
function compiledHost(): boolean {
  return process.versions.bun ? Reflect.get(globalThis, 'Bun').isStandaloneExecutable : process.getBuiltinModule('node:sea').isSea();
}

/**
 * How to start `role`. A compiled Host re-enters its own executable, where `runSdkReservedHelperCommand` takes the role.
 * The role is in the environment because OAR starts a bare command and chooses its arguments. Any other Host runs
 * the script of its installed client; `shim` names the Windows launcher for a caller that cannot start a `.js` file.
 */
export function npmChild(role: NpmChildRole, shim = false): { script?: string; env: Record<string, string> } {
  if (compiledHost()) return { env: { [ROLE]: role } };
  return { script: path.join(clientPackageRoot(), 'dist/adapters', SCRIPTS[role] + (shim && process.platform === 'win32' ? '.cmd' : '.js')), env: {} };
}

/** Runs this process as the role its parent gave it and exits with that role's code. Returns when it has no role. */
export async function runNpmChild(): Promise<void> {
  const role = process.env[ROLE];
  if (role === undefined) return;
  // Nothing that this process starts may inherit the role.
  delete process.env[ROLE];
  const child = await import('#byok-npm-child');
  switch (role) {
    case 'acp-relay': await child.runAcpRelay(); break;
    case 'opencode-relay': await child.runOpenCodeRelay(); break;
    case 'reader': return await child.runNpmReader();
    default: throw new Error('invalid SDK runtime process');
  }
  // The product's entry could set its own exit code, and pipes are asynchronous on macOS.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>(resolve => { stream.write('', () => resolve()); })));
  process.exit();
}
