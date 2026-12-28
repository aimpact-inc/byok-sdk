import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { MOST_RESIDENT_BYTES } from '@byok-sdk/wire';
import { MEMORY_PREVIEW_MAX_BYTES, type BotMemory, type MemoryNoteFile } from './types.ts';

const errnoOf = (error: unknown): string | undefined =>
  error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string' ? (error as NodeJS.ErrnoException).code : undefined;

/** A file system refusal makes the value unreadable (`null`); any other failure is a defect and propagates. */
async function readable<T>(read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (errnoOf(error) !== undefined) return null;
    throw error;
  }
}

/** A regular file's text for the preview: null when it is longer than {@link MEMORY_PREVIEW_MAX_BYTES} or not UTF-8. */
async function previewText(file: string, bytes: number): Promise<string | null> {
  if (bytes > MEMORY_PREVIEW_MAX_BYTES) return null;
  const content = await readFile(file);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

/** `MEMORY.md` against the SDK's limit, with its text. Like the device, a link or other non-regular file is not read. */
async function resident(home: string): Promise<BotMemory['resident']> {
  const file = path.join(home, 'MEMORY.md');
  const stat = await lstat(file);
  if (!stat.isFile()) return null;
  return {
    byteCount: stat.size, limitBytes: MOST_RESIDENT_BYTES, overLimit: stat.size > MOST_RESIDENT_BYTES,
    modifiedAt: stat.mtime.toISOString(), text: await previewText(file, stat.size),
  };
}

/** The regular files under `notes/` (links and other entries are skipped), most recently changed first. */
async function noteFiles(directory: string): Promise<MemoryNoteFile[]> {
  const entries = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  const files = await Promise.all(entries.map(async (entry) => {
    const stat = await lstat(path.join(entry.parentPath, entry.name));
    const name = path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    return { name, bytes: stat.size, modifiedAt: stat.mtime.toISOString() };
  }));
  return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || a.name.localeCompare(b.name));
}

async function notes(home: string): Promise<BotMemory['notes']> {
  const directory = path.join(home, 'notes');
  const stat = await lstat(directory).catch((error: unknown) => {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  });
  if (stat === undefined) {
    // No `notes/` in a home that exists: the Bot wrote no notes yet. A missing home throws here and reads as unavailable.
    await lstat(home);
    return { count: 0, bytes: 0, files: [] };
  }
  if (!stat.isDirectory()) return null;
  const files = await noteFiles(directory);
  return { count: files.length, bytes: files.reduce((total, file) => total + file.bytes, 0), files };
}

/**
 * One note's text, by a name {@link readMemoryFiles} listed: the name is looked up in that list, never joined as given,
 * so no other path is read. Undefined for a name the list does not hold.
 */
export async function readMemoryNote(home: string, listed: readonly MemoryNoteFile[], name: string): Promise<{ name: string; text: string | null } | undefined> {
  const file = listed.find(entry => entry.name === name);
  if (file === undefined) return undefined;
  const target = path.join(home, 'notes', ...file.name.split('/'));
  const stat = await lstat(target);
  if (!stat.isFile()) return undefined;
  return { name: file.name, text: await previewText(target, stat.size) };
}

/** The path of `MEMORY.md` in the Agent home at `home`; null unless it is a regular file, as {@link readMemoryFiles} reads it. */
export async function memoryFilePath(home: string): Promise<string | null> {
  const file = path.join(home, 'MEMORY.md');
  return readable(async () => ((await lstat(file)).isFile() ? file : null));
}

/** Reads the memory files of the Agent home at `home`, read-only and without a lease. */
export async function readMemoryFiles(home: string): Promise<Pick<BotMemory, 'resident' | 'notes'>> {
  const [residentValue, notesValue] = await Promise.all([readable(() => resident(home)), readable(() => notes(home))]);
  return { resident: residentValue, notes: notesValue };
}
