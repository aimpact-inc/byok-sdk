import { createHash } from 'node:crypto';
import {
  SkillRegistry, SkillRegistryError, SkillRevisionConflictError,
  type Daemon, type SkillEntryStatus, type SkillRegistryErrorCode, type SkillRegistryStatus, type SkillSource,
} from '@byok-sdk/client';
import { CONFIGURED_SKILLS_MAX_ITEMS } from '@byok-sdk/protocol';
import { CLOUDFLARE_CLI_SKILL_ID } from '../../watch/cf-cli.ts';
import { isPluginEntrySource, isRecord } from './mcp-store.ts';
import { SkillsDamagedError, type SkillsFile, type StoredSkillEntry, type skillsStore } from './skills-store.ts';
import type { PluginEntrySource, SkillFolderParams, BrokenSkill, RemoveSkillParams, SkillBot,
  SkillsLibraryView, SkillsMutationResult, SkillsRevisionConflict, SkillsSelectionRefusal,
} from './types.ts';

export type SkillsDaemon = Pick<Daemon, 'reloadSkills'> & { status(): Pick<ReturnType<Daemon['status']>, 'skills'> };
type SkillsStore = ReturnType<typeof skillsStore>;

export interface SkillsUsePolicy {
  bots(): readonly (SkillBot & { readonly archived: boolean; readonly skills?: readonly string[] })[];
  active(): readonly { readonly botId: string; readonly skills: readonly string[] }[];
  /** Open Turns only (excluding idle Bot selections); defaults to `active()`. */
  openTurns?(): readonly { readonly botId: string; readonly skills: readonly string[] }[];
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
  invalid_config: 'damaged',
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
  pack_not_installed: 'missing',
  pack_corrupt: 'invalid',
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
  if (!isRecord(entry) || !Object.hasOwn(entry, 'source')) return { sdkSource: entry };
  if (!isPluginEntrySource(entry.source)) {
    throw new SkillsDamagedError(file, `Skill ${JSON.stringify(id)} has invalid source`);
  }
  const { source: owner, ...rest } = entry;
  return { sdkSource: rest, owner };
}

function probeSingleSkillFolder(id: string, source: unknown): SkillEntryStatus['source'] {
  // A network share is not a local folder, and probing it can contact the server.
  if (hasNetworkPathPrefix(source)) {
    throw new SkillRegistryError('path_unsafe', 'Choose a local skill folder.', { skillId: id });
  }
  // With no pack store configured, the SDK still validates the source but never resolves an installed pack.
  const entry = new SkillRegistry({ [id]: source as SkillSource }).snapshot().skills.get(id)!;
  if (entry.sourceKind !== 'directory') {
    throw new SkillRegistryError('unsupported_file_type', 'Choose a skill folder containing SKILL.md.', { skillId: id });
  }
  return entry.source;
}

function probeLibrary(
  file: string,
  saved: SkillsFile,
  changedId?: string,
  isPluginDisabled: (plugin: string) => boolean = () => false,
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
      if (!(error instanceof SkillRegistryError)) throw error;
      const status = probeFailure[error.code];
      if (status === 'unexpected') throw error;
      if (id === changedId) throw new SkillChangeError(error.code, error.message);
      if (status === 'damaged') throw new SkillsDamagedError(file, error.message, error);
      const message = error.code === 'pack_not_installed' ? 'Skill packs are unavailable in the desktop Skills library.' : error.message;
      broken.push({ id, status, code: error.code, message });
    }
  }
  return { saved, verified: Object.fromEntries(verified), broken };
}

export async function readSkillsLibrary(
  store: SkillsStore,
  isPluginDisabled: (plugin: string) => boolean = () => false,
): Promise<SkillsLibrary> {
  return probeLibrary(store.file, await store.read(), undefined, isPluginDisabled);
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
    private readonly isPluginDisabled: (plugin: string) => boolean = () => false,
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

  hasSkill(id: string): boolean {
    return Object.hasOwn(this.current.saved.skills, id);
  }

  ownerOf(id: string): PluginEntrySource | undefined {
    return this.current.saved.skills[id]?.source;
  }

  ownedByPlugin(plugin: string): readonly string[] {
    return Object.keys(this.current.saved.skills)
      .filter(id => this.current.saved.skills[id]?.source?.plugin === plugin)
      .sort();
  }

  isDisabledPluginSkill(id: string): boolean {
    const plugin = this.current.saved.skills[id]?.source?.plugin;
    return plugin !== undefined && this.isPluginDisabled(plugin);
  }

  skillStatus(id: string): 'verified' | 'missing' | 'invalid' | 'disabled' {
    if (this.isDisabledPluginSkill(id)) return 'disabled';
    if (Object.hasOwn(this.current.verified, id)) return 'verified';
    return this.current.broken.find(entry => entry.id === id)?.status ?? 'invalid';
  }

  totalSavedCountLocked(): number {
    return Object.keys(this.current.saved.skills).length;
  }

  probePluginSkill(id: string, dir: string): { readonly ok: true } | { readonly ok: false; readonly code: SkillRegistryErrorCode; readonly message: string } {
    if (id === CLOUDFLARE_CLI_SKILL_ID) {
      return { ok: false, code: 'invalid_skill_id', message: `Skill ${JSON.stringify(id)} uses an id that this app reserves` };
    }
    try {
      probeSingleSkillFolder(id, { path: dir });
      return { ok: true };
    } catch (error) {
      if (error instanceof SkillRegistryError) return { ok: false, code: error.code, message: error.message };
      throw error;
    }
  }

  openTurnUsersOfLocked(ids: readonly string[]): SkillBot[] {
    const target = new Set(ids);
    if (target.size === 0) return [];
    const policy = this.usePolicy();
    const bots = policy.bots();
    const uses = (selected: readonly string[]) => selected.some(id => target.has(id));
    const users = new Set<string>();
    for (const { botId, skills } of (policy.openTurns ?? policy.active)()) {
      if (uses(skills)) users.add(botId);
    }
    const names = new Map(bots.map(({ id, name }) => [id, name]));
    return [...users].map(id => ({ id, name: names.get(id) ?? id }));
  }

  /** Re-evaluates disabled plugin filtering and reloads the daemon without writing `skills.json` or refusing on Bot selections. */
  syncDisabledPlugins(): Promise<void> {
    return this.exclusive(() => this.syncDisabledPluginsLocked());
  }

  syncDisabledPluginsLocked(): void {
    const sdkRevision = this.daemon.status().skills.revision;
    const candidate = probeLibrary(this.store.file, this.current.saved, undefined, this.isPluginDisabled);
    const receipt = this.daemon.reloadSkills(candidate.verified, sdkRevision);
    const previousRevision = this.revision();
    this.current = candidate;
    this.committedStatus = receipt;
    if (this.revision() !== previousRevision) this.changed();
  }

  /** Replaces every Skill owned by `plugin` with `nextSkills` (empty removes them all). Caller holds `exclusive`. */
  async replacePluginSkillsLocked(
    plugin: string,
    nextSkills: readonly { readonly id: string; readonly path: string }[],
  ): Promise<void> {
    const skills: Record<string, StoredSkillEntry> = {};
    for (const [id, entry] of Object.entries(this.current.saved.skills)) {
      if (entry.source?.plugin !== plugin) skills[id] = entry;
    }
    for (const { id, path } of nextSkills) {
      skills[id] = { path, source: { plugin } };
    }
    const next: SkillsFile = { schemaVersion: 1, skills };
    const sdkRevision = this.daemon.status().skills.revision;
    const candidate = probeLibrary(this.store.file, next, undefined, this.isPluginDisabled);
    const receipt = this.daemon.reloadSkills(candidate.verified, sdkRevision);
    try {
      await this.store.write(next);
    } catch (writeError) {
      try {
        this.daemon.reloadSkills(this.current.verified, receipt.revision);
      } catch (rollbackError) {
        throw new AggregateError([writeError, rollbackError],
          `Skills library write failed: ${errorMessage(writeError)}. Rollback failed: ${errorMessage(rollbackError)}`);
      }
      throw writeError;
    }
    const previousRevision = this.revision();
    this.current = candidate;
    this.committedStatus = receipt;
    if (this.revision() !== previousRevision) this.changed();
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
    const unavailable = ids.filter(id => !Object.hasOwn(this.current.verified, id));
    if (unavailable.length === 0) return undefined;
    return { ok: false, code: 'skill_not_verified', ids: unavailable, message: 'The selected skills must verify.' };
  };

  private usersOf(removed: ReadonlySet<string>): SkillBot[] {
    if (removed.size === 0) return [];
    const policy = this.usePolicy();
    const bots = policy.bots();
    const usesRemoved = (ids: readonly string[]) => ids.some(id => removed.has(id));
    const users = new Set(bots.filter(bot => !bot.archived && usesRemoved(bot.skills ?? [])).map(bot => bot.id));
    for (const { botId, skills } of policy.active()) {
      if (usesRemoved(skills)) users.add(botId);
    }
    const names = new Map(bots.map(({ id, name }) => [id, name]));
    return [...users].map(id => ({ id, name: names.get(id) ?? id }));
  }

  private usersOfRemovedSkills(next: SkillsFile): SkillBot[] {
    return this.usersOf(new Set(Object.keys(this.current.saved.skills).filter(id => !Object.hasOwn(next.skills, id))));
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
      candidate = probeLibrary(this.store.file, next, 'id' in operation ? operation.id : undefined, this.isPluginDisabled);
    } catch (error) {
      if (error instanceof SkillChangeError) return { ok: false, code: error.code, message: error.message };
      throw error;
    }

    const bots = this.usersOfRemovedSkills(next);
    if (bots.length > 0) {
      return { ok: false, code: 'skill_in_use', bots, message: `Skills are in use by ${bots.map(bot => bot.name).join(', ')}` };
    }

    let receipt: ReturnType<SkillsDaemon['reloadSkills']>;
    try {
      receipt = this.daemon.reloadSkills(candidate.verified, sdkRevision);
    } catch (error) {
      if (error instanceof SkillRevisionConflictError) return revisionConflict;
      if ('id' in operation && error instanceof SkillRegistryError && error.skillId === operation.id) {
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }
    if (operation.kind !== 'reload') {
      try {
        await this.store.write(next);
      } catch (writeError) {
        try {
          this.daemon.reloadSkills(this.current.verified, receipt.revision);
        } catch (rollbackError) {
          throw new AggregateError([writeError, rollbackError],
            `Skills library write failed: ${errorMessage(writeError)}. Rollback failed: ${errorMessage(rollbackError)}`);
        }
        throw writeError;
      }
    }
    const previousRevision = this.revision();
    this.current = candidate;
    this.committedStatus = receipt;
    const library = this.view();
    if (library.revision !== previousRevision) this.changed();
    return { ok: true, library };
  }
}
