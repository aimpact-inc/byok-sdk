import { createHash } from 'node:crypto';
import { SkillError, Skills } from '@byok-sdk/device';
import type { SkillEntryStatus, SkillRegistryStatus, SkillReloadReceipt, SkillSource } from '@byok-sdk/runtime';

function revisionOf(skills: readonly SkillEntryStatus[]): string {
  return createHash('sha256').update(JSON.stringify(skills.map(({ id, contentHash }) => [id, contentHash]))).digest('hex');
}

function buildStatus(sources: Readonly<Record<string, SkillSource>> | undefined): SkillRegistryStatus {
  const entries: SkillEntryStatus[] = [];
  const configuredSkills = Object.keys(sources ?? {}).sort();
  for (const id of configuredSkills) {
    const source = sources![id]!;
    const lib = new Skills();
    lib.pin(id, source.path);
    const pinned = lib.snapshot().get(id as never);
    if (pinned === undefined) {
      throw new SkillError('io', `Skill ${JSON.stringify(id)} could not be pinned`, { skillId: id });
    }
    entries.push({
      id: pinned.id,
      name: pinned.name,
      description: pinned.description,
      source,
      contentHash: pinned.contentHash,
      status: 'verified',
    });
  }
  return { revision: revisionOf(entries), configuredSkills, skills: entries };
}

export class TestSkillRegistry {
  #current: SkillRegistryStatus;

  constructor(initial: Readonly<Record<string, SkillSource>> = {}) {
    this.#current = buildStatus(initial);
  }

  status(): SkillRegistryStatus {
    return this.#current;
  }

  reload(skills: Readonly<Record<string, SkillSource>> | undefined, expectedRevision: string): SkillReloadReceipt {
    const previousRevision = this.#current.revision;
    if (expectedRevision !== previousRevision) {
      const error = new Error(`Expected skill library revision ${expectedRevision}, got ${previousRevision}`);
      error.name = 'SkillRevisionConflictError';
      throw error;
    }
    const next = buildStatus(skills);
    const changed = next.revision !== previousRevision;
    this.#current = next;
    return { previousRevision, ...next, changed };
  }
}
