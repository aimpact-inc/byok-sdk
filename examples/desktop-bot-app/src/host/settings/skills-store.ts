import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SkillSource } from '@byok-sdk/runtime';
import { writeJsonAtomically } from './atomic-json.ts';
import { isRecord } from './mcp-store.ts';
import type { PluginEntrySource } from './types.ts';

export const skillsFile = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'skills.json');

export type StoredSkillEntry = SkillSource & { readonly source?: PluginEntrySource };

export interface SkillsFile {
  readonly schemaVersion: 1;
  readonly skills: Readonly<Record<string, StoredSkillEntry>>;
}

export class SkillsDamagedError extends Error {
  constructor(file: string, detail: string, cause?: unknown) {
    super(`Skills file ${file} is damaged: ${detail}`, { cause });
    this.name = 'SkillsDamagedError';
  }
}

function parse(file: string, text: string): SkillsFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new SkillsDamagedError(file, 'not JSON', error);
  }
  if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.skills) || Object.keys(value).length !== 2) {
    throw new SkillsDamagedError(file, 'expected { schemaVersion: 1, skills: object }');
  }
  // The SDK registry validates each id and source before use.
  return value as unknown as SkillsFile;
}

export function skillsStore(file: string) {
  return {
    file,
    async read(): Promise<SkillsFile> {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, skills: {} };
        throw error;
      }
      return parse(file, text);
    },
    async write(next: SkillsFile): Promise<void> {
      await writeJsonAtomically(file, next);
    },
  };
}
