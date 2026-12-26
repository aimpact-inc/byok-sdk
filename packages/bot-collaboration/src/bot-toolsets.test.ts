import { afterEach, expect, it } from 'vitest';
import type { ExecutionTemplate } from '@byok-sdk/host';
import { HostLedger } from '@byok-sdk/host/node';
import { botLedgerOptions } from './compaction';
import { BotCollaboration, type BotOptions } from './host';
import { template } from './k4-fixtures.test-support';
import { testProviderOptions } from './provider-options.test-support';
import { teamSnapshot, withBotToolsets, type TeamSnapshotBot } from './rules/team';
import { applyModels } from './team';

const device = 'device';
const server = {
  executions: { submit: async () => ({}) },
  tasks: { offer: async () => undefined, deviceTerminal: async () => undefined, attempt: async () => undefined, cancel: async () => undefined },
  wakes: { pending: async () => [], schedule: async () => undefined, cancel: async () => undefined },
  enqueueAgentHomeProjection: async () => undefined,
  readAgentHomeProjection: async () => undefined,
} as unknown as ConstructorParameters<typeof BotCollaboration>[0];

let ledger: HostLedger | undefined;
let host: BotCollaboration | undefined;
afterEach(async () => {
  await host?.close();
  ledger?.close();
  host = ledger = undefined;
});

function open(options: Partial<BotOptions> = {}): BotCollaboration {
  ledger ??= new HostLedger(':memory:', 'tenant', botLedgerOptions);
  host = new BotCollaboration(server, ledger, {
    ...testProviderOptions(), botId: 'main', execution: template(device), team: 'external', persona: 'external',
    connector: { start: () => {} }, dreaming: false, ...options,
  });
  return host;
}

function row(id: string, fields: Partial<TeamSnapshotBot> = {}): TeamSnapshotBot {
  return { id, name: id, role: 'Helper', persona: `Persona ${id}`, model: 'default', mainBot: id === 'main', ...fields };
}

function withTemplateToolsets(...requiredToolsets: string[]): ExecutionTemplate {
  const base = template(device);
  return { ...base, payload: { ...base.payload, requiredToolsets } };
}

it('keeps per-Bot toolsets on a shared Pi model after refresh and persona edits, including in future Turn offers', async () => {
  const bot = open({ models: { default: template(device) } });
  const main = row('main', { profileRevision: '1', skills: ['review'], toolsets: ['quotes.read'] });
  const peer = row('peer', { profileRevision: '1' });
  await bot.applyTeam({ revision: 1, bots: [main, peer] });
  await bot.personaReady('main', '1');
  await bot.personaReady('peer', '1');
  const frozen = await bot.input('before', 'Read quotes', { threadId: bot.mainThreadId('main') });
  const earlier = bot.core.intent(frozen)?.execution;
  expect(earlier?.payload).toMatchObject({ requiredSkills: ['review'], requiredToolsets: ['quotes.read'] });

  const assertNextOffers = async (key: string) => {
    const selected = await bot.input(`${key}-main`, 'Read quotes', { threadId: bot.mainThreadId('main') });
    const unselected = await bot.input(`${key}-peer`, 'Write a summary', { threadId: bot.mainThreadId('peer') });
    expect(bot.core.intent(selected)?.execution.payload.requiredToolsets).toEqual(['quotes.read']);
    expect(bot.core.intent(unselected)?.execution.payload).toBeDefined();
    expect(bot.core.intent(unselected)?.execution.payload).not.toHaveProperty('requiredToolsets');
    expect(bot.core.intent(frozen)?.execution).toEqual(earlier);
  };
  await bot.setModels({ default: template('refreshed-device') });
  await assertNextOffers('refresh');
  await bot.applyTeam({ revision: 2, bots: [{ ...main, profileRevision: '2', persona: 'Updated persona' }, peer] });
  await bot.personaReady('main', '2');
  await assertNextOffers('persona');
});

it('omits empty toolsets from the Bot, execution, and snapshot identity, and requires a new Host profile revision to clear a selection', async () => {
  const bot = open();
  const main = row('main', { profileRevision: '1', toolsets: ['quotes.read'] });
  await bot.applyTeam({ revision: 1, bots: [main] });
  const before = bot.snapshot();
  await expect(bot.applyTeam({ revision: 2, bots: [{ ...main, toolsets: [] }] })).rejects.toThrow('needs a newer profile revision');
  expect(bot.snapshot()).toEqual(before);

  const next = row('main', { profileRevision: '2' });
  await bot.applyTeam({ revision: 2, bots: [{ ...next, toolsets: [] }] });
  const cleared = bot.snapshot().team.bots.main!;
  expect(cleared).not.toHaveProperty('toolsets');
  expect(cleared.execution.payload).not.toHaveProperty('requiredToolsets');
  await bot.applyTeam({ revision: 2, bots: [next] });
});

it('validates snapshot toolsets and composes a template-first union within the protocol limit', () => {
  const sixteen = Array.from({ length: 16 }, (_, i) => `tool-${i}`);
  for (const invalid of ['quotes.read', ['../unsafe'], ['quotes.read', 'quotes.read'], [...sixteen, 'extra', 'overflow']]) {
    expect(() => teamSnapshot({ revision: 1, bots: [{ ...row('main'), toolsets: invalid }] })).toThrow('Invalid team snapshot Bot toolsets');
  }
  const base = withTemplateToolsets(...sixteen);
  expect(withBotToolsets(base, ['extra', 'tool-0']).payload.requiredToolsets).toEqual([...sixteen, 'extra']);
  expect(withBotToolsets(withTemplateToolsets(), undefined).payload).not.toHaveProperty('requiredToolsets');
});

it.each(['K8', 'Host'] as const)('keeps stored Bot toolsets across a missing model in %s persona mode and restores them when the model returns', async mode => {
  const bot = open({ persona: mode === 'Host' ? 'external' : undefined });
  const profile = mode === 'Host' ? { profileRevision: '1' } : {};
  const main = row('main', profile);
  await bot.applyTeam({ revision: 1, bots: [main] });
  const update = mode === 'Host' ? { ...main, profileRevision: '2' } : main;

  await bot.setModels({ spare: template(device) });
  await bot.applyTeam({ revision: 2, bots: [{ ...update, toolsets: ['quotes.read', 'quotes.trade'] }] });
  expect(bot.snapshot().team.bots.main).toMatchObject({ revision: '2', toolsets: ['quotes.read', 'quotes.trade'] });
  expect(bot.snapshot().team.bots.main?.execution.payload).not.toHaveProperty('requiredToolsets');
  await bot.setModels({ default: template(device) });
  expect(bot.snapshot().team.bots.main?.execution.payload.requiredToolsets).toEqual(['quotes.read', 'quotes.trade']);
});

it('stages every Bot execution before applying a model refresh', async () => {
  const seventeen = Array.from({ length: 17 }, (_, i) => `tool-${i}`);
  const bot = open();
  await bot.applyTeam({ revision: 1, bots: [row('a', { profileRevision: '1' }), row('b', { profileRevision: '1', toolsets: ['quotes.read'] })] });
  const state = bot.snapshot();
  const next = { default: withTemplateToolsets(...seventeen) };
  await expect(bot.setModels(next)).rejects.toThrow('Bot execution requiredToolsets invalid');
  expect(bot.snapshot()).toEqual(state);
  const draft = structuredClone(state);
  expect(() => applyModels(draft, next)).toThrow('Bot execution requiredToolsets invalid');
  expect(draft).toEqual(state);
});
