/**
 * Bot resources (#2713, ADR-043 revised): the folders an owner links to a Bot and the files they upload to it. The Host
 * store is the authority; each Bot's resources reach executor reader Turns through `BotOptions.resourceFolders(botId)`
 * -> `BotCollaboration.resolveOfferOptions` -> `DaemonConfig.resolveOfferOptions`.
 */
import { createHash } from 'node:crypto';
import { constants, realpathSync, type Stats } from 'node:fs';
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DaemonOfferOptions } from '@byok-sdk/device';
import {
  BOT_FILE_MAX_BYTES, BOT_FILES_MAX, BOT_FOLDERS_MAX, type BotResourceRefusal, type BotResourcesView, type BotResourceView,
} from '../../bridge/domains/bot.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostStore } from '../store/store.ts';
import type { BotResource } from '../store/types.ts';

/** Where the Host keeps a Bot's uploaded files: beside its store, so a snapshot or a fresh start moves them together. */
export function botFilesDir(hostStorageRoot: string, botId: string): string {
  return path.join(hostStorageRoot, 'host', 'bot-files', createHash('sha256').update(botId).digest('hex').slice(0, 32));
}

/**
 * The canonical local resource folders granted to a Bot's executor reader Turns (ADR-043): each linked folder in store
 * order, plus the Bot's uploaded-files directory when it has uploaded files.
 */
export function botResourceFolders(resources: readonly BotResource[], filesDir: string): NonNullable<DaemonOfferOptions['resourceFolders']> {
  const folders = resources.filter(resource => resource.kind === 'folder').map(({ path, access }) => ({ path, access }));
  if (resources.some(resource => resource.kind === 'file')) folders.push({ path: filesDir, access: 'read' });
  return folders;
}

const refuse = (code: BotResourceRefusal['code'], message: string): BotResourceRefusal => ({ ok: false, code, message });

/** Whether `child` is `parent` or lies inside it. Both are canonical absolute paths. */
function within(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function record(params: unknown, method: string): Record<string, unknown> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) throw new BridgeError('invalid_params', `${method} needs an object`);
  return params as Record<string, unknown>;
}

function text(value: unknown, method: string, field: string): string {
  if (typeof value !== 'string' || value === '') throw new BridgeError('invalid_params', `${method} needs a nonempty ${field}`);
  return value;
}

function access(value: unknown, method: string): BotResource['access'] {
  if (value !== 'read' && value !== 'write') throw new BridgeError('invalid_params', `${method} needs access "read" or "write"`);
  return value;
}

/** A picked path: absolute, one line, no NUL. Anything else never came from a native picker. */
function pickedPath(value: unknown, method: string): string {
  const picked = text(value, method, 'path');
  if (!path.isAbsolute(picked) || /[\0\r\n]/u.test(picked)) throw new BridgeError('invalid_params', `${method} needs an absolute path`);
  return picked;
}

/** The canonical path of `file`, or its resolved path while it does not exist yet. */
function canonical(file: string): string {
  try {
    return realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

async function stat(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw error;
  }
}

export interface BotResourcesOptions {
  readonly store: HostStore;
  readonly hostStorageRoot: string;
  /** Whether the Bot's current model can take resources (`ModelChoice.resources`). */
  readonly supports: (botId: string) => boolean;
}

export class BotResources {
  readonly #store: HostStore;
  readonly #hostStorageRoot: string;
  readonly #supports: (botId: string) => boolean;
  /** Mutations run one at a time. */
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: BotResourcesOptions) {
    this.#store = options.store;
    this.#hostStorageRoot = options.hostStorageRoot;
    this.#supports = options.supports;
  }

  /** Local resource grants for an unarchived Bot's reader Turns (`BotOptions.resourceFolders`, ADR-043). */
  folders(botId: string): NonNullable<DaemonOfferOptions['resourceFolders']> {
    const resources = this.#store.allResources().get(botId);
    if (!resources || resources.length === 0) return [];
    return botResourceFolders(resources, botFilesDir(this.#hostStorageRoot, botId));
  }

  #exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(work, work);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  /** Whether the Bot has any resource: a Bot with resources keeps a model that can take them. */
  has(botId: string): boolean {
    return this.#store.allResources().has(botId);
  }

  async view(params: unknown): Promise<BotResourcesView> {
    const botId = text(record(params, 'bot.resources').botId, 'bot.resources', 'botId');
    const resources = this.#store.resources(botId);
    return { supported: this.#supports(botId), resources: await Promise.all(resources.map(resource => this.#viewOf(resource))) };
  }

  linkFolder(params: unknown): Promise<null | BotResourceRefusal> {
    return this.#exclusive(() => this.#linkFolder(params));
  }

  addFile(params: unknown): Promise<null | BotResourceRefusal> {
    return this.#exclusive(() => this.#addFile(params));
  }

  remove(params: unknown): Promise<null> {
    return this.#exclusive(() => this.#remove(params));
  }

  setFolderAccess(params: unknown): Promise<null> {
    return this.#exclusive(async () => this.#setFolderAccess(params));
  }

  async #linkFolder(params: unknown): Promise<null | BotResourceRefusal> {
    const method = 'bot.linkFolder';
    const value = record(params, method);
    const botId = text(value.botId, method, 'botId');
    const id = text(value.resourceId, method, 'resourceId');
    const picked = pickedPath(value.path, method);
    const folderAccess = access(value.access, method);
    const resources = this.#store.resources(botId);
    if (resources.some(resource => resource.id === id)) return null;
    if (!this.#supports(botId)) return refuse('resource_model_unsupported', 'This Bot\'s model cannot use linked folders. Pick a model whose runtime supports resource folders first.');
    if (resources.filter(resource => resource.kind === 'folder').length >= BOT_FOLDERS_MAX) {
      return refuse('resource_limit', `A Bot can have at most ${BOT_FOLDERS_MAX} linked folders`);
    }
    const entry = await stat(picked);
    if (entry === undefined) return refuse('resource_path_refused', `${picked} does not exist`);
    if (entry.isSymbolicLink()) return refuse('resource_path_refused', `${picked} is a link. Link the folder it points to instead.`);
    if (!entry.isDirectory()) return refuse('resource_path_refused', `${picked} is not a folder`);
    // The scope roots are canonical (ADR-043 §3): a link in a parent resolves here, never later in the Bot's session.
    const folder = realpathSync.native(picked);
    const own = canonical(this.#hostStorageRoot);
    if (within(own, folder) || within(folder, own)) {
      return refuse('resource_path_refused', 'This folder holds or lies in this app\'s own data, which a Bot cannot reach');
    }
    return this.#add(botId, resources, { id, kind: 'folder', name: path.basename(folder) || folder, path: folder, access: folderAccess });
  }

  async #addFile(params: unknown): Promise<null | BotResourceRefusal> {
    const method = 'bot.addFile';
    const value = record(params, method);
    const botId = text(value.botId, method, 'botId');
    const id = text(value.resourceId, method, 'resourceId');
    const picked = pickedPath(value.path, method);
    const resources = this.#store.resources(botId);
    if (resources.some(resource => resource.id === id)) return null;
    if (!this.#supports(botId)) return refuse('resource_model_unsupported', 'This Bot\'s model cannot use files. Pick a model whose runtime supports resource folders first.');
    if (resources.filter(resource => resource.kind === 'file').length >= BOT_FILES_MAX) {
      return refuse('resource_limit', `A Bot can have at most ${BOT_FILES_MAX} files`);
    }
    const entry = await stat(picked);
    if (entry === undefined) return refuse('resource_path_refused', `${picked} does not exist`);
    if (entry.isSymbolicLink()) return refuse('resource_path_refused', `${picked} is a link. Add the file it points to instead.`);
    if (!entry.isFile()) return refuse('resource_path_refused', `${picked} is not a file`);
    if (entry.size > BOT_FILE_MAX_BYTES) return refuse('resource_limit', `A file can be at most ${BOT_FILE_MAX_BYTES / (1024 * 1024)} MB`);
    const name = path.basename(picked);
    // `.byok` is the SDK's own namespace in every scope root; the Bot's file tools never read it.
    if (name.toLowerCase() === '.byok') return refuse('resource_path_refused', `A file named ${name} cannot be added`);
    const filesDir = await this.#filesDir(botId);
    const copy = path.join(filesDir, name);
    if (resources.some(resource => resource.path === copy) || await stat(copy) !== undefined) {
      return refuse('resource_exists', `This Bot already has a file named ${name}`);
    }
    await copyFile(picked, entry, copy);
    try {
      const result = await this.#add(botId, resources, { id, kind: 'file', name, path: copy, access: 'read' });
      if (result !== null) await rm(copy, { force: true });
      return result;
    } catch (error) {
      await rm(copy, { force: true });
      throw error;
    }
  }

  async #remove(params: unknown): Promise<null> {
    const method = 'bot.removeResource';
    const value = record(params, method);
    const botId = text(value.botId, method, 'botId');
    const id = text(value.resourceId, method, 'resourceId');
    // A file's copy goes before its row: if deleting it fails, the row stays listed and the owner can remove it again.
    const target = this.#store.resources(botId).find(resource => resource.id === id);
    if (target?.kind === 'file') await rm(target.path, { force: true });
    this.#store.removeResource(botId, id);
    return null;
  }

  #setFolderAccess(params: unknown): null {
    const method = 'bot.setFolderAccess';
    const value = record(params, method);
    const botId = text(value.botId, method, 'botId');
    const id = text(value.resourceId, method, 'resourceId');
    const next = access(value.access, method);
    this.#store.setResourceAccess(botId, id, next);
    return null;
  }

  async #add(botId: string, resources: readonly BotResource[], resource: Omit<BotResource, 'added'>): Promise<null | BotResourceRefusal> {
    if (resources.some(entry => entry.path === resource.path)) {
      return refuse('resource_exists', `This Bot already has ${resource.kind === 'folder' ? 'this folder' : `a file named ${resource.name}`}`);
    }
    this.#store.addResource(botId, resource);
    return null;
  }

  /** The Bot's files directory, created on first use; it must be a real directory, never a link. */
  async #filesDir(botId: string): Promise<string> {
    const dir = botFilesDir(this.#hostStorageRoot, botId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const entry = await lstat(dir);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error(`${dir} is not a directory`);
    return dir;
  }

  async #viewOf(resource: BotResource): Promise<BotResourceView> {
    const entry = await stat(resource.path);
    const available = entry !== undefined && !entry.isSymbolicLink() && (resource.kind === 'folder' ? entry.isDirectory() : entry.isFile());
    return { ...resource, available };
  }
}

/**
 * Copies a picked file without following a link: the source opens with `O_NOFOLLOW` where the platform has it and must
 * be the file `lstat` saw; the copy is created exclusively, owner-only. A failure removes the partial copy.
 */
async function copyFile(source: string, seen: Stats, target: string): Promise<void> {
  const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await input.stat();
    if (!opened.isFile() || opened.dev !== seen.dev || opened.ino !== seen.ino) throw new Error(`${source} changed while it was being added`);
    const output = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let written = 0;
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, written);
        if (bytesRead === 0) break;
        written += bytesRead;
        if (written > opened.size) throw new Error(`${source} changed while it was being added`);
        for (let offset = 0; offset < bytesRead;) {
          const { bytesWritten } = await output.write(buffer, offset, bytesRead - offset, written - bytesRead + offset);
          offset += bytesWritten;
        }
      }
      if (written !== opened.size) throw new Error(`${source} changed while it was being added`);
    } catch (error) {
      await output.close();
      await rm(target, { force: true });
      throw error;
    }
    await output.close();
  } finally {
    await input.close();
  }
}
