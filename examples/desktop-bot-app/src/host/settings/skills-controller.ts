import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import {
  type DeviceStatus,
  type OpenedDevice,
  SkillError,
  type SkillErrorCode,
  Skills,
} from '@byok-sdk/device';
import type { SkillEntryStatus, SkillRegistryStatus, SkillSource } from '@byok-sdk/runtime';
import { CONFIGURED_SKILLS_MAX_ITEMS, SkillIdSchema } from '@byok-sdk/wire';
import { isPluginEntrySource, isRecord } from './mcp-store.ts';
import { SkillsDamagedError, type SkillsFile, type StoredSkillEntry, type skillsStore } from './skills-store.ts';
import type { PluginEntrySource, SkillFolderParams, BrokenSkill, RemoveSkillParams, SkillBot,
  SkillRegistryErrorCode, SkillsLibraryView, SkillsMutationResult, SkillsRevisionConflict, SkillsSelectionRefusal,
} from './types.ts';

/** Reserved skill id for the Host's per-offer Cloudflare CLI binding (ADR-058 D1). */
export const CLOUDFLARE_CLI_SKILL_ID = 'cloudflare-cli';

export type SkillsDaemon = Pick<OpenedDevice, 'reloadSkills'> & { status(): Pick<DeviceStatus, 'skills'> };
type SkillsStore = ReturnType<typeof skillsStore>;

export interface SkillsUsePolicy {
  bots(): readonly (SkillBot & { readonly archived: boolean; readonly skills?: readonly string[] })[];
  /** The turns that run now, each with the skills that it started with. */
  running(): Promise<readonly { readonly botId: string; readonly skills: readonly string[] }[]>;
}

export interface SkillsLibrary {
  readonly saved: SkillsFile;
  readonly verified: Readonly<Record<string, SkillSource>>;
  readonly broken: readonly BrokenSkill[];
}

export const DAMAGED_SKILLS_MESSAGE = 'The saved Skills library is damaged.';

const revisionConflict = {
  ok: false, code: 'skill_library_revision_conflict', message: 'The skills library changed. Reload it and try again.',
} as const satisfies SkillsRevisionConflict;

export type CheckBotSkills = (ids: readonly string[], expectedRevision?: string) => SkillsSelectionRefusal | undefined;
/** `add` and `locate` name the one skill whose folder must verify: the change is refused, not saved as broken. */
type InstallOperation = { readonly kind: 'add' | 'locate'; readonly id: string } | { readonly kind: 'remove' | 'reload' };

const probeFailure = {
  invalid_config: 'invalid',
  invalid_skill_id: 'damaged',
  invalid_revision: 'unexpected',
  path_not_absolute: 'damaged',
  path_not_found: 'missing',
  path_unsafe: 'invalid',
  symlink_forbidden: 'invalid',
  hardlink_forbidden: 'invalid',
  unsupported_file_type: 'invalid',
  entry_missing: 'invalid',
  frontmatter_invalid: 'invalid',
  file_count_over_cap: 'invalid',
  file_over_cap: 'invalid',
  pack_over_cap: 'invalid',
  io_error: 'invalid',
} as const satisfies Record<SkillRegistryErrorCode, 'damaged' | 'missing' | 'invalid' | 'unexpected'>;

class SkillChangeError extends Error {
  constructor(readonly code: SkillRegistryErrorCode | 'skill_library_full', message: string) {
    super(message);
  }
}

function hasNetworkPathPrefix(source: unknown): boolean {
  return isRecord(source) && typeof source.path === 'string' && /^[\\/]{2}/.test(source.path);
}

function stripSkillOwner(file: string, id: string, entry: unknown): { readonly sdkSource: unknown; readonly owner?: PluginEntrySource } {
  if (!isRecord(entry)) throw new SkillsDamagedError(file, `Skill ${JSON.stringify(id)} is not an object`);
  if (!Object.hasOwn(entry, 'source')) return { sdkSource: entry };
  if (!isPluginEntrySource(entry.source)) {
    throw new SkillsDamagedError(file, `Skill ${JSON.stringify(id)} has invalid source`);
  }
  const { source: owner, ...rest } = entry;
  return { sdkSource: rest, owner };
}

const SKILL_ERROR_TO_REGISTRY_CODE: Record<SkillErrorCode, SkillRegistryErrorCode> = {
  invalid_path: 'path_not_absolute',
  symlink: 'symlink_forbidden',
  hardlink: 'hardlink_forbidden',
  unsupported_file_type: 'unsupported_file_type',
  unsafe_path: 'path_unsafe',
  missing_entry: 'entry_missing',
  frontmatter: 'frontmatter_invalid',
  too_many_files: 'file_count_over_cap',
  file_too_large: 'file_over_cap',
  skill_too_large: 'pack_over_cap',
  too_many_skills: 'invalid_config',
  invalid_id: 'invalid_skill_id',
  changed: 'io_error',
  io: 'io_error',
};
const isSkillRegistryError = (error: unknown): error is { readonly name: string; readonly code: SkillRegistryErrorCode; readonly skillId?: string; readonly message: string } =>
  error instanceof Error && error.name === 'SkillRegistryError' && 'code' in error;
const isSkillRevisionConflict = (error: unknown): boolean =>
  error instanceof Error && error.name === 'SkillRevisionConflictError';

function probeSingleSkillFolder(id: string, source: unknown): SkillEntryStatus['source'] {
  if (!SkillIdSchema.safeParse(id).success) {
    throw new SkillChangeError('invalid_skill_id', `Invalid skill id ${JSON.stringify(id)}`);
  }
  if (!isRecord(source) || Object.keys(source).some(key => key !== 'path') || typeof source.path !== 'string') {
    throw new SkillChangeError('invalid_config', `Skill ${JSON.stringify(id)} must specify a local folder path`);
  }
  // A network share is not a local folder, and probing it can contact the server.
  if (hasNetworkPathPrefix(source)) {
    throw new SkillChangeError('path_unsafe', 'Choose a local skill folder.');
  }
  const sourcePath = source.path;
  if (sourcePath === '') {
    throw new SkillChangeError('invalid_config', `Skill ${JSON.stringify(id)} must specify a local folder path`);
  }
  if (!path.isAbsolute(sourcePath)) {
    throw new SkillChangeError('path_not_absolute', `Skill folder ${JSON.stringify(sourcePath)} must be an absolute path`);
  }
  try {
    if (!statSync(sourcePath).isDirectory()) {
      throw new SkillChangeError('unsupported_file_type', 'Choose a skill folder containing SKILL.md.');
    }
  } catch (error) {
    if (error instanceof SkillChangeError) throw error;
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      throw new SkillChangeError('path_not_found', `Skill folder ${JSON.stringify(sourcePath)} does not exist`);
    }
  }
  const lib = new Skills();
  try {
    lib.pin(id, sourcePath);
  } catch (error) {
    if (error instanceof SkillError) {
      if (error.code === 'io' && (error.cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        throw new SkillChangeError('path_not_found', error.message);
      }
      throw new SkillChangeError(SKILL_ERROR_TO_REGISTRY_CODE[error.code], error.message);
    }
    throw error;
  }
  const entry = lib.snapshot().get(id as never);
  if (entry === undefined || entry.sourceKind !== 'directory') {
    throw new SkillChangeError('unsupported_file_type', 'Choose a skill folder containing SKILL.md.');
  }
  return entry.source;
}

function probeLibrary(
  file: string,
  saved: SkillsFile,
  isPluginDisabled: (plugin: string) => boolean,
  changedId?: string,
): SkillsLibrary {
  const ids = Object.keys(saved.skills);
  if (ids.length > CONFIGURED_SKILLS_MAX_ITEMS) {
    const detail = `expected at most ${CONFIGURED_SKILLS_MAX_ITEMS} saved skills`;
    if (changedId !== undefined) throw new SkillChangeError('skill_library_full', detail);
    throw new SkillsDamagedError(file, detail);
  }
  const verified: [string, SkillEntryStatus['source']][] = [];
  const broken: BrokenSkill[] = [];
  for (const id of ids.sort()) {
    if (id === CLOUDFLARE_CLI_SKILL_ID) {
      const detail = `Skill ${JSON.stringify(id)} uses an id that this app reserves`;
      if (id === changedId) throw new SkillChangeError('invalid_skill_id', detail);
      throw new SkillsDamagedError(file, detail);
    }
    const { sdkSource, owner } = stripSkillOwner(file, id, saved.skills[id]!);
    if (owner !== undefined && isPluginDisabled(owner.plugin)) continue;
    try {
      verified.push([id, probeSingleSkillFolder(id, sdkSource)]);
    } catch (error) {
      if (error instanceof SkillChangeError) {
        if (error.code === 'skill_library_full') throw error;
        const status = probeFailure[error.code];
        if (status === 'unexpected') throw error;
        if (id === changedId) throw error;
        if (status === 'damaged') throw new SkillsDamagedError(file, error.message, error);
        broken.push({ id, status, code: error.code, message: error.message });
        continue;
      }
      if (!isSkillRegistryError(error)) throw error;
      const status = probeFailure[error.code];
      if (status === 'unexpected') throw error;
      if (id === changedId) throw new SkillChangeError(error.code, error.message);
      if (status === 'damaged') throw new SkillsDamagedError(file, error.message, error);
      broken.push({ id, status, code: error.code, message: error.message });
    }
  }
  return { saved, verified: Object.fromEntries(verified), broken };
}

export async function readSkillsLibrary(
  store: SkillsStore,
  isPluginDisabled: (plugin: string) => boolean,
): Promise<SkillsLibrary> {
  return probeLibrary(store.file, await store.read(), isPluginDisabled);
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Serializes library changes and Bot selections that depend on the committed registry. */
export class SkillsController {
  private pending: Promise<void> = Promise.resolve();
  private committedStatus: SkillRegistryStatus;
  private policy?: SkillsUsePolicy;

  constructor(
    private readonly daemon: SkillsDaemon,
    private readonly store: SkillsStore,
    private current: SkillsLibrary,
    private readonly changed: () => void,
    private readonly isPluginDisabled: (plugin: string) => boolean,
  ) {
    this.committedStatus = daemon.status().skills;
  }

  bindPolicy(policy: SkillsUsePolicy): void {
    if (this.policy) throw new Error('Skills policy is already bound');
    this.policy = policy;
  }

  private usePolicy(): SkillsUsePolicy {
    if (!this.policy) throw new Error('Skills policy is not bound');
    return this.policy;
  }

  /** Use the supplied check to admit a selection and persist the Bot under the same lock. */
  exclusive<T>(run: (check: CheckBotSkills) => T | Promise<T>): Promise<T> {
    const result = this.pending.then(() => run(this.selectionRefusal));
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  /** Verified skills currently committed for Bots, sorted by id, with their display names. */
  verifiedSkills(): readonly { readonly id: string; readonly label: string }[] {
    const names = new Map(this.committedStatus.skills.map(entry => [entry.id, entry.name]));
    return Object.keys(this.current.verified).sort().map(id => ({ id, label: names.get(id) || id }));
  }

  list(): Promise<SkillsLibraryView> {
    return this.exclusive(() => this.view());
  }

  checkBotSkills(ids: readonly string[], expectedRevision?: string): Promise<SkillsSelectionRefusal | undefined> {
    return this.exclusive(check => check(ids, expectedRevision));
  }

  add({ id, path, expectedRevision }: SkillFolderParams): Promise<SkillsMutationResult> {
    return this.exclusive(() => {
      const sdkRevision = this.daemon.status().skills.revision;
      if (this.hasConflict(expectedRevision, sdkRevision)) return revisionConflict;
      if (Object.hasOwn(this.current.saved.skills, id)) {
        const owner = this.current.saved.skills[id]?.source;
        if (owner !== undefined) {
          return { ok: false, code: 'skill_owned_by_plugin', message: `Skill ${JSON.stringify(id)} is managed by plugin ${JSON.stringify(owner.plugin)}` };
        }
        return { ok: false, code: 'skill_already_saved', message: `Skill ${JSON.stringify(id)} is already saved` };
      }
      const skills = { ...this.current.saved.skills, [id]: { path } };
      return this.install({ schemaVersion: 1, skills }, sdkRevision, { kind: 'add', id });
    });
  }

  /** Points a saved skill at `path`. Its id stays, so the Bots that use it keep it; the folder must verify. */
  locate({ id, path, expectedRevision }: SkillFolderParams): Promise<SkillsMutationResult> {
    return this.exclusive(() => {
      const sdkRevision = this.daemon.status().skills.revision;
      if (this.hasConflict(expectedRevision, sdkRevision)) return revisionConflict;
      if (!Object.hasOwn(this.current.saved.skills, id)) {
        return { ok: false, code: 'skill_not_saved', message: `Skill ${JSON.stringify(id)} is not saved` };
      }
      const owner = this.current.saved.skills[id]?.source;
      if (owner !== undefined) {
        return { ok: false, code: 'skill_owned_by_plugin', message: `Skill ${JSON.stringify(id)} is managed by plugin ${JSON.stringify(owner.plugin)}` };
      }
      const skills = { ...this.current.saved.skills, [id]: { path } };
      return this.install({ schemaVersion: 1, skills }, sdkRevision, { kind: 'locate', id });
    });
  }

  remove({ id, expectedRevision }: RemoveSkillParams): Promise<SkillsMutationResult> {
    return this.exclusive(() => {
      const sdkRevision = this.daemon.status().skills.revision;
      if (this.hasConflict(expectedRevision, sdkRevision)) return revisionConflict;
      if (!Object.hasOwn(this.current.saved.skills, id)) {
        return { ok: false, code: 'skill_not_saved', message: `Skill ${JSON.stringify(id)} is not saved` };
      }
      const owner = this.current.saved.skills[id]?.source;
      if (owner !== undefined) {
        return { ok: false, code: 'skill_owned_by_plugin', message: `Skill ${JSON.stringify(id)} is managed by plugin ${JSON.stringify(owner.plugin)}` };
      }
      const skills = { ...this.current.saved.skills };
      delete skills[id];
      return this.install({ schemaVersion: 1, skills }, sdkRevision, { kind: 'remove' });
    });
  }

  reload(): Promise<SkillsMutationResult> {
    return this.exclusive(async () => {
      const next = await this.store.read();
      const sdkRevision = this.daemon.status().skills.revision;
      return this.install(next, sdkRevision, { kind: 'reload' });
    });
  }

  hasSkill(id: string): boolean { return Object.hasOwn(this.current.saved.skills, id); }
  ownerOf(id: string): PluginEntrySource | undefined { return this.current.saved.skills[id]?.source; }
  ownedByPlugin(plugin: string): readonly string[] {
    return Object.keys(this.current.saved.skills).filter(id => this.current.saved.skills[id]?.source?.plugin === plugin).sort();
  }
  isDisabledPluginSkill(id: string): boolean {
    const plugin = this.current.saved.skills[id]?.source?.plugin;
    return plugin !== undefined && this.isPluginDisabled(plugin);
  }
  skillStatus(id: string): 'verified' | 'missing' | 'invalid' | 'disabled' {
    if (this.isDisabledPluginSkill(id)) return 'disabled';
    return Object.hasOwn(this.current.verified, id) ? 'verified' : (this.current.broken.find(e => e.id === id)?.status ?? 'invalid');
  }
  totalSavedCountLocked(): number { return Object.keys(this.current.saved.skills).length; }

  probePluginSkill(id: string, dir: string): { readonly ok: true } | { readonly ok: false; readonly code: SkillRegistryErrorCode; readonly message: string } {
    if (id === CLOUDFLARE_CLI_SKILL_ID) return { ok: false, code: 'invalid_skill_id', message: `Skill ${JSON.stringify(id)} uses an id that this app reserves` };
    try { probeSingleSkillFolder(id, { path: dir }); return { ok: true }; }
    catch (error) {
      if (error instanceof SkillChangeError && error.code !== 'skill_library_full') return { ok: false, code: error.code, message: error.message };
      if (isSkillRegistryError(error)) return { ok: false, code: error.code, message: error.message };
      throw error;
    }
  }

  async runningUsersOfLocked(ids: readonly string[]): Promise<SkillBot[]> {
    const target = new Set(ids);
    if (target.size === 0) return [];
    const policy = this.usePolicy();
    const names = new Map(policy.bots().map(({ id, name }) => [id, name]));
    const users = new Set((await policy.running()).filter(({ skills }) => skills.some(id => target.has(id))).map(({ botId }) => botId));
    return [...users].map(id => ({ id, name: names.get(id) ?? id }));
  }

  private publish(candidate: SkillsLibrary, receipt: ReturnType<SkillsDaemon['reloadSkills']>): void {
    const previousRevision = this.revision();
    this.current = candidate;
    this.committedStatus = receipt;
    if (this.revision() !== previousRevision) this.changed();
  }

  private async persistAndPublish(candidate: SkillsLibrary, receipt: ReturnType<SkillsDaemon['reloadSkills']>, persist: boolean): Promise<void> {
    if (persist) {
      try {
        await this.store.write(candidate.saved);
      } catch (writeError) {
        try { this.daemon.reloadSkills(this.current.verified, receipt.revision); } catch (rollbackError) {
          throw new AggregateError([writeError, rollbackError],
            `Skills library write failed: ${errorMessage(writeError)}. Rollback failed: ${errorMessage(rollbackError)}`);
        }
        throw writeError;
      }
    }
    this.publish(candidate, receipt);
  }

  syncDisabledPluginsLocked(): void {
    const candidate = probeLibrary(this.store.file, this.current.saved, this.isPluginDisabled);
    this.publish(candidate, this.daemon.reloadSkills(candidate.verified, this.daemon.status().skills.revision));
  }

  async replacePluginSkillsLocked(plugin: string, nextSkills: readonly { readonly id: string; readonly path: string }[]): Promise<void> {
    const skills: Record<string, StoredSkillEntry> = {};
    for (const [id, entry] of Object.entries(this.current.saved.skills)) if (entry.source?.plugin !== plugin) skills[id] = entry;
    for (const { id, path } of nextSkills) skills[id] = { path, source: { plugin } };
    const candidate = probeLibrary(this.store.file, { schemaVersion: 1, skills }, this.isPluginDisabled);
    const receipt = this.daemon.reloadSkills(candidate.verified, this.daemon.status().skills.revision);
    await this.persistAndPublish(candidate, receipt, true);
  }

  private revision(): string {
    const { saved, verified, broken } = this.current;
    const sources = Object.keys(saved.skills).sort().map(id => [id, saved.skills[id]]);
    const active = Object.keys(verified).sort();
    const snapshot = JSON.stringify([this.committedStatus.revision, sources, active, broken]);
    return `sha256:${createHash('sha256').update(snapshot).digest('hex')}`;
  }

  private hasConflict(expectedRevision: string | undefined, sdkRevision: string): boolean {
    return sdkRevision !== this.committedStatus.revision
      || (expectedRevision !== undefined && expectedRevision !== this.revision());
  }

  private selectionRefusal: CheckBotSkills = (ids, expectedRevision) => {
    if (this.hasConflict(expectedRevision, this.daemon.status().skills.revision)) return revisionConflict;
    const unavailable = ids.filter(id => !Object.hasOwn(this.current.verified, id) && !this.isDisabledPluginSkill(id));
    if (unavailable.length === 0) return undefined;
    return { ok: false, code: 'skill_not_verified', ids: unavailable, message: 'The selected skills must verify.' };
  };

  private async usersOfRemovedSkills(next: SkillsFile): Promise<SkillBot[]> {
    const removed = new Set(Object.keys(this.current.saved.skills).filter(id => !Object.hasOwn(next.skills, id)));
    if (removed.size === 0) return [];
    const policy = this.usePolicy();
    const bots = policy.bots();
    const usesRemoved = (ids: readonly string[]) => ids.some(id => removed.has(id));
    const users = new Set(bots.filter(bot => !bot.archived && usesRemoved(bot.skills ?? [])).map(bot => bot.id));
    for (const { botId, skills } of await policy.running()) {
      if (usesRemoved(skills)) users.add(botId);
    }
    const names = new Map(bots.map(({ id, name }) => [id, name]));
    return [...users].map(id => ({ id, name: names.get(id) ?? id }));
  }

  private view(): SkillsLibraryView {
    const bots = this.usePolicy().bots().filter(bot => !bot.archived);
    const entries = new Map<string, SkillEntryStatus | BrokenSkill>();
    for (const entry of [...this.committedStatus.skills, ...this.current.broken]) entries.set(entry.id, entry);
    const { skills } = this.current.saved;
    return {
      revision: this.revision(),
      skills: Object.keys(skills).sort().flatMap(id => {
        const stored = skills[id]!;
        const owner = stored.source;
        if (owner !== undefined && this.isPluginDisabled(owner.plugin)) return [];
        const entry = entries.get(id);
        if (entry === undefined) return [];
        const { source: _owner, ...skillSource } = stored;
        return [{
          ...entry,
          source: skillSource as SkillSource,
          ...(owner === undefined ? {} : { plugin: owner.plugin }),
          usedByBots: bots.filter(bot => bot.skills?.includes(id)).map(({ id, name }) => ({ id, name })),
        }];
      }),
    };
  }

  private async install(next: SkillsFile, sdkRevision: string, operation: InstallOperation): Promise<SkillsMutationResult> {
    let candidate: SkillsLibrary;
    try {
      candidate = probeLibrary(this.store.file, next, this.isPluginDisabled, 'id' in operation ? operation.id : undefined);
    } catch (error) {
      if (error instanceof SkillChangeError) return { ok: false, code: error.code, message: error.message };
      throw error;
    }

    const bots = await this.usersOfRemovedSkills(next);
    if (bots.length > 0) {
      return { ok: false, code: 'skill_in_use', bots, message: `Skills are in use by ${bots.map(bot => bot.name).join(', ')}` };
    }

    let receipt: ReturnType<SkillsDaemon['reloadSkills']>;
    try {
      receipt = this.daemon.reloadSkills(candidate.verified, sdkRevision);
    } catch (error) {
      if (isSkillRevisionConflict(error)) return revisionConflict;
      if ('id' in operation && error instanceof SkillError && error.skillId === operation.id) {
        return { ok: false, code: SKILL_ERROR_TO_REGISTRY_CODE[error.code], message: error.message };
      }
      if ('id' in operation && isSkillRegistryError(error) && error.skillId === operation.id) {
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }
    await this.persistAndPublish(candidate, receipt, operation.kind !== 'reload');
    return { ok: true, library: this.view() };
  }
}
