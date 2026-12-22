import { HostSurfaceItem, type HostItemRecord } from '@aimpact-inc/gen-ui-host';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHostLayout } from '@byok-sdk/client/host-layout';
import { afterEach, describe, expect, it } from 'vitest';
import hostExtension from '../../../extensions/host.ts';
import { CODE_SAMPLE_CAP, DEV_LEAF_FIXTURES } from '../../widgets/dev-leaf.fixtures.ts';
import {
  CODE_SAMPLE_EXCERPT_CHARACTERS, CODE_SAMPLE_SUMMARY_TOTAL_KEY, codeSampleLimit, readDevLeaf, VERIFICATION_CLAIM_REASON,
} from '../../widgets/dev-leaf.ts';
import { defaultReportExtensions } from '../reports/defaults.ts';
import { genUiRuntimeOf } from '../reports/service.ts';
import { HostStore } from '../store/store.ts';
import { STANDARD_CATALOG_ID } from './catalogs.ts';
import { createGenUiRuntime } from './config.ts';
import {
  checkDevLeaf, DEV_CATALOG_ID, DEV_COMPONENTS, DEV_GENUI_CATALOG, DEV_UI_CATALOG, DEV_UI_VERSION, withDevAssembly,
} from './dev-assembly.ts';
import pin from './dev-ui.catalog.pin.json' with { type: 'json' };
import { FINANCE_CATALOG_ID, financeReportExtensions } from './finance-assembly.ts';
import { widgetView } from './project.ts';

const desktopRoot = path.resolve(import.meta.dirname, '../../..');
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Every string value inside `value` long enough that finding it in a message means the message repeats the props. */
function propStrings(value: unknown): string[] {
  if (typeof value === 'string') return value.length >= 4 ? [value.slice(0, 64)] : [];
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(propStrings);
  return [];
}

const unresolved = () => ({ ok: false as const, reason: 'unresolved' as const });

/** A card whose root `Card` holds one dev-ui leaf. */
const devCard = (component: string, props: Readonly<Record<string, unknown>>) => ({
  components: [
    { id: 'root', component: 'Card', child: 'leaf' },
    { id: 'leaf', component, '@catalogId': DEV_CATALOG_ID, ...props },
  ],
});

const storedWidget = (record: HostItemRecord, component = 'CodeSample') => ({
  id: 'w1' as const,
  record,
  actions: {},
  acceptedActions: [] as readonly string[],
  anchor: 0,
  threadId: 'main',
  turnId: 't1',
  component,
  request: null,
});

describe('dev-ui catalog pin', () => {
  it('matches the pinned sha256 byte for byte', async () => {
    const bytes = await readFile(path.join(import.meta.dirname, 'dev-ui.catalog.json'));
    const record: unknown = JSON.parse(await readFile(path.join(import.meta.dirname, 'dev-ui.catalog.pin.json'), 'utf8'));
    expect(record).toEqual({
      package: 'dev-ui',
      version: DEV_UI_VERSION,
      repository: 'aimpact-inc/nsh-dev-ui',
      commit: expect.stringMatching(/^[0-9a-f]{40}$/),
      path: 'src/catalog.json',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(DEV_UI_VERSION).toBe('0.8.0');
  });

  // The pin record is the one place that names the reviewed upstream commit; the NSH app must build the same one.
  it('keeps the NSH app dependency on the pinned commit', async () => {
    const manifest: unknown = JSON.parse(await readFile(path.join(desktopRoot, 'nsh-app/nsh.json'), 'utf8'));
    const lock: unknown = JSON.parse(await readFile(path.join(desktopRoot, 'nsh-app/nsh.lock'), 'utf8'));
    expect(manifest).toMatchObject({ dependencies: { 'dev-ui': { github: pin.repository, rev: pin.commit } } });
    expect(lock).toMatchObject({ packages: expect.arrayContaining([{
      name: pin.package,
      version: pin.version,
      source: `git+https://github.com/${pin.repository}?rev=${pin.commit}`,
      commit: pin.commit,
      dir: expect.any(String),
      exports: expect.any(Object),
      dependencies: expect.any(Array),
    }]) });
  });

  it('registers the pinned catalog with its three leaves and the CodeSample cap', () => {
    expect(DEV_UI_CATALOG.catalogId).toBe(DEV_CATALOG_ID);
    expect([...DEV_COMPONENTS]).toEqual(['CodeSample', 'MetricCards', 'StructuredDetails']);
    expect(codeSampleLimit(DEV_UI_CATALOG)).toBe(CODE_SAMPLE_CAP);
    expect(Object.isFrozen(DEV_UI_CATALOG.components)).toBe(true);
    expect(DEV_GENUI_CATALOG).toMatchObject({ adapters: {}, rendererSupported: true, cardSupported: true });
  });
});

describe('dev-ui leaf pre-check', () => {
  it.each(DEV_LEAF_FIXTURES)('$name', fixture => {
    const checked = checkDevLeaf(fixture.component, fixture.props);
    if (fixture.refusedAt.length === 0) {
      expect(checked).toEqual({ ok: true, value: fixture.props });
      if (checked.ok) expect(checked.value).not.toBe(fixture.props);
      return;
    }
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.issues.map(issue => issue.pointer)).toEqual(fixture.refusedAt);
    const echoed = propStrings(fixture.props);
    for (const issue of checked.issues) {
      expect(issue.component).toBe(fixture.component);
      for (const text of echoed) expect(issue.reason).not.toContain(text);
    }
  });

  it.each(DEV_LEAF_FIXTURES.filter(fixture => fixture.drawn !== undefined))('reads stored $name as the NSH renderer does', fixture => {
    const reading = readDevLeaf(fixture.component, fixture.props, codeSampleLimit(DEV_UI_CATALOG));
    expect(reading.kind).toBe(fixture.drawn);
    // Each rule both sides share refuses exactly where the Host pre-check does.
    if (reading.kind === 'notice') expect(reading.issues.map(issue => issue.pointer)).toEqual(fixture.refusedAt);
  });

  it('gives reasons in the schema words, never the props', () => {
    const reasons = (component: string, props: unknown) => {
      const checked = checkDevLeaf(component, props);
      return checked.ok ? [] : checked.issues.map(issue => `${issue.pointer} ${issue.reason}`);
    };
    expect(reasons('CodeSample', { sourceCode: 'x'.repeat(CODE_SAMPLE_CAP + 1) })).toEqual([`/sourceCode must have at most ${CODE_SAMPLE_CAP} characters`]);
    expect(reasons('CodeSample', { sourceCode: 'ok', theme: 'secret-theme' })).toEqual(['/theme is not a property of this component']);
    expect(reasons('CodeSample', { sourceCode: 'ok', [CODE_SAMPLE_SUMMARY_TOTAL_KEY]: CODE_SAMPLE_CAP + 1 }))
      .toEqual([`/${CODE_SAMPLE_SUMMARY_TOTAL_KEY} is not a property of this component`]);
    expect(reasons('MetricCards', { stats: [{ id: 'a', label: 'A', value: '1', trend: 'sideways' }] })).toEqual(['/stats/0/trend is not one of the allowed values']);
    expect(reasons('MetricCards', { stats: [] })).toEqual(['/stats must have at least 1 items']);
    expect(reasons('StructuredDetails', { sections: [] })).toEqual(['/title is required', '/sections must have at least 1 items']);
    expect(reasons('MetricCards', { stats: [{ id: 'a', label: 'A', value: '1', values: [1, Number.NaN] }] })).toEqual(['/stats/0/values/1 must be of type number']);
    expect(reasons('MetricCards', { stats: [{ id: 'a', label: 'A', value: '1' }], verified: true })).toEqual([`/verified ${VERIFICATION_CLAIM_REASON}`]);
  });

  it('dispatches by component and validates only that component, with the root $defs', () => {
    const renewal = DEV_LEAF_FIXTURES.find(fixture => fixture.name === 'structured details of a contract renewal');
    expect(renewal).toBeDefined();
    const asMetrics = checkDevLeaf('MetricCards', renewal?.props);
    expect(asMetrics.ok).toBe(false);
    if (!asMetrics.ok) {
      expect(asMetrics.issues.map(issue => issue.pointer)).toEqual(['/stats', '/title', '/kind', '/sections']);
      expect(asMetrics.issues.every(issue => issue.component === 'MetricCards')).toBe(true);
    }
    // A `$defs` entry is not a component, though its own schema would accept these props.
    expect(checkDevLeaf('StatCardItem', { id: 'a', label: 'A', value: '1' })).toEqual({
      ok: false, issues: [{ component: 'StatCardItem', pointer: '', reason: 'is not a component of the dev-ui catalog' }],
    });
    // `MetricCards` items resolve `#/$defs/StatCardItem` from the catalog root.
    expect(checkDevLeaf('MetricCards', { stats: [{ id: 'a', label: 'A', value: '1', extra: true }] })).toMatchObject({
      ok: false, issues: [{ pointer: '/stats/0/extra', reason: 'is not a property of this component' }],
    });
    expect(checkDevLeaf('StructuredDetails', [{ id: 'row', label: 'Row' }])).toEqual({
      ok: false, issues: [{ component: 'StructuredDetails', pointer: '', reason: 'must be of type object' }],
    });
  });
});

describe('dev-ui evidence', () => {
  it('refuses a dev-ui card asking to be verified, at each claim', () => {
    const claims = checkDevLeaf('MetricCards', {
      stats: [{ id: 'revenue', label: 'Revenue', value: '$1.2M' }], verified: true, snapshot: {}, snapshotRef: 'snap_q4',
    });
    expect(claims).toEqual({
      ok: false,
      issues: ['/verified', '/snapshot', '/snapshotRef'].map(pointer => ({ component: 'MetricCards', pointer, reason: VERIFICATION_CLAIM_REASON })),
    });
  });

  it('admits a dev-ui card with no snapshot binding and no verified figure, and keeps it out of reports', () => {
    const runtime = createGenUiRuntime({ catalogs: [DEV_GENUI_CATALOG] });
    expect(runtime.rendererCatalogIds.has(DEV_CATALOG_ID)).toBe(true);
    const metrics = { stats: [{ id: 'builds', label: 'Builds', value: '12', values: [9, 12] }] };
    const created = HostSurfaceItem.create(runtime.itemConfig('w1', 'card', unresolved), devCard('MetricCards', metrics), { uiInitial: {} });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.item.record().bindings).toEqual({});
    expect(runtime.headline(DEV_CATALOG_ID, 'MetricCards', metrics)).toBeUndefined();
    expect(JSON.stringify(created.item.readForRenderer(runtime.rendererCatalogIds))).toContain('"component":"MetricCards"');
    const restored = runtime.restoreCard('w1', created.item.record(), unresolved);
    expect(restored.ok).toBe(true);

    // gen-ui's own catalog check refuses the claim too: the catalog closes every leaf's properties.
    const claimed = HostSurfaceItem.create(runtime.itemConfig('w2', 'card', unresolved), devCard('MetricCards', { ...metrics, verified: true }), { uiInitial: {} });
    expect(claimed.ok).toBe(false);

    // A report takes no passive leaf, so a dev-ui card never backs a report source or its number checks.
    const report = HostSurfaceItem.create(
      runtime.itemConfig('r1', 'report', unresolved, { requireReadyBlock: false }), devCard('MetricCards', metrics), { uiInitial: {} },
    );
    expect(report.ok).toBe(false);
  });
});

describe('dev-ui stored over-cap CodeSample restore (#3425)', () => {
  const runtime = createGenUiRuntime({ catalogs: [DEV_GENUI_CATALOG] });
  const metrics = { stats: [{ id: 'builds', label: 'Builds', value: '12', values: [9, 12] }] };

  function storedCompoundCard(sampleProps: Readonly<Record<string, unknown>>, otherProps: Readonly<Record<string, unknown>> = metrics): HostItemRecord {
    const base = HostSurfaceItem.create(runtime.itemConfig('w1', 'card', unresolved), {
      components: [
        { id: 'root', component: 'Card', child: 'body' },
        { id: 'body', component: 'Column', children: ['sample', 'other'] },
        { id: 'sample', component: 'CodeSample', '@catalogId': DEV_CATALOG_ID, sourceCode: 'placeholder', codeLanguage: 'tsx' },
        { id: 'other', component: 'MetricCards', '@catalogId': DEV_CATALOG_ID, ...metrics },
      ],
    }, { uiInitial: {} });
    if (!base.ok) throw new Error(`Base fixture card did not create: ${base.errors.map(error => error.code).join(', ')}`);
    const record = structuredClone(base.item.record());
    return {
      ...record,
      components: record.components.map(component =>
        component.id === 'sample'
          ? { id: 'sample', component: 'CodeSample', '@catalogId': DEV_CATALOG_ID, ...sampleProps }
          : component.id === 'other'
            ? { id: 'other', component: 'MetricCards', '@catalogId': DEV_CATALOG_ID, ...otherProps }
            : component,
      ),
    };
  }

  it('restores an over-cap CodeSample plus another block with the shared summary rule and the other block intact', () => {
    // Include markup (`<div>`) and non-BMP code points so restore proves plain-text code safety and code-point counting.
    const prefix = '<div>\u{1F600}</div>\n';
    const overCapSource = `${prefix}${'x'.repeat(CODE_SAMPLE_CAP)}`;
    const stored = storedCompoundCard({ sourceCode: overCapSource, codeLanguage: 'tsx' });
    const expected = readDevLeaf('CodeSample', { sourceCode: overCapSource, codeLanguage: 'tsx' }, codeSampleLimit(DEV_UI_CATALOG));
    expect(expected.kind).toBe('summary');
    if (expected.kind !== 'summary') return;

    // Raw `HostSurfaceItem.restore` fails the whole card on an over-cap stored CodeSample.
    expect(HostSurfaceItem.restore(runtime.itemConfig('w1', 'card', unresolved), stored).ok).toBe(false);

    const refused: string[] = [];
    const view = widgetView(storedWidget(stored), code => refused.push(code), runtime);
    expect(refused).toEqual([]);
    expect(view.surface?.kind).toBe('surface');
    if (view.surface?.kind !== 'surface') return;

    const components = view.surface.createSurface.createSurface.components;
    const sample = components.find(component => component.id === 'sample');
    const other = components.find(component => component.id === 'other');
    expect(sample).toEqual({
      id: 'sample',
      component: 'CodeSample',
      '@catalogId': DEV_CATALOG_ID,
      sourceCode: expected.excerpt,
      codeLanguage: 'tsx',
      [CODE_SAMPLE_SUMMARY_TOTAL_KEY]: expected.characters,
    });
    expect([...(sample?.sourceCode as string)]).toHaveLength(CODE_SAMPLE_EXCERPT_CHARACTERS);
    expect(other).toEqual({ id: 'other', component: 'MetricCards', '@catalogId': DEV_CATALOG_ID, ...metrics });

    // The renderer's shared `readDevLeaf` produces the exact same summary from the restored surface as from raw props.
    expect(readDevLeaf('CodeSample', sample, codeSampleLimit(DEV_UI_CATALOG), { allowProjected: true })).toEqual(expected);

    // Restoring never mutates the stored record.
    expect(stored.components.find(component => component.id === 'sample')?.sourceCode).toBe(overCapSource);

    // A renderer without dev-ui still receives `UpgradeRequired` for both blocks without summary metadata leaking onto it.
    const restored = runtime.restoreCard('w1', stored, unresolved);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    const upgrade = restored.readForRenderer(new Set([STANDARD_CATALOG_ID]));
    expect(upgrade.kind).toBe('surface');
    if (upgrade.kind !== 'surface') return;
    expect(upgrade.createSurface.createSurface.components.find(component => component.id === 'sample')).toEqual({
      id: 'sample', component: 'UpgradeRequired', '@catalogId': STANDARD_CATALOG_ID,
      missingCatalogId: DEV_CATALOG_ID, missingComponent: 'CodeSample',
    });
  });

  it('still fails closed when a stored record spoofs summary metadata, claims verification, or breaks a sibling block', () => {
    const spoofed = storedCompoundCard({ sourceCode: 'short', [CODE_SAMPLE_SUMMARY_TOTAL_KEY]: CODE_SAMPLE_CAP + 1 });
    const verified = storedCompoundCard({ sourceCode: 'x'.repeat(CODE_SAMPLE_CAP + 1), verified: true });
    const badSibling = storedCompoundCard({ sourceCode: 'x'.repeat(CODE_SAMPLE_CAP + 1) }, { stats: [] });

    for (const record of [spoofed, verified, badSibling]) {
      const refused: string[] = [];
      const view = widgetView(storedWidget(record), code => refused.push(code), runtime);
      expect(view.surface).toBeNull();
      expect(refused.length).toBe(1);
    }
  });
});

describe('dev-ui registration', () => {
  it('adds the catalog beside finance in one runtime, keeping the widget assembly', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'byok-dev-assembly-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const store = HostStore.open(path.join(tmp, 'store.sqlite'));
    cleanups.push(async () => store.close());

    const factory = withDevAssembly(financeReportExtensions);
    expect(factory.widgetAssembly).toBe(financeReportExtensions.widgetAssembly);
    const extensions = factory(store);
    const base = financeReportExtensions(store);
    const catalogs = extensions.genui?.catalogs ?? [];
    expect(catalogs).toHaveLength((base.genui?.catalogs ?? []).length + 1);
    expect(catalogs.at(-1)).toBe(DEV_GENUI_CATALOG);
    expect(extensions.widgetAssembly).toBe(base.widgetAssembly);

    const runtime = genUiRuntimeOf(extensions);
    expect([...runtime.rendererCatalogIds]).toEqual(expect.arrayContaining([FINANCE_CATALOG_ID, DEV_CATALOG_ID]));
    const sample = HostSurfaceItem.create(runtime.itemConfig('w1', 'card', unresolved), devCard('CodeSample', { sourceCode: 'echo ready' }), { uiInitial: {} });
    expect(sample.ok).toBe(true);
    expect(withDevAssembly(defaultReportExtensions).widgetAssembly).toBeUndefined();
  });
});

describe('dev-ui isolation', () => {
  const scanned = ['src', 'nsh-app/src', 'nsh-app/App.tsx', 'extensions'];
  // Only the product's composition points turn it on, as they do for finance.
  const composition = new Set(['extensions/host.ts', 'nsh-app/App.tsx']);
  const devAssemblies = new Set(['src/host/genui/dev-assembly.ts', 'nsh-app/src/features/conversation/genui/dev-assembly.tsx']);
  const isTestFile = (rel: string) => /\.(?:test|fixture|fixtures)\.tsx?$|\.test-support\.ts$|\/test\//.test(rel);

  async function sources(rel: string): Promise<string[]> {
    const full = path.join(desktopRoot, rel);
    if (/\.tsx?$/.test(rel)) return [rel];
    const entries = await readdir(full, { withFileTypes: true });
    const nested = await Promise.all(entries.map(entry => (
      entry.isDirectory() ? sources(`${rel}/${entry.name}`) : Promise.resolve(/\.tsx?$/.test(entry.name) ? [`${rel}/${entry.name}`] : [])
    )));
    return nested.flat();
  }

  const specifiers = (content: string) =>
    [...content.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)].flatMap(match => (match[1] === undefined ? [] : [match[1]]));

  it('reads the dev-ui catalog and its package only in the optional dev assemblies', async () => {
    const files = (await Promise.all(scanned.map(sources))).flat().filter(rel => !isTestFile(rel));
    const violations: string[] = [];
    for (const rel of files) {
      for (const specifier of specifiers(await readFile(path.join(desktopRoot, rel), 'utf8'))) {
        const allowed = /dev-ui\.catalog(?:\.pin)?\.json$/.test(specifier) ? rel === 'src/host/genui/dev-assembly.ts'
          : /^dev-ui(?:\/|$)/.test(specifier) ? rel === 'nsh-app/src/features/conversation/genui/dev-assembly.tsx'
          : /\/dev-leaf(?:\.ts)?$/.test(specifier) ? devAssemblies.has(rel)
          : /\/dev-assembly(?:\.tsx?)?$/.test(specifier) ? composition.has(rel)
          : true;
        if (!allowed) violations.push(`${rel} -> ${specifier}`);
      }
    }
    expect(violations).toEqual([]);
  });

  // A fork drops dev-ui by passing `financeReportExtensions` (or its own factory) without `withDevAssembly`.
  it('loads none of it in a build without dev-ui (runtime zero-load proof)', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'byok-nodev-proof-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const modules = [
      'src/host/store/store.ts',
      'src/host/widgets/service.ts',
      'src/host/reports/defaults.ts',
      'src/host/reports/service.ts',
      'src/host/genui/project.ts',
      'src/widgets/report-markdown.ts',
      'src/host/genui/finance-assembly.ts',
      'extensions/starter.ts',
    ].map(rel => pathToFileURL(path.join(desktopRoot, rel)).href);
    const script = `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          const resolved = nextResolve(specifier, context);
          if (/dev-assembly|dev-leaf|dev-ui/.test(resolved.url)) throw new Error('FORBIDDEN_DEV_UI:' + resolved.url);
          return resolved;
        },
      });
      const loaded = await Promise.all(${JSON.stringify(modules)}.map(url => import(url)));
      const [{ HostStore }, , { defaultReportExtensions }, { genUiRuntimeOf }, , , { financeReportExtensions }] = loaded;
      const store = HostStore.open(${JSON.stringify(path.join(tmp, 'store.sqlite'))});
      const ids = [defaultReportExtensions, financeReportExtensions].flatMap(factory => [...genUiRuntimeOf(factory(store)).rendererCatalogIds]);
      store.close();
      console.log(JSON.stringify({ loaded: loaded.length, dev: ids.includes(${JSON.stringify(DEV_CATALOG_ID)}) }));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: desktopRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    expect(JSON.parse(stdout)).toEqual({ loaded: 8, dev: false });
  });

  it('is on in this product, beside finance', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'byok-dev-product-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const store = HostStore.open(path.join(home, 'store.sqlite'));
    cleanups.push(async () => store.close());
    const productId = 'byok-desktop-test';
    const productName = 'BYOK Desktop Test';
    const composed = await hostExtension.createExtensions?.({
      productId, productName, releaseVersion: '0.0.1',
      layout: resolveHostLayout({ productId, productName, homeDir: home }),
      helperHost: { mode: 'self-executable', executable: process.execPath },
      assetRoot: home, nativeAssetRoot: undefined,
    });
    const factory = composed?.reportExtensions;
    if (factory === undefined) throw new Error('This product composes no report extensions');
    expect([...genUiRuntimeOf(factory(store)).rendererCatalogIds]).toEqual(expect.arrayContaining([FINANCE_CATALOG_ID, DEV_CATALOG_ID]));
  });
});
