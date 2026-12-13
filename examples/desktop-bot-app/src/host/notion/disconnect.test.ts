import { expect, it } from 'vitest';
import { HostStore } from '../store/store.ts';
import { createNotionDomain } from './domain.ts';
import { NotionService } from './service.ts';

// An unsuccessful revocation can leave the device either signed in or already disconnected.
it.each(['connected', 'none'] as const)('checks local state (%s) before clearing mappings after a failed Notion disconnect', async state => {
  const store = HostStore.open(':memory:');
  const service = new NotionService({
    store, serverUrl: 'https://notion.invalid/mcp', productName: 'BYOK',
    oauth: {
      status: async () => state,
      disconnect: async () => { throw new Error('revocation unavailable'); },
      connect: async () => { throw new Error('unexpected connection'); },
      authorize: async () => { throw new Error('unexpected sign-in'); },
    },
    openUrl: () => {}, onAuth: () => {}, changed: () => {},
  });
  const { handlers } = createNotionDomain(service);
  try {
    store.saveBot({ id: 'b1', name: 'Research Bot', role: 'Research', persona: '', model: 'pi' }, () => {});
    store.setBotConnector('b1', 'notion', true);
    store.setNotionRoot('root');
    const receipt = store.setNotionSaved({ botId: 'b1', artifactKey: 'r1', kind: 'report' },
      { pageId: 'page', url: 'https://notion.invalid/page', rev: 1 });
    await expect(handlers['notion.disconnect'](undefined)).rejects.toThrow('revocation unavailable');
    const retained = state === 'connected';
    expect(store.notionRoot()).toBe(retained ? 'root' : undefined);
    expect(store.botConnectors('b1')).toEqual(retained ? ['notion'] : []);
    expect(await handlers['notion.saved']({ botId: 'b1' })).toEqual(retained ? [receipt] : []);
  } finally {
    await service.close();
    store.close();
  }
});
