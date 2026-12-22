import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { HostStore, USER_BOT_SKILLS_MAX, USER_BOT_TOOLSETS_MAX } from '../store/store.ts';
import type { BotProfile } from '../store/types.ts';

async function openStore() {
  const root = await mkdtemp(path.join(tmpdir(), 'plugin-bot-defaults-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'store.sqlite');
  let store = HostStore.open(file);
  onTestFinished(() => {
    try { store.close(); } catch { /* already closed */ }
  });
  return {
    file,
    get store() { return store; },
    reopen() {
      store.close();
      store = HostStore.open(file);
      return store;
    },
  };
}

const botProfile = (id: string, model = 'full'): BotProfile => ({
  id, name: id, role: 'Helper', persona: 'Concise.', model,
});

const supportsFull = (bot: BotProfile) => bot.model === 'full';

describe('HostStore plugin Bot defaults (meta markers, no schema change)', () => {
  it('seeds Skills and connected toolsets onto all eligible Bots once and leaves user removals off across restarts', async () => {
    const f = await openStore();
    f.store.saveBot(botProfile('bot-a'), () => {});
    f.store.saveBot(botProfile('bot-b'), () => {});

    expect(f.store.seedPluginDefaults('skills', ['s1'], { supports: supportsFull })).toBeDefined();
    expect(f.store.seedPluginDefaults('toolsets', ['t1'], { supports: supportsFull })).toBeDefined();
    expect(f.store.bots().find(b => b.id === 'bot-a')).toMatchObject({ skills: ['s1'], toolsets: ['t1'] });
    expect(f.store.bots().find(b => b.id === 'bot-b')).toMatchObject({ skills: ['s1'], toolsets: ['t1'] });

    // Owner takes s1 and t1 off bot-a.
    f.store.saveBot({ ...botProfile('bot-a'), skills: [], toolsets: [] }, () => {});
    expect(f.store.bots().find(b => b.id === 'bot-a')?.skills).toBeUndefined();
    expect(f.store.bots().find(b => b.id === 'bot-a')?.toolsets).toBeUndefined();

    // Restart: reopening the store and seeding again must not re-add them to bot-a.
    const reopened = f.reopen();
    expect(reopened.seedPluginDefaults('skills', ['s1'], { supports: supportsFull })).toBeUndefined();
    expect(reopened.seedPluginDefaults('toolsets', ['t1'], { supports: supportsFull })).toBeUndefined();
    expect(reopened.bots().find(b => b.id === 'bot-a')?.skills).toBeUndefined();
    expect(reopened.bots().find(b => b.id === 'bot-a')?.toolsets).toBeUndefined();
    expect(reopened.bots().find(b => b.id === 'bot-b')).toMatchObject({ skills: ['s1'], toolsets: ['t1'] });
    // User removal is NOT reported as skipped/notAddedTo.
    expect(reopened.pluginDefaultSkippedBots('skills', 's1')).toEqual([]);
    expect(reopened.pluginDefaultSkippedBots('toolsets', 't1')).toEqual([]);
  });

  it('adds only NEW entries on update while keeping removed older entries off, and starts fresh after remove', async () => {
    const f = await openStore();
    f.store.saveBot(botProfile('bot-a'), () => {});
    f.store.seedPluginDefaults('skills', ['s1'], { supports: supportsFull });
    f.store.seedPluginDefaults('toolsets', ['t1'], { supports: supportsFull });

    // Owner removes s1 and t1 from bot-a.
    f.store.saveBot({ ...botProfile('bot-a'), skills: [], toolsets: [] }, () => {});

    // Plugin update brings s2 and t2 alongside s1 and t1 (clearMarkers: false).
    f.store.seedPluginDefaults('skills', ['s1', 's2'], { supports: supportsFull });
    f.store.seedPluginDefaults('toolsets', ['t1', 't2'], { supports: supportsFull });
    expect(f.store.bots().find(b => b.id === 'bot-a')).toMatchObject({ skills: ['s2'], toolsets: ['t2'] });

    // Plugin remove detaches entries AND clears markers.
    f.store.detachBotEntries(['s1', 's2'], ['t1', 't2'], { clearMarkers: true });
    expect(f.store.bots().find(b => b.id === 'bot-a')?.skills).toBeUndefined();
    expect(f.store.bots().find(b => b.id === 'bot-a')?.toolsets).toBeUndefined();

    // Re-installing later starts fresh and adds s1 and t1 again.
    f.store.seedPluginDefaults('skills', ['s1'], { supports: supportsFull });
    f.store.seedPluginDefaults('toolsets', ['t1'], { supports: supportsFull });
    expect(f.store.bots().find(b => b.id === 'bot-a')).toMatchObject({ skills: ['s1'], toolsets: ['t1'] });
  });

  it('skips full Bots and unsupported-model Bots, reports them in pluginDefaultSkippedBots, and clears skips on manual add or archive', async () => {
    const f = await openStore();
    const fullSkills = Array.from({ length: USER_BOT_SKILLS_MAX }, (_, i) => `m-skill-${i}`);
    const fullToolsets = Array.from({ length: USER_BOT_TOOLSETS_MAX }, (_, i) => `m-tool-${i}`);

    f.store.saveBot(botProfile('bot-ok', 'full'), () => {});
    f.store.saveBot({ ...botProfile('bot-full', 'full'), skills: fullSkills, toolsets: fullToolsets }, () => {});
    f.store.saveBot(botProfile('bot-basic', 'basic'), () => {});
    f.store.saveBot(botProfile('bot-manual-drop', 'full'), () => {});

    f.store.seedPluginDefaults('skills', ['p-skill'], { supports: supportsFull });
    f.store.seedPluginDefaults('toolsets', ['p-tool'], { supports: supportsFull });

    // Owner manually removes p-skill and p-tool from bot-manual-drop.
    f.store.saveBot({ ...botProfile('bot-manual-drop', 'full'), skills: [], toolsets: [] }, () => {});

    expect(f.store.bots().find(b => b.id === 'bot-ok')).toMatchObject({ skills: ['p-skill'], toolsets: ['p-tool'] });
    expect(f.store.bots().find(b => b.id === 'bot-full')?.skills).not.toContain('p-skill');
    expect(f.store.bots().find(b => b.id === 'bot-basic')?.skills).toBeUndefined();

    // Skipped list contains ONLY full + unsupported Bots, NOT bot-manual-drop.
    expect(f.store.pluginDefaultSkippedBots('skills', 'p-skill')).toEqual(['bot-basic', 'bot-full']);
    expect(f.store.pluginDefaultSkippedBots('toolsets', 'p-tool')).toEqual(['bot-basic', 'bot-full']);

    // Freeing a slot and manually adding p-skill to bot-full clears its skip marker.
    f.store.saveBot({ ...botProfile('bot-full', 'full'), skills: [...fullSkills.slice(1), 'p-skill'] }, () => {});
    expect(f.store.pluginDefaultSkippedBots('skills', 'p-skill')).toEqual(['bot-basic']);

    // Archiving bot-basic removes it from skipped list too.
    f.store.archiveBot('bot-basic');
    expect(f.store.pluginDefaultSkippedBots('skills', 'p-skill')).toEqual([]);
    expect(f.store.pluginDefaultSkippedBots('toolsets', 'p-tool')).toEqual(['bot-full']);

    // Removing the plugin clears remaining skip markers.
    f.store.detachBotEntries(['p-skill'], ['p-tool'], { clearMarkers: true });
    expect(f.store.pluginDefaultSkippedBots('toolsets', 'p-tool')).toEqual([]);
  });

  it('records skips for newly created Bots via recordPluginDefaultSkips', async () => {
    const f = await openStore();
    f.store.saveBot(botProfile('new-basic', 'basic'), () => {});
    f.store.recordPluginDefaultSkips('new-basic', { skills: ['s1'], toolsets: ['t1'] });
    expect(f.store.pluginDefaultSkippedBots('skills', 's1')).toEqual(['new-basic']);
    expect(f.store.pluginDefaultSkippedBots('toolsets', 't1')).toEqual(['new-basic']);
  });
});
