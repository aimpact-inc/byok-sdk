import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runMigration } from './migrate.mjs';
import { defaultPlan } from './migration-plan.mjs';

const REAL_ROOT = path.resolve(import.meta.dirname, '..', '..');
const ARCH_TOML = readFileSync(path.join(REAL_ROOT, 'scripts/architecture/byok-rust-architecture.toml'), 'utf8');
const TSV_HEADER = 'entry\tname\tkind\ttarget_package\trust_path\trust_os\trust_features\tdecision\tstate\tevidence\tdownstream\tnotes';

function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

function git(root, ...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function createSyntheticRepo(extraFiles = {}, { tsvRows = [], homesJs, extraPlan = {} } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'stage-e-migrate-test-'));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@byok.local');
  git(dir, 'config', 'user.name', 'Stage E Test');

  const defaultHomes = homesJs ?? `export const homes = {
  core: {
    entry: ['index.ts'],
    kernel: ['approval.ts', 'attempt.ts', 'errors.ts', 'run.ts', 'tenant.ts'],
    wire: ['crypto.ts'],
    store: ['store-compatibility.ts', 'stores.ts'],
  },
  protocol: {
    entry: ['index.ts'],
    wire: ['codec.ts'],
    'bot-collaboration': ['dream.ts'],
    product: ['report-layout.ts'],
  },
  keys: {
    entry: ['index.ts'],
    platform: ['secret-store.ts'],
    device: ['registry.ts'],
  },
  client: {
    entry: ['index.ts'],
    platform: ['platform/helper.ts'],
    runtime: ['types.ts'],
    worker: ['adapters/index.ts', 'adapters/pi/pi-adapter.ts', 'adapters/npm-acp/relay-entry.ts', 'bin/pi-runtime-host.ts', 'testing/index.ts'],
    device: ['daemon/runner.ts', 'mcp-server/http.ts'],
    cli: ['bin/byok-agent.ts', 'bin/byok-pi-rpc.ts'],
  },
  cloud: {
    entry: ['index.ts'],
    store: ['coordination.ts', 'head-approval.ts'],
    host: ['cloud.ts', 'input-images.ts'],
  },
  'cloud-dataplane': {
    entry: ['index.ts'],
    store: [''],
  },
  server: {
    store: ['store-compatibility.ts', 'stores.ts'],
    host: ['index.ts', 'input-images.ts', 'input-image-upload.ts', 'loopback.ts'],
  },
  'bot-collaboration': {
    'bot-collaboration': [''],
  },
  'market-data': {
    product: [''],
  },
};
`;

  const baseTsvRows = [
    '@byok-sdk/core\tByokCoreError\tclass\tkernel\t-\t-\t-\tTypeScript only\t-\tcore error',
    '@byok-sdk/core\tTenantId\ttype\tkernel\tbyok_kernel::TenantId\tall\t-\trename\t-\tsame name',
    '@byok-sdk/core\tAttemptPhase\ttype\tkernel\tbyok_kernel::attempt::Phase\tall\t-\trename\t-\tattempt phase',
    '@byok-sdk/core\tdecideAttempt\tfunction\tkernel\tbyok_kernel::attempt::Attempt::decide\tall\t-\trename\t-\tattempt decide',
    '@byok-sdk/core\tRunPhase\ttype\tkernel\tbyok_kernel::run::Phase\tall\t-\trename\t-\trun phase',
    '@byok-sdk/core\tApprovalCommand\ttype\tkernel\tbyok_kernel::approval::Command\tall\t-\trename\t-\tapproval command',
    '@byok-sdk/core\tdecideHeadApproval\tfunction\tkernel\tbyok_kernel::approval::decide\tall\t-\trename\t-\tapproval decide',
    '@byok-sdk/core\tunusedInternalCoreHelper\tfunction\tkernel\t-\t-\t-\tinternal\t-\t-',
    '@byok-sdk/core\tcrossPkgInternalCoreHelper\tfunction\tkernel\t-\t-\t-\tinternal\t-\t-',
    '@byok-sdk/core\tcrossPkgTestInternalCoreHelper\tfunction\tkernel\t-\t-\t-\tinternal\t-\t-',
    '@byok-sdk/core/crypto\tsealBytes\tfunction\twire\t-\t-\t-\tTypeScript only\t-\tcrypto',
    '@byok-sdk/core\tCoreStorePort\tinterface\tstore\t-\t-\t-\tTypeScript only\t-\tstore port',
    '@byok-sdk/protocol\tencodeEnvelope\tfunction\twire\t-\t-\t-\tTypeScript only\t-\tcodec',
    '@byok-sdk/protocol\tPROTOCOL_VERSION\tconst\twire\tbyok_wire::VERSION\tall\t-\trename\t-\tversion const',
    '@byok-sdk/protocol\tdreamWireTag\tconst\tbot-collaboration\t-\t-\t-\tTypeScript only\t-\tdream',
    '@byok-sdk/protocol/report-layout\tReportLayout\tinterface\tproduct\t-\t-\t-\tTypeScript only\t-\treport',
    '@byok-sdk/keys\tKeyStore\tinterface\tplatform\t-\t-\t-\tTypeScript only\t-\tkeys',
    '@byok-sdk/keys\tProviderRegistry\tclass\tdevice\t-\t-\t-\tTypeScript only\t-\tregistry',
    '@byok-sdk/client\tRuntimeAdapter\tinterface\truntime\t-\t-\t-\tTypeScript only\t-\truntime',
    '@byok-sdk/client\tPiAdapter\tclass\tworker\t-\t-\t-\tTypeScript only\t-\tworker',
    '@byok-sdk/client\tDaemonRunner\tclass\tdevice\t-\t-\t-\tTypeScript only\t-\tdevice',
    '@byok-sdk/client\tAgentCli\tfunction\tcli\t-\t-\t-\tTypeScript only\t-\tcli',
    '@byok-sdk/client\tplatformHelper\tfunction\tplatform\t-\t-\t-\tTypeScript only\t-\tplatform',
    '@byok-sdk/cloud\tcreateByokCloud\tfunction\thost\t-\t-\t-\tTypeScript only\t-\thost',
    '@byok-sdk/cloud\tActivityBounds\tinterface\tnone\t-\t-\t-\tremove\t-\tstage-e-remove',
    '@byok-sdk/cloud\tDEFAULT_ACTIVITY_BOUNDS\tconst\tnone\t-\t-\t-\tremove\t-\tstage-e-remove',
    '@byok-sdk/cloud\tDEFAULT_ACTIVITY_TTL_MS\tconst\tnone\t-\t-\t-\tremove\t-\tstage-e-remove',
    '@byok-sdk/cloud\tAPPROVAL_SUMMARY_MAX_BYTES\tconst\tnone\t-\t-\t-\tremove\t-\tstage-e-remove',
    '@byok-sdk/cloud-dataplane/runtime\tcreatePostgresStore\tfunction\tstore\t-\t-\t-\tTypeScript only\t-\tpg',
    '@byok-sdk/server\tcreateByokServer\tfunction\thost\t-\t-\t-\tTypeScript only\t-\tserver',
    '@byok-sdk/server\tlistenLoopback\tfunction\thost\t-\t-\t-\tTypeScript only\t-\tloopback',
    '@byok-sdk/bot-collaboration/rules\tBOT_THREAD_CONCURRENCY\tconst\tbot-collaboration\tbyok_bot_collaboration::rules::WORKERS_PER_BOT\tall\t-\trename\t-\tproof: 8',
    '@byok-sdk/bot-collaboration/host-kit\tBOT_WORKERS_MAX\tconst\tbot-collaboration\tbyok_bot_collaboration::rules::WORKERS_PER_BOT\tall\t-\trename\t-\tproof: 8',
    '@byok-sdk/bot-collaboration/rules\tMAIN_RESERVED_SLOTS\tconst\tbot-collaboration\tbyok_bot_collaboration::rules::SLOTS_FOR_MAIN\tall\t-\trename\t-\tproof: 1',
    '@byok-sdk/bot-collaboration/host-kit\tDEVICE_SLOTS_FOR_MAIN\tconst\tbot-collaboration\tbyok_bot_collaboration::rules::SLOTS_FOR_MAIN\tall\t-\trename\t-\tproof: 1',
    '@byok-sdk/bot-collaboration/rules\tBOT_ACTIVE_THREADS_MAX\tconst\tbot-collaboration\tbyok_bot_collaboration::rules::ACTIVE_THREADS_MAX\tall\t-\trename\t-\tproof: 16',
    '@byok-sdk/bot-collaboration/host-kit\tBOT_ACTIVE_THREADS_LIMIT\tconst\tbot-collaboration\tbyok_bot_collaboration::rules::ACTIVE_THREADS_MAX\tall\t-\trename\t-\tproof: 16',
    ...tsvRows,
  ].sort((a, b) => {
    const [ea, na] = a.split('\t');
    const [eb, nb] = b.split('\t');
    return ea < eb ? -1 : ea > eb ? 1 : na < nb ? -1 : na > nb ? 1 : 0;
  });

  const baseFiles = {
    'LICENSE': 'Apache-2.0 Test License\n',
    'package.json': `${JSON.stringify({ name: 'synthetic-byok', private: true, engines: { node: '>=24.22.3' } }, null, 2)}\n`,
    'tsconfig.json': `${JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'NodeNext' } }, null, 2)}\n`,
    'scripts/architecture/byok-rust-architecture.toml': ARCH_TOML,
    'scripts/architecture/package-homes.mjs': defaultHomes,
    'scripts/api-surface/public-name-map.tsv': `${TSV_HEADER}\n${baseTsvRows.map((row) => row.split('\t').toSpliced(8, 0, '-', '-').join('\t')).join('\n')}\n`,

    // Old packages
    'packages/core/package.json': `${JSON.stringify({ name: '@byok-sdk/core', version: '0.57.1', exports: { '.': './dist/index.js', './crypto': './dist/crypto.js' } }, null, 2)}\n`,
    'packages/core/src/index.ts': [
      `export { ByokCoreError, unusedInternalCoreHelper, crossPkgInternalCoreHelper, crossPkgTestInternalCoreHelper } from './errors.js';`,
      `export type { TenantId } from './tenant.js';`,
      `export { decideAttempt, type AttemptPhase } from './attempt.js';`,
      `export type { RunPhase } from './run.js';`,
      `export { decideHeadApproval, type ApprovalCommand } from './approval.js';`,
      `export type { CoreStorePort } from './stores.js';`,
    ].join('\n') + '\n',
    'packages/core/src/errors.ts': [
      `export class ByokCoreError extends Error {}`,
      `export function unusedInternalCoreHelper(): number { return 1; }`,
      `export function crossPkgInternalCoreHelper(): number { return 2; }`,
      `export function crossPkgTestInternalCoreHelper(): number { return 3; }`,
      `export function loadedDynamically(): number { return 4; }`,
      `export function previouslyPruned(): number { return 5; }`,
    ].join('\n') + '\n',
    'packages/core/src/tenant.ts': `export type TenantId = string;\n`,
    'packages/core/src/attempt.ts': [
      `export type AttemptPhase = 'pending' | 'running' | 'settled';`,
      `export function decideAttempt(phase: AttemptPhase, event: 'start' | 'finish' | 'noop'): AttemptPhase {`,
      `  if (event === 'start' && phase === 'pending') {`,
      `    return 'running';`,
      `  }`,
      `  if (event === 'finish' && phase === 'running') {`,
      `    return 'settled';`,
      `  }`,
      `  if (phase === 'settled') {`,
      `    return 'settled';`,
      `  }`,
      `  return phase;`,
      `}`,
    ].join('\n') + '\n',
    'packages/core/src/run.ts': `export type RunPhase = 'queued' | 'done';\n`,
    'packages/core/src/approval.ts': [
      `export type ApprovalCommand = 'approve' | 'deny';`,
      `export function decideHeadApproval(cmd: ApprovalCommand): ApprovalCommand {`,
      `  return cmd;`,
      `}`,
    ].join('\n') + '\n',
    'packages/core/src/crypto.ts': `export function sealBytes(x: Uint8Array): Uint8Array { return x; }\n`,
    'packages/core/src/store-compatibility.ts': `export const CORE_STORE_COMPAT = 1;\n`,
    'packages/core/src/stores.ts': `export interface CoreStorePort { readonly ok: boolean; }\n`,
    'packages/core/src/__tests__/attempt.test.ts': [
      `import { decideAttempt, type AttemptPhase } from '../attempt.js';`,
      `export const phaseTest: AttemptPhase = decideAttempt('pending', 'start');`,
    ].join('\n') + '\n',

    'packages/protocol/package.json': `${JSON.stringify({ name: '@byok-sdk/protocol', version: '0.57.1', exports: { '.': './dist/index.js', './report-layout': './dist/report-layout.js' } }, null, 2)}\n`,
    'packages/protocol/src/index.ts': [
      `export { encodeEnvelope, PROTOCOL_VERSION } from './codec.js';`,
      `export { dreamWireTag } from './dream.js';`,
    ].join('\n') + '\n',
    'packages/protocol/src/codec.ts': [
      `import type { TenantId } from '@byok-sdk/core';`,
      `export const PROTOCOL_VERSION = 9;`,
      `const otherLocal = 42;`,
      `export { PROTOCOL_VERSION as PRESERVED_ALIAS, otherLocal as PROTOCOL_VERSION };`,
      `export { externalSym as PROTOCOL_VERSION } from '@external/pkg';`,
      `export function encodeEnvelope(t: TenantId): string { return \`\${t}:\${PROTOCOL_VERSION}\`; }`,
    ].join('\n') + '\n',
    'packages/protocol/src/dream.ts': `export const dreamWireTag = 'dream-v1';\n`,
    'packages/protocol/src/report-layout.ts': `export interface ReportLayout { readonly title: string; }\n`,

    'packages/keys/package.json': `${JSON.stringify({ name: '@byok-sdk/keys', version: '0.57.1', optionalDependencies: { koffi: '3.3.7' } }, null, 2)}\n`,
    'packages/keys/src/index.ts': `export type { KeyStore } from './secret-store.js';\nexport { ProviderRegistry } from './registry.js';\n`,
    'packages/keys/src/secret-store.ts': `export interface KeyStore { get(k: string): string | undefined; }\n`,
    'packages/keys/src/registry.ts': `import type { KeyStore } from './secret-store.js';\nexport class ProviderRegistry { constructor(readonly ks: KeyStore) {} }\n`,

    'packages/client/package.json': `${JSON.stringify({ name: '@byok-sdk/client', version: '0.57.1', byok: { piRuntimePin: '1.9.1' }, optionalDependencies: { koffi: '3.3.7' }, exports: { '.': './dist/index.js', './adapters': './dist/adapters/index.js', './testing': './dist/testing/index.js' } }, null, 2)}\n`,
    'packages/client/native/agent-memory-fs/Cargo.toml': `[package]\nname = "agent-memory-fs"\n`,
    'packages/client/upgrade-manifest.json': `{"version":"0.57.1"}\n`,
    'packages/client/daemon-config.schema.json': `{"type":"object"}\n`,
    'packages/client/scripts/journal-worker-source.ts': `export function journalWorkerSource(): string { return ''; }\n`,
    'packages/client/scripts/workspace-externals.ts': `export function workspaceExternals() { return { name: 'ws', setup() {} }; }\n`,
    'packages/client/src/__tests__/setup-device-credentials.ts': `export const setupCreds = true;\n`,
    'packages/client/src/__tests__/setup-runtime-environment.ts': `export const setupEnv = true;\n`,
    'packages/client/src/__tests__/setup-gate-root.ts': `export const setupGate = true;\n`,
    'packages/client/src/index.ts': [
      `export { platformHelper, assignOwnedProcessToJob } from './platform/helper.js';`,
      `export type { RuntimeAdapter } from './types.js';`,
      `export { PiAdapter } from './adapters/pi/pi-adapter.js';`,
      `export { DaemonRunner } from './daemon/runner.js';`,
      `export { AgentCli } from './bin/byok-agent.js';`,
    ].join('\n') + '\n',
    'packages/client/src/platform/helper.ts': [
      `export function platformHelper(): string { return 'ok'; }`,
      `export function assignOwnedProcessToJob(pid: number): number { return pid; }`,
      `export function unmappedTestingSeam(): boolean { return true; }`,
    ].join('\n') + '\n',
    'packages/client/src/adapters/index.ts': `export { assignOwnedProcessToJob } from '../platform/helper.js';\nexport { PiAdapter } from './pi/pi-adapter.js';\n`,
    'packages/client/src/adapters/npm-acp/relay-entry.ts': `export const relay = true;\n`,
    'packages/client/src/bin/pi-runtime-host.ts': `export async function runPiRpcHost(): Promise<void> {}\n`,
    'packages/client/src/testing/index.ts': `export { unmappedTestingSeam } from '../platform/helper.js';\n`,
    'packages/client/src/mcp-server/http.ts': `export const mcpHttp = true;\n`,
    'packages/client/src/__tests__/cross-pkg-test-internal.test.ts': [
      `import { crossPkgTestInternalCoreHelper, loadedDynamically } from '@byok-sdk/kernel';`,
      `export const loaded = loadedDynamically();`,
      `export const replay = async () => (await import('@byok-sdk/kernel')).previouslyPruned();`,
      `import { unmappedTestingSeam } from '@byok-sdk/client/testing';`,
      `import { DaemonRunner } from '../daemon/runner.js';`,
      `export const check = [crossPkgTestInternalCoreHelper(), unmappedTestingSeam(), DaemonRunner.name];`,
    ].join('\n') + '\n',
    'packages/client/src/types.ts': `export interface RuntimeAdapter { readonly id: string; }\n`,
    'packages/client/src/adapters/pi/pi-adapter.ts': [
      `import type { RuntimeAdapter } from '../../types.js';`,
      `import { platformHelper } from '../../platform/helper.js';`,
      `export class PiAdapter implements RuntimeAdapter { readonly id = platformHelper(); }`,
    ].join('\n') + '\n',
    'packages/client/src/daemon/runner.ts': [
      `export async function dynamic() { return (await import('@byok-sdk/kernel')).loadedDynamically(); }`,
      `// Keep this comment above the split import!`,
      `import { ByokCoreError, crossPkgInternalCoreHelper, decideAttempt, type AttemptPhase, type RunPhase, type TenantId } from '@byok-sdk/core';`,
      `import { encodeEnvelope, PROTOCOL_VERSION } from '@byok-sdk/protocol';`,
      `import type { RuntimeAdapter } from '../types.js';`,
      `export class DaemonRunner {`,
      `  readonly note = 'AttemptPhase should not change in strings or PROTOCOL_VERSION';`,
      `  readonly meta = { AttemptPhase: 'key-untouched', PROTOCOL_VERSION };`,
      `  run(adapter: RuntimeAdapter, t: TenantId, p: AttemptPhase, r: RunPhase, shadowed: (PROTOCOL_VERSION: number) => number): string {`,
      `    const next = decideAttempt(p, 'noop');`,
      `    const localShadow = (PROTOCOL_VERSION: number) => PROTOCOL_VERSION + 1;`,
      `    const shadowedVal = shadowed(localShadow(10));`,
      `    const inline: import('@byok-sdk/core').TenantId = t;`,
      `    return \`\${adapter.id}:\${encodeEnvelope(inline)}:\${next}:\${r}:\${PROTOCOL_VERSION}:\${shadowedVal}:\${crossPkgInternalCoreHelper()}:\${ByokCoreError.name}\`;`,
      `  }`,
      `}`,
    ].join('\n') + '\n',
    'packages/client/src/bin/byok-agent.ts': [
      `import { DaemonRunner } from '../daemon/runner.js';`,
      `import { PiAdapter } from '../adapters/pi/pi-adapter.js';`,
      `export function AgentCli(): DaemonRunner { void PiAdapter; return new DaemonRunner(); }`,
    ].join('\n') + '\n',
    'packages/client/src/bin/byok-pi-rpc.ts': `export const run = () => import('#byok-pi-runtime-host').then((h) => h.runPiRpcHost());\n`,

    'packages/cloud/package.json': `${JSON.stringify({ name: '@byok-sdk/cloud', version: '0.57.1' }, null, 2)}\n`,
    'packages/cloud/src/index.ts': [
      `export { createByokCloud } from './cloud.js';`,
      `export { DEFAULT_ACTIVITY_BOUNDS, DEFAULT_ACTIVITY_TTL_MS, type ActivityBounds } from './coordination.js';`,
      `export { APPROVAL_SUMMARY_MAX_BYTES } from './head-approval.js';`,
    ].join('\n') + '\n',
    'packages/cloud/src/coordination.ts': [
      `export const DEFAULT_ACTIVITY_TTL_MS = 600_000;`,
      `export interface ActivityBounds { readonly maxEvents: number; }`,
      `export const DEFAULT_ACTIVITY_BOUNDS: ActivityBounds = { maxEvents: 50 };`,
      `export const KEEP_COORDINATION = 1;`,
    ].join('\n') + '\n',
    'packages/cloud/src/head-approval.ts': [
      `export const APPROVAL_SUMMARY_MAX_BYTES = 16384;`,
      `export const KEEP_APPROVAL = 1;`,
    ].join('\n') + '\n',
    'packages/cloud/src/cloud.ts': [
      `import { encodeEnvelope } from '@byok-sdk/protocol';`,
      `import type { CoreStorePort } from '@byok-sdk/core';`,
      `export function createByokCloud(store: CoreStorePort): string { return store.ok ? encodeEnvelope('t1') : ''; }`,
    ].join('\n') + '\n',
    'packages/cloud/src/input-images.ts': `export const CLOUD_IMAGES = 1;\n`,

    'packages/cloud-dataplane/package.json': `${JSON.stringify({ name: '@byok-sdk/cloud-dataplane', version: '0.57.1', exports: { '.': './dist/index.js', './runtime': './dist/runtime.js' } }, null, 2)}\n`,
    'packages/cloud-dataplane/src/index.ts': `export { createPostgresStore } from './runtime.js';\n`,
    'packages/cloud-dataplane/src/runtime.ts': [
      `import type { CoreStorePort } from '@byok-sdk/core';`,
      `export function createPostgresStore(): CoreStorePort { return { ok: true }; }`,
    ].join('\n') + '\n',

    'packages/server/package.json': `${JSON.stringify({ name: '@byok-sdk/server', version: '0.57.1', exports: { '.': './dist/index.js' } }, null, 2)}\n`,
    'packages/server/src/index.ts': [
      `export { listenLoopback } from './loopback.js';`,
      `import { createByokCloud } from '@byok-sdk/cloud';`,
      `import { SERVER_STORE_COMPAT } from './store-compatibility.js';`,
      `import { SERVER_STORES } from './stores.js';`,
      `import { SERVER_IMAGES } from './input-images.js';`,
      `export function createByokServer(): string { return \`\${createByokCloud({ ok: true })}:\${SERVER_STORE_COMPAT}:\${SERVER_STORES}:\${SERVER_IMAGES}\`; }`,
    ].join('\n') + '\n',
    'packages/server/src/loopback.ts': `export function listenLoopback(): number { return 8080; }\n`,
    'packages/server/src/input-image-upload.ts': `export const UPLOAD = true;\n`,
    'packages/server/src/input-images.ts': `export const SERVER_IMAGES = 2;\n`,
    'packages/server/src/store-compatibility.ts': `export const SERVER_STORE_COMPAT = 2;\n`,
    'packages/server/src/stores.ts': `export const SERVER_STORES = 2;\n`,

    'packages/bot-collaboration/package.json': `${JSON.stringify({ name: '@byok-sdk/bot-collaboration', version: '0.57.1', dependencies: { '@byok-sdk/protocol': 'workspace:*' } }, null, 2)}\n`,
    'packages/bot-collaboration/src/index.ts': `export { dreamLocalTag } from './dream.js';\n`,
    'packages/bot-collaboration/src/testing-host.ts': `export const testingHost = true;\n`,
    'packages/bot-collaboration/src/dream.ts': `import { dreamWireTag } from '@byok-sdk/protocol';\nexport const dreamLocalTag = dreamWireTag;\n`,
    'packages/market-data/package.json': `${JSON.stringify({ name: '@byok-sdk/market-data', version: '0.57.1', peerDependencies: { '@byok-sdk/core': 'workspace:*' } }, null, 2)}\n`,
    'packages/market-data/src/index.ts': `export const marketData = 1;\n`,
    'packages/market-data/src/index.test.ts': `import * as protocol from '@byok-sdk/protocol';\nexport const m = protocol.encodeEnvelope('t');\n`,
    'packages/bot-collaboration/src/rules/priority.ts': [
      `export const BOT_THREAD_CONCURRENCY = 8;`,
      `export const MAIN_RESERVED_SLOTS = 1;`,
    ].join('\n') + '\n',
    'packages/bot-collaboration/src/rules/threads.ts': `export const BOT_ACTIVE_THREADS_MAX = 16;\n`,
    'packages/bot-collaboration/src/row-store/types.ts': [
      `export const BOT_WORKERS_MAX = 8;`,
      `export const DEVICE_SLOTS_FOR_MAIN = 1;`,
      `export const BOT_ACTIVE_THREADS_LIMIT = 16;`,
      `export const TOTAL_SLOTS = BOT_WORKERS_MAX + DEVICE_SLOTS_FOR_MAIN + BOT_ACTIVE_THREADS_LIMIT;`,
    ].join('\n') + '\n',
    'packages/bot-collaboration/src/row-store/consumer.ts': [
      `import { BOT_THREAD_CONCURRENCY, MAIN_RESERVED_SLOTS } from '../rules/priority.js';`,
      `import { BOT_WORKERS_MAX, DEVICE_SLOTS_FOR_MAIN } from './types.js';`,
      `export const sum = BOT_THREAD_CONCURRENCY + BOT_WORKERS_MAX + MAIN_RESERVED_SLOTS + DEVICE_SLOTS_FOR_MAIN;`,
    ].join('\n') + '\n',

    // ADR-0013 desktop plugin files + consumer
    'examples/desktop-bot-app/package.json': `${JSON.stringify({ name: '@byok-sdk/example-desktop-bot-app', private: true, dependencies: { '@byok-sdk/protocol': 'workspace:*' } }, null, 2)}\n`,
    'examples/desktop-bot-app/src/host/plugins/reader.ts': `export const PLUGIN_SCHEMA = '1.1.0';\n`,
    'examples/desktop-bot-app/src/host/plugins/copy.ts': `export function copyPlugin(): boolean { return true; }\n`,
    'examples/desktop-bot-app/src/host/plugins/stage.ts': `import { PLUGIN_SCHEMA } from './reader.js';\nexport const STAGED = PLUGIN_SCHEMA;\n`,
    'examples/desktop-bot-app/src/host/plugins/reader.test.ts': `import { PLUGIN_SCHEMA } from './reader.js';\nexport const t = PLUGIN_SCHEMA;\n`,
    'examples/desktop-bot-app/src/host/plugins/copy.test.ts': `import { copyPlugin } from './copy.js';\nexport const t = copyPlugin();\n`,
    'examples/desktop-bot-app/src/host/plugins/__fixtures__/sample/plugin.json': `{"name":"sample"}\n`,
    'examples/desktop-bot-app/src/host/consumer.ts': [
      `import type { ReportLayout } from '@byok-sdk/protocol/report-layout';`,
      `import { decideAttempt, type AttemptPhase } from '@byok-sdk/core';`,
      `export const layout: ReportLayout = { title: decideAttempt('pending' as AttemptPhase, 'start') };`,
      `export const jobPromise = import('@byok-sdk/client/adapters').then(({ assignOwnedProcessToJob }) => assignOwnedProcessToJob(1));`,
      `export async function loadSdk(): Promise<string> {`,
      `  const [sdk] = await Promise.all([import('@byok-sdk/client')]);`,
      `  return sdk.platformHelper();`,
      `}`,
    ].join('\n') + '\n',

    ...extraFiles,
  };

  writeTree(dir, baseFiles);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-m', 'initial pre-stage-e repo');

  const plan = { ...defaultPlan, ...extraPlan };
  return { dir, plan, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('scripts/stage-e/migrate.mjs', () => {
  it('migrates via git mv (preserving rename history), disambiguates all 4 collisions, rewrites AST specifiers/renames/collapses/removes, and generates deterministic manifests & barrels', async () => {
    const { dir, plan, cleanup } = createSyntheticRepo();
    try {
      // --check before migration must fail (exit non-ok) without modifying disk
      const preCheck = await runMigration({ root: dir, check: true, plan });
      assert.equal(preCheck.ok, false);
      assert.equal(preCheck.summary.hasChanges, true);
      assert.equal(git(dir, 'status', '--porcelain'), '');

      // Run 1: execute full migration
      const run1 = await runMigration({ root: dir, plan });
      assert.equal(run1.ok, true, `unexpected errors: ${JSON.stringify([...run1.planErrors, ...run1.blockers])}`);

      // Commit Run 1 and prove `git log --follow` tracks rename history across `git mv`
      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'stage-e run 1');
      const followAttempt = git(dir, 'log', '--follow', '--name-status', '--oneline', '--', 'packages/kernel/src/attempt.ts');
      assert.match(followAttempt, /packages\/core\/src\/attempt\.ts/);
      const followErrors = git(dir, 'log', '--follow', '--name-status', '--oneline', '--', 'packages/kernel/src/errors.ts');
      assert.match(followErrors, /packages\/core\/src\/errors\.ts/);

      // 1. All 4 src/ collisions disambiguated cleanly
      assert.equal(existsSync(path.join(dir, 'packages/bot-collaboration/src/dream.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/bot-collaboration/src/dream-wire.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/host/src/input-images.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/host/src/embedded-input-images.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/store/src/store-compatibility.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/store/src/sqlite/store-compatibility.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/store/src/stores.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/store/src/sqlite/facade-stores.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/host/src/server.ts')), true);

      // 2. Asset moves & ADR-0013 plugin move & product relocation
      assert.equal(existsSync(path.join(dir, 'packages/platform/native/agent-memory-fs/Cargo.toml')), true);
      assert.equal(existsSync(path.join(dir, 'packages/cli/upgrade-manifest.json')), true);
      assert.equal(existsSync(path.join(dir, 'packages/device/daemon-config.schema.json')), true);
      assert.equal(existsSync(path.join(dir, 'packages/device/src/plugins/reader.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/device/src/plugins/copy.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/device/src/plugins/stage.ts')), true);
      assert.equal(existsSync(path.join(dir, 'packages/device/src/plugins/__fixtures__/sample/plugin.json')), true);
      assert.equal(existsSync(path.join(dir, 'examples/desktop-bot-app/src/reports/layout/report-layout.ts')), true);

      // 3. Dissolved old package dirs pruned cleanly
      for (const oldPkg of defaultPlan.OLD_PACKAGES) {
        assert.equal(existsSync(path.join(dir, 'packages', oldPkg)), false, `expected packages/${oldPkg} to be pruned`);
      }

      // 4. AST specifier splits, type preservation, comments, lexical scope & non-regex renames
      const runnerText = readFileSync(path.join(dir, 'packages/device/src/daemon/runner.ts'), 'utf8');
      assert.match(runnerText, /^\/\/ Keep this comment above the split import!/m);
      assert.match(runnerText, /from '@byok-sdk\/kernel';/);
      assert.match(runnerText, /from '@byok-sdk\/kernel\/attempt';/);
      assert.match(runnerText, /from '@byok-sdk\/kernel\/run';/);
      assert.match(runnerText, /from '@byok-sdk\/wire';/);
      assert.match(runnerText, /from '@byok-sdk\/runtime';/);
      // Both AttemptPhase and RunPhase target `Phase` -> second one aliases safely without collision!
      assert.match(runnerText, /import \{ type Phase, decide \} from '@byok-sdk\/kernel\/attempt';/);
      assert.match(runnerText, /import type \{ Phase as RunPhase \} from '@byok-sdk\/kernel\/run';/);
      assert.match(runnerText, /p: Phase, r: RunPhase/);
      // String literal, object property key, and shadowed parameter MUST remain untouched!
      assert.match(runnerText, /readonly note = 'AttemptPhase should not change in strings or PROTOCOL_VERSION';/);
      assert.match(runnerText, /AttemptPhase: 'key-untouched'/);
      // Shorthand `{ PROTOCOL_VERSION }` -> `{ PROTOCOL_VERSION: VERSION }` preserves object key!
      assert.match(runnerText, /PROTOCOL_VERSION: VERSION/);
      assert.match(runnerText, /shadowed: \(PROTOCOL_VERSION: number\) => number/);
      assert.match(runnerText, /const localShadow = \(PROTOCOL_VERSION: number\) => PROTOCOL_VERSION \+ 1;/);
      // Inline `import('@byok-sdk/core').TenantId` rewritten cleanly!
      assert.match(runnerText, /import\('@byok-sdk\/kernel'\)\.TenantId/);
      assert.doesNotMatch(runnerText, /@byok-sdk\/(?:core|protocol|keys|client|cloud|server)/);

      // Single-consumer of AttemptPhase renames cleanly without alias, desktop-bot-app keeps `.ts` extension,
      // and dynamic `import()` destructuring / Promise.all routes `assignOwnedProcessToJob` & `platformHelper` to `@byok-sdk/platform`!
      const desktopConsumer = readFileSync(path.join(dir, 'examples/desktop-bot-app/src/host/consumer.ts'), 'utf8');
      assert.match(desktopConsumer, /from '\.\.\/reports\/layout\/report-layout\.ts';/);
      assert.match(desktopConsumer, /import \{ type Phase, decide \} from '@byok-sdk\/kernel\/attempt';/);
      assert.match(desktopConsumer, /decide\('pending' as Phase, 'start'\)/);
      assert.match(desktopConsumer, /import\('@byok-sdk\/platform'\)\.then\(\(\{ assignOwnedProcessToJob \}\)/);
      assert.match(desktopConsumer, /Promise\.all\(\[import\('@byok-sdk\/platform'\)\]\)/);

      // ExportSpecifier local vs alias & external re-export guards (Fix #2)
      const wireCodec = readFileSync(path.join(dir, 'packages/wire/src/codec.ts'), 'utf8');
      assert.match(wireCodec, /export const VERSION = 9;/);
      assert.match(wireCodec, /export \{ VERSION as PRESERVED_ALIAS, otherLocal as PROTOCOL_VERSION \};/);
      assert.match(wireCodec, /export \{ externalSym as PROTOCOL_VERSION \} from '@external\/pkg';/);

      // Unmapped `/testing` entry fallback via `preMoveOldEntryOrigins` + cross-package test internal reporting (Fix #3 & #5)
      const crossPkgTest = readFileSync(path.join(dir, 'packages/device/src/__tests__/cross-pkg-test-internal.test.ts'), 'utf8');
      assert.match(crossPkgTest, /import \{ unmappedTestingSeam \} from '@byok-sdk\/platform';/);
      assert.match(crossPkgTest, /import\('\.\.\/\.\.\/\.\.\/kernel\/src\/errors\.js'\)\)\.previouslyPruned/);
      assert.ok(run1.unusedReport.redirectedInternalCrossPackageTests.some((x) => x.symbol === 'crossPkgTestInternalCoreHelper'));

      // Kept package (`market-data`) namespace import rewritten, `devDependencies` created, `peerDependencies` cleaned (Fix #3 & #5)
      const mdTest = readFileSync(path.join(dir, 'packages/market-data/src/index.test.ts'), 'utf8');
      assert.match(mdTest, /import \* as protocol from '@byok-sdk\/wire';/);
      const mdPkg = JSON.parse(readFileSync(path.join(dir, 'packages/market-data/package.json'), 'utf8'));
      assert.equal(mdPkg.peerDependencies, undefined);
      assert.equal(mdPkg.devDependencies?.['@byok-sdk/wire'], 'workspace:*');

      // 5. Kernel declarations renamed & root barrel excludes colliding 5 symbols while pruning unused internal
      const attemptText = readFileSync(path.join(dir, 'packages/kernel/src/attempt.ts'), 'utf8');
      assert.match(attemptText, /export type Phase =/);
      assert.match(attemptText, /export function decide\(phase: Phase, event: 'start' \| 'finish' \| 'noop'\): Phase/);
      const kernelIndex = readFileSync(path.join(dir, 'packages/kernel/src/index.ts'), 'utf8');
      assert.match(kernelIndex, /ByokCoreError/);
      assert.match(kernelIndex, /TenantId/);
      assert.match(kernelIndex, /crossPkgInternalCoreHelper/); // kept because device imports it
      assert.match(kernelIndex, /loadedDynamically/);
      assert.doesNotMatch(kernelIndex, /previouslyPruned/);
      assert.doesNotMatch(kernelIndex, /crossPkgTestInternalCoreHelper/);
      assert.match(crossPkgTest, /import \{ crossPkgTestInternalCoreHelper \} from '\.\.\/\.\.\/\.\.\/kernel\/src\/errors\.js';/);
      assert.doesNotMatch(kernelIndex, /unusedInternalCoreHelper/); // pruned!
      assert.doesNotMatch(kernelIndex, /\b(?:Phase|Command|Decision|Refusal|decide)\b/); // excluded from root!

      // 6. Duplicate constants collapsed in bot-collaboration
      const priorityText = readFileSync(path.join(dir, 'packages/bot-collaboration/src/rules/priority.ts'), 'utf8');
      assert.match(priorityText, /export const WORKERS_PER_BOT = 8;/);
      assert.match(priorityText, /export const SLOTS_FOR_MAIN = 1;/);
      const rowTypesText = readFileSync(path.join(dir, 'packages/bot-collaboration/src/row-store/types.ts'), 'utf8');
      assert.doesNotMatch(rowTypesText, /export const BOT_WORKERS_MAX/);
      assert.doesNotMatch(rowTypesText, /export const DEVICE_SLOTS_FOR_MAIN/);
      assert.doesNotMatch(rowTypesText, /export const BOT_ACTIVE_THREADS_LIMIT/);
      assert.match(rowTypesText, /WORKERS_PER_BOT \+ SLOTS_FOR_MAIN \+ ACTIVE_THREADS_MAX/);
      const rowConsumer = readFileSync(path.join(dir, 'packages/bot-collaboration/src/row-store/consumer.ts'), 'utf8');
      assert.match(rowConsumer, /import \{ SLOTS_FOR_MAIN, WORKERS_PER_BOT \} from '\.\.\/rules\/priority\.js';/);
      assert.match(rowConsumer, /WORKERS_PER_BOT \+ WORKERS_PER_BOT \+ SLOTS_FOR_MAIN \+ SLOTS_FOR_MAIN/);

      // 7. `remove` declarations deleted
      const coordText = readFileSync(path.join(dir, 'packages/store/src/coordination.ts'), 'utf8');
      assert.doesNotMatch(coordText, /ActivityBounds|DEFAULT_ACTIVITY_BOUNDS|DEFAULT_ACTIVITY_TTL_MS/);
      assert.match(coordText, /KEEP_COORDINATION/);
      const headAppText = readFileSync(path.join(dir, 'packages/store/src/head-approval.ts'), 'utf8');
      assert.doesNotMatch(headAppText, /APPROVAL_SUMMARY_MAX_BYTES/);

      // 8. Package manifests & build/test configs: koffi ONLY in platform, piRuntimePin ONLY in worker,
      // neutral tsup on portable packages, plus preserved defines, plugins, peerDeps, devDeps, setupFiles
      const platformPkg = JSON.parse(readFileSync(path.join(dir, 'packages/platform/package.json'), 'utf8'));
      const wirePkg = JSON.parse(readFileSync(path.join(dir, 'packages/wire/package.json'), 'utf8'));
      const workerPkg = JSON.parse(readFileSync(path.join(dir, 'packages/worker/package.json'), 'utf8'));
      const cliPkg = JSON.parse(readFileSync(path.join(dir, 'packages/cli/package.json'), 'utf8'));
      const devicePkg = JSON.parse(readFileSync(path.join(dir, 'packages/device/package.json'), 'utf8'));
      const botPkg = JSON.parse(readFileSync(path.join(dir, 'packages/bot-collaboration/package.json'), 'utf8'));
      assert.equal(platformPkg.optionalDependencies?.koffi, '3.3.7');
      assert.equal(workerPkg.optionalDependencies, undefined);
      assert.equal(workerPkg.byok?.piRuntimePin, '1.9.1');
      assert.equal(workerPkg.bin, undefined);
      assert.ok(workerPkg.exports?.['./pi-runtime-host']);
      assert.equal(cliPkg.byok, undefined);
      assert.equal(cliPkg.bin?.['byok-pi-rpc'], './dist/bin/byok-pi-rpc.js');
      assert.equal(cliPkg.bin?.['byok-pi-provider-launcher'], './dist/bin/pi-provider-launcher.js');
      assert.match(
        readFileSync(path.join(dir, 'packages/cli/src/bin/byok-pi-rpc.ts'), 'utf8'),
        /import\('@byok-sdk\/worker\/pi-runtime-host'\)/,
      );
      assert.equal(cliPkg.dependencies?.['@byok-sdk/bot-collaboration'], undefined);
      assert.equal(devicePkg.dependencies?.['@byok-sdk/worker'], undefined);
      assert.ok(wirePkg.devDependencies?.['byok-protocol-previous']);
      assert.equal(devicePkg.devDependencies?.['@hono/node-server'], '^2.1.6');
      assert.equal(workerPkg.devDependencies?.['@hono/node-server'], '^2.1.6');
      assert.equal(cliPkg.devDependencies?.['@hono/node-server'], '^2.1.6');
      assert.ok(botPkg.exports?.['./testing/host']);
      assert.equal(botPkg.peerDependencies?.['@hono/node-server'], '^2.1.6');
      assert.equal(botPkg.peerDependenciesMeta?.['@hono/node-server']?.optional, true);
      assert.match(readFileSync(path.join(dir, 'packages/kernel/tsup.config.ts'), 'utf8'), /platform: 'neutral'/);
      assert.match(readFileSync(path.join(dir, 'packages/wire/tsup.config.ts'), 'utf8'), /platform: 'neutral'/);
      assert.match(readFileSync(path.join(dir, 'packages/store/tsup.config.ts'), 'utf8'), /platform: 'neutral'/);
      const hostTsup = readFileSync(path.join(dir, 'packages/host/tsup.config.ts'), 'utf8');
      assert.match(hostTsup, /platform: 'neutral'/);
      assert.match(hostTsup, /lazy-input-image-upload/);
      assert.match(hostTsup, /src\/input-image-upload\.ts/);
      const botTsup = readFileSync(path.join(dir, 'packages/bot-collaboration/tsup.config.ts'), 'utf8');
      assert.match(botTsup, /platform: 'neutral'/);
      assert.match(botTsup, /moduleSideEffects/);
      assert.match(botTsup, /src\/testing-host\.ts/);
      const workerTsup = readFileSync(path.join(dir, 'packages/worker/tsup.config.ts'), 'utf8');
      assert.match(workerTsup, /__BYOK_CLIENT_PACKAGE_VERSION__/);
      assert.match(workerTsup, /relay-entry\.cmd/);
      assert.match(workerTsup, /\/\^typebox\(\?:\\\/\|\$\)\//);
      assert.match(workerTsup, /@botiverse\/oar\/suggested-versions/);
      assert.match(workerTsup, /workspaceExternals\(\)/);
      const deviceTsup = readFileSync(path.join(dir, 'packages/device/tsup.config.ts'), 'utf8');
      assert.match(deviceTsup, /__BYOK_JOURNAL_WORKER_SOURCE__/);
      assert.match(deviceTsup, /mcp-http-core-entry/);
      const deviceVitest = readFileSync(path.join(dir, 'packages/device/vitest.config.ts'), 'utf8');
      assert.match(deviceVitest, /__BYOK_JOURNAL_WORKER_SOURCE__/);
      assert.match(deviceVitest, /setup-device-credentials\.ts/);
      const workerVitest = readFileSync(path.join(dir, 'packages/worker/vitest.config.ts'), 'utf8');
      assert.match(workerVitest, /__BYOK_CLIENT_PACKAGE_VERSION__/);
      assert.match(workerVitest, /\.\.\/device\/src\/__tests__\/setup-device-credentials\.ts/);
      const cliTsup = readFileSync(path.join(dir, 'packages/cli/tsup.config.ts'), 'utf8');
      assert.match(cliTsup, /__BYOK_CLIENT_PACKAGE_VERSION__/);
      assert.match(cliTsup, /thin-pi-bin-helper-entry/);
      const cliVitest = readFileSync(path.join(dir, 'packages/cli/vitest.config.ts'), 'utf8');
      assert.match(cliVitest, /__BYOK_CLIENT_PACKAGE_VERSION__/);
      assert.match(cliVitest, /\.\.\/device\/src\/__tests__\/setup-device-credentials\.ts/);

      // 9. STRICT 2ND-RUN IDEMPOTENCY: running migrate.mjs a second time produces 0 diff & --check exits ok!
      const run2 = await runMigration({ root: dir, plan });
      assert.equal(run2.ok, true);
      assert.equal(run2.summary.hasChanges, false);
      assert.equal(run2.moves.length, 0);
      assert.equal(run2.writes.size, 0);
      assert.equal(git(dir, 'status', '--porcelain'), '');
      assert.equal(git(dir, 'diff'), '');

      const postCheck = await runMigration({ root: dir, check: true, plan });
      assert.equal(postCheck.ok, true);
      assert.equal(postCheck.summary.hasChanges, false);
    } finally {
      cleanup();
    }
  });

  it('supports clean re-run after simulated git merge main while failing closed on unmapped files and protecting handPortedModules & manualBarrels', async () => {
    const { dir, plan, cleanup } = createSyntheticRepo();
    try {
      const run1 = await runMigration({ root: dir, plan });
      assert.equal(run1.ok, true);

      // Simulate reviewed `new shape` PR hand-porting a module & a barrel
      const handPortedFile = 'packages/kernel/src/tenant.ts';
      const handPortedBody = `// @stage-e-hand-ported\nimport { ByokCoreError } from './errors.js';\nexport type TenantId = string & { readonly __brand: 'TenantId' };\nexport { ByokCoreError };\n`;
      writeFileSync(path.join(dir, handPortedFile), handPortedBody, 'utf8');

      const manualBarrelFile = 'packages/wire/src/index.ts';
      const manualBarrelBody = `// @stage-e-manual-barrel\nexport { encodeEnvelope, VERSION } from './codec.js';\n`;
      writeFileSync(path.join(dir, manualBarrelFile), manualBarrelBody, 'utf8');

      git(dir, 'add', '-A');
      git(dir, 'commit', '-m', 'stage-e migrated + hand-ported shapes');

      // Simulate `git merge main` introducing a brand-new unmapped file in an old dissolved package
      writeTree(dir, {
        'packages/core/src/new-from-main.ts': [
          `import { ByokCoreError } from './errors.js';`,
          `import { encodeEnvelope } from '@byok-sdk/protocol';`,
          `export function newRule(): string { void ByokCoreError; return encodeEnvelope('t'); }`,
        ].join('\n') + '\n',
      });
      git(dir, 'add', 'packages/core/src/new-from-main.ts');
      git(dir, 'commit', '-m', 'merge main: add packages/core/src/new-from-main.ts');

      // Must fail closed while unmapped (leaving tree clean)
      const unmappedRun = await runMigration({ root: dir, plan });
      assert.equal(unmappedRun.ok, false);
      assert.ok(unmappedRun.planErrors.some((e) => e.includes('packages/core/src/new-from-main.ts')));
      assert.equal(existsSync(path.join(dir, 'packages/core/src/new-from-main.ts')), true);

      // Map the new file in `package-homes.mjs` (as `wire`, which legally imports `kernel` for ByokCoreError!)
      const homesPath = path.join(dir, 'scripts/architecture/package-homes.mjs');
      writeFileSync(
        homesPath,
        readFileSync(homesPath, 'utf8').replace(`wire: ['crypto.ts']`, `wire: ['crypto.ts', 'new-from-main.ts']`),
        'utf8',
      );
      git(dir, 'add', homesPath);
      git(dir, 'commit', '-m', 'map new-from-main.ts to wire');

      // Re-run migrate.mjs: moves ONLY the new file, rewrites its imports, preserves handPortedModules & manualBarrels!
      const mergeRun = await runMigration({
        root: dir,
        plan: {
          ...plan,
          handPortedModules: [handPortedFile],
          manualBarrels: [manualBarrelFile],
        },
      });
      assert.equal(mergeRun.ok, true, `unexpected errors: ${JSON.stringify([...mergeRun.planErrors, ...mergeRun.blockers])}`);
      assert.deepEqual(
        mergeRun.moves.map((m) => [m.from, m.to]),
        [['packages/core/src/new-from-main.ts', 'packages/wire/src/new-from-main.ts']],
      );
      assert.equal(existsSync(path.join(dir, 'packages/core')), false);

      // Verify imports in moved new file were rewritten cleanly
      const movedNewText = readFileSync(path.join(dir, 'packages/wire/src/new-from-main.ts'), 'utf8');
      assert.match(movedNewText, /import \{ ByokCoreError \} from '@byok-sdk\/kernel';/);
      assert.match(movedNewText, /import \{ encodeEnvelope \} from '\.\/codec\.js';/);

      // Verify hand-ported module & manual barrel were NOT clobbered!
      assert.equal(readFileSync(path.join(dir, handPortedFile), 'utf8'), handPortedBody);
      assert.equal(readFileSync(path.join(dir, manualBarrelFile), 'utf8'), manualBarrelBody);

      // Subsequent `--check` converges with 0 changes
      const checkAfter = await runMigration({
        root: dir,
        check: true,
        plan: {
          ...plan,
          handPortedModules: [handPortedFile],
          manualBarrels: [manualBarrelFile],
        },
      });
      assert.equal(checkAfter.ok, true);
      assert.equal(checkAfter.summary.hasChanges, false);
    } finally {
      cleanup();
    }
  });

  it('fails closed atomically on forbidden cross-package edges, remaining remove callers, and dual old+new paths', async () => {
    // 1. Forbidden cross-package edge (`device -> worker`)
    {
      const { dir, plan, cleanup } = createSyntheticRepo({
        'packages/client/src/daemon/runner.ts': [
          `import { PiAdapter } from '../adapters/pi/pi-adapter.js';`,
          `export class DaemonRunner { readonly bad = PiAdapter; }`,
        ].join('\n') + '\n',
      });
      try {
        const res = await runMigration({ root: dir, plan });
        assert.equal(res.ok, false);
        assert.ok(res.blockers.some((b) => b.includes('device -> worker')));
        // Atomic fail-closed: disk was NOT mutated
        assert.equal(existsSync(path.join(dir, 'packages/client/src/daemon/runner.ts')), true);
        assert.equal(existsSync(path.join(dir, 'packages/device')), false);
      } finally {
        cleanup();
      }
    }

    // 2. Remaining caller of a `remove` symbol (`ActivityBounds`)
    {
      const { dir, plan, cleanup } = createSyntheticRepo({
        'packages/cloud/src/cloud.ts': [
          `import type { ActivityBounds } from './coordination.js';`,
          `export function createByokCloud(b: ActivityBounds): number { return b.maxEvents; }`,
        ].join('\n') + '\n',
      });
      try {
        const res = await runMigration({ root: dir, plan });
        assert.equal(res.ok, false);
        assert.ok(res.blockers.some((b) => b.includes('ActivityBounds')));
        assert.equal(existsSync(path.join(dir, 'packages/cloud/src/cloud.ts')), true);
      } finally {
        cleanup();
      }
    }

    // 3. Dual old + new path conflict (both `packages/core/src/errors.ts` and `packages/kernel/src/errors.ts` exist)
    {
      const { dir, plan, cleanup } = createSyntheticRepo({
        'packages/kernel/src/errors.ts': `export class ByokCoreError extends Error {}\n`,
      });
      try {
        const res = await runMigration({ root: dir, plan });
        assert.equal(res.ok, false);
        assert.ok(res.planErrors.some((e) => e.includes('both old and new paths exist')));
      } finally {
        cleanup();
      }
    }

    // 4. Unresolvable dissolved package import in a non-test file fails closed atomically
    {
      const { dir, plan, cleanup } = createSyntheticRepo({
        'examples/desktop-bot-app/src/host/ambiguous.ts': [
          `import * as mixedClient from '@byok-sdk/client';`,
          `export const both = [mixedClient.platformHelper, mixedClient.DaemonRunner];`,
        ].join('\n') + '\n',
      });
      try {
        const res = await runMigration({ root: dir, plan });
        assert.equal(res.ok, false);
        assert.ok(res.blockers.some((b) => b.includes('unresolved dissolved package import') && b.includes('@byok-sdk/client')));
        assert.equal(existsSync(path.join(dir, 'packages/client')), true);
      } finally {
        cleanup();
      }
    }
  });

  it('enforces CLI flags --dry-run, --check, --report-unused, and --root end-to-end', () => {
    const { dir, cleanup } = createSyntheticRepo();
    const cli = path.join(import.meta.dirname, 'migrate.mjs');
    try {
      // --dry-run --report-unused exits 0 without touching disk
      const dryOut = execFileSync('node', [cli, '--dry-run', '--report-unused', '--root', dir], { encoding: 'utf8' });
      assert.match(dryOut, /stage-e migrate \(dry-run\):/);
      assert.match(dryOut, /--report-unused:/);
      assert.equal(git(dir, 'status', '--porcelain'), '');

      // --check before migration exits 1
      assert.throws(() => {
        execFileSync('node', [cli, '--check', '--root', dir], { encoding: 'utf8', stdio: 'pipe' });
      }, (err) => err.status === 1);

      // Apply migration via CLI
      const applyOut = execFileSync('node', [cli, '--root', dir], { encoding: 'utf8' });
      assert.match(applyOut, /stage-e migrate \(apply\):/);

      // --check after migration exits 0
      const checkOut = execFileSync('node', [cli, '--check', '--root', dir], { encoding: 'utf8' });
      assert.match(checkOut, /stage-e migrate \(check\):/);
    } finally {
      cleanup();
    }
  });
});
