import { homedir } from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { PythonPackage } from './needs.ts';
import { programResolver } from './scan.ts';
import type { CatalogInstallKind, CatalogInstallPlan, CatalogMissing, CatalogProgram } from './types.ts';

export const catalogInstallKinds = ['files', 'libreoffice'] as const;
/** Catalog dependencies live outside the snapshotted `host/` store. */
export const catalogToolsRoot = (hostStorageRoot: string) => path.join(hostStorageRoot, 'tools');
export const dependencyDir = (root: string, kind: CatalogInstallKind) => path.join(root, kind === 'files' ? 'env' : kind);
export const installedFile = (dir: string) => path.join(dir, 'installed.json');

const pythonSpec = 'python=3.12';
const packageName = /^[a-z0-9][a-z0-9._-]*$/;
const programs = { python3: pythonSpec, node: 'nodejs', pandoc: 'pandoc', pdftoppm: 'poppler', soffice: undefined } satisfies Record<CatalogProgram, string | undefined>;
const packageSpec = z.string().refine(name => name === pythonSpec || packageName.test(name));
export const filesReceipt = z.strictObject({ prefix: z.string().regex(/^prefix-[0-9a-f-]{36}$/), specs: z.array(packageSpec).min(1) });
export const officeReceipt = z.strictObject({ bin: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._-]*(\/[a-zA-Z0-9][a-zA-Z0-9 ._-]*)*$/) });

export async function readReceipt<T>(dir: string, schema: z.ZodType<T>): Promise<T | undefined> {
  try {
    return schema.parse(JSON.parse(await readFile(installedFile(dir), 'utf8')));
  } catch {
    return undefined;
  }
}

/** Conda-forge uses lowercase names, including Pillow → pillow and python-pptx → python-pptx. */
function condaPythonName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

export function filesSpecs(missing: readonly CatalogMissing[], python: readonly PythonPackage[]): string[] | undefined {
  const specs = new Set<string>();
  for (const item of missing) {
    if (item.kind === 'program' && programs[item.name] !== undefined) specs.add(programs[item.name]!);
  }
  if (specs.has(pythonSpec) || missing.some(item => item.kind === 'python')) {
    // The managed interpreter must satisfy the whole skill, including imports that worked in the external interpreter.
    specs.add(pythonSpec);
    for (const item of python) {
      const name = condaPythonName(item.package);
      if (!packageName.test(name)) return undefined;
      specs.add(name);
    }
  }
  return [...specs];
}

export function micromambaAsset(platform: NodeJS.Platform, arch: string): string | undefined {
  if (arch !== 'arm64' && arch !== 'x64') return undefined;
  if (platform === 'darwin') return arch === 'arm64' ? 'micromamba-osx-arm64' : 'micromamba-osx-64';
  if (platform === 'linux') return arch === 'arm64' ? 'micromamba-linux-aarch64' : 'micromamba-linux-64';
  // Use the conda-forge win-64 package set on Windows, including under Windows ARM x64 emulation.
  if (platform === 'win32') return 'micromamba-win-64.exe';
  return undefined;
}

export function libreOfficeAsset(platform: NodeJS.Platform, arch: string, version: string) {
  if (arch !== 'arm64' && arch !== 'x64') return undefined;
  const machine = arch === 'arm64' ? 'aarch64' : 'x86-64';
  if (platform === 'darwin') return `${version}/mac/${machine.replace('-', '_')}/LibreOffice_${version}_MacOS_${machine}.dmg`;
  if (platform === 'win32') return `${version}/win/${machine.replace('-', '_')}/LibreOffice_${version}_Win_${machine}.msi`;
  return undefined;
}

const approximateMiB: Record<string, number> = { [pythonSpec]: 65, nodejs: 30, pandoc: 35, poppler: 55 };
const MiB = 1024 * 1024;

export function installPlan(
  missing: readonly CatalogMissing[], specs: readonly string[] | undefined, platform: NodeJS.Platform, arch: string,
): CatalogInstallPlan {
  const files = missing.some(item => item.kind === 'python' || item.name !== 'soffice');
  const office = missing.some(item => item.kind === 'program' && item.name === 'soffice');
  return {
    items: [
      ...(files ? [{ kind: 'files' as const, bytes: MiB * (15 + (specs ?? []).reduce((sum, spec) => sum + (approximateMiB[spec] ?? 15), 0)) }] : []),
      ...(office ? [{ kind: 'libreoffice' as const, bytes: MiB * (platform === 'win32' ? 350 : 330) }] : []),
    ],
    supported: (!files || (specs !== undefined && micromambaAsset(platform, arch) !== undefined))
      && (!office || libreOfficeAsset(platform, arch, '') !== undefined),
  };
}

export function filesBins(prefix: string, platform: NodeJS.Platform): string[] {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  return platform === 'win32'
    ? [prefix, paths.join(prefix, 'Library', 'bin'), paths.join(prefix, 'Scripts')]
    : [paths.join(prefix, 'bin')];
}

export function sofficeCommand(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'soffice.exe' : 'soffice';
}

function appendPath(env: Readonly<NodeJS.ProcessEnv>, platform: NodeJS.Platform, before: readonly string[], after: readonly string[]): NodeJS.ProcessEnv {
  if (before.length + after.length === 0) return { ...env };
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const pathKey = (platform === 'win32' ? Object.keys(env).find(name => name.toUpperCase() === 'PATH') : 'PATH') ?? 'PATH';
  const base = env[pathKey];
  const seen = new Set<string>();
  const dirs = [...before, ...(base === undefined ? [] : base.split(paths.delimiter)), ...after].filter(dir => {
    const key = platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...env, [pathKey]: dirs.join(paths.delimiter) };
}

/** The Host adds only these directories, on each probe and each new runtime task. */
export async function catalogRuntimePath<T extends NodeJS.ProcessEnv>(
  root: string, env: T, platform: NodeJS.Platform = process.platform, home = homedir(),
): Promise<T> {
  const paths = platform === 'win32' ? path.win32 : path.posix;
  const envDir = dependencyDir(root, 'files');
  const officeDir = dependencyDir(root, 'libreoffice');
  const [files, office] = await Promise.all([readReceipt(envDir, filesReceipt), readReceipt(officeDir, officeReceipt)]);
  const resolve = programResolver(env, platform);
  const programFiles = env.ProgramFiles ?? env.ProgramW6432;
  const systemOffice = platform === 'darwin'
    ? ['/Applications', paths.join(home, 'Applications')].map(dir => paths.join(dir, 'LibreOffice.app', 'Contents', 'MacOS'))
    : platform === 'win32' && programFiles !== undefined
      ? [paths.join(programFiles, 'LibreOffice', 'program')] : [];
  const officeBin = [...systemOffice, ...(office === undefined ? [] : [paths.join(officeDir, ...office.bin.split('/'))])]
    .find(dir => resolve(paths.join(dir, sofficeCommand(platform))) !== undefined);
  const bins = files === undefined ? [] : filesBins(paths.join(envDir, files.prefix), platform);
  const python = files?.specs.includes(pythonSpec) === true;
  return appendPath(env, platform, python ? bins : [], [
    ...(!python ? bins : []), ...(officeBin === undefined ? [] : [officeBin]),
  ]) as T;
}
