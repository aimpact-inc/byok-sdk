import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeJsonAtomically } from '../settings/atomic-json.ts';

export const PLUGINS_SCHEMA_VERSION = 1 as const;
export const pluginsFile = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'plugins.json');
export const pluginsCopyRoot = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'plugins');

const PluginServerSchema = z.strictObject({
  name: z.string().min(1),
  url: z.string().min(1),
  auth: z.enum(['none', 'oauth', 'token']).optional(),
});
const PluginProblemSchema = z.strictObject({
  component: z.enum(['manifest', 'skills', 'mcp']),
  id: z.string().nullable(),
  code: z.string().min(1),
  message: z.string(),
});
const InstalledPluginRecordSchema = z.strictObject({
  displayName: z.string().optional(),
  version: z.string().optional(),
  description: z.string().optional(),
  directory: z.string().refine(value => path.isAbsolute(value), 'directory must be an absolute path'),
  enabled: z.boolean(),
  /** Of the installed package. A record of an older version of the app has none. */
  digest: z.string().min(1).optional(),
  /** The install has begun to change something and has not come to its end. */
  unfinished: z.literal(true).optional(),
  servers: z.array(PluginServerSchema),
  problems: z.array(PluginProblemSchema),
});
const PluginsFileSchema = z.strictObject({
  schemaVersion: z.literal(PLUGINS_SCHEMA_VERSION),
  plugins: z.record(z.string().min(1), InstalledPluginRecordSchema),
});

export type InstalledPluginServer = Readonly<z.infer<typeof PluginServerSchema>>;
export type InstalledPluginRecord = Readonly<z.infer<typeof InstalledPluginRecordSchema>>;
export type PluginsFile = Readonly<z.infer<typeof PluginsFileSchema>>;

export class PluginsDamagedError extends Error {
  constructor(readonly file: string, detail: string, cause?: unknown) {
    super(`Installed plugins file ${file} is damaged: ${detail}`, cause ? { cause } : undefined);
    this.name = 'PluginsDamagedError';
  }
}

export interface OpenedPluginsStore {
  readonly file: string;
  readonly current: PluginsFile;
  /** Off or not installed: nothing of such a plugin is served, and nothing new is saved for it. */
  readonly isDisabled: (plugin: string) => boolean;
  /** True when any installed plugin's record names an MCP server with this id. */
  readonly hasPluginServer: (name: string) => boolean;
  /** The URL recorded for `server` in `plugin`, or `undefined` if not installed or absent. */
  readonly serverUrl: (plugin: string, server: string) => string | undefined;
  save(next: PluginsFile): Promise<void>;
}

/** Names are data: without a prototype, a plugin named `constructor` that is not installed reads as `undefined`. */
const byName = (file: PluginsFile): PluginsFile =>
  ({ ...file, plugins: Object.assign(Object.create(null) as Record<string, InstalledPluginRecord>, file.plugins) });

export async function openPluginsStore(file: string): Promise<OpenedPluginsStore> {
  let current = byName({ schemaVersion: PLUGINS_SCHEMA_VERSION, plugins: {} });
  try {
    const text = await readFile(file, 'utf8');
    let raw: unknown;
    try { raw = JSON.parse(text); } catch (error) { throw new PluginsDamagedError(file, 'not valid JSON', error); }
    const parsed = PluginsFileSchema.safeParse(raw);
    if (!parsed.success) throw new PluginsDamagedError(file, parsed.error.issues[0]?.message ?? 'invalid schema');
    current = byName(parsed.data);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return {
    file,
    get current() { return current; },
    isDisabled: plugin => current.plugins[plugin]?.enabled !== true,
    hasPluginServer: name => Object.values(current.plugins).some(p => p.servers.some(s => s.name === name)),
    serverUrl: (plugin, server) => current.plugins[plugin]?.servers.find(s => s.name === server)?.url,
    async save(next: PluginsFile): Promise<void> {
      await writeJsonAtomically(file, next);
      current = byName(next);
    },
  };
}
