import { homedir } from 'node:os';
import path from 'node:path';
import { buildRuntimeEnvironment } from '@byok-sdk/client';
import { z } from 'zod';
import brand from '../../../brand.config.ts';
import type { ToolsMethods } from '../../bridge/domains/tools.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import { CATALOG, CatalogInstallError, catalogEntryIsAdded, catalogView, materializeCatalogEntry, type CatalogEntry } from './catalog.ts';
import { CatalogDependencies, DependencyInstallError, installErrorCode, type DependencyOptions } from './dependency-install.ts';
import { catalogInstallKinds, catalogRuntimePath, catalogToolsRoot, filesSpecs, installPlan } from './dependency-plan.ts';
import { needsCheck, type NeedsCheck } from './needs.ts';
import { candidateIds, scanAgentTools, type SavedTools, type ScanPlaces } from './scan.ts';
import type { CatalogEntryView, CatalogInstallProgress, FoundTool, ImportOutcome, ToolsAddResult, ToolsImportResult } from './types.ts';

const connectParams = z.strictObject({ key: z.string().min(1).max(300), revision: z.string().regex(/^[a-f0-9]{64}$/) });
const importParams = z.strictObject({ keys: z.array(z.string().min(1).max(300)).min(1).max(128) });
const addParams = z.strictObject({ id: z.string().min(1).max(128) });
const prepareAddressParams = z.strictObject({ name: z.string().max(200), address: z.string().max(2048) });
const uninstallParams = z.strictObject({ kind: z.enum(catalogInstallKinds) });

type ToolsContext = Pick<HostContext, 'mcpToolsets' | 'skills' | 'changed' | 'daemon' | 'toolConnections'> & {
  readonly plugins?: Pick<HostContext['plugins'], 'seedBots'>;
};

async function savedTools(context: ToolsContext): Promise<SavedTools> {
  const [library, registry] = await Promise.all([context.skills.list(), context.mcpToolsets.toolsets()]);
  const skillPaths = new Set<string>();
  for (const skill of library.skills) {
    if ('source' in skill && skill.source !== undefined && 'path' in skill.source) skillPaths.add(skill.source.path);
  }
  const toolsets = new Map<string, { command: string; args: readonly string[] }>();
  for (const toolset of registry.toolsets) {
    const [server] = toolset.servers;
    if (toolset.servers.length === 1 && server !== undefined) toolsets.set(toolset.id, { command: server.command, args: server.args });
  }
  return { skillPaths, toolsets };
}

/** The saved id for a found tool: its own, or `<id>-<source>` when another skill or toolset already has that id. */
function freeId(tool: FoundTool, taken: ReadonlySet<string>): string | undefined {
  return candidateIds(tool.id, tool.source).find(candidate => !taken.has(candidate));
}

async function importOne(context: ToolsContext, tool: FoundTool): Promise<ImportOutcome> {
  const [library, registry] = await Promise.all([context.skills.list(), context.mcpToolsets.toolsets()]);
  const taken = new Set(tool.kind === 'skill' ? library.skills.map(skill => skill.id) : registry.toolsets.map(toolset => toolset.id));
  const id = freeId(tool, taken);
  if (id === undefined) return { key: tool.key, ok: false, code: 'tool_id_taken', message: `${tool.name} already has a namesake here.` };
  if (tool.kind === 'skill' && tool.path !== undefined) {
    const result = await context.skills.add({ id, path: tool.path, expectedRevision: library.revision });
    return result.ok ? { key: tool.key, ok: true, id } : { key: tool.key, ok: false, code: result.code, message: result.message };
  }
  if (tool.kind === 'mcp' && tool.server !== undefined) {
    const result = await context.mcpToolsets.saveToolset({
      id,
      expectedRevision: registry.revision,
      config: { mcpServers: { [id]: { command: tool.server.command, args: [...tool.server.args] } } },
    });
    return result.ok ? { key: tool.key, ok: true, id } : { key: tool.key, ok: false, code: result.code, message: result.message };
  }
  return { key: tool.key, ok: false, code: 'tool_not_importable', message: `${tool.name} cannot be imported.` };
}

/** Adds a catalog entry's skill under its own id, or `<id>-app` when another skill already has that id. */
async function addCatalogEntry(context: ToolsContext, root: string, entry: CatalogEntry, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<
  { ok: true; id: string } | { ok: false; code: string; message: string }> {
  let folder: string;
  try {
    folder = await materializeCatalogEntry(root, entry, fetchImpl, signal);
  } catch (error) {
    if (error instanceof CatalogInstallError) return { ok: false, code: error.code, message: error.message };
    throw error;
  }
  const library = await context.skills.list();
  const taken = new Set(library.skills.map(skill => skill.id));
  const id = [entry.id, `${entry.id}-app`].find(candidate => !taken.has(candidate));
  if (id === undefined) return { ok: false, code: 'tool_id_taken', message: `${entry.id} already has a namesake here.` };
  signal?.throwIfAborted();
  const result = await context.skills.add({ id, path: folder, expectedRevision: library.revision });
  return result.ok ? { ok: true, id } : { ok: false, code: result.code, message: result.message };
}

/**
 * The `tools` domain (#2896): find the skills and MCP servers the person already set up in Claude and Codex, and
 * import them with one button; and the catalog this repository maintains (`catalog.ts`), each entry added with one
 * button. Each import goes through the same Settings skill and toolset controllers as a manual
 * add, so the SDK still verifies every folder and server definition.
 */
export function toolsDomain(
  context: ToolsContext,
  overrides: { places?: () => Promise<ScanPlaces>; catalogRoot: string; fetch?: typeof fetch; needs?: NeedsCheck;
    entries?: readonly CatalogEntry[]; dependencies?: Omit<DependencyOptions, 'root'> },
): HostDomain<ToolsMethods> {
  const root = path.dirname(overrides.catalogRoot);
  const dependencies = new CatalogDependencies({ root, ...overrides.dependencies });
  const entries = overrides.entries ?? CATALOG;
  const places = overrides.places
    ?? (async () => ({ home: homedir(), env: (await buildRuntimeEnvironment({ base: 'login-shell' })).env }));
  const connections = context.toolConnections;
  const scan = async () => scanAgentTools(await places(), {
    ...await savedTools(context), connections: await connections?.catalog(), addresses: await connections?.addresses(),
  });
  const needs: NeedsCheck = overrides.needs ?? (async (programs, modules) => {
    const { env, home } = await places();
    return needsCheck(await catalogRuntimePath(root, env, dependencies.platform, home), dependencies.platform)(programs, modules);
  });
  const progress = new Map<string, CatalogInstallProgress>();
  const jobs = new Map<string, AbortController>();
  let worker: Promise<void> | undefined;
  let closing = false;
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  let lastNotify = -Infinity;
  let importing = false;
  let adding: Promise<ToolsAddResult> | undefined;
  let uninstalling = false;
  let active: string | undefined;
  let transfer: { controller: AbortController; consumers: ReadonlySet<string> } | undefined;

  function setProgress(id: string, value: CatalogInstallProgress | undefined): void {
    if (value === undefined) progress.delete(id);
    else progress.set(id, value);
    if (closing || notifyTimer !== undefined) return;
    const notify = () => {
      notifyTimer = undefined;
      lastNotify = performance.now();
      context.changed();
    };
    const wait = 250 - (performance.now() - lastNotify);
    if (wait <= 0) notify();
    else notifyTimer = setTimeout(notify, wait);
  }

  const isAdded = (entry: CatalogEntry, paths: ReadonlySet<string>) => catalogEntryIsAdded(overrides.catalogRoot, entry, paths);
  const specsFor = (entry: CatalogEntry, view: CatalogEntryView, paths: ReadonlySet<string>) => filesSpecs(view.missing,
    entries.filter(candidate => candidate === entry || isAdded(candidate, paths)).flatMap(candidate => candidate.needs?.python ?? []));
  const planFor = (view: CatalogEntryView, specs: readonly string[] | undefined) =>
    installPlan(view.missing, specs, dependencies.platform, dependencies.arch);

  async function catalog(): Promise<{ views: CatalogEntryView[]; skillPaths: ReadonlySet<string> }> {
    const { skillPaths } = await savedTools(context);
    const views = (await catalogView(overrides.catalogRoot, skillPaths, needs, entries)).map((view, i) => {
      const install = view.status === 'needs_program' ? planFor(view, specsFor(entries[i]!, view, skillPaths)) : undefined;
      const state = progress.get(view.id);
      return { ...view, ...(install === undefined ? {} : { install }), ...(state === undefined ? {} : { progress: state }) };
    });
    return { views: connections ? [...views, ...await connections.catalog()] : views, skillPaths };
  }

  function parseEntry(raw: unknown): CatalogEntry {
    const parsed = addParams.safeParse(raw);
    const entry = parsed.success ? entries.find(candidate => candidate.id === parsed.data.id) : undefined;
    if (entry === undefined) throw new BridgeError('invalid_params', 'Invalid catalog entry');
    return entry;
  }

  async function performAdd(entry: CatalogEntry, signal?: AbortSignal): Promise<ToolsAddResult> {
    const { views: current, skillPaths } = await catalog();
    signal?.throwIfAborted();
    const view = current.find(candidate => candidate.id === entry.id)!;
    if (view.status === 'needs_program') {
      return { ok: false, code: 'catalog_needs_program', message: 'This computer lacks a program the skill runs.', entries: current };
    }
    if (isAdded(entry, skillPaths)) {
      return { ok: false, code: 'tool_already_added', message: 'This tool is already added.', entries: current };
    }
    const outcome = await addCatalogEntry(context, overrides.catalogRoot, entry, overrides.fetch ?? fetch, signal);
    if (outcome.ok && signal === undefined) {
      progress.delete(entry.id);
      context.changed();
    }
    return { ...outcome, entries: signal === undefined ? (await catalog()).views : current };
  }

  async function add(entry: CatalogEntry, signal?: AbortSignal): Promise<ToolsAddResult> {
    if (signal === undefined && (adding !== undefined || jobs.size > 0 || uninstalling)) {
      throw new BridgeError('method_failed', 'A catalog change is already running');
    }
    while (adding !== undefined) await adding.catch(() => {});
    signal?.throwIfAborted();
    adding = performAdd(entry, signal);
    try {
      return await adding;
    } finally {
      adding = undefined;
    }
  }

  async function drain(): Promise<void> {
    // Re-plan each card at the front of the queue. A completed item satisfies every waiting card that needed it.
    for (const [id, controller] of jobs) {
      active = id;
      const { signal } = controller;
      const entry = entries.find(candidate => candidate.id === id)!;
      let step = 0;
      let steps = 0;
      try {
        if (adding !== undefined) await adding.catch(() => {});
        signal.throwIfAborted();
        const { views, skillPaths } = await catalog();
        signal.throwIfAborted();
        const view = views.find(candidate => candidate.id === id)!;
        const specs = specsFor(entry, view, skillPaths);
        const plan = planFor(view, specs);
        steps = plan.items.length + 1;
        if (!plan.supported) throw new DependencyInstallError('unsupported_platform');
        for (const { kind } of plan.items) {
          signal.throwIfAborted();
          step += 1;
          const consumers = new Set([id]);
          for (const [index, candidate] of views.entries()) {
            if (candidate.id === id || candidate.install?.supported !== true || !candidate.install.items.some(item => item.kind === kind)) continue;
            const wanted = kind === 'files' ? specsFor(entries[index]!, candidate, skillPaths) ?? [] : [];
            if (wanted.every(spec => specs?.includes(spec))) consumers.add(candidate.id);
          }
          transfer = { controller: new AbortController(), consumers };
          await dependencies.install(kind, specs ?? [], (state, fraction) => {
            setProgress(id, { state, kind, step, steps, ...(fraction === undefined ? {} : { fraction }) });
          }, transfer.controller.signal);
          transfer = undefined;
        }
        signal.throwIfAborted();
        step = steps;
        setProgress(id, { state: 'installing', step, steps });
        const result = await add(entry, signal);
        if (!result.ok && result.code !== 'tool_already_added') {
          throw new DependencyInstallError(result.code === 'catalog_content_mismatch' ? 'checksum'
            : result.code === 'catalog_download_failed' ? 'network' : 'install_failed');
        }
        setProgress(id, undefined);
      } catch (error) {
        setProgress(id, { state: 'failed', step, steps, error: installErrorCode(error, signal) });
      } finally {
        transfer = undefined;
        active = undefined;
        jobs.delete(id);
      }
    }
  }

  function startWorker(): void {
    worker ??= drain().finally(() => {
      worker = undefined;
      if (jobs.size > 0) startWorker();
    });
  }

  return {
    close: async () => {
      closing = true;
      if (notifyTimer !== undefined) clearTimeout(notifyTimer);
      for (const job of jobs.values()) job.abort();
      transfer?.controller.abort();
      await worker;
    },
    handlers: {
      'tools.scan': async () => ({ found: await scan() }),
      'tools.cancelConnect': async raw => {
        const parsed = connectParams.safeParse(raw);
        if (!parsed.success) throw new BridgeError('invalid_params', 'Invalid connection parameters');
        return { cancelled: connections?.cancel(parsed.data) ?? false };
      },
      'tools.prepareAddress': async raw => {
        const parsed = prepareAddressParams.safeParse(raw);
        if (!parsed.success) throw new BridgeError('invalid_params', 'Invalid tool address parameters');
        if (closing || !connections) return { ok: false, code: 'unreachable' };
        return connections.prepareAddress(parsed.data, context.mcpToolsets);
      },
      'tools.connect': async raw => {
        const parsed = connectParams.safeParse(raw);
        if (!parsed.success) throw new BridgeError('invalid_params', 'Invalid connection parameters');
        if (closing || !connections) return { ok: false, code: 'unavailable' };
        const { key } = parsed.data;
        const result = await connections.connect(parsed.data, async () => {
          if (key.startsWith('address:')) return connections.preparedConnection(key);
          const rows = key.startsWith('catalog:') ? await connections.catalog() : await scan();
          return rows.find(row => row.connection?.key === key)?.connection;
        }, context.mcpToolsets);
        if (result.ok) await context.plugins?.seedBots();
        return result;
      },
      'tools.catalog': async () => ({ entries: (await catalog()).views }),
      'tools.add': async raw => add(parseEntry(raw)),
      'tools.install': async raw => {
        const { id } = parseEntry(raw);
        if (closing || uninstalling) throw new BridgeError('method_failed', 'A catalog change is already running');
        if (!jobs.has(id)) {
          jobs.set(id, new AbortController());
          setProgress(id, { state: 'queued', step: 0, steps: 0 });
        }
        startWorker();
        return { queued: true };
      },
      'tools.installCancel': async raw => {
        const { id } = parseEntry(raw);
        const job = jobs.get(id);
        if (job === undefined || job.signal.aborted) return { cancelled: false };
        job.abort();
        if (id !== active) {
          jobs.delete(id);
          setProgress(id, { state: 'failed', step: 0, steps: 0, error: 'cancelled' });
        }
        if (transfer !== undefined && ![...transfer.consumers].some(consumer => jobs.get(consumer)?.signal.aborted === false)) {
          transfer.controller.abort();
        }
        return { cancelled: true };
      },
      'tools.installed': async () => ({ items: await dependencies.installed() }),
      'tools.uninstall': async raw => {
        const parsed = uninstallParams.safeParse(raw);
        if (!parsed.success) throw new BridgeError('invalid_params', 'Invalid catalog install kind');
        if (uninstalling || jobs.size > 0 || adding !== undefined) return { ok: false, code: 'busy' };
        // A running Turn found these programs on its PATH when it started; removing them would break it mid-task.
        if (context.daemon.status().activeTaskCount > 0) return { ok: false, code: 'in_use' };
        uninstalling = true;
        try {
          await dependencies.uninstall(parsed.data.kind);
          return { ok: true };
        } catch {
          return { ok: false, code: 'uninstall_failed' };
        } finally {
          uninstalling = false;
          context.changed();
        }
      },
      'tools.import': async (raw): Promise<ToolsImportResult> => {
        const parsed = importParams.safeParse(raw);
        if (!parsed.success) throw new BridgeError('invalid_params', 'Invalid import parameters');
        if (importing) throw new BridgeError('method_failed', 'An import is already running');
        importing = true;
        try {
          const found = await scan();
          const results: ImportOutcome[] = [];
          for (const key of new Set(parsed.data.keys)) {
            const tool = found.find(entry => entry.key === key);
            if (tool === undefined || tool.status !== 'importable') {
              results.push({ key, ok: false, code: 'tool_not_importable', message: 'This tool cannot be imported now.' });
              continue;
            }
            results.push(await importOne(context, tool));
          }
          context.changed();
          return { results, found: await scan() };
        } finally {
          importing = false;
        }
      },
    },
  };
}

export function productCatalog(excluded: readonly string[] = []): readonly CatalogEntry[] {
  return CATALOG.filter(entry => !excluded.includes(entry.id));
}

export async function createToolsDomain(context: HostContext): Promise<HostDomain<ToolsMethods>> {
  return toolsDomain(context, {
    catalogRoot: path.join(catalogToolsRoot(context.hostStorageRoot), 'catalog'),
    entries: productCatalog(brand.excludedCatalogSkills),
  });
}
