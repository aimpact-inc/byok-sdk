import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { botId, cardId, claimId, personId, threadId, turnId, type CardView } from '@byok-sdk/bot-collaboration/next';
import { type ActionOutcome, type Approval, asksOf, type CardEnding, DIRECT_OWNER, type Step } from '@byok-sdk/bot-collaboration/next/rules';
import { MCP_SCHEMA_1_1_0, PLUGIN_SCHEMA_1_1_0 } from '@byok-sdk/device';
import type { Outcome } from '@byok-sdk/host/extensions';
import { tenantId } from '@byok-sdk/kernel';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { BotsStage } from '../../test/bots-stage.test-support.ts';
import { type ActionGroup, type CardFace, OWNER } from '../bots/contract.ts';
import { remoteSetupActions } from '../connect/remote-onboarding.ts';
import { installPluginActions } from '../plugins/creator.ts';
import { containsLocalFilesystemPath } from './card-sanitize.ts';
import type { ExtensionCardSubject, WatchSubject } from './card-types.ts';
import { cardActivity, cardItem } from './cards.ts';
import { createBotActions } from './create-bot.ts';

const BOT = botId('writer');
const THREAD = threadId('thread-1');
const PENDING: Step = { kind: 'pending', expiresAt: 9 };
const BY_OWNER: Approval = { by: { kind: 'owner' }, at: 4 };

const about = { thread: THREAD, turn: turnId('t1'), root: turnId('t1'), ofMain: true, authority: 'owner', audience: DIRECT_OWNER, owner: personId('owner') } as const;
const action = (name: string) => ({ name, contract: 'sha256:contract', repeatable: true });

function view(name: string, draft: object, ending?: CardEnding, summary = 'Do it'): CardView {
  const id = cardId('c1');
  return {
    card: { id, about, digest: 'sha256:0', proposal: { kind: 'action', action: action(name), target: { kind: 'no_account' }, summary, draft: JSON.stringify(draft) } },
    end: ending === undefined ? null : { card: id, at: 7, ending },
  };
}
const approved = (outcome: ActionOutcome, approval = BY_OWNER): CardEnding => ({ kind: 'approved', approval, outcome });

/** The actions of a feature that show this face. */
function group(names: readonly string[], face: (draft: never) => CardFace): ActionGroup {
  const never = async (): Promise<Outcome> => { throw new Error('nothing runs here'); };
  return {
    actions: names.map(name => ({
      definition: { about: { name, description: name, inputSchema: '{"type":"object"}' }, connector: null, repeatable: false, limitMs: 1_000 },
      check: () => null, run: never, find: never,
    })),
    offer: () => ({ names, draftChoices: {} }),
    face: ({ proposal }) => proposal.kind === 'action' ? face(JSON.parse(proposal.draft) as never) : null,
    guidance: null,
  };
}
const SECRET = group(['cloudflare_put_secret'], ({ name }: { readonly name: string }) => ({ subject: { kind: 'secret', name }, undoability: 'not-undoable' }));

/** Bots can be made here, and `bots` has the saved ones. */
function creator(bots: { readonly id: string }[] = [], deps: Partial<Parameters<typeof createBotActions>[0]> = {}) {
  const group = createBotActions({
    roster: { save: async profile => { bots.push(profile); }, setMode: async () => {} },
    store: { bots: () => bots as never },
    models: () => [{ id: 'claude', label: 'Claude Code', runtime: 'claude', keyProfile: false, mcpToolsets: true, skills: true, resources: true }],
    toolsets: { exclusive: async run => run(), checkBotToolsets: () => undefined, botToolsetIds: () => ['product-read'] },
    skills: { exclusive: async run => run(() => undefined), verifiedSkills: () => [{ id: 'deep-research', label: 'Deep Research' }] },
    toolLabels: () => new Map([['product-read', 'Product Data']]),
    changed: () => {},
    askedBy: async () => null,
    ...deps,
  });
  const call = (id: string, input: object, signal: AbortSignal) =>
    ({ tenant: tenantId('desktop'), id, key: `card-${id}`, input: JSON.stringify(input), credential: null, signal });
  return {
    group, bots,
    check: (input: object) => group.actions[0]!.check(JSON.stringify(input)),
    run: (id: string, input: object, signal = new AbortController().signal) => group.actions[0]!.run(call(id, input, signal)),
    find: (id: string, input: object) => group.actions[0]!.find(call(id, input, new AbortController().signal)),
  };
}
const RESEARCHER = {
  name: 'Researcher', role: 'Reads papers', persona: 'Concise with citations.', model: 'claude',
  tools: ['product-read', 'custom-mcp'], skills: ['deep-research', 'unknown-skill'], autonomy: 'observe',
};

describe('cards', () => {
  it('shows where an open card stands and how a card ended', () => {
    const secret = { name: 'DATA_API_KEY' };
    const open = (step: Step) => cardItem(view('cloudflare_put_secret', secret), step, [SECRET], BOT);
    const ended = (ending: CardEnding) => cardItem(view('cloudflare_put_secret', secret, ending), null, [SECRET], BOT);
    const lost = { kind: 'unknown', why: 'host_restarted', later: { kind: 'open' } } as const;

    expect(open(PENDING)).toMatchObject({ key: 'kc1', id: 'c1', phase: 'pending', expiresAt: 9 });
    expect(open(PENDING)).not.toHaveProperty('decidedAt');
    expect(open({ kind: 'approved', approval: BY_OWNER })).toMatchObject({ phase: 'starting', decidedAt: 4 });
    expect(open({ kind: 'acting', approval: BY_OWNER, claim: claimId('claim'), until: 5 })).toMatchObject({ phase: 'running', decidedAt: 4, deadlineAt: 5 });
    expect(ended({ kind: 'rejected' }).phase).toBe('rejected');
    expect(ended({ kind: 'expired' }).phase).toBe('expired');
    expect(ended(approved({ kind: 'done', result: '{}' }))).toMatchObject({ phase: 'succeeded', confirmedBy: 'owner' });
    expect(ended(approved({ kind: 'failed', error: 'It did not work' }))).toMatchObject({ phase: 'failed', error: 'It did not work' });
    expect(ended(approved({ kind: 'not_run', why: 'cancelled' })).phase).toBe('cancelled');
    expect(ended(approved({ kind: 'not_run', why: 'too_late' }))).toMatchObject({ phase: 'failed', error: expect.stringMatching(/^too_late:/) });
    expect(ended(approved({ ...lost, why: 'cancelled' }))).toMatchObject({ phase: 'unknown', runEnd: 'cancelled' });

    // It stays unknown until somebody learns more.
    const later = (report: Extract<Extract<ActionOutcome, { kind: 'unknown' }>['later'], { kind: 'learned' }>['report']) =>
      ended(approved({ ...lost, later: { kind: 'learned', at: 8, report } }));
    expect(ended(approved(lost))).toMatchObject({ phase: 'unknown', runEnd: 'restart' });
    expect(later({ kind: 'not_found_out' })).toMatchObject({ phase: 'unknown', runEnd: 'restart' });
    expect(later({ kind: 'done', result: '{}' })).toMatchObject({ phase: 'succeeded' });
    expect(later({ kind: 'done', result: '{}' })).not.toHaveProperty('runEnd');
    expect(later({ kind: 'failed', error: 'It did not happen' })).toMatchObject({ phase: 'failed', error: 'It did not happen' });
  });

  it('shows what the feature says of its action, and nothing of the draft of an action that nobody has', () => {
    const config: WatchSubject['config'] = {
      title: 'EUR above 1.2', source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } }, condition: { op: 'gt', value: 1.2 },
      every: 'release', window: 'source', sustain: 1, cooldown: '1d',
    };
    const watch: CardFace = { subject: { kind: 'watch', action: 'watch_pause', watchId: 'w1', config }, undoability: 'undoable' };
    const groups = [SECRET, group(['watch_pause'], () => watch)];
    expect(cardItem(view('watch_pause', {}), PENDING, groups, BOT)).toMatchObject(watch);
    expect(cardActivity(view('watch_pause', {}), PENDING, groups)).toEqual({ subject: 'watch', target: 'EUR above 1.2' });
    expect(cardItem(view('cloudflare_put_secret', { name: 'FX_KEY' }), PENDING, groups, BOT)).toMatchObject({ subject: { kind: 'secret', name: 'FX_KEY' }, undoability: 'not-undoable' });
    expect(cardActivity(view('cloudflare_put_secret', { name: 'FX_KEY' }), PENDING, groups)).toEqual({ subject: 'secret', target: 'FX_KEY' });

    // The watches are not in this build.
    const unknown = cardItem(view('watch_pause', { text: 'secret draft body' }), PENDING, [SECRET], BOT);
    expect(unknown).toMatchObject({ subject: { kind: 'unknown', action: 'watch_pause' }, undoability: 'unknown' });
    expect(JSON.stringify(unknown)).not.toContain('secret draft body');
    expect(cardActivity(view('watch_pause', {}), PENDING, [SECRET])).toEqual({ subject: 'unknown', target: 'watch_pause' });
  });

  it('shows a new Bot with the names of its model, tools and skills', () => {
    const { group } = creator();
    expect(cardItem(view('create_bot', RESEARCHER), PENDING, [group], BOT)).toMatchObject({
      phase: 'pending', undoability: 'undoable',
      subject: {
        kind: 'bot', name: 'Researcher', role: 'Reads papers', persona: 'Concise with citations.', autonomy: 'observe',
        model: { id: 'claude', label: 'Claude Code' },
        // One that is gone shows its id.
        tools: [{ id: 'product-read', label: 'Product Data' }, { id: 'custom-mcp', label: 'custom-mcp' }],
        skills: [{ id: 'deep-research', label: 'Deep Research' }, { id: 'unknown-skill', label: 'unknown-skill' }],
      },
    });
    expect(cardActivity(view('create_bot', RESEARCHER), PENDING, [group])).toEqual({ subject: 'bot', target: 'Researcher' });
  });

  it('shows the proposal of a rule, and which rule allowed an action', () => {
    const proposal: CardView = {
      card: { ...view('create_bot', {}).card, proposal: { kind: 'rule', action: action('create_bot'), target: { kind: 'no_account' }, reason: 'Confirmed create_bot twice' } },
      end: null,
    };
    expect(cardItem(proposal, PENDING, [creator().group], BOT)).toMatchObject({
      phase: 'pending', undoability: 'undoable', subject: { kind: 'rule_proposal', botId: 'writer', action: 'create_bot', reason: 'Confirmed create_bot twice' },
    });
    expect(cardActivity(proposal, PENDING, [])).toEqual({ subject: 'rule_proposal', target: 'create_bot' });

    const byRule = approved({ kind: 'done', result: null }, { by: { kind: 'rule', scope: { kind: 'bot', bot: BOT } }, at: 4 });
    expect(cardItem(view('cloudflare_put_secret', { name: 'FX_KEY' }, byRule), null, [SECRET], BOT)).toMatchObject({
      phase: 'succeeded', confirmedBy: 'rule', confirmedRuleId: '["writer","cloudflare_put_secret",null]',
    });
  });

  it('shows an extension only when the owner sees all that he confirms, and never a local path', () => {
    const name = 'example-renewals/save_local_report';
    const draft = { reportId: 'r1', rev: 2, format: 'markdown' };
    const good: ExtensionCardSubject = {
      kind: 'extension', extensionId: 'example-renewals', action: name, title: 'Save renewal report locally', target: 'r1-rev2-0123456789abcdef.md',
      report: { reportId: 'r1', rev: 2 }, fields: [{ label: 'Format', value: 'markdown' }, { label: 'Destination', value: 'Local exports' }],
      risk: 'medium', resultSummary: 'Saved r1 rev 2 (r1-rev2-0123456789abcdef.md)',
    };
    const shown = (subject: CardFace['subject'], of: CardView = view(name, draft)) =>
      cardItem(of, of.end === null ? PENDING : null, [group([name], () => ({ subject, undoability: 'not-undoable' }))], BOT);
    expect(shown(good)).toMatchObject({ subject: good, undoability: 'not-undoable' });

    const unknown = { subject: { kind: 'unknown', action: name }, undoability: 'unknown' };
    // A value of the draft stands nowhere.
    expect(shown(good, view(name, { ...draft, extra: 'hidden' }))).toMatchObject(unknown);
    expect(shown({ ...good, fields: [{ label: 'Destination', value: 'Local exports' }] })).toMatchObject(unknown);
    // Another version of the report than the draft has.
    expect(shown({ ...good, report: { reportId: 'r1', rev: 1 } })).toMatchObject(unknown);
    // What another action would show.
    expect(shown({ ...good, action: 'example-renewals/other' })).toMatchObject(unknown);
    expect(shown({ kind: 'secret', name: 'FX_KEY' })).toMatchObject(unknown);
    for (const leaky of [
      { ...good, target: '/Users/alice/r1.md' },
      { ...good, fields: [...good.fields, { label: 'Path', value: '/tmp/out/r1.md' }] },
      { ...good, resultSummary: 'Saved to C:\\Users\\alice\\r1.md' },
    ]) expect(shown(leaky)).toMatchObject(unknown);
    const throwing = group([name], () => { throw new Error('broken'); });
    expect(cardItem(view(name, draft), PENDING, [throwing], BOT)).toMatchObject(unknown);

    const failed = shown(good, view(name, draft, approved({ kind: 'failed', error: 'local_save_failed: EACCES opening /Users/alice/private/r1.md' }), 'Save into /Users/alice/private/r1.md'));
    expect(failed).toMatchObject({ summary: 'Save renewal report locally', error: 'local_save_failed: EACCES opening <local-path>' });

    expect(containsLocalFilesystemPath('/Users/alice/secret.md')).toBe(true);
    expect(containsLocalFilesystemPath('C:\\Users\\alice\\secret.md')).toBe(true);
    expect(containsLocalFilesystemPath('file:///etc/passwd')).toBe(true);
    expect(containsLocalFilesystemPath(name)).toBe(false);
    expect(containsLocalFilesystemPath('r1-rev2-0123456789abcdef.md')).toBe(false);
  });

  it('reads the folder of a plugin while its card is open, and shows what was installed after that', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'plugin-card-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const agentHomes = path.join(root, 'agents');
    const folder = path.join(agentHomes, BOT, '.byok', 'runs', 'r1', 'demo');
    await mkdir(path.join(folder, 'skills', 'alpha'), { recursive: true });
    await writeFile(path.join(folder, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'demo', displayName: 'Demo Tools', version: '0.2.0' }));
    await writeFile(path.join(folder, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill\n---\n\nRun.\n');
    await writeFile(path.join(folder, 'mcp.json'), JSON.stringify({
      $schema: MCP_SCHEMA_1_1_0,
      mcpServers: { docs: { type: 'streamable-http', url: 'https://mcp.example.com:8443/v1/sse?secret=1' } },
    }));
    const changed = vi.fn();
    const group = installPluginActions({
      plugins: { install: async () => { throw new Error('nothing runs here'); }, installedFrom: async () => undefined },
      store: { resources: () => [], loggedTurns: thread => thread === THREAD ? [{ bot: BOT } as never] : [] },
      agentHomes, changed, askedBy: async () => null,
    });
    const of = (ending?: CardEnding) =>
      cardItem(view('install_plugin', { folder, digest: 'sha256:a' }, ending), ending === undefined ? PENDING : null, [group], BOT);
    const facts = { name: 'Demo Tools', version: '0.2.0', skills: ['alpha'], servers: [{ name: 'docs', host: 'mcp.example.com' }] };

    of();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const item = of();
    expect(item).toMatchObject({ subject: { kind: 'plugin_install', ...facts }, undoability: 'not-undoable' });
    expect(JSON.stringify(item)).not.toContain(folder);
    expect(JSON.stringify(item)).not.toContain('/v1/sse');
    expect(cardActivity(view('install_plugin', { folder, digest: 'sha256:a' }), PENDING, [group])).toEqual({ subject: 'plugin_install', target: 'Demo Tools' });

    await rm(folder, { recursive: true, force: true });
    await vi.waitFor(() => expect(of().subject).toEqual({ kind: 'plugin_install', gone: true }));
    expect(of(approved({ kind: 'done', result: JSON.stringify({ ...facts, problems: [] }) })).subject).toEqual({ kind: 'plugin_install', ...facts });
    expect(of({ kind: 'rejected' }).subject).toEqual({ kind: 'plugin_install', gone: true });
  });
});

describe('create_bot', () => {
  it('makes the Bot once under the id of the call, and finds it again after a crash', async () => {
    const { bots, check, run, find } = creator();
    expect(check(RESEARCHER)).toBeNull();
    expect(check({ ...RESEARCHER, persona: '  ' })).toMatch(/must not be blank/);
    const draft = { ...RESEARCHER, tools: ['product-read'], skills: ['deep-research'] };

    expect(await find('call-1', draft)).toMatchObject({ kind: 'not_done' });
    expect(await run('call-1', draft, AbortSignal.abort())).toMatchObject({ kind: 'not_done' });
    expect(bots).toEqual([]);

    const made = { kind: 'done', receipt: '{"botId":"call-1"}' };
    expect(await run('call-1', draft)).toEqual(made);
    expect(bots).toEqual([{ id: 'call-1', name: 'Researcher', role: 'Reads papers', persona: 'Concise with citations.', model: 'claude', toolsets: ['product-read'], skills: ['deep-research'] }]);
    expect(await find('call-1', draft)).toEqual(made);
    expect(await find('call-2', draft)).toMatchObject({ kind: 'not_done' });
  });

  it('says why no Bot was made, and calls it unclear when the Bot is saved but the rest failed', async () => {
    const draft = { ...RESEARCHER, tools: ['product-read'], skills: [] };
    const refusing = creator([], {
      toolsets: { exclusive: async run => run(), botToolsetIds: () => [], checkBotToolsets: () => ({ ok: false, code: 'mcp_toolset_not_found', message: 'product-read is gone' }) as never },
    });
    expect(await refusing.run('call-1', draft)).toEqual({ kind: 'not_done', why: 'mcp_toolset_not_found: product-read is gone' });

    const bots: { readonly id: string }[] = [];
    const half = creator(bots, { roster: { save: async profile => { bots.push(profile); }, setMode: async () => { throw new Error('the Host is busy'); } } });
    expect(await half.run('call-1', draft)).toMatchObject({ kind: 'unknown' });
    expect(await half.find('call-1', draft)).toMatchObject({ kind: 'done' });
  });

  it('is offered with the other actions of the app, and the Bot that the owner confirmed can work', async () => {
    const stage: BotsStage = await BotsStage.open(({ roster, askedBy }) => [
      creator([], { roster, askedBy, store: { bots: () => stage.store.bots() } }).group,
      installPluginActions({ plugins: {} as never, store: { resources: () => [], loggedTurns: () => [] }, agentHomes: '/agents', changed: () => {}, askedBy }),
      remoteSetupActions({ onboarding: () => ({}) as never, askedBy }),
    ]);
    onTestFinished(() => stage.dispose());
    await stage.bot('writer');
    const work = await stage.thread('work');
    await stage.say(work, 'Make a Bot that reads papers');
    const offer = JSON.stringify((await stage.running(work)).offer);
    for (const name of ['create_bot', 'install_plugin', 'remote_setup']) expect(offer).toContain(name);

    const draft = { ...RESEARCHER, tools: ['product-read'], skills: ['deep-research'] };
    await stage.finish(work, { result: { confirmable_action: [{ action: 'create_bot', summary: 'A Bot for papers', draft }] } });
    const [ask] = asksOf(await stage.state(work));
    if (ask?.kind !== 'card') throw new Error('The Bot proposed nothing');
    const { tenant, turns, views } = stage.host;
    const card = await turns.bots.card(tenant, ask.card);
    await stage.host.command({ intent: { kind: 'decide_card', card: ask.card, new: turnId('after'), by: OWNER, shown: card!.digest, verdict: 'approve' } });
    await stage.advance();

    const made = stage.store.bots().find(bot => bot.name === 'Researcher');
    expect(made).toMatchObject({ role: 'Reads papers', toolsets: ['product-read'], skills: ['deep-research'] });
    const { items } = await views.bots(tenant, OWNER, BigInt(stage.now));
    expect(items.find(({ bot }) => bot.id === made!.id)?.bot).toMatchObject({ mode: 'observe', standing: 'active' });
    expect(stage.errors).toEqual([]);
  });
});
