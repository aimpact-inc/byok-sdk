import { HostSurfaceItem } from '@aimpact-inc/gen-ui-host';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveHostLayout } from '@byok-sdk/client/host-layout';
import { afterEach, describe, expect, it } from 'vitest';
import hostExtension from '../../../extensions/host.ts';
import { WIDGET_LIMITS } from '../../widgets/limits.ts';
import { defaultReportExtensions } from '../reports/defaults.ts';
import { genUiRuntimeOf } from '../reports/service.ts';
import { HostStore } from '../store/store.ts';
import { createGenUiRuntime } from './config.ts';
import { DEV_CATALOG_ID, DEV_GENUI_CATALOG, withDevAssembly } from './dev-assembly.ts';
import pin from './dev-ui.catalog.pin.json' with { type: 'json' };
import { FINANCE_CATALOG_ID, financeReportExtensions } from './finance-assembly.ts';

const desktopRoot = path.resolve(import.meta.dirname, '../../..');
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const unresolved = () => ({ ok: false as const, reason: 'unresolved' as const });
const devCard = (component: string, props: Readonly<Record<string, unknown>>) => ({
  components: [{ id: 'root', component: 'Card', child: 'leaf' }, { id: 'leaf', component, '@catalogId': DEV_CATALOG_ID, ...props }],
});

describe('dev-ui catalog pin (#3405)', () => {
  it('matches the pinned sha256 byte for byte and keeps nsh.json and nsh.lock on the same commit', async () => {
    const bytes = await readFile(path.join(import.meta.dirname, 'dev-ui.catalog.json'));
    expect(pin).toEqual({
      package: 'dev-ui', version: '0.8.0', repository: 'aimpact-inc/nsh-dev-ui',
      commit: expect.stringMatching(/^[0-9a-f]{40}$/), path: 'src/catalog.json',
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    const manifest: unknown = JSON.parse(await readFile(path.join(desktopRoot, 'nsh-app/nsh.json'), 'utf8'));
    const lock: unknown = JSON.parse(await readFile(path.join(desktopRoot, 'nsh-app/nsh.lock'), 'utf8'));
    expect(manifest).toMatchObject({ dependencies: { 'dev-ui': { github: pin.repository, rev: pin.commit } } });
    expect(lock).toMatchObject({ packages: expect.arrayContaining([{
      name: pin.package, version: pin.version, source: `git+https://github.com/${pin.repository}?rev=${pin.commit}`,
      commit: pin.commit, dir: expect.any(String), exports: expect.any(Object), dependencies: expect.any(Array),
    }]) });
  });
});

describe('dev-ui card admission (#3405)', () => {
  const runtime = createGenUiRuntime({ catalogs: [DEV_GENUI_CATALOG] });

  it('admits valid dev-ui cards with no snapshot binding or headline, and round-trips through restore', () => {
    expect(runtime.rendererCatalogIds.has(DEV_CATALOG_ID)).toBe(true);
    const cards: readonly [string, Readonly<Record<string, unknown>>][] = [
      ['CodeSample', { sourceCode: 'echo ready', codeLanguage: 'sh' }],
      ['MetricCards', { stats: [{ id: 'builds', label: 'Builds', value: '12', values: [9, 12] }] }],
      ['StructuredDetails', { title: 'Renewal', sections: [{ id: 's1', label: 'Terms', rows: [{ id: 'r1', label: 'Term', value: '12m' }] }] }],
    ];
    for (const [component, props] of cards) {
      const created = HostSurfaceItem.create(runtime.itemConfig('w1', 'card', unresolved), devCard(component, props), { uiInitial: {} });
      expect(created.ok).toBe(true);
      if (!created.ok) continue;
      expect(created.item.record().bindings).toEqual({});
      expect(runtime.headline(DEV_CATALOG_ID, component, props)).toBeUndefined();
      expect(JSON.stringify(created.item.readForRenderer(runtime.rendererCatalogIds))).toContain(`"component":"${component}"`);
      expect(HostSurfaceItem.restore(runtime.itemConfig('w1', 'card', unresolved), created.item.record()).ok).toBe(true);
    }
  });

  it('refuses verified: true, CodeSample over WIDGET_LIMITS.itemBytes, and dev-ui leaves in reports', () => {
    const metrics = { stats: [{ id: 'revenue', label: 'Revenue', value: '$1.2M' }] };
    expect(HostSurfaceItem.create(runtime.itemConfig('w1', 'card', unresolved), devCard('MetricCards', { ...metrics, verified: true }), { uiInitial: {} }).ok).toBe(false);

    // Card budget WIDGET_LIMITS.itemBytes (65,536 bytes) refuses an over-cap CodeSample at create (#3425).
    const overBudget = HostSurfaceItem.create(
      runtime.itemConfig('w2', 'card', unresolved),
      devCard('CodeSample', { sourceCode: 'x'.repeat(WIDGET_LIMITS.itemBytes + 1) }),
      { uiInitial: {} },
    );
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) expect(overBudget.errors.map(error => error.code)).toContain('limit_exceeded');

    expect(HostSurfaceItem.create(
      runtime.itemConfig('r1', 'report', unresolved, { requireReadyBlock: false }), devCard('MetricCards', metrics), { uiInitial: {} },
    ).ok).toBe(false);
  });
});

describe('dev-ui registration and isolation (#3405)', () => {
  it('composes dev-ui beside finance in one runtime and keeps widgetAssembly', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'byok-dev-assembly-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const store = HostStore.open(path.join(tmp, 'store.sqlite'));
    cleanups.push(async () => store.close());

    const factory = withDevAssembly(financeReportExtensions);
    expect(factory.widgetAssembly).toBe(financeReportExtensions.widgetAssembly);
    expect(withDevAssembly(defaultReportExtensions).widgetAssembly).toBeUndefined();
    expect([...genUiRuntimeOf(factory(store)).rendererCatalogIds]).toEqual(expect.arrayContaining([FINANCE_CATALOG_ID, DEV_CATALOG_ID]));

    const productId = 'byok-desktop-test';
    const productName = 'BYOK Desktop Test';
    const composed = await hostExtension.createExtensions?.({
      productId, productName, releaseVersion: '0.0.1',
      layout: resolveHostLayout({ productId, productName, homeDir: tmp }),
      helperHost: { mode: 'self-executable', executable: process.execPath },
      assetRoot: tmp, nativeAssetRoot: undefined,
    });
    expect([...genUiRuntimeOf(composed!.reportExtensions!(store)).rendererCatalogIds]).toEqual(expect.arrayContaining([FINANCE_CATALOG_ID, DEV_CATALOG_ID]));
  });

  it('keeps dev-ui imports isolated to the optional assemblies and loads none without it', async () => {
    const composition = new Set(['extensions/host.ts', 'nsh-app/App.tsx']);
    const isTestFile = (rel: string) => /\.(?:test|fixture|fixtures)\.tsx?$|\.test-support\.ts$|\/test\//.test(rel);
    async function sources(rel: string): Promise<string[]> {
      if (/\.tsx?$/.test(rel)) return [rel];
      const entries = await readdir(path.join(desktopRoot, rel), { withFileTypes: true });
      return (await Promise.all(entries.map(e => e.isDirectory() ? sources(`${rel}/${e.name}`) : Promise.resolve(/\.tsx?$/.test(e.name) ? [`${rel}/${e.name}`] : [])))).flat();
    }
    const files = (await Promise.all(['src', 'nsh-app/src', 'nsh-app/App.tsx', 'extensions'].map(sources))).flat().filter(rel => !isTestFile(rel));
    const violations: string[] = [];
    for (const rel of files) {
      for (const [, specifier] of (await readFile(path.join(desktopRoot, rel), 'utf8')).matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) {
        if (specifier === undefined) continue;
        const allowed = /dev-ui\.catalog(?:\.pin)?\.json$/.test(specifier) ? rel === 'src/host/genui/dev-assembly.ts'
          : /^dev-ui(?:\/|$)/.test(specifier) ? rel === 'nsh-app/src/features/conversation/genui/dev-assembly.tsx'
          : /\/dev-assembly(?:\.tsx?)?$/.test(specifier) ? composition.has(rel)
          : true;
        if (!allowed) violations.push(`${rel} -> ${specifier}`);
      }
    }
    expect(violations).toEqual([]);

    const tmp = await mkdtemp(path.join(os.tmpdir(), 'byok-nodev-proof-'));
    cleanups.push(() => rm(tmp, { recursive: true, force: true }));
    const modules = [
      'src/host/store/store.ts', 'src/host/widgets/service.ts', 'src/host/reports/defaults.ts',
      'src/host/reports/service.ts', 'src/host/genui/project.ts', 'src/widgets/report-markdown.ts',
      'src/host/genui/finance-assembly.ts', 'extensions/starter.ts',
    ].map(rel => pathToFileURL(path.join(desktopRoot, rel)).href);
    const rootPrefix = `${pathToFileURL(desktopRoot).href}/`;
    const script = `
      import { registerHooks } from 'node:module';
      registerHooks({
        resolve(s, c, next) {
          const r = next(s, c);
          const rel = r.url.startsWith(${JSON.stringify(rootPrefix)}) ? r.url.slice(${rootPrefix.length}) : r.url;
          if (/(?:^|\\/)(?:dev-assembly(?:\\.[tj]sx?)?|dev-ui(?:\\.catalog(?:\\.pin)?\\.json|\\/|$))/.test(rel)) throw new Error('FORBIDDEN_DEV_UI:' + rel);
          return r;
        },
      });
      const loaded = await Promise.all(${JSON.stringify(modules)}.map(url => import(url)));
      const [{ HostStore }, , { defaultReportExtensions }, { genUiRuntimeOf }, , , { financeReportExtensions }] = loaded;
      const store = HostStore.open(${JSON.stringify(path.join(tmp, 'store.sqlite'))});
      const ids = [defaultReportExtensions, financeReportExtensions].flatMap(f => [...genUiRuntimeOf(f(store)).rendererCatalogIds]);
      store.close();
      console.log(JSON.stringify({ loaded: loaded.length, dev: ids.includes(${JSON.stringify(DEV_CATALOG_ID)}) }));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: desktopRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    expect(JSON.parse(stdout)).toEqual({ loaded: 8, dev: false });
  });
});
