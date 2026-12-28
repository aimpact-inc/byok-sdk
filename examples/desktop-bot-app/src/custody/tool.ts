import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { SdkHelperHostConfig } from '@byok-sdk/platform';
import type { KeyStore } from '@byok-sdk/platform';
import brand from '../../brand.config.ts';
import { PROFILE_ENV } from '../host/identity.ts';
import { platformSecretStore } from '../host/keys/secret-store.ts';
import { CustodyError, type ToolCredentialStored } from './protocol.ts';
import { braveBinding } from './tool-program.ts';

export { braveBinding, type ToolBinding } from './tool-program.ts';

export const TOOL_LAUNCHER_COMMAND = 'byok-tool-custody';
const KEY_ABSENT = 3;
const SCOPE = 'tool-mcp-' + createHash('sha256').update(brand.productId).digest('hex');
/** Access tokens for MCP servers added by address, keyed by connection id. The Host reads them to send them as `Bearer`. */
export const TOOL_TOKEN_SCOPE = 'tool-token-' + createHash('sha256').update(brand.productId).digest('hex');
const unavailable = () => new CustodyError('tool_store_unavailable', 'Could not access the tool key in the OS store.');

function checkedRevision(revision: unknown): string {
  if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/u.test(revision)) {
    throw new CustodyError('custody_request_invalid', 'Expected a tool revision.');
  }
  return revision;
}

/** Only the custody child sees the submitted value. Never forward a backend error containing the input. */
export async function storeToolKey(store: KeyStore, revision: string, secret: string): Promise<ToolCredentialStored> {
  const binding = await braveBinding();
  if (!binding || binding.revision !== checkedRevision(revision)) {
    throw new CustodyError('tool_binding_changed', 'Review the installed tool again.');
  }
  try {
    const keys = store.scope(SCOPE);
    await keys.write(revision, secret);
    if (await keys.read(revision) === undefined) throw unavailable();
    return { revision, stored: true };
  } catch {
    throw unavailable();
  }
}

/** The Host checks the token against the server before it saves the tool, and removes it on a failed add. */
export async function storeToolToken(store: KeyStore, revision: string, secret: string): Promise<ToolCredentialStored> {
  const entry = checkedRevision(revision);
  try {
    const tokens = store.scope(TOOL_TOKEN_SCOPE);
    await tokens.write(entry, secret);
    if (await tokens.read(entry) === undefined) throw unavailable();
    return { revision: entry, stored: true };
  } catch {
    throw unavailable();
  }
}

/** A changed or removed program must never prevent removal of its old key. */
export async function deleteToolKey(revision: string, secretServicePrefix: string | undefined, nativeAssetRoot?: string): Promise<boolean> {
  const entry = checkedRevision(revision);
  try {
    return await platformSecretStore<string>({ secretServicePrefix, nativeAssetRoot }).scope(SCOPE).delete(entry);
  } catch {
    throw unavailable();
  }
}

/** The custody helper needs the OS session and the Host's profile, but no API keys or Node runtime options from the Host. */
export function toolCustodyEnvironment(): Record<string, string> {
  const pass = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG',
    'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'CI', 'BYOK_CI_MACOS_KEYCHAIN_PATH', PROFILE_ENV];
  return Object.fromEntries(pass.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]));
}

/** The check reads the key, so it runs outside the Host too. */
export async function toolKeyPresent(revision: string, helperHost: SdkHelperHostConfig): Promise<boolean> {
  const args = [...(helperHost.entry ? [helperHost.entry] : []), TOOL_LAUNCHER_COMMAND, 'present', checkedRevision(revision)];
  return new Promise((resolve, reject) => {
    const child = spawn(helperHost.executable ?? process.execPath, args, {
      env: toolCustodyEnvironment(), timeout: 15_000, windowsHide: true, stdio: 'ignore',
    });
    child.once('error', () => reject(unavailable()));
    child.once('exit', code => {
      if (code === 0 || code === KEY_ABSENT) resolve(code === 0);
      else reject(unavailable());
    });
  });
}

export function toolLauncherArgs(revision: string): string[] {
  return [TOOL_LAUNCHER_COMMAND, 'launch', checkedRevision(revision)];
}

/** The launcher rechecks the program after the OS prompt, then gives its one named key only to the reviewed child. */
export async function runToolLauncher(args: readonly string[], createStore: () => KeyStore): Promise<number> {
  if (args.length !== 2 || (args[0] !== 'launch' && args[0] !== 'present')) return 1;
  try {
    const revision = checkedRevision(args[1]);
    const keys = createStore().scope(SCOPE);
    if (args[0] === 'present') return await keys.read(revision) === undefined ? KEY_ABSENT : 0;
    const key = await keys.read(revision);
    if (!key || /[\0\r\n]/u.test(key)) return 1;
    // Brave loads .env from cwd. Never launch in a user's project or inherit its environment.
    const cwd = await mkdtemp(path.join(tmpdir(), 'byok-tool-'));
    try {
      const binding = await braveBinding();
      if (binding?.revision !== revision) return 1;
      const child = spawn(binding.node, [binding.command, ...binding.args], {
        cwd, env: { [binding.keyName]: key }, windowsHide: true, stdio: ['inherit', 'inherit', 'ignore'],
      });
      const stop = () => { child.kill('SIGKILL'); };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      try {
        return await new Promise<number>(resolve => {
          child.once('error', () => resolve(1));
          child.once('exit', code => resolve(code ?? 1));
        });
      } finally {
        process.off('SIGTERM', stop);
        process.off('SIGINT', stop);
      }
    } finally {
      await rm(cwd, { force: true, recursive: true });
    }
  } catch {
    return 1;
  }
}
