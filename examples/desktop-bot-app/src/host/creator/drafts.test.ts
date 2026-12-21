import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginCapabilityDigest, snapshotPluginBundle } from '@byok-sdk/client/plugin-profile';
import { parsePluginManifest, type ByokPluginManifest } from '@byok-sdk/protocol/plugin-manifest';
import { afterEach, describe, expect, it } from 'vitest';
import { createGenUiRuntime, type GenUiRuntime } from '../genui/config.ts';
import { DEV_GENUI_CATALOG } from '../genui/dev-assembly.ts';
import { createFinanceGenUiConfig } from '../genui/finance-assembly.ts';
import { CREATOR_STAGING_DIR, creatorSessionId, type DraftAnswer, type DraftFileText, type DraftList } from './drafts.ts';
import { pluginGenUiValidator } from './genui.ts';
import { recordedCreatorPlugins, type RecordedCreatorPlugins } from './plugins.test-support.ts';
import { CREATOR_DRAFTS_ROLE, type CreatorOutcome } from './protocol.ts';
import { CreatorService, type CreatorCaller } from './service.ts';

const PILOT = fileURLToPath(new URL('../../../plugins/contract-renewals/', import.meta.url));
const RENEWALS = 'local.creator.contract-renewals';
const SKILL = 'skills/renewal-summary/SKILL.md';
const FIXTURE = 'fixtures/tools/renewals/renewals_due.json';
const SECRET = 'sk-live-4f9a8b7c6d5e4f3a2b1c0d9e';

/** The product's runtime: fin-ui and dev-ui assembled beside the core catalogs, as `extensions/host.ts` composes it. */
function productRuntime(): GenUiRuntime {
  const finance = createFinanceGenUiConfig();
  return createGenUiRuntime({ ...finance, catalogs: [...(finance.catalogs ?? []), DEV_GENUI_CATALOG] });
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function tempRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'byok-drafts-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** Each assertion names a task; each task runs a Turn on one thread of the Maker Bot, or none. */
const TURNS: Readonly<Record<string, ReturnType<CreatorCaller['activeTurn']>>> = {
  'task-a': { botId: 'maker', threadId: 'thread-a' },
  'task-b': { botId: 'maker', threadId: 'thread-b' },
  'task-ended': undefined,
};

function service(root: string, plugins: RecordedCreatorPlugins = recordedCreatorPlugins()): CreatorService {
  const genui = productRuntime();
  const creator = new CreatorService({
    authorize: async assertion => ({ taskId: String(assertion), agentRef: { agentId: 'maker', profileRevision: 'r1' } }),
    callerOf: ({ taskId }) => ({ activeTurn: () => TURNS[taskId] }),
    genui,
    genUi: pluginGenUiValidator(genui),
    facts: {
      productId: 'creator-test', hostStorageRoot: root, reservedSkillIds: () => [], reservedToolsetIds: () => [], reservedReportKinds: [],
    },
    plugins: plugins.port,
  });
  cleanups.push(() => creator.close());
  return creator;
}

async function call<T>(creator: CreatorService, task: string, tool: string, args: unknown): Promise<CreatorOutcome<T>> {
  const response = await creator.handlers[CREATOR_DRAFTS_ROLE.route]!(new Request(new URL(CREATOR_DRAFTS_ROLE.route, 'http://127.0.0.1:1'), {
    method: 'POST', body: JSON.stringify({ assertion: task, tool, arguments: args }),
  }));
  expect(response.status).toBe(200);
  return await response.json() as CreatorOutcome<T>;
}

async function value<T>(creator: CreatorService, task: string, tool: string, args: unknown): Promise<T> {
  const outcome = await call<T>(creator, task, tool, args);
  if (!outcome.ok) throw new Error(`${tool} failed: ${outcome.failure.message}`);
  return outcome.value;
}

const write = (creator: CreatorService, task: string, file: string, content: string, pluginId = RENEWALS) =>
  value<DraftAnswer>(creator, task, 'write_draft_file', { pluginId, path: file, content });

const pilotText = (file: string) => readFile(path.join(PILOT, file), 'utf8');

/** The pilot manifest as JSON to edit, in the fields these tests change. */
interface ManifestJson {
  description: string;
  toolsets: Record<string, unknown>[];
  operations: { description: string; inputSchema: { properties: Record<string, unknown> } }[];
  routines: { schedule: Record<string, unknown> }[];
  [field: string]: unknown;
}
const pilotJson = async (): Promise<ManifestJson> => JSON.parse(await pilotText('byok.plugin.json')) as ManifestJson;

async function pilotManifest(): Promise<ByokPluginManifest> {
  const parsed = parsePluginManifest(await pilotJson(), { trustDomain: 'local-creator' });
  if (!parsed.ok) throw new Error('The pilot manifest does not parse');
  return parsed.manifest;
}

/** Writes the contract-renewals pilot as a draft, manifest first. */
async function draftPilot(creator: CreatorService, task: string): Promise<DraftAnswer> {
  await write(creator, task, 'byok.plugin.json', await pilotText('byok.plugin.json'));
  await write(creator, task, SKILL, await pilotText(SKILL));
  return write(creator, task, FIXTURE, await pilotText(FIXTURE));
}

const workspaceOf = (root: string, threadId: string) => path.join(root, CREATOR_STAGING_DIR, creatorSessionId('maker', threadId));

describe('Creator drafts', () => {
  it('drafts the contract-renewals pilot and checks it as the plugin loader would', async () => {
    const root = await tempRoot();
    const creator = service(root);

    const manifestOnly = await write(creator, 'task-a', 'byok.plugin.json', await pilotText('byok.plugin.json'));
    expect(manifestOnly.contentDigest).toBeUndefined();
    expect(manifestOnly.capabilityDigest).toBe(pluginCapabilityDigest(await pilotManifest()));
    expect(manifestOnly.diagnostics).toEqual([
      { code: 'manifest_unresolved_reference', pointer: '/skills/0/path', reason: `${SKILL} does not exist in the plugin` },
    ]);

    await write(creator, 'task-a', SKILL, await pilotText(SKILL));
    const draft = await write(creator, 'task-a', FIXTURE, await pilotText(FIXTURE));
    const pilot = await snapshotPluginBundle(PILOT, { trustDomain: 'local-creator' });
    if (!pilot.ok) throw new Error('The pilot does not snapshot');
    expect(draft).toEqual({
      pluginId: RENEWALS,
      lineageId: manifestOnly.lineageId,
      contentDigest: pilot.snapshot.contentDigest,
      capabilityDigest: manifestOnly.capabilityDigest,
      files: pilot.snapshot.files.map(file => ({ path: file.path, bytes: file.bytes.byteLength })),
      unusedFiles: [],
      diagnostics: [],
    });

    // A fixture result the dev-ui leaf refuses is caught by the Host's own GenUI checks.
    const fixture = JSON.parse(await pilotText(FIXTURE)) as { cases: { result: { structuredContent: { widgetSpec: object } } }[] };
    fixture.cases[0]!.result.structuredContent.widgetSpec = { component: 'StructuredDetails', title: '' };
    const broken = await write(creator, 'task-a', FIXTURE, JSON.stringify(fixture));
    expect(broken.diagnostics).toEqual([expect.objectContaining({ code: 'genui_surface_invalid', pointer: '/operations/0' })]);
    expect(broken.diagnostics[0]!.reason).toMatch(new RegExp(`^${FIXTURE} case 1 result for StructuredDetails `, 'u'));

    // The draft folder holds only what the agent wrote; the lineage and counted records sit outside it.
    const workspace = workspaceOf(root, 'thread-a');
    expect((await readdir(workspace)).sort()).toEqual(['counted.json', 'lineage.json', RENEWALS]);
    expect(JSON.parse(await readFile(path.join(workspace, 'lineage.json'), 'utf8'))).toEqual({ [RENEWALS]: draft.lineageId });
    expect((await readdir(path.join(workspace, RENEWALS), { recursive: true })).sort())
      .toEqual(['byok.plugin.json', 'fixtures', 'fixtures/tools', 'fixtures/tools/renewals', FIXTURE, 'skills', 'skills/renewal-summary', SKILL]);
    expect((await lstat(path.join(workspace, RENEWALS, SKILL))).mode & 0o777).toBe(0o600);

    expect(await value<DraftFileText>(creator, 'task-a', 'read_draft_file', { pluginId: RENEWALS, path: SKILL })).toEqual({
      path: SKILL, content: await pilotText(SKILL),
    });
    expect(await value<DraftList>(creator, 'task-a', 'list_drafts', {})).toEqual({ drafts: [{ pluginId: RENEWALS, lineageId: draft.lineageId }] });

    const deleted = await value<DraftAnswer>(creator, 'task-a', 'delete_draft_file', { pluginId: RENEWALS, path: SKILL });
    expect(deleted.lineageId).toBe(draft.lineageId);
    expect(deleted.diagnostics).toEqual([expect.objectContaining({ code: 'manifest_unresolved_reference', pointer: '/skills/0/path' })]);
    // Deleting the Skill's only file leaves no empty folder behind.
    expect(await readdir(path.join(workspace, RENEWALS))).not.toContain('skills');
  });

  it('keeps the lineage and capability digest across text and tool edits; a new host changes the capability digest', async () => {
    const creator = service(await tempRoot());
    const first = await draftPilot(creator, 'task-a');
    expect(first.diagnostics).toEqual([]);

    const edited = await pilotJson();
    const operation = edited.operations[0]!;
    edited.description = 'Lists contracts that renew soon and sums them up every weekday.';
    operation.description = 'List demo contracts that renew within 1 to 90 days.';
    operation.inputSchema.properties.days = { type: 'integer', minimum: 1, maximum: 90, description: 'Days ahead to look.' };
    await write(creator, 'task-a', SKILL, `${await pilotText(SKILL)}\n5. Keep it short.\n`);
    const reworded = await write(creator, 'task-a', 'byok.plugin.json', JSON.stringify(edited, null, 2));
    expect(reworded.diagnostics).toEqual([]);
    expect(reworded.lineageId).toBe(first.lineageId);
    expect(reworded.capabilityDigest).toBe(first.capabilityDigest);
    expect(reworded.contentDigest).not.toBe(first.contentDigest);

    edited.toolsets.push({ id: 'ledger', label: 'Ledger', transport: 'http', url: 'https://ledger.example.com/mcp', auth: { kind: 'none' } });
    const widened = await write(creator, 'task-a', 'byok.plugin.json', JSON.stringify(edited, null, 2));
    expect(widened.lineageId).toBe(first.lineageId);
    expect(widened.capabilityDigest).not.toBe(first.capabilityDigest);
  });

  it('keeps two conversations apart, even when they draft the same plugin at the same time', async () => {
    const root = await tempRoot();
    const creator = service(root);
    const [a, b] = await Promise.all([draftPilot(creator, 'task-a'), draftPilot(creator, 'task-b')]);
    expect(a.diagnostics).toEqual([]);
    expect(b.diagnostics).toEqual([]);
    expect(a.lineageId).not.toBe(b.lineageId);

    const other = 'local.creator.contract-notes';
    await write(creator, 'task-b', SKILL, 'only in b', other);
    expect(await value<DraftList>(creator, 'task-a', 'list_drafts', {})).toEqual({ drafts: [{ pluginId: RENEWALS, lineageId: a.lineageId }] });
    expect((await value<DraftList>(creator, 'task-b', 'list_drafts', {})).drafts.map(draft => draft.pluginId)).toEqual([other, RENEWALS]);
    expect(await call(creator, 'task-a', 'read_draft_file', { pluginId: other, path: SKILL })).toEqual({
      ok: false, failure: { code: 'not_found', message: `This conversation has no draft ${other}` },
    });
    expect(await call(creator, 'task-a', 'check_draft', { pluginId: other })).toMatchObject({ ok: false, failure: { code: 'not_found' } });

    await write(creator, 'task-a', SKILL, 'changed in a');
    expect((await value<DraftFileText>(creator, 'task-b', 'read_draft_file', { pluginId: RENEWALS, path: SKILL })).content).toBe(await pilotText(SKILL));
    expect((await readdir(path.join(root, CREATOR_STAGING_DIR))).sort())
      .toEqual([creatorSessionId('maker', 'thread-a'), creatorSessionId('maker', 'thread-b')].sort());
  });

  it('never echoes a secret-looking value in a diagnostic or a refusal', async () => {
    const creator = service(await tempRoot());
    const manifest = await pilotJson();
    manifest.routines[0]!.schedule.tz = SECRET;
    await write(creator, 'task-a', SKILL, await pilotText(SKILL));
    const zone = await write(creator, 'task-a', 'byok.plugin.json', JSON.stringify(manifest));
    expect(zone.diagnostics).toEqual([{ code: 'manifest_invalid_schema', pointer: '/routines/0/schedule', reason: '"[redacted]" is not a known IANA zone' }]);

    const unknown = await write(creator, 'task-a', 'byok.plugin.json', JSON.stringify({ ...await pilotJson(), [SECRET]: true }));
    expect(unknown.diagnostics).toEqual([{ code: 'manifest_invalid_schema', pointer: '/[redacted]', reason: 'is not a known field' }]);

    await write(creator, 'task-a', 'byok.plugin.json', await pilotText('byok.plugin.json'));
    const fixture = await write(creator, 'task-a', FIXTURE, JSON.stringify({
      cases: [{ input: { days: SECRET }, result: { content: [{ type: 'text', text: `{"apiKey":"${SECRET}"}` }] } }],
    }));
    expect(fixture.diagnostics.map(diagnostic => diagnostic.code)).toContain('manifest_invalid_tool_schema');

    const refused = await call(creator, 'task-a', 'write_draft_file', { pluginId: RENEWALS, path: `skills/${SECRET}:x/SKILL.md`, content: 'x' });
    expect(refused).toMatchObject({ ok: false, failure: { code: 'invalid_arguments' } });
    for (const answer of [zone, unknown, fixture, refused]) expect(JSON.stringify(answer)).not.toContain(SECRET);
  });

  it('confines every write to the draft folder and the loader\'s limits', async () => {
    const root = await tempRoot();
    const creator = service(root);
    await draftPilot(creator, 'task-a');
    const draftRoot = path.join(workspaceOf(root, 'thread-a'), RENEWALS);
    const refusal = async (args: Record<string, unknown>, tool = 'write_draft_file') => {
      const outcome = await call(creator, 'task-a', tool, args);
      if (outcome.ok) throw new Error(`${JSON.stringify(args)} was accepted`);
      return outcome.failure;
    };
    const refusedPath = (file: string) => refusal({ pluginId: RENEWALS, path: file, content: 'x' });

    for (const file of ['../lineage.json', '/etc/passwd', 'skills/../../x/SKILL.md', './byok.plugin.json', 'skills\\x\\SKILL.md',
      'skills/.hidden/SKILL.md', 'skills/CON/SKILL.md', 'skills/x./SKILL.md', 'skills//SKILL.md']) {
      expect(await refusedPath(file)).toMatchObject({ code: 'invalid_arguments' });
    }
    // Only the four areas of a draft: no plugin scripts, no other files.
    for (const file of ['tools/server.mjs', 'skills', 'ui/panel.tsx', 'fixtures/tools/renewals.json', 'fixtures/tools/renewals/x/y.json', 'README.md']) {
      expect(await refusedPath(file)).toEqual({ code: 'invalid_arguments', message: expect.stringMatching(/^The path must be byok\.plugin\.json, /u) });
    }
    expect(await refusedPath('skills/Renewal-Summary/SKILL.md')).toEqual({
      code: 'invalid_arguments', message: `skills/Renewal-Summary/SKILL.md differs from ${SKILL} only in letter case`,
    });
    expect(await refusedPath('skills/renewal-summary/SKILL.md/x')).toEqual({ code: 'invalid_arguments', message: `${SKILL} is not a folder` });
    expect(await refusedPath('skills/renewal-summary')).toEqual({ code: 'invalid_arguments', message: 'skills/renewal-summary is not a file' });
    for (const pluginId of ['com.example.renewals', 'local.creator', 'local.creator.Renewals', 'local.creator.x/y', `local.creator.${'x'.repeat(40)}`]) {
      expect(await refusal({ pluginId, path: SKILL, content: 'x' })).toMatchObject({ code: 'invalid_arguments', message: expect.stringMatching(/^pluginId must be local\.creator\./u) });
    }
    expect(await refusal({ pluginId: RENEWALS, path: SKILL, content: 'x'.repeat(262_145) })).toEqual({
      code: 'limit_exceeded', message: 'This file is larger than 262144 bytes',
    });
    expect(await refusal({ pluginId: RENEWALS, path: SKILL })).toEqual({ code: 'invalid_arguments', message: 'This tool takes pluginId, path, content' });
    expect(await refusal({ pluginId: RENEWALS, path: 'skills/missing/SKILL.md' }, 'delete_draft_file')).toEqual({
      code: 'not_found', message: 'The draft has no file skills/missing/SKILL.md',
    });

    // A link planted in a draft is never followed: not to write, read or delete through it.
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, path.join(draftRoot, 'skills', 'linked'));
    expect(await refusedPath('skills/linked/SKILL.md')).toEqual({ code: 'invalid_arguments', message: 'skills/linked is not a folder' });
    expect(await refusal({ pluginId: RENEWALS, path: 'skills/linked/SKILL.md' }, 'read_draft_file')).toEqual({
      code: 'invalid_arguments', message: 'skills/linked is not a folder',
    });
    await rm(path.join(draftRoot, SKILL));
    await symlink(path.join(PILOT, SKILL), path.join(draftRoot, SKILL));
    expect(await refusal({ pluginId: RENEWALS, path: SKILL }, 'read_draft_file')).toEqual({ code: 'invalid_arguments', message: `${SKILL} is a symbolic link` });
    expect(await refusedPath(SKILL)).toEqual({ code: 'invalid_arguments', message: `${SKILL} is not a file` });
    // The loader refuses the link as well, so the draft stops passing.
    expect((await value<DraftAnswer>(creator, 'task-a', 'check_draft', { pluginId: RENEWALS })).diagnostics).toEqual([
      { code: 'manifest_path_escape', pointer: '/skills/0/path', reason: `${SKILL} goes through a symbolic link` },
    ]);
    expect(await readdir(outside)).toEqual([]);
  });

  it('answers only a task whose Turn still runs', async () => {
    const root = await tempRoot();
    const creator = service(root);
    expect(await call(creator, 'task-ended', 'list_drafts', {})).toEqual({
      ok: false, failure: { code: 'task_inactive', message: 'This task is no longer running' },
    });
    expect(await call(creator, 'task-ended', 'write_draft_file', { pluginId: RENEWALS, path: SKILL, content: 'x' })).toMatchObject({
      ok: false, failure: { code: 'task_inactive' },
    });
    expect(await readdir(root)).toEqual([]);
  });

  it('counts a conversation, and its first previewable draft, once each, also after a restart', async () => {
    const root = await tempRoot();
    const plugins = recordedCreatorPlugins();
    const creator = service(root, plugins);
    await write(creator, 'task-a', 'byok.plugin.json', await pilotText('byok.plugin.json'));
    // A draft that does not pass its checks yet is not previewable.
    expect(plugins.counts).toEqual(['conversations']);
    await draftPilot(creator, 'task-a');
    await write(creator, 'task-a', SKILL, `${await pilotText(SKILL)}\nKeep it short.\n`);
    await write(creator, 'task-a', 'byok.plugin.json', JSON.stringify({ ...await pilotJson(), id: 'local.creator.second-plugin' }), 'local.creator.second-plugin');
    expect(plugins.counts).toEqual(['conversations', 'previewable']);

    await creator.close();
    const again = service(root, plugins);
    await draftPilot(again, 'task-a');
    expect(plugins.counts).toEqual(['conversations', 'previewable']);
    await draftPilot(again, 'task-b');
    expect(plugins.counts).toEqual(['conversations', 'previewable', 'conversations', 'previewable']);
  });

  it('keeps counting out of the draft when its record cannot be read', async () => {
    const root = await tempRoot();
    const plugins = recordedCreatorPlugins();
    const creator = service(root, plugins);
    await mkdir(path.join(workspaceOf(root, 'thread-a'), 'counted.json'), { recursive: true });
    const answer = await draftPilot(creator, 'task-a');
    expect(answer.diagnostics).toEqual([]);
    expect(plugins.counts).toEqual([]);
  });
});
