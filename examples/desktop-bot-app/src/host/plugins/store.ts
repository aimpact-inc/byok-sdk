import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomically } from '../settings/atomic-json.ts';
import { isRecord } from '../settings/mcp-store.ts';
import type { PluginInstallProblem, PluginProblemComponent, PluginServerAuth } from './types.ts';

export const PLUGINS_SCHEMA_VERSION = 1 as const;

export const pluginsFile = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'plugins.json');
export const pluginsCopyRoot = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'plugins');

export interface InstalledPluginServer {
  readonly name: string;
  readonly toolsetId: string | null;
  readonly auth?: PluginServerAuth;
}

export interface InstalledPluginRecord {
  readonly name: string;
  readonly displayName?: string;
  readonly version?: string;
  readonly description?: string;
  readonly directory: string;
  readonly enabled: boolean;
  readonly skillIds: readonly string[];
  readonly servers: readonly InstalledPluginServer[];
  readonly problems: readonly PluginInstallProblem[];
}

export interface PluginsFile {
  readonly schemaVersion: typeof PLUGINS_SCHEMA_VERSION;
  readonly plugins: Readonly<Record<string, InstalledPluginRecord>>;
}

export class PluginsDamagedError extends Error {
  constructor(readonly file: string, detail: string, cause?: unknown) {
    super(`Installed plugins file ${file} is damaged: ${detail}`, cause ? { cause } : undefined);
    this.name = 'PluginsDamagedError';
  }
}

const COMPONENTS = new Set<PluginProblemComponent>(['manifest', 'skills', 'mcp']);
const AUTHS = new Set<PluginServerAuth>(['none', 'oauth', 'token']);
const RECORD_KEYS = new Set([
  'name', 'displayName', 'version', 'description', 'directory', 'enabled', 'skillIds', 'servers', 'problems',
]);

function isProblem(value: unknown): value is PluginInstallProblem {
  return isRecord(value)
    && Object.keys(value).every(k => k === 'component' || k === 'id' || k === 'code' || k === 'message')
    && typeof value.component === 'string' && COMPONENTS.has(value.component as PluginProblemComponent)
    && (value.id === null || typeof value.id === 'string')
    && typeof value.code === 'string' && value.code.length > 0
    && typeof value.message === 'string';
}

function isServer(value: unknown): value is InstalledPluginServer {
  if (!isRecord(value)) return false;
  if (Object.keys(value).some(k => k !== 'name' && k !== 'toolsetId' && k !== 'auth')) return false;
  if (typeof value.name !== 'string' || value.name.length === 0) return false;
  if (value.toolsetId !== null && (typeof value.toolsetId !== 'string' || value.toolsetId.length === 0)) return false;
  if (value.auth !== undefined && (typeof value.auth !== 'string' || !AUTHS.has(value.auth as PluginServerAuth))) return false;
  return true;
}

function parseRecord(file: string, key: string, raw: unknown): InstalledPluginRecord {
  if (!isRecord(raw)) throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} must be an object`);
  if (Object.keys(raw).some(field => !RECORD_KEYS.has(field))) {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} has an unknown field`);
  }
  if (typeof raw.name !== 'string' || raw.name !== key || raw.name.length === 0) {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} name mismatch`);
  }
  if (raw.displayName !== undefined && typeof raw.displayName !== 'string') {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} displayName must be a string`);
  }
  if (raw.version !== undefined && typeof raw.version !== 'string') {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} version must be a string`);
  }
  if (raw.description !== undefined && typeof raw.description !== 'string') {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} description must be a string`);
  }
  if (typeof raw.directory !== 'string' || !path.isAbsolute(raw.directory)) {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} directory must be an absolute path`);
  }
  if (typeof raw.enabled !== 'boolean') {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} enabled must be a boolean`);
  }
  if (!Array.isArray(raw.skillIds) || !raw.skillIds.every(id => typeof id === 'string' && id.length > 0)) {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} skillIds must be an array of strings`);
  }
  if (!Array.isArray(raw.servers) || !raw.servers.every(isServer)) {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} servers is invalid`);
  }
  if (!Array.isArray(raw.problems) || !raw.problems.every(isProblem)) {
    throw new PluginsDamagedError(file, `plugin ${JSON.stringify(key)} problems is invalid`);
  }
  return raw as unknown as InstalledPluginRecord;
}

function parse(file: string, text: string): PluginsFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new PluginsDamagedError(file, 'not valid JSON', error);
  }
  if (!isRecord(value) || value.schemaVersion !== PLUGINS_SCHEMA_VERSION || !isRecord(value.plugins)
    || Object.keys(value).some(k => k !== 'schemaVersion' && k !== 'plugins')) {
    throw new PluginsDamagedError(file, `expected { schemaVersion: ${PLUGINS_SCHEMA_VERSION}, plugins: object }`);
  }
  const plugins: Record<string, InstalledPluginRecord> = {};
  for (const [name, entry] of Object.entries(value.plugins)) {
    plugins[name] = parseRecord(file, name, entry);
  }
  return { schemaVersion: PLUGINS_SCHEMA_VERSION, plugins };
}

export function pluginsStore(file: string) {
  return {
    file,
    async read(): Promise<PluginsFile> {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { schemaVersion: PLUGINS_SCHEMA_VERSION, plugins: {} };
        }
        throw error;
      }
      return parse(file, text);
    },
    write(value: PluginsFile): Promise<void> {
      return writeJsonAtomically(file, value);
    },
  };
}

export type PluginsStore = ReturnType<typeof pluginsStore>;
