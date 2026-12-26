/**
 * Clean-room packed tarball consumer test for `@byok-sdk/cloud/experimental/saas-host`.
 *
 * Packs `@byok-sdk/core`, `@byok-sdk/protocol`, and `@byok-sdk/cloud` into fresh
 * tarballs, installs them into an empty temporary directory outside the repo,
 * and proves:
 *   1. Packed `.d.ts` files carry no private/escaping paths.
 *   2. Root `@byok-sdk/cloud` exposes zero experimental saas-host symbols.
 *   3. `@byok-sdk/cloud/experimental/saas-host` imports and runs cleanly under Node ESM.
 *   4. TypeScript strict (`NodeNext`, `skipLibCheck: false`) compiles real types and
 *      rejects a deliberate wrong-type assignment with TS2322.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../../../..', import.meta.url));
const BUN_BIN = process.platform === 'win32' ? 'bun.exe' : 'bun';

function run(command: string, args: readonly string[], cwd: string): string {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status})\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function collectFiles(directory: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFiles(path.join(directory, entry.name), rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

function resolveInstalledPackageDir(fromManifest: string, packageName: string): string {
  for (const base of [fromManifest, realpathSync(fromManifest)]) {
    try {
      return path.dirname(createRequire(base).resolve(`${packageName}/package.json`));
    } catch {
      // Fall through to directory walk (covers packages without ./package.json export).
    }
    let directory = path.dirname(base);
    for (;;) {
      const candidate = path.join(directory, 'node_modules', ...packageName.split('/'));
      if (existsSync(path.join(candidate, 'package.json'))) return candidate;
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  throw new Error(`Cannot locate installed package ${packageName} from ${fromManifest}`);
}

function resolveTscEntry(): string {
  const req = createRequire(path.join(REPO_ROOT, 'package.json'));
  const manifestPath = req.resolve('typescript/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { bin: { tsc: string } };
  return path.join(path.dirname(manifestPath), manifest.bin.tsc);
}

describe('@byok-sdk/host/experimental/saas-host clean-room tarball consumer', () => {
  it('imports cleanly from packed tarballs under ESM and compiles under TypeScript strict (NodeNext)', () => {
    const hostDist = path.join(REPO_ROOT, 'packages/host/dist/experimental/saas-host.js');
    expect(existsSync(hostDist), 'Run `bun run build` before clean-room tarball test').toBe(true);

    const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'byok-saas-host-clean-room-'));
    try {
      const tarballDir = path.join(tempRoot, 'tarballs');
      const consumerDir = path.join(tempRoot, 'consumer');
      const nodeModules = path.join(consumerDir, 'node_modules');
      mkdirSync(tarballDir, { recursive: true });
      mkdirSync(nodeModules, { recursive: true });

      const workspacePackages = [
        { name: '@byok-sdk/kernel', dir: path.join(REPO_ROOT, 'packages/kernel') },
        { name: '@byok-sdk/wire', dir: path.join(REPO_ROOT, 'packages/wire') },
        { name: '@byok-sdk/store', dir: path.join(REPO_ROOT, 'packages/store') },
        { name: '@byok-sdk/host', dir: path.join(REPO_ROOT, 'packages/host') },
      ];

      for (const pkg of workspacePackages) {
        const before = new Set(readdirSync(tarballDir));
        run(BUN_BIN, ['pm', 'pack', '--destination', tarballDir], pkg.dir);
        const created = readdirSync(tarballDir).filter((name) => name.endsWith('.tgz') && !before.has(name));
        expect(created, `expected one tarball for ${pkg.name}`).toHaveLength(1);
        const extractDir = path.join(nodeModules, ...pkg.name.split('/'));
        mkdirSync(extractDir, { recursive: true });
        run('tar', ['-xzf', path.join(tarballDir, created[0]!), '--strip-components=1', '-C', extractDir], consumerDir);
      }

      // Copy ONLY the declared third-party runtime dependencies (and their runtime sub-deps) so the test stays 100% offline.
      const thirdPartyQueue: Array<{ readonly from: string; readonly name: string }> = [
        { from: path.join(REPO_ROOT, 'packages/host/package.json'), name: 'hono' },
        { from: path.join(REPO_ROOT, 'packages/host/package.json'), name: 'zod' },
        { from: path.join(REPO_ROOT, 'packages/wire/package.json'), name: '@cfworker/json-schema' },
        { from: path.join(REPO_ROOT, 'packages/store/package.json'), name: 'aws4fetch' },
        { from: path.join(REPO_ROOT, 'packages/store/package.json'), name: 'fast-xml-parser' },
        { from: path.join(REPO_ROOT, 'packages/store/package.json'), name: 'pg' },
      ];
      const copiedThirdParty = new Set<string>();
      while (thirdPartyQueue.length > 0) {
        const dep = thirdPartyQueue.shift()!;
        if (copiedThirdParty.has(dep.name)) continue;
        copiedThirdParty.add(dep.name);
        const srcDir = resolveInstalledPackageDir(dep.from, dep.name);
        const destDir = path.join(nodeModules, ...dep.name.split('/'));
        mkdirSync(path.dirname(destDir), { recursive: true });
        cpSync(srcDir, destDir, { recursive: true, dereference: true });
        const subManifest = JSON.parse(readFileSync(path.join(srcDir, 'package.json'), 'utf8')) as {
          dependencies?: Record<string, string>;
        };
        for (const subName of Object.keys(subManifest.dependencies ?? {})) {
          thirdPartyQueue.push({ from: path.join(srcDir, 'package.json'), name: subName });
        }
      }

      // Verify packed @byok-sdk/host declaration files contain zero escaping or private paths.
      const packedHostDir = path.join(nodeModules, '@byok-sdk', 'host');
      const dtsFiles = collectFiles(path.join(packedHostDir, 'dist')).filter((file) => file.endsWith('.d.ts'));
      expect(dtsFiles).toContain('experimental/saas-host.d.ts');
      for (const rel of dtsFiles) {
        const text = readFileSync(path.join(packedHostDir, 'dist', rel), 'utf8');
        const stripped = text.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/(^|[^:])\/\/.*$/gm, '$1');
        expect(stripped, rel).not.toContain('examples/');
        expect(stripped, rel).not.toContain('packages/');
        for (const [, specifier] of stripped.matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)) {
          if (specifier === undefined || !specifier.startsWith('.')) continue;
          const resolved = path.resolve(path.dirname(path.join(packedHostDir, 'dist', rel)), specifier);
          const distPrefix = path.join(packedHostDir, 'dist') + path.sep;
          expect(resolved.startsWith(distPrefix), `${rel} escapes dist via ${specifier}`).toBe(true);
        }
      }

      writeFileSync(
        path.join(consumerDir, 'package.json'),
        `${JSON.stringify({ name: 'clean-room-saas-host-consumer', private: true, type: 'module' }, null, 2)}\n`,
      );

      // 1. Clean-room ESM runtime probe, over the SQLite Host's stores.
      run(BUN_BIN, ['build', '--target=node', '--external', '@byok-sdk/*',
        fileURLToPath(new URL('./support/open-sqlite-cloud.ts', import.meta.url)), '--outfile', path.join(consumerDir, 'sqlite-cloud.mjs')], REPO_ROOT);
      writeFileSync(
        path.join(consumerDir, 'consumer.mjs'),
        `import assert from 'node:assert/strict';
import { tenantId } from '@byok-sdk/kernel';
import { TaskOfferAppendRefusedError } from '@byok-sdk/store';
import * as rootHost from '@byok-sdk/host';
import * as saasHost from '@byok-sdk/host/experimental/saas-host';
import { openSqliteByokCloud } from './sqlite-cloud.mjs';

// Root entry must not expose experimental SaaS host symbols.
for (const name of ['createExperimentalSaasHost', 'createProcessLocalSaasHostStore', 'ProcessLocalSaasHostStore', 'evaluateSaasHostEnvironment', 'operationDigest', 'SaasHostRefusalError']) {
  assert.equal(name in rootHost, false, 'root @byok-sdk/host leaked ' + name);
}

const { mcpToolset: [renewals] } = rootHost.declareReadToolset({ id: 'example-renewals', mcpToolset: ['renewals_due'] });
const digest = await saasHost.operationDigest(renewals);
assert.match(digest, /^sha256:[0-9a-f]{64}$/);
assert.deepEqual(saasHost.evaluateSaasHostEnvironment(renewals), { supported: true, blockers: [] });

const writeEval = saasHost.evaluateSaasHostEnvironment({
  extensionId: 'example-renewals',
  id: 'mutate_contract',
  location: 'device',
  protocol: 'mcp',
  custody: 'none',
  effect: 'write',
  needs: ['runtime'],
  recovery: 'confirm',
});
assert.equal(writeEval.supported, false);
assert.equal(writeEval.blockers[0]?.code, 'write_operation_unsupported');

const { cloud, core, stores } = openSqliteByokCloud('cloud.sqlite', { longPollHoldMs: 50 });
const store = saasHost.createProcessLocalSaasHostStore();
const host = saasHost.createExperimentalSaasHost({
  cloud,
  store,
  declarations: [{ operation: renewals, requirements: { account: false } }],
});

const tenantA = tenantId('tenant-a');
const declId = saasHost.operationKey(renewals);
const inspection = await host.inspectDeclaration(declId, tenantA);
assert.equal(inspection.dryRun, true);
assert.equal(inspection.digest, digest);
assert.equal(inspection.tenant?.granted, false);

const dryRun = await host.dryRunOperation({
  tenant: tenantA,
  actor: 'person',
  declarationId: declId,
  deviceId: 'dev-1',
});
assert.equal(dryRun.admitted, false);
assert.equal(dryRun.code, 'tenant_capability_not_granted');

// Pin cross-bundle ByokCloudError detection across dist/index.js and dist/experimental/saas-host.js:
// missing quota entitlement throws TaskOfferAppendRefusedError and releases taskId ownership cleanly.
await stores.devices.register(tenantA, {
  productId: 'tarball-test',
  deviceId: 'dev-1',
  deviceName: 'tarball-dev',
  devicePublicKey: 'pub-1',
  proofKeyId: 'proof-1',
  proofKeyEpoch: 1,
  expectedDeviceDigest: null,
});
await stores.devices.recordCapabilities(tenantA, {
  deviceId: 'dev-1',
  capabilities: [
    'agent-home-contract',
    'toolset-selection',
    'agent-egress-policy',
    'agent-egress-reliable-ack',
    'agent-egress-fresh-session',
  ],
  harnesses: [{ id: 'pi', capabilities: { selectionModes: ['device-default'], steer: false, resume: true, effort: false, mcpToolsets: true, approvalInteractive: true } }],
});
await core.presence.publish(tenantA, {
  deviceId: 'dev-1',
  level: 'online',
  ttlMs: 60_000,
  minimumIntervalMs: 0,
  configuredToolsets: ['example-renewals'],
});
await host.grantTenantCapability(tenantA, declId, { allowedActors: ['person'] });
let caught;
try {
  await host.dispatchOperation({
    tenant: tenantA,
    actor: 'person',
    declarationId: declId,
    deviceId: 'dev-1',
    taskId: 'tarball-cross-bundle-retry',
    instruction: 'Missing entitlement cross-bundle check',
  });
} catch (error) {
  caught = error;
}
assert.equal(caught instanceof TaskOfferAppendRefusedError, true);
assert.equal(await store.checkTaskOwnership(tenantA, 'tarball-cross-bundle-retry'), 'missing');
console.log('clean-room-esm-ok');
`,
      );
      const esmOut = run(process.execPath, ['consumer.mjs'], consumerDir);
      expect(esmOut).toBe('clean-room-esm-ok');

      // 2. Clean-room TypeScript strict (NodeNext, skipLibCheck: false) compilation + negative type control.
      writeFileSync(
        path.join(consumerDir, 'consumer.ts'),
        `import { tenantId } from '@byok-sdk/kernel';
import { declareReadToolset, type ByokCloud } from '@byok-sdk/host';
import {
  createExperimentalSaasHost,
  createProcessLocalSaasHostStore,
  evaluateSaasHostEnvironment,
  operationDigest,
  operationKey,
  type DesensitizedTenantAccount,
  type ExperimentalSaasHost,
  type SaasHostAccountPort,
  type SaasHostStore,
} from '@byok-sdk/host/experimental/saas-host';

export async function verify(cloud: ByokCloud): Promise<string> {
  const { mcpToolset: [renewals] } = declareReadToolset({ id: 'example-renewals', mcpToolset: ['renewals_due'] });
  const env = evaluateSaasHostEnvironment(renewals);
  if (!env.supported) throw new Error('unexpected blocker');
  const store: SaasHostStore = createProcessLocalSaasHostStore();
  const accounts: SaasHostAccountPort = {
    async getAccount() {
      return { kind: 'missing' };
    },
    async listAccounts(): Promise<readonly DesensitizedTenantAccount[]> {
      return [];
    },
  };
  const host: ExperimentalSaasHost = createExperimentalSaasHost({
    cloud,
    store,
    accounts,
    declarations: [{ operation: renewals, requirements: { account: true } }],
  });
  const tenant = tenantId('tenant-a');
  const res = await host.dryRunOperation({
    tenant,
    actor: 'person',
    declarationId: operationKey(renewals),
    deviceId: 'dev-1',
  });
  return res.admitted ? res.digest : await operationDigest(renewals);
}
`,
      );
      writeFileSync(
        path.join(consumerDir, 'tsconfig.json'),
        `${JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              lib: ['ES2024', 'DOM'],
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              strict: true,
              skipLibCheck: false,
              noEmit: true,
            },
            include: ['consumer.ts'],
          },
          null,
          2,
        )}\n`,
      );
      const tscEntry = resolveTscEntry();
      run(process.execPath, [tscEntry, '--project', 'tsconfig.json', '--pretty', 'false'], consumerDir);

      // Negative control: ensure exported types are real (not `any`) by triggering exact TS2322.
      writeFileSync(
        path.join(consumerDir, 'wrong.ts'),
        `import { createExperimentalSaasHost } from '@byok-sdk/host/experimental/saas-host';\nexport const wrong: number = createExperimentalSaasHost;\n`,
      );
      writeFileSync(
        path.join(consumerDir, 'tsconfig.wrong.json'),
        `${JSON.stringify(
          {
            compilerOptions: {
              target: 'ES2022',
              lib: ['ES2024', 'DOM'],
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              strict: true,
              skipLibCheck: false,
              noEmit: true,
            },
            include: ['wrong.ts'],
          },
          null,
          2,
        )}\n`,
      );
      const neg = spawnSync(process.execPath, [tscEntry, '--project', 'tsconfig.wrong.json', '--pretty', 'false'], {
        cwd: consumerDir,
        encoding: 'utf8',
        timeout: 120_000,
      });
      expect(neg.status).not.toBe(0);
      expect(`${neg.stdout}${neg.stderr}`).toContain('wrong.ts(2,14): error TS2322:');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 120_000);
});
