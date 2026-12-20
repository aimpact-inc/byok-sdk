import { CONFIGURED_SKILLS_MAX_ITEMS } from '@byok-sdk/protocol';
import type { SkillRegistryStatus, SkillReloadReceipt, SkillSource } from '../types.js';
import type { CompositionGenerationParticipant } from './generation.js';

/** The part of the daemon {@link pluginDaemonSkillsParticipant} calls. A `Daemon` satisfies it. */
export interface PluginSkillsDaemon {
  status(): { readonly skills: SkillRegistryStatus };
  reloadSkills(skills: Record<string, SkillSource>, expectedRevision: string): SkillReloadReceipt;
}

/** Raised by {@link pluginDaemonSkillsParticipant} when a generation's Skills cannot join the Host's own. */
export class PluginDaemonSkillsError extends Error {
  constructor(readonly code: 'manifest_cross_plugin_conflict' | 'skill_registry_capacity_exceeded', message: string) {
    super(message);
    this.name = 'PluginDaemonSkillsError';
  }
}

/**
 * Publishes each generation's Skills through `DaemonConfig.skills`: the
 * Host's own Skills plus the compiled `daemonSkills`, which point into the
 * snapshot store. List it after `pluginSnapshotStoreParticipant()`, which
 * writes those folders.
 *
 * `prepare` refuses a plugin Skill ID the Host also uses and a set larger
 * than `CONFIGURED_SKILLS_MAX_ITEMS`, and records the daemon's revision.
 * `commit` is the only place that calls `reloadSkills`, with that revision:
 * if the Host changed the daemon's Skills since, or the registry refuses a
 * Skill, the reload throws, the daemon keeps its Skills and the publish fails.
 * `rollback` reloads the Skills the daemon had before.
 *
 * @param options.hostSkills The Host's own Skills when a publish starts; their
 *   IDs are the policy's `reservedHostSkillIds`.
 */
export function pluginDaemonSkillsParticipant(options: {
  readonly daemon: PluginSkillsDaemon;
  readonly hostSkills: () => Readonly<Record<string, SkillSource>>;
}): CompositionGenerationParticipant {
  const { daemon } = options;
  return {
    name: 'daemon-skills',
    async prepare(next) {
      const skills: Record<string, SkillSource> = { ...options.hostSkills() };
      for (const [id, source] of Object.entries(next.profile.daemonSkills)) {
        if (Object.hasOwn(skills, id)) {
          throw new PluginDaemonSkillsError('manifest_cross_plugin_conflict', `${id} is both a Host Skill and a plugin Skill`);
        }
        skills[id] = source;
      }
      const count = Object.keys(skills).length;
      if (count > CONFIGURED_SKILLS_MAX_ITEMS) {
        throw new PluginDaemonSkillsError('skill_registry_capacity_exceeded',
          `the daemon holds at most ${CONFIGURED_SKILLS_MAX_ITEMS} Skills; this generation has ${count}`);
      }
      const before = daemon.status().skills;
      const previous = Object.fromEntries(before.skills.map(skill => [skill.id, skill.source]));
      let committed: string | undefined;
      return {
        commit: async () => {
          const receipt = daemon.reloadSkills(skills, before.revision);
          if (receipt.changed) committed = receipt.revision;
        },
        rollback: async () => {
          if (committed === undefined) return;
          daemon.reloadSkills(previous, committed);
          committed = undefined;
        },
        discard: async () => {},
      };
    },
  };
}
