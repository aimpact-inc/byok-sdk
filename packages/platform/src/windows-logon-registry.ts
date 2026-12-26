import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** The keys logon reads, machine first. */
export const WINDOWS_MACHINE_ENVIRONMENT_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment';
export const WINDOWS_USER_ENVIRONMENT_KEY = 'HKCU\\Environment';

/** A REG_SZ (`expand: false`) or REG_EXPAND_SZ (`expand: true`) registry value. */
export interface WindowsRegistryString {
  readonly expand: boolean;
  readonly value: string;
}

/**
 * Reads the REG_SZ and REG_EXPAND_SZ values of one registry key, keyed by the
 * upper-case value name. Rejects when the key cannot be read or parsed.
 *
 * @internal
 */
export type WindowsRegistryReader = (key: string) => Promise<ReadonlyMap<string, WindowsRegistryString>>;

/**
 * The machine and user Environment keys of this process's logon, read once
 * per process like the login-shell snapshot, or the failed read.
 */
export type WindowsLogonRegistry =
  | { readonly source: 'registry'; readonly machine: ReadonlyMap<string, WindowsRegistryString>; readonly user: ReadonlyMap<string, WindowsRegistryString> }
  | { readonly source: 'unavailable' };

/**
 * Reads both logon keys with `reader`, machine then user, one export at a
 * time: concurrent `reg export` runs interfere (#1395 E1g: an exit code 1, or
 * a file holding another key). Any failure is `unavailable`, which the build
 * fails closed on.
 *
 * @internal
 */
export async function readWindowsLogonRegistry(reader: WindowsRegistryReader): Promise<WindowsLogonRegistry> {
  try {
    const machine = await reader(WINDOWS_MACHINE_ENVIRONMENT_KEY);
    const user = await reader(WINDOWS_USER_ENVIRONMENT_KEY);
    return { source: 'registry', machine, user };
  } catch {
    return { source: 'unavailable' };
  }
}

const REG_EXPORT_TIMEOUT_MS = 10_000;

/**
 * The real {@link WindowsRegistryReader}: `%SystemRoot%\\System32\\reg.exe`
 * exports `key` to a UTF-16LE file in a private temp directory, removed once
 * read. `reg query` is not used: its stdout follows the console code page,
 * which loses non-ASCII directories (#1317 E1). The file may hold secrets a
 * user keeps in environment variables, so no error carries its content.
 *
 * @internal
 */
export async function readWindowsRegistryKey(key: string): Promise<ReadonlyMap<string, WindowsRegistryString>> {
  const systemRoot = process.env.SystemRoot;
  if (systemRoot === undefined || !path.win32.isAbsolute(systemRoot) || /[\u0000\r\n]/u.test(systemRoot)) throw new Error('SystemRoot is not an absolute path');
  const reg = path.win32.join(systemRoot, 'System32', 'reg.exe');
  // Loaded on the first read, so only a win32 build pulls it into this module's graph.
  const { createPrivateSystemTempDir } = await import('./util/secure-dir.js');
  const directory = await createPrivateSystemTempDir('byok-reg-');
  try {
    const file = path.join(directory, 'key.reg');
    // Concurrent `reg export` runs that share TEMP/TMP mix up their output
    // (an exit code 1, or a file holding another key); each run gets this
    // read's private directory as both (#1395 E1g/E1h:
    // https://github.com/Ancienttwo/byok-sdk/pull/1395#issuecomment-6604292991,
    // https://github.com/Ancienttwo/byok-sdk/pull/1395#issuecomment-6604394309).
    const env = { ...process.env, TEMP: directory, TMP: directory };
    await new Promise<void>((resolve, reject) => {
      execFile(reg, ['export', key, file, '/y'], { env, timeout: REG_EXPORT_TIMEOUT_MS, windowsHide: true }, (error) => error ? reject(error) : resolve());
    });
    return parseWindowsRegistryExport(await fs.readFile(file), key);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const REGISTRY_ROOTS: Readonly<Record<string, string>> = { HKLM: 'HKEY_LOCAL_MACHINE', HKCU: 'HKEY_CURRENT_USER' };

/**
 * The REG_SZ and REG_EXPAND_SZ values of `key` in a `reg export` file: a
 * UTF-16LE BOM, the version 5 header, then `[<key>]` and one value per line —
 * `"name"="text"` with `\\` and `\"` escaped, or `"name"=hex(2):..` with the
 * UTF-16LE bytes of an expandable string, continued over lines ending in `\\`.
 * Other value types are skipped; a subkey section ends the key. Anything else
 * is a parse failure.
 *
 * @internal
 */
export function parseWindowsRegistryExport(bytes: Uint8Array, key: string): Map<string, WindowsRegistryString> {
  if (bytes[0] !== 0xff || bytes[1] !== 0xfe) throw new Error('reg export output has no UTF-16LE byte order mark');
  const lines = Buffer.from(bytes.subarray(2)).toString('utf16le').split('\r\n');
  const [root, ...rest] = key.split('\\');
  const hive = REGISTRY_ROOTS[root!];
  if (hive === undefined) throw new Error('registry key is not under HKLM or HKCU');
  if (lines[0] !== 'Windows Registry Editor Version 5.00') throw new Error('reg export output has no version 5 header');
  if (lines[1] !== '' || lines[2]?.toUpperCase() !== `[${[hive, ...rest].join('\\')}]`.toUpperCase()) throw new Error('reg export output does not start with the key');
  const values = new Map<string, WindowsRegistryString>();
  for (let index = 3; index < lines.length; index += 1) {
    let line = lines[index]!;
    if (line === '') continue;
    if (line.startsWith('[')) break;
    while (line.endsWith('\\') && /^(?:@|"(?:[^"\\]|\\.)*")=hex/u.test(line) && index + 1 < lines.length) line = line.slice(0, -1) + lines[(index += 1)]!.trimStart();
    const entry = /^(?:@|"((?:[^"\\]|\\.)*)")=(.*)$/u.exec(line);
    if (entry === null) throw new Error('reg export output has an unparsable value line');
    const value = registryString(entry[2]!);
    if (entry[1] !== undefined && value !== undefined) values.set(unescapeRegistry(entry[1]).toUpperCase(), value);
  }
  return values;
}

function unescapeRegistry(text: string): string {
  return text.replace(/\\(.)/gu, '$1');
}

/** One exported value: a string, an expandable string, `undefined` for another type, or a parse failure. */
function registryString(data: string): WindowsRegistryString | undefined {
  const text = /^"((?:[^"\\]|\\.)*)"$/u.exec(data);
  if (text !== null) return { expand: false, value: unescapeRegistry(text[1]!) };
  const hex = /^hex\(([0-9a-f]+)\):((?:[0-9a-f]{2}(?:,[0-9a-f]{2})*)?)$/u.exec(data);
  if (hex === null) {
    if (/^(?:dword:[0-9a-f]{8}|hex:(?:[0-9a-f]{2}(?:,[0-9a-f]{2})*)?)$/u.test(data)) return undefined;
    throw new Error('reg export output has an unparsable value');
  }
  if (hex[1] !== '2') return undefined;
  const octets = hex[2] === '' ? [] : hex[2]!.split(',').map((octet) => Number.parseInt(octet, 16));
  if (octets.length % 2 !== 0) throw new Error('reg export output has an odd-length expandable string');
  return { expand: true, value: Buffer.from(octets).toString('utf16le').replace(/\0+$/u, '') };
}
