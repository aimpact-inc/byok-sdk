import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  canBotTakeEntry, HostStore, newBotDefaults, USER_BOT_SKILLS_MAX, USER_BOT_TOOLSETS_MAX, type BotEntryEligibility,
} from '../store/store.ts';
import type { BotProfile } from '../store/types.ts';

async function openStore() {
  const root = await mkdtemp(path.join(tmpdir(), 'plugin-bot-defaults-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'store.sqlite');
  let store = HostStore.open(file);
  onTestFinished(() => { try { store.close(); } catch { /* already closed */ } });
  return {
    get store() { return store; },
    reopen() { store.close(); store = HostStore.open(file); return store; },
  };
}

const bot = (id: string, model = 'full'): BotProfile => ({ id, name: id, role: 'Helper', persona: 'Concise.', model });
const eligibility: BotEntryEligibility = {
  supports: (_kind, model) => model === 'full',
  canAddToolset: () => true,
};
const canTake = (kind: 'skills' | 'toolsets', profile: BotProfile, id: string, current: readonly string[]) =>
  canBotTakeEntry(eligibility, kind, profile.model, current, id);
const notAddedTo = (store: HostStore, kind: 'skills' | 'toolsets', id: string) => store.roster().bots
  .filter(b => {
    const list = (kind === 'toolsets' ? b.toolsets : b.skills) ?? [];
    return !list.includes(id) && !canBotTakeEntry(eligibility, kind, b.model, list, id);
  })
  .map(b => b.id)
  .sort();

describe('HostStore plugin Bot defaults (GO-3: no skip rows, single eligibility rule)', () => {
  it('seeds once across restarts and updates, starts fresh after remove, and computes notAddedTo for full/unsupported Bots only', async () => {
    const f = await openStore();
    const fullSkills = Array.from({ length: USER_BOT_SKILLS_MAX }, (_, i) => `m-skill-${i}`);
    const fullToolsets = Array.from({ length: USER_BOT_TOOLSETS_MAX }, (_, i) => `m-tool-${i}`);

    f.store.saveBot(bot('bot-ok', 'full'), () => {});
    f.store.saveBot(bot('bot-drop', 'full'), () => {});
    f.store.saveBot({ ...bot('bot-full', 'full'), skills: fullSkills, toolsets: fullToolsets }, () => {});
    f.store.saveBot(bot('bot-basic', 'basic'), () => {});

    expect(f.store.seedPluginDefaults({ skillIds: ['s1'], toolsetIds: ['t1'] }, canTake)).toBeDefined();
    expect(f.store.bots().find(b => b.id === 'bot-ok')).toMatchObject({ skills: ['s1'], toolsets: ['t1'] });
    expect(f.store.bots().find(b => b.id === 'bot-full')?.skills).not.toContain('s1');
    expect(f.store.bots().find(b => b.id === 'bot-basic')?.skills).toBeUndefined();

    // Owner manually removes s1 and t1 from bot-drop.
    f.store.saveBot({ ...bot('bot-drop', 'full'), skills: [], toolsets: [] }, () => {});
    expect(notAddedTo(f.store, 'skills', 's1')).toEqual(['bot-basic', 'bot-full']);
    expect(notAddedTo(f.store, 'toolsets', 't1')).toEqual(['bot-basic', 'bot-full']);

    // Restart + update bringing s2/t2: s1/t1 stay off bot-drop, s2/t2 added once.
    const reopened = f.reopen();
    expect(reopened.seedPluginDefaults({ skillIds: ['s1'], toolsetIds: ['t1'] }, canTake)).toBeUndefined();
    reopened.seedPluginDefaults({ skillIds: ['s1', 's2'], toolsetIds: ['t1', 't2'] }, canTake);
    expect(reopened.bots().find(b => b.id === 'bot-drop')).toMatchObject({ skills: ['s2'], toolsets: ['t2'] });

    // Remove clears entries and markers; re-seeding starts fresh.
    reopened.detachBotEntries(['s1', 's2'], ['t1', 't2'], { clearMarkers: true });
    expect(reopened.bots().find(b => b.id === 'bot-ok')?.skills).toBeUndefined();
    reopened.seedPluginDefaults({ skillIds: ['s1'], toolsetIds: ['t1'] }, canTake);
    expect(reopened.bots().find(b => b.id === 'bot-drop')).toMatchObject({ skills: ['s1'], toolsets: ['t1'] });
  });

  it('leaves out a plugin server that clashes with a toolset picked on the create card', () => {
    const clash: BotEntryEligibility = { ...eligibility, canAddToolset: (current, id) => !(id === 'linear' && current.includes('my-linear')) };
    expect(newBotDefaults(clash, ['product'], { toolsetIds: ['docs', 'linear'], skillIds: ['s1'] }, 'full', { toolsets: ['my-linear'], skills: [] }))
      .toEqual({ toolsets: ['my-linear', 'product', 'docs'], skills: ['s1'] });
  });
});
