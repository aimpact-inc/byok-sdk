import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  type Card,
  type ConfirmableSpec,
  PROPOSE_RULE_ACTION,
} from '@byok-sdk/bot-collaboration/host-kit';
import { CARD_CANCELLED_BEFORE_START, CONNECTOR_OUTCOME_UNKNOWN } from '@byok-sdk/bot-collaboration/rules';
import type { WatchConfig } from '@byok-sdk/watch-worker/contract';
import type { WatchSubject } from './card-types.ts';
import { inspectPluginInstallCard, pluginInstallSubject } from '../plugins/creator.ts';
import { MCP_SCHEMA_1_1_0, PLUGIN_SCHEMA_1_1_0 } from '@byok-sdk/device';
import {
  cardActivity, cardItem, cardPhase, cardSubject, containsLocalFilesystemPath, sanitizeExtensionCardPreview,
  type CardCatalogLabels, type ExtensionCardPreview, type WatchCardResolver,
} from './cards.ts';

const EMPTY_LABELS: CardCatalogLabels = { models: new Map(), tools: new Map(), skills: new Map() };

const card = (action: string, draft: unknown, fields: Partial<Card> = {}): Card =>
  ({ id: 'c1', turnId: 't1', action: { action, summary: 'Do it', draft }, state: 'pending', expiresAt: 9, ...fields }) as Card;
const config: WatchConfig = {
  title: 'EUR above 1.2', source: { id: 'fx-rate', params: { base: 'EUR', quote: 'USD' } }, condition: { op: 'gt', value: 1.2 },
  every: 'release', window: 'source', sustain: 1, cooldown: '1d',
};
const watchResolver = (preview?: WatchSubject['preview']): WatchCardResolver => c => {
  if (!c.action.action.startsWith('watch_')) return undefined;
  return {
    kind: 'watch',
    action: c.action.action as WatchSubject['action'],
    watchId: 'w1',
    config,
    source: { label: 'FX rate', unit: '' },
    ...(preview ? { preview } : {}),
  };
};

describe('confirmation cards (DESIGN.md §26)', () => {
  it('reads each phase from K8 card state', () => {
    const secret = { name: 'DATA_API_KEY' };
    expect(cardPhase(card('cloudflare_put_secret', secret))).toBe('pending');
    expect(cardPhase(card('cloudflare_put_secret', secret, { state: 'rejected' }))).toBe('rejected');
    expect(cardPhase(card('cloudflare_put_secret', secret, { state: 'expired' }))).toBe('expired');
    expect(cardPhase(card('cloudflare_put_secret', secret, { state: 'confirmed' }))).toBe('starting');
    expect(cardPhase(card('cloudflare_put_secret', secret, { state: 'confirmed', run: { deadlineAt: 5 } }))).toBe('running');
    expect(cardPhase(card('cloudflare_put_secret', secret, { state: 'confirmed', run: { deadlineAt: 5 }, result: {}, conclusion: 'succeeded' }))).toBe('succeeded');
    expect(cardPhase(card('cloudflare_put_secret', secret, { state: 'confirmed', error: 'Nothing ran', conclusion: 'failed' }))).toBe('failed');
    expect(cardPhase(card('cloudflare_put_secret', secret, { state: 'confirmed', error: CARD_CANCELLED_BEFORE_START, conclusion: 'failed' }))).toBe('cancelled');
    expect(cardPhase(card('cloudflare_put_secret', secret, {
      state: 'confirmed', run: { deadlineAt: 5 }, error: CONNECTOR_OUTCOME_UNKNOWN, conclusion: 'failed', runEnd: 'cancelled',
    }))).toBe('unknown');
  });

  it('parses each action the Host offers into its subject, and fails closed to unknown without draft for unregistered actions', () => {
    expect(cardSubject(card('cloudflare_put_secret', { name: 'FX_KEY' }), EMPTY_LABELS)).toEqual({ kind: 'secret', name: 'FX_KEY' });
    const preview = { value: 1.21, asOf: 1, checkedAt: 2, satisfied: true, nextCheckAt: 3, usage: {} as never };
    expect(cardSubject(card('watch_create', {}), EMPTY_LABELS, undefined, undefined, watchResolver(preview))).toEqual({
      kind: 'watch', action: 'watch_create', watchId: 'w1', config, source: { label: 'FX rate', unit: '' }, preview,
    });
    // Without the watch plugin resolver, a watch card fails closed to unknown with no draft leaked (#3525).
    expect(cardSubject(card('watch_create', { config }), EMPTY_LABELS)).toEqual({ kind: 'unknown', action: 'watch_create' });
    const unknown = cardSubject(card('send_message', { text: 'secret draft body' }), EMPTY_LABELS);
    expect(unknown).toEqual({ kind: 'unknown', action: 'send_message' });
    expect('draft' in unknown).toBe(false);
  });

  it('projects a create_bot card into a Bot subject with live catalog labels and id fallbacks (#3021)', () => {
    const draft = {
      name: 'Researcher',
      role: 'Reads papers',
      persona: 'Concise with citations.',
      model: 'claude',
      tools: ['product-read', 'custom-mcp'],
      skills: ['deep-research', 'unknown-skill'],
      autonomy: 'observe',
    };
    const botCard = card('create_bot', draft);
    const labels = {
      models: new Map([['claude', 'Claude Code']]),
      tools: new Map([['product-read', 'Product Data']]),
      skills: new Map([['deep-research', 'Deep Research']]),
    };
    expect(cardSubject(botCard, labels)).toEqual({
      kind: 'bot',
      name: 'Researcher',
      role: 'Reads papers',
      persona: 'Concise with citations.',
      model: { id: 'claude', label: 'Claude Code' },
      tools: [
        { id: 'product-read', label: 'Product Data' },
        { id: 'custom-mcp', label: 'custom-mcp' },
      ],
      skills: [
        { id: 'deep-research', label: 'Deep Research' },
        { id: 'unknown-skill', label: 'unknown-skill' },
      ],
      autonomy: 'observe',
    });
    expect(cardItem(botCard, labels)).toMatchObject({
      key: 'kc1', id: 'c1', phase: 'pending', undoability: 'undoable',
      subject: { kind: 'bot', name: 'Researcher', model: { id: 'claude', label: 'Claude Code' }, autonomy: 'observe' },
    });
    expect(cardActivity(botCard)).toEqual({ subject: 'bot', target: 'Researcher' });
  });

  it.each([
    ['watch_pause', 'undoable'],
    ['watch_resume', 'undoable'],
    ['watch_remove', 'not-undoable'],
  ] as const)('reports %s undoability for a watch card', (action, expected) => {
    const item = cardItem(card(action, {}), EMPTY_LABELS, undefined, undefined, watchResolver());
    expect(item.undoability).toBe(expected);
  });

  it('reports that a Cloudflare secret write has no undo', () => {
    expect(cardItem(card('cloudflare_put_secret', { name: 'FX_KEY' }), EMPTY_LABELS).undoability).toBe('not-undoable');
  });

  it('reports unknown for a generic action', () => {
    expect(cardItem(card('send_message', { text: 'hi' }), EMPTY_LABELS).undoability).toBe('unknown');
  });

  it('projects a card item and its thread activity without closed-draft browser/desktop subjects (ADR-058 D1)', () => {
    const watch = card('watch_create', {}, { state: 'confirmed', decidedAt: 4, run: { deadlineAt: 5 } });
    expect(cardItem(watch, EMPTY_LABELS, undefined, undefined, watchResolver())).toMatchObject({
      key: 'kc1', id: 'c1', phase: 'running', decidedAt: 4, deadlineAt: 5, subject: { kind: 'watch', watchId: 'w1' },
    });
    expect(cardItem(card('send_message', { text: 'hi' }), EMPTY_LABELS).decidedAt).toBeUndefined();
    expect(cardActivity(watch, undefined, undefined, watchResolver())).toEqual({ subject: 'watch', target: 'EUR above 1.2' });
    expect(cardActivity(card('cloudflare_put_secret', { name: 'FX_KEY' }))).toEqual({ subject: 'secret', target: 'FX_KEY' });
    expect(cardActivity(card('send_message', { text: 'hi' }))).toEqual({ subject: 'unknown', target: 'send_message' });
  });

  it('projects propose_rule cards and carries confirmedBy / confirmedRuleId on CardItem (ADR-0084)', () => {
    const proposal = card(PROPOSE_RULE_ACTION, { botId: 'writer', action: 'create_bot', reason: 'Confirmed create_bot twice' });
    expect(cardSubject(proposal, EMPTY_LABELS)).toEqual({
      kind: 'rule_proposal', botId: 'writer', action: 'create_bot', reason: 'Confirmed create_bot twice',
    });
    expect(cardItem(proposal, EMPTY_LABELS)).toMatchObject({
      key: 'kc1', id: 'c1', phase: 'pending', undoability: 'undoable',
      subject: { kind: 'rule_proposal', botId: 'writer', action: 'create_bot', reason: 'Confirmed create_bot twice' },
    });
    expect(cardActivity(proposal)).toEqual({ subject: 'rule_proposal', target: 'create_bot' });

    const autoConfirmed = card('cloudflare_put_secret', { name: 'FX_KEY' }, {
      state: 'confirmed', confirmedBy: 'rule', confirmedRuleId: 'rule-42', conclusion: 'succeeded', result: {},
    });
    expect(cardItem(autoConfirmed, EMPTY_LABELS)).toMatchObject({
      phase: 'succeeded', confirmedBy: 'rule', confirmedRuleId: 'rule-42',
    });
  });

  it('sanitizes registered extension previews and rejects undisclosed params or local paths (#3217)', () => {
    const branch: ConfirmableSpec = {
      action: 'example-renewals/save_local_report',
      runDeadlineMs: 15_000,
      draft: {
        type: 'object',
        additionalProperties: false,
        required: ['reportId', 'rev', 'format'],
        properties: {
          reportId: { type: 'string', minLength: 2, maxLength: 32 },
          rev: { type: 'integer', minimum: 1 },
          format: { type: 'string', enum: ['markdown'] },
        },
      },
    };
    const extCard = card('example-renewals/save_local_report', { reportId: 'r1', rev: 2, format: 'markdown' });
    const goodPreview: ExtensionCardPreview = {
      title: 'Save renewal report locally',
      target: 'r1-rev2-0123456789abcdef.md',
      report: { reportId: 'r1', rev: 2 },
      fields: [
        { label: 'Format', value: 'markdown' },
        { label: 'Destination', value: 'Local exports' },
      ],
      risk: 'medium',
      resultSummary: 'Saved r1 rev 2 (r1-rev2-0123456789abcdef.md)',
    };
    const ok = sanitizeExtensionCardPreview({
      extensionId: 'example-renewals',
      branch,
      card: extCard,
      preview: goodPreview,
    });
    expect(ok).toEqual({
      ok: true,
      card: {
        subject: {
          kind: 'extension',
          extensionId: 'example-renewals',
          action: 'example-renewals/save_local_report',
          title: 'Save renewal report locally',
          target: 'r1-rev2-0123456789abcdef.md',
          report: { reportId: 'r1', rev: 2 },
          fields: [
            { label: 'Format', value: 'markdown' },
            { label: 'Destination', value: 'Local exports' },
          ],
          risk: 'medium',
          resultSummary: 'Saved r1 rev 2 (r1-rev2-0123456789abcdef.md)',
        },
        undoability: 'not-undoable',
      },
    });

    const item = cardItem(extCard, EMPTY_LABELS, () => ok);
    expect(item.subject).toEqual(ok.ok ? ok.card.subject : undefined);
    expect(item.undoability).toBe('not-undoable');
    expect(cardActivity(extCard, () => ok)).toEqual({ subject: 'extension', target: 'r1-rev2-0123456789abcdef.md' });

    // Rejects undeclared draft parameter.
    expect(sanitizeExtensionCardPreview({
      extensionId: 'example-renewals',
      branch,
      card: card('example-renewals/save_local_report', { reportId: 'r1', rev: 2, format: 'markdown', extra: 'hidden' }),
      preview: goodPreview,
    })).toEqual({ ok: false, error: expect.stringMatching(/^card_undisclosed_params:/) });

    // Rejects declared draft parameter that is not displayed in preview.
    expect(sanitizeExtensionCardPreview({
      extensionId: 'example-renewals',
      branch,
      card: extCard,
      preview: { ...goodPreview, fields: [{ label: 'Destination', value: 'Local exports' }] },
    })).toEqual({ ok: false, error: expect.stringMatching(/^card_undisclosed_params:/) });

    // Rejects mismatched pinned report revision in preview vs draft.
    expect(sanitizeExtensionCardPreview({
      extensionId: 'example-renewals',
      branch,
      card: extCard,
      preview: { ...goodPreview, report: { reportId: 'r1', rev: 1 } },
    })).toEqual({ ok: false, error: expect.stringMatching(/^card_undisclosed_params:/) });

    // Rejects raw local filesystem paths in target, fields, or resultSummary.
    expect(containsLocalFilesystemPath('/Users/alice/secret.md')).toBe(true);
    expect(containsLocalFilesystemPath('C:\\Users\\alice\\secret.md')).toBe(true);
    expect(containsLocalFilesystemPath('file:///etc/passwd')).toBe(true);
    expect(containsLocalFilesystemPath('example-renewals/save_local_report')).toBe(false);
    expect(containsLocalFilesystemPath('r1-rev2-0123456789abcdef.md')).toBe(false);
    for (const badPreview of [
      { ...goodPreview, target: '/Users/alice/r1.md' },
      { ...goodPreview, fields: [{ label: 'Format', value: 'markdown' }, { label: 'Path', value: '/tmp/out/r1.md' }] },
      { ...goodPreview, resultSummary: 'Saved to C:\\Users\\alice\\r1.md' },
    ]) {
      const res = sanitizeExtensionCardPreview({ extensionId: 'example-renewals', branch, card: extCard, preview: badPreview });
      expect(res).toEqual({ ok: false, error: expect.stringMatching(/^card_preview_invalid:/) });
      expect(cardSubject(extCard, EMPTY_LABELS, () => res)).toEqual({ kind: 'unknown', action: 'example-renewals/save_local_report' });
    }

    // Scrubs local filesystem paths from extension card summary and connector error lines.
    const leakyCard: Card = {
      ...extCard,
      state: 'confirmed',
      conclusion: 'failed',
      action: { ...extCard.action, summary: 'Save into /Users/alice/private/r1.md' },
      error: 'local_save_failed: EACCES opening /Users/alice/private/r1.md',
    };
    const leakyItem = cardItem(leakyCard, EMPTY_LABELS, () => ok);
    expect(leakyItem.summary).toBe('Save renewal report locally');
    expect(leakyItem.error).toBe('local_save_failed: EACCES opening <local-path>');
    expect(JSON.stringify(leakyItem)).not.toContain('/Users/alice');
  });

  it('projects install_plugin cards with server host names only, not-undoable, and gone state when missing', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'plugin-card-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const agentHomes = path.join(root, 'agents');
    const pkgDir = path.join(agentHomes, 'bot-1', '.byok', 'runs', 'r1', 'demo');
    await mkdir(path.join(pkgDir, 'skills', 'alpha'), { recursive: true });
    await writeFile(path.join(pkgDir, 'plugin.json'), JSON.stringify({ $schema: PLUGIN_SCHEMA_1_1_0, name: 'demo', displayName: 'Demo Tools', version: '0.2.0' }));
    await writeFile(path.join(pkgDir, 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Alpha skill\n---\n\nRun.\n');
    await writeFile(path.join(pkgDir, 'mcp.json'), JSON.stringify({
      $schema: MCP_SCHEMA_1_1_0,
      mcpServers: { docs: { type: 'streamable-http', url: 'https://mcp.example.com:8443/v1/sse?secret=1' } },
    }));

    const scope = { botId: 'bot-1', agentHomes, resources: [] };
    const subject = await inspectPluginInstallCard(pkgDir, scope);
    expect(subject).toEqual({
      kind: 'plugin_install', name: 'Demo Tools', version: '0.2.0', skills: ['alpha'], servers: [{ name: 'docs', host: 'mcp.example.com' }],
    });
    const installCard = card('install_plugin', { folder: pkgDir, digest: `sha256:${'a'.repeat(64)}` });
    const item = cardItem(installCard, EMPTY_LABELS, undefined, () => subject);
    expect(item.undoability).toBe('not-undoable');
    expect(JSON.stringify(item)).not.toContain(pkgDir);
    expect(JSON.stringify(item)).not.toContain('/v1/sse');
    expect(cardActivity(installCard, undefined, () => subject)).toEqual({ subject: 'plugin_install', target: 'Demo Tools' });

    await rm(pkgDir, { recursive: true, force: true });
    expect(await inspectPluginInstallCard(pkgDir, scope)).toEqual({ kind: 'plugin_install', gone: true });
    // An installed card keeps its facts after its folder is cleaned up.
    const { kind: _kind, ...facts } = subject;
    const installed = { ...installCard, result: { ...facts, updated: false, problems: [] } } as unknown as Card;
    expect(await pluginInstallSubject(installed, 'succeeded', scope)).toEqual(subject);
  });
});
