import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DreamingSetting, HostSettings, NextPromptSetting } from './types.ts';

export type { DreamingSetting, HostSettings, NextPromptSetting };

/** The settings file beside the Host stores. The settings domain writes it; the product of the Bots reads it. */
export const settingsFile = (hostStorageRoot: string): string => path.join(hostStorageRoot, 'host', 'settings.json');

export const DEFAULT_SETTINGS: HostSettings = { dreaming: { models: [] }, nextPrompt: { enabled: true } };

export class SettingsDamagedError extends Error {
  constructor(file: string, detail: string) {
    super(`Settings file ${file} is damaged: ${detail}`);
    this.name = 'SettingsDamagedError';
  }
}

function parse(file: string, text: string): HostSettings {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SettingsDamagedError(file, 'not JSON');
  }
  const dreaming = (value as { dreaming?: { models?: unknown } } | null)?.dreaming;
  if (!Array.isArray(dreaming?.models) || dreaming.models.some(model => typeof model !== 'string' || model === '')) {
    throw new SettingsDamagedError(file, 'dreaming must be { models: non-empty strings }');
  }
  // A setting the file does not name yet is its default, as a missing file is all of them.
  const nextPrompt = (value as { nextPrompt?: { enabled?: unknown } }).nextPrompt;
  if (nextPrompt !== undefined && typeof nextPrompt?.enabled !== 'boolean') {
    throw new SettingsDamagedError(file, 'nextPrompt must be { enabled: boolean }');
  }
  return {
    dreaming: { models: dreaming.models as string[] },
    nextPrompt: nextPrompt === undefined ? DEFAULT_SETTINGS.nextPrompt : { enabled: nextPrompt.enabled as boolean },
  };
}

/** The user's settings in one JSON file beside the Host stores. A missing file is the defaults; a damaged one stops the Host. */
export function settingsStore(file: string) {
  const read = async (): Promise<HostSettings> => {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_SETTINGS;
      throw error;
    }
    return parse(file, text);
  };
  let writing: Promise<unknown> = Promise.resolve();
  /** Replaces the file atomically with one setting changed and the others as saved; writes run one at a time. */
  const write = (change: Partial<HostSettings>): Promise<HostSettings> => {
    const done = writing.catch(() => undefined).then(async () => {
      const next: HostSettings = { ...await read(), ...change };
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.tmp`;
      await writeFile(temp, JSON.stringify(next), { mode: 0o600 });
      await rename(temp, file);
      return next;
    });
    writing = done;
    return done;
  };
  return {
    read,
    /** A model list with a duplicate or empty name is refused rather than trimmed. */
    async setDreaming(dreaming: DreamingSetting): Promise<HostSettings> {
      if (new Set(dreaming.models).size !== dreaming.models.length || dreaming.models.some(model => model === '')) {
        throw new RangeError('dreaming.models must be unique, non-empty names');
      }
      return write({ dreaming: { models: [...dreaming.models] } });
    },
    setNextPrompt(nextPrompt: NextPromptSetting): Promise<HostSettings> {
      return write({ nextPrompt: { enabled: nextPrompt.enabled } });
    },
  };
}
