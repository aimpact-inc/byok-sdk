import { CUSTODY_COMMAND } from '../../custody/protocol.ts';
import { runToolLauncher, TOOL_LAUNCHER_COMMAND } from '../../custody/tool.ts';
import { runCustodyCommand } from '../../custody/child.ts';
import { keysDbPath, PI_LAUNCHER_COMMAND, runPiLauncher } from './launcher.ts';
import { platformSecretStore } from './secret-store.ts';

/** Whether `command` names one of the Host executable's keys roles. */
export function isKeysCommand(command: string | undefined): boolean {
  return command === CUSTODY_COMMAND || command === TOOL_LAUNCHER_COMMAND || command === PI_LAUNCHER_COMMAND;
}

/**
 * The Host executable's keys roles, chosen by argv after the SDK-reserved
 * helpers and before the Host itself: custody, the tool launcher and the Pi provider launcher.
 * Resolves to the exit code, or `undefined` when argv names none, so
 * the caller starts the Host only then. A failure rejects, so the caller's
 * one exit(1) path reports it.
 */
export async function runKeysCommand(
  args: readonly string[],
  hostStorageRoot: string,
  options: { readonly secretServicePrefix: string | undefined; readonly nativeAssetRoot?: string | undefined },
): Promise<number | undefined> {
  const { secretServicePrefix, nativeAssetRoot } = options;
  if (args[0] === CUSTODY_COMMAND) {
    // The request travels on stdin only; any argument after the command is refused.
    if (args.length !== 1) throw new Error(`${CUSTODY_COMMAND} takes no arguments`);
    return runCustodyCommand(
      keysDbPath(hostStorageRoot),
      () => platformSecretStore({ secretServicePrefix, nativeAssetRoot }),
    );
  }
  if (args[0] === TOOL_LAUNCHER_COMMAND) {
    return runToolLauncher(args.slice(1), () => platformSecretStore<string>({ secretServicePrefix, nativeAssetRoot }));
  }
  if (args[0] !== PI_LAUNCHER_COMMAND) return undefined;
  return runPiLauncher(args.slice(1), nativeAssetRoot === undefined ? undefined : { nativeAssetRoot });
}
