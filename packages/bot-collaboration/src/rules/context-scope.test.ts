import { describe, expect, it } from 'vitest';
import {
  CROSS_BOT_RESOURCE_POLICIES,
  DEFAULT_CROSS_BOT_RESOURCE_POLICY,
  assertCrossBotResourcePolicy,
  projectPeerResources,
  projectRosterEntry,
  type ContextBotResource,
  type CrossBotResourcePolicy,
  type RosterBotInput,
} from './context-scope';

const SECRET_PATH = '/Users/alice/private-vault/taxes-2026';
const FILE_PATH = '/Users/alice/.byok/bots/analyst/files/earnings.pdf';

const RESOURCES: readonly ContextBotResource[] = [
  { id: 'res-folder', name: 'Research Folder', kind: 'folder', path: SECRET_PATH, access: 'write', available: true },
  { id: 'res-file', name: 'earnings.pdf', kind: 'file', path: FILE_PATH, access: 'read', available: false },
];

const SELF_BOT: RosterBotInput = {
  id: 'analyst',
  name: 'Analyst',
  role: 'Analyzes filings',
  mainBot: true,
  workspace: {
    resources: RESOURCES,
    confirmableActions: ['send_message', 'publish_note'],
    secrets: { POLYGON_API_KEY: 'in_worker', FINNHUB_TOKEN: 'in_custody' },
  },
};

const PEER_BOT: RosterBotInput = {
  id: 'writer',
  name: 'Writer',
  role: 'Drafts reports',
  mainBot: false,
  workspace: {
    resources: [
      { id: 'res-peer', name: 'Drafts', kind: 'folder', path: '/Users/alice/secret-drafts', access: 'write', available: true },
    ],
    confirmableActions: ['publish_post'],
    secrets: { CLOUDFLARE_TOKEN: 'in_worker' },
  },
};

describe('context-scope cross-Bot resource policy & roster projection', () => {
  it('exposes a closed policy set with default omit and fails closed on unknown policies', () => {
    expect(CROSS_BOT_RESOURCE_POLICIES).toEqual(['omit', 'name-only']);
    expect(Object.isFrozen(CROSS_BOT_RESOURCE_POLICIES)).toBe(true);
    expect(DEFAULT_CROSS_BOT_RESOURCE_POLICY).toBe('omit');
    expect(assertCrossBotResourcePolicy('omit')).toBe('omit');
    expect(assertCrossBotResourcePolicy('name-only')).toBe('name-only');

    for (const invalid of ['include', 'full', 'all', '', null, undefined, 42, {}]) {
      expect(() => assertCrossBotResourcePolicy(invalid)).toThrow('Invalid cross-Bot resource policy');
    }
  });

  it('preserves exact { id, name, role, mainBot } when workspace is absent and still validates policy', () => {
    const plain: RosterBotInput = { id: 'plain', name: 'Plain', role: 'Helper', mainBot: false };
    expect(projectRosterEntry(plain, 'plain')).toEqual({ id: 'plain', name: 'Plain', role: 'Helper', mainBot: false });
    expect(Object.keys(projectRosterEntry(plain, 'other', 'name-only'))).toEqual(['id', 'name', 'role', 'mainBot']);
    expect(() => projectRosterEntry(plain, 'plain', 'include' as unknown as CrossBotResourcePolicy)).toThrow('Invalid cross-Bot resource policy');
  });

  it('strips path and secrets from the self Bot while keeping safe self resource metadata', () => {
    const projected = projectRosterEntry(SELF_BOT, 'analyst', 'omit');
    expect(projected).toEqual({
      id: 'analyst',
      name: 'Analyst',
      role: 'Analyzes filings',
      mainBot: true,
      resources: [
        { id: 'res-folder', name: 'Research Folder', kind: 'folder', access: 'write', available: true },
        { id: 'res-file', name: 'earnings.pdf', kind: 'file', access: 'read', available: false },
      ],
      confirmableActions: ['send_message', 'publish_note'],
    });
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain(SECRET_PATH);
    expect(serialized).not.toContain(FILE_PATH);
    expect(serialized).not.toContain('secrets');
    expect(serialized).not.toContain('POLYGON_API_KEY');
    expect(serialized).not.toContain('FINNHUB_TOKEN');
  });

  it('omits peer resources and confirmableActions by default (omit policy)', () => {
    const projected = projectRosterEntry(PEER_BOT, 'analyst');
    expect(projected).toEqual({ id: 'writer', name: 'Writer', role: 'Drafts reports', mainBot: false });
    expect(projectPeerResources(PEER_BOT.workspace?.resources)).toBeUndefined();
    expect(projectPeerResources(PEER_BOT.workspace?.resources, 'omit')).toBeUndefined();
  });

  it('projects peer resources strictly as { name, kind } and action names under name-only, stripping path/id/access/available/secrets', () => {
    const projected = projectRosterEntry(PEER_BOT, 'analyst', 'name-only');
    expect(projected).toEqual({
      id: 'writer',
      name: 'Writer',
      role: 'Drafts reports',
      mainBot: false,
      resources: [{ name: 'Drafts', kind: 'folder' }],
      confirmableActions: ['publish_post'],
    });
    expect(projectPeerResources(PEER_BOT.workspace?.resources, 'name-only')).toEqual([{ name: 'Drafts', kind: 'folder' }]);
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain('/Users/alice/secret-drafts');
    expect(serialized).not.toContain('res-peer');
    expect(serialized).not.toContain('access');
    expect(serialized).not.toContain('available');
    expect(serialized).not.toContain('secrets');
    expect(serialized).not.toContain('CLOUDFLARE_TOKEN');
  });

  it('drops stray runtime properties on resources and fails closed in projectPeerResources', () => {
    const withStray = [
      { id: 'r1', name: 'Notes', kind: 'folder' as const, path: SECRET_PATH, secretToken: 'sk-live-secret' } as ContextBotResource,
    ];
    const selfProjected = projectRosterEntry({ ...SELF_BOT, workspace: { resources: withStray } }, 'analyst', 'name-only');
    const peerProjected = projectRosterEntry({ ...PEER_BOT, workspace: { resources: withStray } }, 'analyst', 'name-only');
    expect(JSON.stringify(selfProjected)).not.toContain('sk-live-secret');
    expect(JSON.stringify(selfProjected)).not.toContain(SECRET_PATH);
    expect(JSON.stringify(peerProjected)).not.toContain('sk-live-secret');
    expect(JSON.stringify(peerProjected)).not.toContain(SECRET_PATH);
    expect(() => projectPeerResources(withStray, 'full' as unknown as CrossBotResourcePolicy)).toThrow('Invalid cross-Bot resource policy');
  });
});
