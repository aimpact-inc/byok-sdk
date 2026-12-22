import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpToolsetConfig } from '@byok-sdk/client';
import { writeJsonAtomically } from './atomic-json.ts';
import type { McpToolsetsFile, PluginEntrySource } from './types.ts';

/** The file's schema; `McpToolsetsFile` holds the number (types.ts stays free of Node imports for the renderer). */
export const MCP_TOOLSETS_SCHEMA_VERSION: McpToolsetsFile['schemaVersion'] = 2;
export const mcpToolsetsFile = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'mcp-toolsets.json');

export class McpToolsetsDamagedError extends Error {
  constructor(file: string, detail: string, cause?: unknown) {
    super(`MCP toolsets file ${file} is damaged: ${detail}`, { cause });
    this.name = 'McpToolsetsDamagedError';
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isPluginEntrySource(value: unknown): value is PluginEntrySource {
  return isRecord(value) && Object.keys(value).length === 1 && typeof value.plugin === 'string' && value.plugin.length > 0;
}

function parse(file: string, text: string): McpToolsetsFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new McpToolsetsDamagedError(file, 'not JSON', error);
  }
  if (!isRecord(value) || value.schemaVersion !== MCP_TOOLSETS_SCHEMA_VERSION || !isRecord(value.toolsets) || Object.keys(value).length !== 2) {
    throw new McpToolsetsDamagedError(file, `expected { schemaVersion: ${MCP_TOOLSETS_SCHEMA_VERSION}, toolsets: object }`);
  }
  for (const [id, entry] of Object.entries(value.toolsets)) {
    if (!isRecord(entry) || !Object.hasOwn(entry, 'config')) {
      throw new McpToolsetsDamagedError(file, `toolset ${JSON.stringify(id)} must have config`);
    }
    const keys = Object.keys(entry);
    if (keys.some(key => key !== 'config' && key !== 'source')) {
      throw new McpToolsetsDamagedError(file, `toolset ${JSON.stringify(id)} must have only config and optional source`);
    }
    if (Object.hasOwn(entry, 'source') && !isPluginEntrySource(entry.source)) {
      throw new McpToolsetsDamagedError(file, `toolset ${JSON.stringify(id)} has invalid source`);
    }
  }
  // SAFETY: The envelope was checked above. The SDK validates each config before the Host uses it.
  return value as unknown as McpToolsetsFile;
}

export function daemonToolsets(
  { toolsets }: McpToolsetsFile,
  isPluginDisabled: (plugin: string) => boolean = () => false,
): Record<string, McpToolsetConfig> {
  return Object.fromEntries(
    Object.entries(toolsets)
      .filter(([, { source }]) => source === undefined || !isPluginDisabled(source.plugin))
      .map(([id, { config }]) => [id, config]),
  );
}

export function mcpToolsetsStore(file: string) {
  return {
    file,
    async read(): Promise<McpToolsetsFile> {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: MCP_TOOLSETS_SCHEMA_VERSION, toolsets: {} };
        throw error;
      }
      return parse(file, text);
    },
    async write(next: McpToolsetsFile): Promise<void> {
      await writeJsonAtomically(file, next);
    },
  };
}
