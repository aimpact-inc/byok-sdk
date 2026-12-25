import { adoptOwnedProcessTree, requestOwnedProcessTreeTermination } from './process-tree.js';
import { assertNoNulSpawnInput, spawnStartError } from '@byok-sdk/core/system-tool';
import { startOwnedChild, type OwnedSpawnDependencies } from './owned-line-process.js';

const DEFAULT_LABEL = 'acp terminal';

export interface OwnedTerminalSpawnDependencies extends OwnedSpawnDependencies {
  readonly label?: string;
  /** Optional worker-supplied environment filter applied before spawn (e.g., stripping provider credentials). */
  readonly sanitizeEnv?: (env: Readonly<Record<string, string>>) => Record<string, string>;
}

function defaultSanitizeEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const name of Object.keys(env)) {
    if (name.length !== 0 && !/[=\0]/u.test(name)) sanitized[name] = env[name]!;
  }
  return sanitized;
}

/** Spawn a terminal command inside the SDK's owned-process-tree boundary. */
export function createOwnedTerminalProcessSpawn(deps: OwnedTerminalSpawnDependencies = {}) {
  const label = deps.label ?? DEFAULT_LABEL;
  const sanitizeEnv = deps.sanitizeEnv ?? defaultSanitizeEnv;
  return (command: string, args: readonly string[], options: { readonly cwd: string; readonly env: Readonly<Record<string, string>>; readonly shell: boolean }) => {
    if (options.env === undefined) throw new Error('owned terminal process requires an explicit environment');
    const validationEnv: Record<string, string | undefined> = Object.create(null);
    for (const name in options.env) {
      if (name && !name.includes('=')) validationEnv[name] = options.env[name];
    }
    assertNoNulSpawnInput(command, args, validationEnv, options.cwd);
    const { child, tree, markClosed, cleanup } = startOwnedChild(deps, command, args, {
      cwd: options.cwd, env: sanitizeEnv(options.env), shell: options.shell, stdio: ['ignore', 'pipe', 'pipe'],
    }, label);
    child.once('close', markClosed);
    const spawned = new Promise<void>((resolve, reject) => {
      child.once('error', (error: NodeJS.ErrnoException) => reject(spawnStartError(error)));
      child.once('spawn', () => {
        adoptOwnedProcessTree({ child, label, platform: deps.platform, jobObject: deps.jobObject, nativeAssetRoot: deps.nativeAssetRoot, boundOutputPipes: true })
          .then(resolve, (error: unknown) => { void cleanup().catch(() => {}); reject(error); });
      });
    });
    void spawned.catch(() => {});
    return { child, spawned, terminate(): void { void requestOwnedProcessTreeTermination(tree).catch(() => {}); }, dispose: cleanup };
  };
}
