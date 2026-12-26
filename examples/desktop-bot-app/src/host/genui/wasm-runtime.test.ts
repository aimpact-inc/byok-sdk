import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { HostSurfaceItem } from '@aimpact-inc/gen-ui-host';
import { translateReportSpec } from '../../reports/layout/report-layout-surface.ts';
import type { ReportLayoutSpec } from '../../reports/layout/report-layout.ts';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { DATA_CATALOG_ID, STANDARD_CATALOG_ID } from './catalogs.ts';
import { DEFAULT_GENUI_RUNTIME, TASK_OBSERVATION_SOURCE } from './config.ts';
import { DATA_TABLE_COMPONENT } from './data-catalog.ts';

const APP_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const REPO_ROOT = path.resolve(APP_ROOT, '../..');
const BUN_BIN = process.platform === 'win32' ? 'bun.exe' : 'bun';

interface ProbeOutcome {
  readonly createdOk: boolean;
  readonly restoredOk: boolean;
  readonly editedRev: number | null;
  readonly staleBaseRevCodes: readonly string[];
  readonly retryBeforeCode: string | null;
  readonly retryOk: boolean;
  readonly retryNextRev: number | null;
  readonly upgradeSubstituted: readonly string[];
  readonly badRecordNullCodes: readonly string[];
  readonly badRecordVersionCodes: readonly string[];
  readonly badRecordMissingCodes: readonly string[];
  readonly badBindingSubpathCodes: readonly string[];
  readonly badBindingEmptyCodes: readonly string[];
  readonly badNumberCodes: readonly string[];
}

function makeTableSnapshot(rows: readonly Record<string, unknown>[]) {
  return {
    asOf: '2026-12-14',
    source: { label: 'Revenue Ledger' },
    title: 'Quarterly Revenue',
    columns: [
      { key: 'id', label: 'ID', type: 'identifier' },
      { key: 'revenue', label: 'Revenue', type: 'number' },
      { key: 'margin', label: 'Margin', type: 'percent' },
    ],
    rows,
  };
}

function translate(spec: ReportLayoutSpec) {
  const translated = translateReportSpec(spec, () => ({
    ok: true,
    catalogId: DATA_CATALOG_ID,
    component: DATA_TABLE_COMPONENT,
    props: {},
  }));
  if (!translated.ok) throw new Error(`translateReportSpec failed: ${JSON.stringify(translated)}`);
  return { components: translated.value.components, bindings: translated.value.bindings };
}

/** Shared Host admission, restore, edit conflict, retry, upgrade projection, and fail-closed probe. */
async function runHostProbe(): Promise<ProbeOutcome> {
  const snap = makeTableSnapshot([{ id: 'CTR-1001', revenue: 123.4, margin: 12.5 }]);
  const cfg = DEFAULT_GENUI_RUNTIME.itemConfig('r1', 'report', () => ({
    ok: true,
    snapshotRoot: snap,
    sourceId: TASK_OBSERVATION_SOURCE,
  }));
  const validSpec: ReportLayoutSpec = {
    schemaVersion: 'dynamic_report.v2',
    root: 'root',
    sources: [
      { sourceId: 's1', kind: 'data_table', binding: 'b1' },
      { sourceId: 's2', kind: 'data_table', binding: 'b2' },
    ],
    elements: [
      { id: 'root', type: 'report_root', props: { title: 'Revenue Brief', layout: 'report' }, children: ['t1', 't2', 'n1'] },
      { id: 't1', type: 'table', props: { sourceId: 's1', columns: ['id', 'revenue', 'margin'] } },
      { id: 't2', type: 'table', props: { sourceId: 's2', columns: ['id', 'revenue', 'margin'] } },
      { id: 'n1', type: 'narrative', props: { markdown: 'Contract CTR-1001 revenue reached 123.4 (+12.5%).', citations: ['s1'] } },
    ],
  };
  const validSub = translate(validSpec);
  const created = HostSurfaceItem.create(cfg, validSub);
  const rec = created.ok ? created.item.record() : null;
  const restored = rec ? HostSurfaceItem.restore(cfg, rec) : null;

  // Edit retaining the pinned bindings advances rev 1 -> 2; reusing stale baseRev 1 fails closed with stale_base_rev.
  const retainedEditSub = { components: validSub.components, bindings: {} };
  const edited = restored?.ok ? restored.item.edit({ baseRev: 1, submission: retainedEditSub }) : null;
  const stale = restored?.ok ? restored.item.edit({ baseRev: 1, submission: retainedEditSub }) : null;
  const upgrade = restored?.ok ? restored.item.readForRenderer(new Set([STANDARD_CATALOG_ID])) : null;

  // Single-block retry: restore with `t2` (`s2`) in `partial` state while `t1` stays `ready`, then retry `t2` into `ready`.
  const partialRecord = rec
    ? {
        ...rec,
        bindings: {
          ...rec.bindings,
          s2: {
            ...rec.bindings.s2!,
            status: 'partial',
            attempts: [{ ...rec.bindings.s2!.attempts[0]!, status: 'partial' }],
            evidence: [],
          },
        },
        statusByComponentId: { ...rec.statusByComponentId, t2: 'partial' },
      }
    : null;
  const retryRestored = partialRecord ? HostSurfaceItem.restore(cfg, partialRecord) : null;
  const retryBeforeCode = retryRestored?.ok ? retryRestored.item.canRetryBlock('t2') : 'restore_failed';
  const retryOutcome = retryRestored?.ok
    ? await retryRestored.item.retryBlock('t2', async () => ({
        kind: 'snapshot',
        snapshotRoot: snap,
        sourceId: TASK_OBSERVATION_SOURCE,
      }))
    : null;

  // Negative fail-closed invariants: malformed HostItemRecord, invalid /bindings/<name> subpaths, unauthorized number.
  const badRecordNull = HostSurfaceItem.restore(cfg, null);
  const badRecordVersion = HostSurfaceItem.restore(cfg, rec ? { ...rec, recordVersion: 2 } : { recordVersion: 2 });
  const badRecordMissing = HostSurfaceItem.restore(cfg, { recordVersion: 1, itemId: 'r1' });
  const badBindingSubpath = HostSurfaceItem.create(cfg, {
    components: validSub.components.map(component =>
      component.id === 't1' ? { ...component, snapshot: { '@path': '/bindings/s1/nested' } } : component,
    ),
    bindings: validSub.bindings,
  });
  const badBindingEmpty = HostSurfaceItem.create(cfg, {
    components: validSub.components.map(component =>
      component.id === 't1' ? { ...component, snapshot: { '@path': '/bindings/' } } : component,
    ),
    bindings: validSub.bindings,
  });
  const badNumberSpec: ReportLayoutSpec = {
    ...validSpec,
    elements: validSpec.elements.map(element =>
      element.type === 'narrative' && element.id === 'n1'
        ? { ...element, props: { ...element.props, markdown: 'Unauthorized figure 999.5 reported.' } }
        : element,
    ),
  };
  const badNumber = HostSurfaceItem.create(cfg, translate(badNumberSpec));

  return {
    createdOk: created.ok,
    restoredOk: restored?.ok ?? false,
    editedRev: edited?.ok ? edited.rev : null,
    staleBaseRevCodes: stale && !stale.ok ? stale.errors.map(error => error.code) : [],
    retryBeforeCode,
    retryOk: retryOutcome?.ok ?? false,
    retryNextRev: retryOutcome?.ok ? retryOutcome.rev : null,
    upgradeSubstituted: upgrade?.kind === 'surface' ? upgrade.substitutedBlocks : [],
    badRecordNullCodes: !badRecordNull.ok ? [...new Set(badRecordNull.errors.map(error => error.code))] : [],
    badRecordVersionCodes: !badRecordVersion.ok ? [...new Set(badRecordVersion.errors.map(error => error.code))] : [],
    badRecordMissingCodes: !badRecordMissing.ok ? [...new Set(badRecordMissing.errors.map(error => error.code))] : [],
    badBindingSubpathCodes: !badBindingSubpath.ok ? [...new Set(badBindingSubpath.errors.map(error => error.code))] : [],
    badBindingEmptyCodes: !badBindingEmpty.ok ? [...new Set(badBindingEmpty.errors.map(error => error.code))] : [],
    badNumberCodes: !badNumber.ok ? [...new Set(badNumber.errors.map(error => error.code))] : [],
  };
}

interface WorkerdRuntime {
  readonly Miniflare: new (options: unknown) => {
    readonly ready: Promise<unknown>;
    dispatchFetch(input: string, init?: { readonly method?: string; readonly body?: string }): Promise<{
      readonly ok: boolean;
      json(): Promise<unknown>;
      text(): Promise<string>;
    }>;
    dispose(): Promise<void>;
  };
  readonly convertV4MiniflareOptions: (options: unknown) => unknown;
  readonly compatibilityDate: string;
}

function resolveWorkerdRuntime(): WorkerdRuntime | null {
  try {
    const watchWorkerPkg = path.join(REPO_ROOT, 'packages/watch-worker/package.json');
    if (!existsSync(watchWorkerPkg)) return null;
    const fromWatch = createRequire(watchWorkerPkg);
    const miniflareEntry = fromWatch.resolve('miniflare');
    const workerdPkg = createRequire(miniflareEntry)('workerd') as { default: string; compatibilityDate: string };
    if (!existsSync(workerdPkg.default)) return null;
    const mf = fromWatch('miniflare') as Pick<WorkerdRuntime, 'Miniflare' | 'convertV4MiniflareOptions'>;
    return { ...mf, compatibilityDate: workerdPkg.compatibilityDate };
  } catch {
    return null;
  }
}

function hasBunRuntime(): boolean {
  const probe = spawnSync(BUN_BIN, ['--version'], { encoding: 'utf8' });
  if (probe.status === 0) return true;
  if (process.env.BYOK_REQUIRE_BUN === '1') {
    throw new Error(`BYOK_REQUIRE_BUN=1 but ${BUN_BIN} is unavailable: ${probe.stderr || probe.error?.message}`);
  }
  return false;
}

const PROBE_MODULE_SOURCE = `
import { HostSurfaceItem } from '@aimpact-inc/gen-ui-host';
import { translateReportSpec } from './src/reports/layout/report-layout.ts';
import { DEFAULT_GENUI_RUNTIME, TASK_OBSERVATION_SOURCE } from './src/host/genui/config.ts';
import { DATA_CATALOG_ID, STANDARD_CATALOG_ID } from './src/host/genui/catalogs.ts';
import { DATA_TABLE_COMPONENT } from './src/host/genui/data-catalog.ts';

function makeTableSnapshot(rows) {
  return {
    asOf: '2026-12-14',
    source: { label: 'Revenue Ledger' },
    title: 'Quarterly Revenue',
    columns: [
      { key: 'id', label: 'ID', type: 'identifier' },
      { key: 'revenue', label: 'Revenue', type: 'number' },
      { key: 'margin', label: 'Margin', type: 'percent' },
    ],
    rows,
  };
}

function translate(spec) {
  const translated = translateReportSpec(spec, () => ({
    ok: true,
    catalogId: DATA_CATALOG_ID,
    component: DATA_TABLE_COMPONENT,
    props: {},
  }));
  if (!translated.ok) throw new Error('translateReportSpec failed: ' + JSON.stringify(translated));
  return { components: translated.value.components, bindings: translated.value.bindings };
}

export async function runProbe() {
  const snap = makeTableSnapshot([{ id: 'CTR-1001', revenue: 123.4, margin: 12.5 }]);
  const cfg = DEFAULT_GENUI_RUNTIME.itemConfig('r1', 'report', () => ({
    ok: true,
    snapshotRoot: snap,
    sourceId: TASK_OBSERVATION_SOURCE,
  }));
  const validSpec = {
    schemaVersion: 'dynamic_report.v2',
    root: 'root',
    sources: [
      { sourceId: 's1', kind: 'data_table', binding: 'b1' },
      { sourceId: 's2', kind: 'data_table', binding: 'b2' },
    ],
    elements: [
      { id: 'root', type: 'report_root', props: { title: 'Revenue Brief', layout: 'report' }, children: ['t1', 't2', 'n1'] },
      { id: 't1', type: 'table', props: { sourceId: 's1', columns: ['id', 'revenue', 'margin'] } },
      { id: 't2', type: 'table', props: { sourceId: 's2', columns: ['id', 'revenue', 'margin'] } },
      { id: 'n1', type: 'narrative', props: { markdown: 'Contract CTR-1001 revenue reached 123.4 (+12.5%).', citations: ['s1'] } },
    ],
  };
  const validSub = translate(validSpec);
  const created = HostSurfaceItem.create(cfg, validSub);
  const rec = created.ok ? created.item.record() : null;
  const restored = rec ? HostSurfaceItem.restore(cfg, rec) : null;
  const retainedEditSub = { components: validSub.components, bindings: {} };
  const edited = restored?.ok ? restored.item.edit({ baseRev: 1, submission: retainedEditSub }) : null;
  const stale = restored?.ok ? restored.item.edit({ baseRev: 1, submission: retainedEditSub }) : null;
  const upgrade = restored?.ok ? restored.item.readForRenderer(new Set([STANDARD_CATALOG_ID])) : null;

  const partialRecord = rec
    ? {
        ...rec,
        bindings: {
          ...rec.bindings,
          s2: {
            ...rec.bindings.s2,
            status: 'partial',
            attempts: [{ ...rec.bindings.s2.attempts[0], status: 'partial' }],
            evidence: [],
          },
        },
        statusByComponentId: { ...rec.statusByComponentId, t2: 'partial' },
      }
    : null;
  const retryRestored = partialRecord ? HostSurfaceItem.restore(cfg, partialRecord) : null;
  const retryBeforeCode = retryRestored?.ok ? retryRestored.item.canRetryBlock('t2') : 'restore_failed';
  const retryOutcome = retryRestored?.ok
    ? await retryRestored.item.retryBlock('t2', async () => ({
        kind: 'snapshot',
        snapshotRoot: snap,
        sourceId: TASK_OBSERVATION_SOURCE,
      }))
    : null;

  const badRecordNull = HostSurfaceItem.restore(cfg, null);
  const badRecordVersion = HostSurfaceItem.restore(cfg, rec ? { ...rec, recordVersion: 2 } : { recordVersion: 2 });
  const badRecordMissing = HostSurfaceItem.restore(cfg, { recordVersion: 1, itemId: 'r1' });
  const badBindingSubpath = HostSurfaceItem.create(cfg, {
    components: validSub.components.map(c => c.id === 't1' ? { ...c, snapshot: { '@path': '/bindings/s1/nested' } } : c),
    bindings: validSub.bindings,
  });
  const badBindingEmpty = HostSurfaceItem.create(cfg, {
    components: validSub.components.map(c => c.id === 't1' ? { ...c, snapshot: { '@path': '/bindings/' } } : c),
    bindings: validSub.bindings,
  });
  const badNumberSpec = {
    ...validSpec,
    elements: validSpec.elements.map(el =>
      el.id === 'n1' ? { ...el, props: { ...el.props, markdown: 'Unauthorized figure 999.5 reported.' } } : el
    ),
  };
  const badNumber = HostSurfaceItem.create(cfg, translate(badNumberSpec));

  return {
    createdOk: created.ok,
    restoredOk: restored?.ok ?? false,
    editedRev: edited?.ok ? edited.rev : null,
    staleBaseRevCodes: stale && !stale.ok ? stale.errors.map(e => e.code) : [],
    retryBeforeCode,
    retryOk: retryOutcome?.ok ?? false,
    retryNextRev: retryOutcome?.ok ? retryOutcome.rev : null,
    upgradeSubstituted: upgrade?.kind === 'surface' ? upgrade.substitutedBlocks : [],
    badRecordNullCodes: !badRecordNull.ok ? [...new Set(badRecordNull.errors.map(e => e.code))] : [],
    badRecordVersionCodes: !badRecordVersion.ok ? [...new Set(badRecordVersion.errors.map(e => e.code))] : [],
    badRecordMissingCodes: !badRecordMissing.ok ? [...new Set(badRecordMissing.errors.map(e => e.code))] : [],
    badBindingSubpathCodes: !badBindingSubpath.ok ? [...new Set(badBindingSubpath.errors.map(e => e.code))] : [],
    badBindingEmptyCodes: !badBindingEmpty.ok ? [...new Set(badBindingEmpty.errors.map(e => e.code))] : [],
    badNumberCodes: !badNumber.ok ? [...new Set(badNumber.errors.map(e => e.code))] : [],
  };
}

export function runLargeReport() {
  const children = [];
  const sources = [];
  const elements = [];
  const snapshots = {};
  for (let i = 0; i < 8; i++) {
    const sid = 's' + i;
    const tid = 't' + i;
    const nid = 'n' + i;
    children.push(tid, nid);
    sources.push({ sourceId: sid, kind: 'data_table', binding: 'b' + i });
    const rows = Array.from({ length: 50 }, (_, r) => ({
      id: 'CTR-' + i + '-' + r,
      revenue: 1000 + i * 17.5 + r,
      margin: 5.5 + (r % 10),
    }));
    snapshots[sid] = makeTableSnapshot(rows);
    const val = 1000 + i * 17.5;
    elements.push(
      { id: tid, type: 'table', props: { sourceId: sid, columns: ['id', 'revenue', 'margin'] } },
      {
        id: nid,
        type: 'narrative',
        props: {
          markdown: 'Contract CTR-' + i + '-0 verified revenue ' + val + ' with margin 5.5%.',
          citations: [sid],
        },
      },
    );
  }
  const submission = translate({
    schemaVersion: 'dynamic_report.v2',
    root: 'root',
    sources,
    elements: [
      { id: 'root', type: 'report_root', props: { title: 'Large Quarterly Report', layout: 'report' }, children },
      ...elements,
    ],
  });
  const cfg = DEFAULT_GENUI_RUNTIME.itemConfig('r-large', 'report', (_entry, bindingName) => ({
    ok: true,
    snapshotRoot: snapshots[bindingName],
    sourceId: TASK_OBSERVATION_SOURCE,
  }));
  const res = HostSurfaceItem.create(cfg, submission);
  if (!res.ok) throw new Error('large report refused: ' + JSON.stringify(res.errors));
  return { ok: true, blockCount: Object.keys(res.item.record().bindings).length };
}
`;

const EXPECTED_PROBE: ProbeOutcome = {
  createdOk: true,
  restoredOk: true,
  editedRev: 2,
  staleBaseRevCodes: ['stale_base_rev'],
  retryBeforeCode: null,
  retryOk: true,
  retryNextRev: 2,
  upgradeSubstituted: ['t1', 't2'],
  badRecordNullCodes: ['schema_invalid'],
  badRecordVersionCodes: ['schema_invalid'],
  badRecordMissingCodes: ['schema_invalid'],
  badBindingSubpathCodes: ['binding_path'],
  badBindingEmptyCodes: ['binding_path'],
  badNumberCodes: ['evidence_unsupported'],
};

const workerdRuntime = resolveWorkerdRuntime();
const bunAvailable = hasBunRuntime();

describe('@aimpact-inc/gen-ui-host WASM parity and fail-closed invariants across Node, Bun, and workerd', () => {
  it('enforces admission, edit conflict, block retry, upgrade projection, and fail-closed error codes in Node', async () => {
    const outcome = await runHostProbe();
    expect(outcome).toEqual(EXPECTED_PROBE);
  });

  it.skipIf(!bunAvailable)('produces identical fail-closed error codes and outcomes in Bun', () => {
    const script = `${PROBE_MODULE_SOURCE}\nconsole.log(JSON.stringify(await runProbe()));\n`;
    const run = spawnSync(BUN_BIN, ['-e', script], { cwd: APP_ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(run.status, `bun stderr:\n${run.stderr}`).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual(EXPECTED_PROBE);
  }, 30_000);

  it.skipIf(workerdRuntime === null)('bundles cleanly with zero runtime codegen and matches Node/Bun fail-closed error codes in workerd', async () => {
    const workerSource = `${PROBE_MODULE_SOURCE}
export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/probe') return Response.json(await runProbe());
    if (pathname === '/large') return Response.json(runLargeReport());
    return new Response('not found', { status: 404 });
  },
};
`;
    const bundled = await build({
      stdin: { contents: workerSource, resolveDir: APP_ROOT, loader: 'ts' },
      bundle: true,
      minify: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      target: 'es2022',
      mainFields: ['module', 'main'],
      conditions: ['workerd', 'worker', 'import'],
      external: ['*.wasm'],
      metafile: true,
    });

    const jsText = bundled.outputFiles[0]!.text;
    const genUiInputs = Object.keys(bundled.metafile.inputs).filter(input => input.includes('gen-ui-host'));
    expect(genUiInputs.some(input => input.endsWith('/workerd.mjs'))).toBe(true);
    expect(genUiInputs.some(input => input.endsWith('/index.mjs'))).toBe(false);
    // Zero Node fs builtins and zero runtime code generation (eval / new Function) in workerd.
    expect(jsText).not.toContain('node:fs');
    expect(jsText).not.toMatch(/\beval\s*\(/);
    expect(jsText).not.toMatch(/\bnew\s+Function\s*\(/);

    const genUiDir = path.dirname(createRequire(path.join(APP_ROOT, 'package.json')).resolve('@aimpact-inc/gen-ui-host'));
    const wasmBytes = readFileSync(path.join(genUiDir, 'gen_ui_wasm_bg.wasm'));
    const jsBytes = Buffer.from(jsText, 'utf8');
    const uncompressedTotal = jsBytes.length + wasmBytes.length;
    const brotliTotal =
      brotliCompressSync(jsBytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length +
      brotliCompressSync(wasmBytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    // Stay well inside Cloudflare Workers deployment limits (3 MiB compressed Free / 10 MiB Paid).
    expect(uncompressedTotal).toBeLessThan(3 * 1024 * 1024);
    expect(brotliTotal).toBeLessThan(1024 * 1024);

    const mf = new workerdRuntime!.Miniflare(workerdRuntime!.convertV4MiniflareOptions({
      compatibilityDate: workerdRuntime!.compatibilityDate,
      modules: [
        { type: 'ESModule', path: 'worker.mjs', contents: jsText },
        { type: 'CompiledWasm', path: 'gen_ui_wasm_bg.wasm', contents: wasmBytes },
      ],
    }));
    try {
      await mf.ready;
      const probeRes = await mf.dispatchFetch('https://genui.test/probe');
      expect(probeRes.ok, `workerd /probe failed`).toBe(true);
      expect(await probeRes.json()).toEqual(EXPECTED_PROBE);

      const largeRes = await mf.dispatchFetch('https://genui.test/large');
      expect(largeRes.ok, `workerd /large failed`).toBe(true);
      expect(await largeRes.json()).toEqual({ ok: true, blockCount: 8 });
    } finally {
      await mf.dispose();
    }
  }, 60_000);
});
