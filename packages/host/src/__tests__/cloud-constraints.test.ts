/**
 * Constraints of the package, made executable.
 *
 * These are properties that are cheap to state, expensive to lose, and
 * invisible in a normal test run: a `node:` import that breaks the Workers
 * composition, a module-level `Map` that turns a stateless handler into a
 * single-instance one, a `TenantId` threaded through a handler by hand
 * instead of through the facade. None of them would
 * fail a behavioral test — they show up as a broken deployment, or a
 * cross-tenant read, much later.
 *
 * "Shipped source" is `src/**` minus `src/__tests__/**`: the test tree is
 * excluded from `tsconfig.build.json` and unreachable from the tsup entry, so
 * it may use `node:fs` to do the scanning that proves the shipped source does
 * not.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLOUD_STORE_NAMES } from '../../../store/src/stores/ports.js';
import type { AgentRef, HarnessInfo, RuntimeCapabilities } from '@byok-sdk/wire';
import * as publicApi from '../index';
import type { StoreAgentRef, StoredHarnessInfo, StoredRuntimeCapabilities } from '../../../store/src/stores/ports.js';

const SRC_URL = new URL('../', import.meta.url);
const STORE_SRC_URL = new URL('../../../store/src/', import.meta.url);

interface SourceFile {
  readonly path: string;
  readonly text: string;
}

function listSources(directory: URL, prefix = ''): SourceFile[] {
  const files: SourceFile[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      files.push(...listSources(new URL(`${entry.name}/`, directory), `${prefix}${entry.name}/`));
      continue;
    }
    if (!entry.name.endsWith('.ts')) continue;
    files.push({ path: `${prefix}${entry.name}`, text: readFileSync(new URL(entry.name, directory), 'utf8') });
  }
  return files;
}

const ALL_SOURCES = listSources(SRC_URL);
const SHIPPED = ALL_SOURCES.filter((file) => !file.path.includes('__tests__/'));

/** This file necessarily writes down every pattern it forbids, so it excludes itself from the scans. */
const SCANNER = '__tests__/cloud-constraints.test.ts';
/** The modules of `@byok-sdk/host/node`, which the Workers-portable root never loads. */
const NODE_ONLY_HOST_FILES = new Set([
  'node.ts',
  'loopback.ts',
  'embedded.ts',
  'input-image-upload.ts',
  'embedded-input-images.ts',
]);
const CLOUD_SURFACE_SHIPPED = SHIPPED.filter((file) => !NODE_ONLY_HOST_FILES.has(file.path));

/** Drops comments so a scan sees declarations, not prose about declarations. */
function code(text: string): string {
  return text.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/(^|[^:])\/\/.*$/gm, '$1');
}

function shipped(path: string): string {
  const file = SHIPPED.find((candidate) => candidate.path === path);
  if (file === undefined) throw new Error(`No such shipped source file: ${path}`);
  return code(file.text);
}

describe('dependency boundaries', () => {
  it('scans a non-trivial source tree', () => {
    expect(SHIPPED.length).toBeGreaterThan(15);
    expect(ALL_SOURCES.some((file) => file.path === SCANNER)).toBe(true);
  });

  it('never imports a node: builtin on the Workers-portable cloud surface', () => {
    for (const file of CLOUD_SURFACE_SHIPPED) {
      expect(code(file.text), file.path).not.toMatch(/from\s+'node:/);
      expect(code(file.text), file.path).not.toMatch(/require\(\s*'node:/);
    }
  });

  it('declares only kernel, store, wire, @hono/node-server, hono, and zod', () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies).sort()).toEqual([
      '@byok-sdk/kernel',
      '@byok-sdk/store',
      '@byok-sdk/wire',
      '@hono/node-server',
      'hono',
      'zod',
    ]);
  });

  it('imports nothing outside those declared packages', () => {
    const allowed = new Set([
      '@byok-sdk/kernel',
      '@byok-sdk/kernel/approval',
      '@byok-sdk/kernel/attempt',
      '@byok-sdk/kernel/internal',
      '@byok-sdk/kernel/run',
      '@byok-sdk/store',
      '@byok-sdk/store/internal',
      '@byok-sdk/store/sqlite',
      '@byok-sdk/wire',
      '@byok-sdk/wire/internal',
      '@byok-sdk/wire/crypto',
      '@byok-sdk/wire/constants',
      '@byok-sdk/wire/sealed-payload',
      '@hono/node-server',
      'hono',
      'zod',
    ]);
    for (const file of SHIPPED) {
      for (const [, specifier] of code(file.text).matchAll(/from\s+'([^']+)'/g)) {
        if (specifier === undefined) continue;
        if (specifier.startsWith('.') || (NODE_ONLY_HOST_FILES.has(file.path) && specifier.startsWith('node:'))) continue;
        expect(allowed, `${file.path} imports ${specifier}`).toContain(specifier);
      }
    }
  });
});

describe('statelessness', () => {
  /** Pure per-call scratch collections in Workers-portable helpers (no module-level state). */
  const PURE_LOCAL_COLLECTIONS = new Set([
    // Timers of one process.
    'alarm.ts',
    'app/app.ts',
    // What one process heard, which no request needs.
    'app/live.ts',
    'app/live-dedup.ts',
    'app/machines.ts',
    'extension-preview.ts',
    'extensions/connector.ts',
    'extensions/hiding.ts',
    'extensions/registry.ts',
    'extensions/tools.ts',
  ]);

  it('holds no module-level mutable binding anywhere in the shipped source', () => {
    for (const file of SHIPPED) {
      const moduleLevelMutable = code(file.text)
        .split('\n')
        .filter((line) => /^(let|var)\s/.test(line));
      expect(moduleLevelMutable, file.path).toEqual([]);
    }
  });

  it('keeps every Map/Set off the stateless cloud handlers, router, facade, and composition', () => {
    const stateful = CLOUD_SURFACE_SHIPPED.filter((file) => /new\s+(Map|Set)\s*[<(]/.test(code(file.text))).map((file) => file.path);
    for (const path of stateful) {
      expect(
        PURE_LOCAL_COLLECTIONS.has(path),
        `unexpected in-process collection in ${path}`,
      ).toBe(true);
    }
    // The scan has to be able to see one, or it proves nothing.
    expect(stateful.length).toBeGreaterThan(0);
  });

  it('has no session, connection, or Running map on the cloud surface', () => {
    for (const file of CLOUD_SURFACE_SHIPPED) {
      const text = code(file.text);
      expect(text, file.path).not.toMatch(/\bRunning\b/);
      expect(text, file.path).not.toMatch(/\b(sessions|connections|activeTasks|waiters)\b/);
    }
  });

  it('resolves the tenant from the request on every device route, never from a cache', () => {
    const shared = shipped('handlers/shared.ts');
    expect(shared).toContain('authenticateBearer');
    expect(shared).toContain('tenantStoresFor');
  });
});

describe('tenant plumbing', () => {
  it('names no TenantId inside a handler', () => {
    const facade = 'handlers/tenant-stores.ts';
    for (const file of SHIPPED.filter(({ path }) => path.startsWith('handlers/') && path !== facade)) {
      expect(code(file.text), file.path).not.toContain('TenantId');
    }
  });

  it('builds the facade only from a principal', () => {
    const facade = shipped('handlers/tenant-stores.ts');
    expect(facade).toMatch(/export function tenantStoresFor\(\s*principal: DevicePrincipal/);
    expect(facade).toContain('const tenant = principal.tenantId');
    expect(facade.match(/const tenant =/g)).toHaveLength(1);
  });

  it('keeps every pre-tenant method off the facade, port or proxy', () => {
    const facade = shipped('handlers/tenant-stores.ts');
    for (const method of ['resolveByDeviceId', 'tokenHolder', 'redeem(', 'verifySignedUrl', 'writeContent', 'readContent']) {
      expect(facade, method).not.toContain(method);
    }
  });

  it('never lets a byte proxy onto the port bundle', () => {
    const ports = code(readFileSync(new URL('stores/ports.ts', STORE_SRC_URL), 'utf8'));
    const bundle = ports.slice(ports.indexOf('export interface CloudStores {'));
    expect(bundle).not.toContain('BlobContentProxy');
    expect(bundle).not.toContain('contentProxy');
  });

  it('reaches the pre-tenant device lookup from authentication compositions only', () => {
    const callers = SHIPPED.filter(
      (file) => /resolveByDeviceId/.test(code(file.text)),
    ).map((file) => file.path);
    expect(callers.sort()).toEqual([
      'auth/device-assertion.ts',
      'auth/plane.ts',
      'task-assertion.ts',
    ]);
    const tokenCallers = SHIPPED.filter(
      (file) => /tokenHolder/.test(code(file.text)),
    ).map((file) => file.path);
    expect(tokenCallers.sort()).toEqual(['auth/bearer.ts']);
  });
});

describe('the public surface', () => {
  it('knows every store that a composition brings', () => {
    expect([...CLOUD_STORE_NAMES]).toEqual([
      'agentMessageDraft',
      'devices',
      'pairingCodes',
      'pairing',
      'nonces',
      'proofReceipts',
      'blobs',
      'rateLimiter',
    ]);
  });

  it('exposes no naked cross-tenant lookup', () => {
    for (const exported of Object.keys(publicApi)) {
      expect(exported).not.toMatch(/resolveByDeviceId|tokenHolder|redeemPairingCode/);
    }
  });
});

describe('store record parity with wire types', () => {
  it('keeps store-layer record shapes bidirectionally assignable with wire types', () => {
    type AssertAssignable<From, To extends From> = To;
    const _checks: [
      AssertAssignable<AgentRef, StoreAgentRef>,
      AssertAssignable<StoreAgentRef, AgentRef>,
      AssertAssignable<RuntimeCapabilities, StoredRuntimeCapabilities>,
      AssertAssignable<StoredRuntimeCapabilities, RuntimeCapabilities>,
      AssertAssignable<HarnessInfo, StoredHarnessInfo>,
      AssertAssignable<StoredHarnessInfo, HarnessInfo>,
    ] | undefined = undefined;
    expect(_checks).toBeUndefined();
  });
});
