import { promises as fs } from 'node:fs';

/** Every page of a listing needs all names, to put them in order. */
const MAX_ENTRIES = 100_000;

/** What is in one folder, hidden names too, sorted by name. A link is no folder here, wherever it leads. */
export async function folderEntries(
  folder: string,
  signal?: AbortSignal,
  maxEntries = MAX_ENTRIES,
): Promise<{ readonly name: string; readonly isFolder: boolean }[]> {
  if (signal?.aborted) throw new Error('Operation aborted');
  const entries: { readonly name: string; readonly isFolder: boolean }[] = [];
  for await (const entry of await fs.opendir(folder)) {
    if (signal?.aborted) throw new Error('Operation aborted');
    if (entries.length === maxEntries) throw new Error(`The folder has more than ${maxEntries} entries, which are too many to list.`);
    entries.push({ name: entry.name, isFolder: entry.isDirectory() });
  }
  return entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
}

/** One line for each entry, a folder with `/`. A line break in a name does not look like a second entry. */
export function folderListing(entries: readonly { readonly name: string; readonly isFolder: boolean }[]): string {
  return entries.map(({ name, isFolder }) => name.replace(/\p{Cc}/gu, '\uFFFD') + (isFolder ? '/' : '')).join('\n');
}
