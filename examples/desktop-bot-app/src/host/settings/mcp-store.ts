import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { McpToolsetConfig } from '@byok-sdk/client';
import { writeJsonAtomically } from './atomic-json.ts';
import type { McpToolsetsFile, PluginEntrySource } from './types.ts';

/** The file's schema; `McpToolsetsFile` holds the number (types.ts stays free of Node imports for the renderer). */
export const MCP_TOOLSETS_SCHEMA_VERSION: McpToolsetsFile['schemaVersion'] = 3;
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

/**
 * Version 2 configs could store the toolset setting `exposure`, which the SDK no longer has and now refuses.
 * Every toolset is exposed directly, so the conversion drops the field. Any other content stays for validation.
 */
function convertVersion2(value: unknown): unknown {
  if (!isRecord(value) || value.schemaVersion !== 2 || !isRecord(value.toolsets)) return value;
  return {
    ...value,
    schemaVersion: MCP_TOOLSETS_SCHEMA_VERSION,
    toolsets: Object.fromEntries(Object.entries(value.toolsets).map(([id, entry]) => {
      if (!isRecord(entry) || !isRecord(entry.config)) return [id, entry];
      const { exposure, ...config } = entry.config;
      return [id, exposure === 'direct' || exposure === 'search' ? { ...entry, config } : entry];
    })),
  };
}

function parseJson(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new McpToolsetsDamagedError(file, 'not JSON', error);
  }
}

function validate(file: string, value: unknown): McpToolsetsFile {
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
  isPluginDisabled: (plugin: string) => boolean,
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
      const stored = parseJson(file, text);
      const value = convertVersion2(stored);
      const toolsets = validate(file, value);
      if (value !== stored) await writeJsonAtomically(file, toolsets);
      return toolsets;
    },
    async write(next: McpToolsetsFile): Promise<void> {
      await writeJsonAtomically(file, next);
    },
  };
}
