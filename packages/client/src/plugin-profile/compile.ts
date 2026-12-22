import { createHash } from 'node:crypto';
import path from 'node:path';
import { canonicalizeJson, type JsonValue } from '@byok-sdk/core';
import {
  CONFIGURED_SKILLS_MAX_ITEMS, RequiredSkillsSchema, SkillIdSchema, ToolsetIdSchema, validateResultOutcome,
} from '@byok-sdk/protocol';
import { readOperation, type Operation } from '@byok-sdk/protocol/extension-preview';
import type {
  ByokPluginManifest, HostCapabilityDependency, PluginA2UiSlotBinding, PluginBuiltinSlotBinding, PluginLogicalRuntime,
  PluginManifestIssue, PluginOperationDeclaration, PluginRoutineDeclaration, PluginSlotBinding, PluginToolsetDeclaration,
} from '@byok-sdk/protocol/plugin-manifest';
import {
  validateHostCompositionExtensions, type HostConfirmableActionDeclaration, type HostReadOperationDeclaration,
  type HostReportDeclaration, type SnapshotSource,
} from '../host-extensions.js';
import { GRANTABLE_MCP_SERVER_NAME, GRANTABLE_TOOL_NAME } from '../mcp-names.js';
import type { HostMcpToolRule } from '../tool-authorization.js';
import type { SkillSource } from '../types.js';
import { PluginIssueSink, pointerOf } from './issues.js';
import { satisfiesRange } from './semver-range.js';
import { checkPluginSkill } from './skill-content.js';
import {
  parseManifestBytes, pluginSnapshotIntact, PLUGIN_TOOL_FIXTURES_DIR, type PluginBundleSnapshot,
} from './snapshot.js';
import type {
  CompiledPluginProfile, CompiledPluginRoutine, CompiledPluginSlot, CompiledPluginSummary, CompiledPluginTool,
  CompiledPluginWriteBinding, CompiledUserPluginToolset, CompilePluginProfileResult, HostPluginPolicy,
  PluginBundleInput, PluginDegradedNotice, UserPluginApprovalGrant,
} from './types.js';

/** Most cases one tool fixture file may hold. */
export const PLUGIN_TOOL_FIXTURE_MAX_CASES = 32;

const FIN_UI_CATALOG = 'aimpact-inc/fin-ui/finance/v1';
const FIXTURE_CONTRACT = 'plugin.tool-input';
/** The Host capability each `builtin` slot widget needs (Stage 2). */
export const PLUGIN_BUILTIN_WIDGET_CAPABILITIES: Readonly<Record<PluginBuiltinSlotBinding['widget'], HostCapabilityDependency>> = Object.freeze({
  'officers/excelrs-nsh': 'officeEditors.excel',
  'officers/wordrs-nsh': 'officeEditors.word',
  'officers/pdfrs-nsh': 'officeEditors.pdf',
});
/** The Host capability each logical runtime of a stdio toolset needs (Stage 2). */
export const PLUGIN_RUNTIME_CAPABILITIES: Readonly<Record<PluginLogicalRuntime, HostCapabilityDependency>> = Object.freeze({
  'byok-node': 'runtime.byokNode',
  'byok-node-ts': 'runtime.byokNodeTs',
  'uv-python': 'runtime.uvPython',
});
const FILESYSTEM_ORDER = { none: 0, read: 1, 'read-write': 2 } as const;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** SHA-256 hex of a value's canonical JSON: the one way this loader derives its digests and IDs. */
export function sha256Hex(value: JsonValue): string {
  return createHash('sha256').update(canonicalizeJson(value)).digest('hex');
}

function json(value: unknown): JsonValue {
  return value === undefined ? null : JSON.parse(JSON.stringify(value)) as JsonValue;
}

/** The first 8 hex digits of the plugin ID's SHA-256: a short, fixed-shape stand-in for a dotted plugin ID. */
function pluginIdHash(pluginId: string): string {
  return createHash('sha256').update(pluginId).digest('hex').slice(0, 8);
}

/**
 * Derived global keys (manifest proposal D2). A toolset key is also its MCP
 * server name, which the daemon grants only as `GRANTABLE_MCP_SERVER_NAME`
 * (it becomes part of the model-visible `mcp__<server>__<tool>`): no dots, at
 * most 64 characters. So it carries the plugin ID's hash, at most 43
 * characters; Stage 4 still refuses two plugins whose hashes collide.
 */
export const pluginToolsetId = (pluginId: string, toolset: string): string => `p-${pluginIdHash(pluginId)}-${toolset}`;
export const pluginSkillId = (pluginId: string, skill: string): string => `${pluginId}.${skill}`;
export const pluginActionId = (pluginId: string, operation: string): string => `${pluginId}/${operation}`;
export const pluginSlotBindingId = (pluginId: string, slot: string): string => `${pluginId}/${slot}`;
export const pluginRoutineId = (pluginId: string, routine: string): string => `${pluginId}/${routine}`;
export function pluginReportKind(pluginId: string, kind: string): string {
  return `p.${pluginIdHash(pluginId)}.${kind}`;
}

/**
 * The access a plugin asks for, as one digest. A grant carries over while it
 * stays the same: editing descriptions, input schemas, labels, Skill text,
 * fixtures or surfaces keeps it; a new host, secret, operation, effect,
 * routine prompt or slot changes it.
 */
export function pluginCapabilityDigest(manifest: ByokPluginManifest): string {
  return sha256Hex(json({
    v: 1,
    id: manifest.id,
    requires: [...(manifest.requires ?? [])].sort(),
    optionalRequires: [...(manifest.optionalRequires ?? [])].sort(),
    secrets: (manifest.secrets ?? []).map(secret => secret.key).sort(),
    toolsets: (manifest.toolsets ?? []).map(toolset => (toolset.transport === 'stdio'
      ? { id: toolset.id, transport: toolset.transport, runtime: toolset.runtime, permissions: toolset.permissions ?? {}, credentials: toolset.credentials ?? [] }
      : { id: toolset.id, transport: toolset.transport, url: toolset.url, auth: toolset.auth })),
    operations: (manifest.operations ?? []).map(operation => (operation.effect === 'read'
      ? { id: operation.id, toolset: operation.toolset, tool: operation.tool, effect: operation.effect, snapshotSource: operation.snapshotSource ?? false, requests: operation.requests ?? null }
      : {
          id: operation.id, toolset: operation.toolset, tool: operation.tool, effect: operation.effect,
          risk: operation.confirmable.risk, recovery: operation.confirmable.recovery,
          readback: operation.confirmable.readbackOperationId ?? null, key: operation.confirmable.idempotencyKeyField ?? null,
        })),
    skills: (manifest.skills ?? []).map(skill => ({ id: skill.id, defaultForPluginRoutines: skill.defaultForPluginRoutines ?? true })),
    reports: (manifest.reports ?? []).map(report => ({ kind: report.kind, catalogId: report.catalogId, component: report.component })),
    routines: (manifest.routines ?? []).map(routine => ({ id: routine.id, schedule: routine.schedule, prompt: routine.prompt, requiredSkills: routine.requiredSkills ?? [] })),
    slots: (manifest.ui?.slots ?? []).map(slot => {
      const { title: _title, ...identity } = slot as PluginSlotBinding & { title?: string };
      return identity;
    }),
  }));
}

/**
 * The key a Host records after reviewing one read operation as read-only, or
 * one official-index operation as an evidence source. It names the exact
 * content, toolset and tool, so any change to the plugin needs a new review.
 */
export function pluginOperationReviewKey(
  snapshot: Pick<PluginBundleSnapshot, 'pluginId' | 'contentDigest'>,
  operation: Pick<PluginOperationDeclaration, 'toolset' | 'tool'>,
): string {
  return sha256Hex({
    v: 1, contentDigest: snapshot.contentDigest,
    toolsetId: pluginToolsetId(snapshot.pluginId, operation.toolset), tool: operation.tool,
  });
}

function connectionIdOf(
  policy: HostPluginPolicy, manifest: ByokPluginManifest, contentDigest: string, toolset: PluginToolsetDeclaration,
  grant: UserPluginApprovalGrant,
): string {
  return sha256Hex({
    v: 1, productId: policy.productId, profileId: policy.profileId, pluginId: manifest.id,
    author: manifest.author?.publicKeyFingerprint ?? null, version: manifest.version, contentDigest,
    toolsetId: pluginToolsetId(manifest.id, toolset.id),
    runtime: toolset.transport === 'stdio' ? toolset.runtime : 'http', approvalRevision: grant.approvalRevision,
  });
}

/**
 * Stage 1's `isLocalHost` rule on the parsed host of a URL Stage 1 accepted
 * (no empty label, no IPv6 literal). Change both together.
 */
function loopbackUrl(url: string): boolean {
  const host = new URL(url).hostname.toLowerCase();
  const last = host.slice(host.lastIndexOf('.') + 1);
  return host === 'localhost' || host.endsWith('.localhost') || /^(?:\d+|0x[0-9a-f]*)$/u.test(last);
}

function hasUi(manifest: ByokPluginManifest): boolean {
  return (manifest.ui?.slots?.length ?? 0) > 0 || (manifest.reports?.length ?? 0) > 0 || manifest.ui?.surfacesPath !== undefined;
}

function needsSecret(toolset: PluginToolsetDeclaration): boolean {
  return toolset.transport === 'stdio' ? (toolset.credentials?.length ?? 0) > 0 : toolset.auth.kind !== 'none';
}

function resolvePointer(document: unknown, pointer: string): unknown {
  if (pointer === '') return document;
  let current: unknown = document;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/gu, '/').replace(/~0/gu, '~');
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** One plugin as the compiler sees it. `skipped` holds pointers of contributions left out. */
interface Plan {
  readonly input: PluginBundleInput;
  readonly snapshot: PluginBundleSnapshot;
  readonly manifest: Readonly<ByokPluginManifest>;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly capabilityDigest: string;
  readonly skipped: Set<string>;
  readonly notices: PluginDegradedNotice[];
  readonly reviewed: Set<string>;
}

type Failure = Extract<CompilePluginProfileResult, { ok: false }>;
const fail = (status: Failure['status'], pluginId: string | undefined, issues: readonly PluginManifestIssue[]): Failure =>
  ({ ok: false, status, ...(pluginId === undefined ? {} : { failedPluginId: pluginId }), issues });

/** A routine's Skills as global IDs: its own, then the plugin's defaults, each once. */
function routineSkillIds(manifest: ByokPluginManifest, routine: PluginRoutineDeclaration): string[] {
  const defaults = (manifest.skills ?? []).filter(skill => skill.defaultForPluginRoutines ?? true).map(skill => skill.id);
  return [...new Set([...(routine.requiredSkills ?? []), ...defaults])].map(skill => pluginSkillId(manifest.id, skill));
}

function operationIndex(manifest: ByokPluginManifest): Map<string, { readonly index: number; readonly operation: PluginOperationDeclaration }> {
  return new Map((manifest.operations ?? []).map((operation, index) => [operation.id, { index, operation }]));
}

// --- Stage 1 ----------------------------------------------------------------

function stageOne(input: PluginBundleInput): Plan | Failure {
  const { snapshot } = input;
  if (!Number.isSafeInteger(input.priority)) throw new TypeError('PluginBundleInput.priority must be a safe integer');
  if (!pluginSnapshotIntact(snapshot)) {
    const sink = new PluginIssueSink();
    sink.add('manifest_snapshot_mismatch', '', 'the snapshot bytes no longer match its content digest');
    return fail('invalid', snapshot.pluginId, sink.list());
  }
  const files = new Map(snapshot.files.map(file => [file.path, file.bytes]));
  const manifestBytes = files.get('byok.plugin.json');
  const parsed = manifestBytes === undefined
    ? { ok: false as const, issues: [{ code: 'manifest_unresolved_reference' as const, pointer: '', detail: 'the snapshot has no byok.plugin.json' }] }
    : parseManifestBytes(manifestBytes, snapshot.trustDomain);
  if (!parsed.ok) return fail('invalid', snapshot.pluginId, parsed.issues);
  if (parsed.manifest.id !== snapshot.pluginId) {
    return fail('invalid', snapshot.pluginId, [{ code: 'manifest_snapshot_mismatch', pointer: '/id', detail: 'differs from the snapshot plugin ID' }]);
  }
  return {
    input, snapshot, manifest: parsed.manifest, files,
    capabilityDigest: pluginCapabilityDigest(parsed.manifest),
    skipped: new Set(), notices: [], reviewed: new Set(),
  };
}

// --- Stage 2: trust, engines, phase, dependencies, runtimes -------------------

/**
 * Whether a Host offers a capability, as Stage 2 decides it: a `runtime.*` capability counts only with a verified
 * plugin script runner on the Personal Host desktop.
 */
export function pluginCapabilityAvailable(policy: HostPluginPolicy, capability: HostCapabilityDependency): boolean {
  if (!policy.availableCapabilities.has(capability)) return false;
  if (!capability.startsWith('runtime.')) return true;
  return policy.verifiedPluginScriptRunner && policy.hostKind === 'personal-desktop';
}

interface Contribution {
  readonly pointer: string;
  readonly needs: readonly HostCapabilityDependency[];
}

function contributions(manifest: ByokPluginManifest): Contribution[] {
  const list: Contribution[] = [];
  (manifest.toolsets ?? []).forEach((toolset, index) => list.push({
    pointer: pointerOf('toolsets', index),
    needs: [
      'mcpHub',
      ...(toolset.transport === 'stdio' ? [PLUGIN_RUNTIME_CAPABILITIES[toolset.runtime]] : []),
      ...(needsSecret(toolset) ? ['secretStore' as const] : []),
    ],
  }));
  (manifest.skills ?? []).forEach((_, index) => list.push({ pointer: pointerOf('skills', index), needs: ['skillSelection'] }));
  (manifest.routines ?? []).forEach((_, index) => list.push({ pointer: pointerOf('routines', index), needs: ['routines'] }));
  (manifest.reports ?? []).forEach((_, index) => list.push({ pointer: pointerOf('reports', index), needs: ['genUi'] }));
  if (manifest.ui?.surfacesPath !== undefined) list.push({ pointer: pointerOf('ui', 'surfacesPath'), needs: ['genUi'] });
  (manifest.ui?.slots ?? []).forEach((slot, index) => {
    if (slot.mode === 'a2ui') list.push({ pointer: pointerOf('ui', 'slots', index), needs: ['genUi'] });
    if (slot.mode === 'builtin') list.push({ pointer: pointerOf('ui', 'slots', index), needs: [PLUGIN_BUILTIN_WIDGET_CAPABILITIES[slot.widget]] });
  });
  return list;
}

function stageTwo(plan: Plan, policy: HostPluginPolicy): Failure | undefined {
  const { manifest, snapshot } = plan;
  const trust = new PluginIssueSink();
  if (snapshot.trustDomain === 'peer-tofu' && manifest.author?.publicKeyFingerprint === undefined) {
    trust.add('manifest_trust_domain_mismatch', '/author', 'a shared plugin must name its author key fingerprint');
  }
  if (snapshot.trustDomain !== 'official-index') {
    (manifest.ui?.slots ?? []).forEach((slot, index) => {
      if (slot.mode === 'a2ui' && slot.catalogId === FIN_UI_CATALOG) {
        trust.add('manifest_trust_domain_mismatch', pointerOf('ui', 'slots', index, 'catalogId'), 'finance components need reviewed evidence, which only official-index plugins have');
      }
    });
    (manifest.reports ?? []).forEach((report, index) => {
      if (report.catalogId === FIN_UI_CATALOG) {
        trust.add('manifest_trust_domain_mismatch', pointerOf('reports', index, 'catalogId'), 'finance components need reviewed evidence, which only official-index plugins have');
      }
    });
  }
  if (!trust.empty) return fail('invalid', manifest.id, trust.list());

  const engines = new PluginIssueSink();
  const checkEngine = (range: string, version: string, pointer: string, what: string) => {
    const result = satisfiesRange(version, range);
    if (result === undefined) engines.add('manifest_engine_incompatible', pointer, `"${range}" is not a version range this Host can read`);
    else if (!result) engines.add('manifest_engine_incompatible', pointer, `needs ${what} ${range}; this Host has ${version}`);
  };
  checkEngine(manifest.engines.byok, policy.hostByokVersion, '/engines/byok', 'BYOK');
  if (manifest.engines.nshRuntime !== undefined && policy.nshRuntimeVersion !== undefined && hasUi(manifest)) {
    checkEngine(manifest.engines.nshRuntime, policy.nshRuntimeVersion, '/engines/nshRuntime', 'NSH runtime');
  }
  if (!engines.empty) return fail('incompatible', manifest.id, engines.list());

  const blocked = new PluginIssueSink();
  const hard = new Set(manifest.requires ?? []);
  const soft = new Set((manifest.optionalRequires ?? []).filter(capability => !hard.has(capability)));
  const missingDetail = (capability: HostCapabilityDependency): string => {
    if (!capability.startsWith('runtime.')) return `this Host does not provide ${capability}`;
    if (policy.hostKind !== 'personal-desktop') return 'missing-runtime: plugin scripts run only on the Personal Host desktop';
    return `missing-runtime: this Host has no verified runner for ${capability}`;
  };
  const codeFor = (capability: HostCapabilityDependency): PluginManifestIssue['code'] =>
    (capability.startsWith('runtime.') ? 'manifest_runtime_unavailable' : 'manifest_missing_required_capability');

  (manifest.ui?.slots ?? []).forEach((slot, index) => {
    if (slot.mode === 'nshpkg') blocked.add('phase_b_dynamic_ui_disabled', pointerOf('ui', 'slots', index), 'dynamic panels open in Phase B');
  });
  (manifest.requires ?? []).forEach((capability, index) => {
    if (capability === 'dynamicNshpkgUi') blocked.add('phase_b_dynamic_ui_disabled', pointerOf('requires', index), 'dynamic panels open in Phase B');
    else if (!pluginCapabilityAvailable(policy, capability)) blocked.add(codeFor(capability), pointerOf('requires', index), missingDetail(capability));
  });
  for (const contribution of contributions(manifest)) {
    for (const capability of contribution.needs) {
      if (pluginCapabilityAvailable(policy, capability)) continue;
      if (soft.has(capability)) {
        if (!plan.skipped.has(contribution.pointer)) {
          plan.skipped.add(contribution.pointer);
          plan.notices.push({ reason: 'capability-unavailable', pluginId: manifest.id, capability, skippedTarget: contribution.pointer });
        }
      } else if (!hard.has(capability)) {
        blocked.add(codeFor(capability), contribution.pointer, missingDetail(capability));
      }
    }
  }
  if (!blocked.empty) return fail('blocked', manifest.id, blocked.list());

  cascade(plan, policy);
  return undefined;
}

/** Leave out whatever depends on a left-out contribution, and writes whose read-back the Host has not reviewed. */
function cascade(plan: Plan, policy: HostPluginPolicy): void {
  const { manifest, skipped, notices, snapshot } = plan;
  const skip = (pointer: string, reason: 'readback-unreviewed' | 'dependency-skipped') => {
    if (skipped.has(pointer)) return;
    skipped.add(pointer);
    notices.push({ reason, pluginId: manifest.id, skippedTarget: pointer });
  };
  const toolsetIndex = new Map((manifest.toolsets ?? []).map((toolset, index) => [toolset.id, index]));
  const operations = manifest.operations ?? [];
  const byId = operationIndex(manifest);
  const operationPointer = (id: string) => pointerOf('operations', byId.get(id)!.index);
  operations.forEach((operation, index) => {
    if (skipped.has(pointerOf('toolsets', toolsetIndex.get(operation.toolset)!))) skip(pointerOf('operations', index), 'dependency-skipped');
    if (operation.effect === 'read' && policy.reviewedReadBindings.has(pluginOperationReviewKey(snapshot, operation))) {
      plan.reviewed.add(operation.id);
    }
  });
  operations.forEach((operation, index) => {
    if (operation.effect !== 'write' || operation.confirmable.readbackOperationId === undefined) return;
    const readback = operation.confirmable.readbackOperationId;
    if (skipped.has(operationPointer(readback))) skip(pointerOf('operations', index), 'dependency-skipped');
    else if (!plan.reviewed.has(readback)) skip(pointerOf('operations', index), 'readback-unreviewed');
  });
  (manifest.ui?.slots ?? []).forEach((slot, index) => {
    if (slot.mode === 'a2ui' && slot.whenOperation !== undefined && skipped.has(operationPointer(slot.whenOperation))) {
      skip(pointerOf('ui', 'slots', index), 'dependency-skipped');
    }
  });
  // A routine whose Skill is left out is left out too, never run without it.
  const skippedSkills = new Set((manifest.skills ?? [])
    .filter((_, index) => skipped.has(pointerOf('skills', index)))
    .map(skill => pluginSkillId(manifest.id, skill.id)));
  (manifest.routines ?? []).forEach((routine, index) => {
    if (routineSkillIds(manifest, routine).some(skill => skippedSkills.has(skill))) {
      skip(pointerOf('routines', index), 'dependency-skipped');
    }
  });
}

// --- Stage 3: content of the snapshot ---------------------------------------------

function stageThree(plan: Plan, policy: HostPluginPolicy): Failure | undefined {
  const { manifest, files } = plan;
  const sink = new PluginIssueSink();
  const genUi = policy.genUi !== undefined && pluginCapabilityAvailable(policy, 'genUi') ? policy.genUi : undefined;
  const operations = operationIndex(manifest);
  const slots = manifest.ui?.slots ?? [];

  if (genUi !== undefined) {
    let surfaceIds: ReadonlySet<string> = new Set();
    if (manifest.ui?.surfacesPath !== undefined) {
      const pointer = pointerOf('ui', 'surfacesPath');
      const bytes = files.get(manifest.ui.surfacesPath.slice(2));
      let document: unknown;
      try {
        document = JSON.parse(decoder.decode(bytes));
      } catch {
        sink.add('genui_surface_invalid', pointer, 'is not UTF-8 JSON');
      }
      if (document !== undefined) {
        const checked = genUi.checkSurfaces(document);
        if (checked.ok) surfaceIds = new Set(checked.surfaceIds);
        else sink.add('genui_surface_invalid', pointer, checked.detail);
      }
    }
    slots.forEach((slot, index) => {
      if (slot.mode !== 'a2ui') return;
      if (slot.surfaceId !== undefined && !surfaceIds.has(slot.surfaceId)) {
        sink.add('genui_surface_invalid', pointerOf('ui', 'slots', index, 'surfaceId'), 'names no surface in the surfaces file');
      }
      if (slot.catalogId !== undefined && slot.component !== undefined && genUi.catalogs.get(slot.catalogId)?.has(slot.component) !== true) {
        sink.add('genui_surface_invalid', pointerOf('ui', 'slots', index, 'component'), `is not a ${slot.catalogId} component on this Host`);
      }
    });
    (manifest.reports ?? []).forEach((report, index) => {
      if (genUi.catalogs.get(report.catalogId)?.has(report.component) !== true) {
        sink.add('genui_surface_invalid', pointerOf('reports', index, 'component'), `is not a ${report.catalogId} component on this Host`);
      }
    });
  }

  const prefix = `${PLUGIN_TOOL_FIXTURES_DIR}/`;
  for (const [file, bytes] of files) {
    if (!file.startsWith(prefix)) continue;
    const parts = file.slice(prefix.length).split('/');
    const match = parts.length === 2 && parts[1]!.endsWith('.json')
      ? [...operations.values()].find(({ operation }) => operation.toolset === parts[0] && `${operation.tool}.json` === parts[1])
      : undefined;
    if (match === undefined) {
      sink.add('manifest_unresolved_reference', '', `${file} matches no declared tool (fixtures/tools/<toolset>/<tool>.json)`);
      continue;
    }
    const pointer = pointerOf('operations', match.index);
    const leafSlots = genUi === undefined ? [] : slots.filter((slot): slot is PluginA2UiSlotBinding & { catalogId: string; component: string; propsPointer: string } =>
      slot.mode === 'a2ui' && slot.whenOperation === match.operation.id
      && slot.catalogId !== undefined && slot.component !== undefined && slot.propsPointer !== undefined);
    checkFixture(sink, file, bytes, match.operation, pointer, leafSlots, genUi);
  }

  // Every declared Skill, left out or not: whether a plugin is valid does not depend on the Host.
  (manifest.skills ?? []).forEach((skill, index) => checkPluginSkill(sink, files, skill, index));

  // A read-back runs through the write's own connection: same account, same target.
  (manifest.operations ?? []).forEach((operation, index) => {
    if (operation.effect !== 'write' || operation.confirmable.readbackOperationId === undefined) return;
    const readback = operations.get(operation.confirmable.readbackOperationId)?.operation;
    if (readback !== undefined && readback.toolset !== operation.toolset) {
      sink.add('manifest_invalid_recovery', pointerOf('operations', index, 'confirmable', 'readbackOperationId'),
        `reads back through toolset ${readback.toolset}, which may be another account or target`);
    }
  });

  // Text the Host shows in fixed places must not carry stray spaces.
  const trimmed = (value: string | undefined, pointer: string) => {
    if (value !== undefined && value !== value.trim()) sink.add('manifest_invalid_schema', pointer, 'must not start or end with spaces');
  };
  (manifest.operations ?? []).forEach((operation, index) => {
    if (operation.effect === 'read') trimmed(operation.label, pointerOf('operations', index, 'label'));
    else trimmed(operation.confirmable.title, pointerOf('operations', index, 'confirmable', 'title'));
  });
  (manifest.reports ?? []).forEach((report, index) => trimmed(report.label, pointerOf('reports', index, 'label')));
  return sink.empty ? undefined : fail('invalid', manifest.id, sink.list());
}

function checkFixture(
  sink: PluginIssueSink, file: string, bytes: Uint8Array, operation: PluginOperationDeclaration, pointer: string,
  leafSlots: readonly (PluginA2UiSlotBinding & { catalogId: string; component: string; propsPointer: string })[],
  genUi: HostPluginPolicy['genUi'],
): void {
  let document: unknown;
  try {
    document = JSON.parse(decoder.decode(bytes));
  } catch {
    sink.add('manifest_invalid_schema', pointer, `${file} is not UTF-8 JSON`);
    return;
  }
  const cases = plainObject(document) && Object.keys(document).length === 1 ? document.cases : undefined;
  if (!Array.isArray(cases) || cases.length === 0 || cases.length > PLUGIN_TOOL_FIXTURE_MAX_CASES) {
    sink.add('manifest_invalid_schema', pointer, `${file} must be { "cases": [...] } with 1 to ${PLUGIN_TOOL_FIXTURE_MAX_CASES} cases`);
    return;
  }
  cases.forEach((item: unknown, position) => {
    const where = `${file} case ${position + 1}`;
    const result = plainObject(item) ? item.result : undefined;
    const shaped = plainObject(item) && Object.keys(item).every(key => key === 'input' || key === 'result')
      && plainObject(item.input) && plainObject(result)
      && Object.keys(result).every(key => key === 'content' || key === 'structuredContent' || key === 'isError')
      && Array.isArray(result.content) && result.content.every(block => plainObject(block) && typeof block.type === 'string')
      && (result.structuredContent === undefined || plainObject(result.structuredContent))
      && (result.isError === undefined || typeof result.isError === 'boolean');
    if (!shaped) {
      sink.add('manifest_invalid_schema', pointer, `${where} must be { "input": {...}, "result": { "content": [...], "structuredContent"?: {...}, "isError"?: boolean } }`);
      return;
    }
    const checked = validateResultOutcome({ contract: FIXTURE_CONTRACT, schema: operation.inputSchema }, item.input);
    if (!checked.ok) sink.add('manifest_invalid_tool_schema', pointer, `${where} input does not match the inputSchema (${checked.reason})`);
    for (const slot of leafSlots) {
      if (result.isError === true) continue;
      const props = resolvePointer(result.structuredContent, slot.propsPointer);
      const problem = props === undefined
        ? `has no value at ${slot.propsPointer}`
        : genUi!.checkLeafProps(slot.catalogId, slot.component, props);
      if (problem !== undefined) sink.add('genui_surface_invalid', pointer, `${where} result for ${slot.component} ${problem}`);
    }
  });
}

// --- Stage 4: derived keys and conflicts across the Profile ----------------------

interface Claim {
  readonly pluginId: string;
  readonly pointer: string;
}

/** Slot trigger key → the binding that wins it. */
type SlotWinners = ReadonlyMap<string, Claim>;

function triggerKey(slot: PluginSlotBinding, trigger: NonNullable<CompiledPluginSlot['trigger']>): string {
  return `${slot.slot}\0${trigger.kind === 'operation' ? `${trigger.toolsetId}\0${trigger.tool}` : trigger.mime}`;
}

function stageFour(plans: readonly Plan[], policy: HostPluginPolicy): Failure | SlotWinners {
  const sinks = new Map(plans.map(plan => [plan.manifest.id, new PluginIssueSink()]));
  const failures: string[] = [];
  const add = (pluginId: string, code: PluginManifestIssue['code'], pointer: string, detail: string) => {
    sinks.get(pluginId)!.add(code, pointer, detail);
    if (!failures.includes(pluginId)) failures.push(pluginId);
  };
  const claims = new Map<string, Claim>();
  const claim = (space: string, key: string, owner: Claim, reserved: ReadonlySet<string> | undefined) => {
    if (reserved?.has(key)) {
      add(owner.pluginId, 'manifest_cross_plugin_conflict', owner.pointer, `${key} is reserved by the Host`);
      return;
    }
    const previous = claims.get(`${space}\0${key}`);
    if (previous !== undefined) {
      add(owner.pluginId, 'manifest_cross_plugin_conflict', owner.pointer, `${key} is also claimed by ${previous.pluginId} at ${previous.pointer || '/'}`);
      return;
    }
    claims.set(`${space}\0${key}`, owner);
  };

  let skillCount = policy.reservedHostSkillIds.size;
  const slotClaims = new Map<string, (Claim & { readonly priority: number })[]>();
  const seen = new Set<string>();
  for (const plan of plans) {
    const { manifest, skipped, input } = plan;
    const id = manifest.id;
    if (seen.has(id)) {
      add(id, 'manifest_cross_plugin_conflict', '/id', `${id} appears more than once in the Profile`);
      continue;
    }
    seen.add(id);
    (manifest.toolsets ?? []).forEach((toolset, index) => {
      const pointer = pointerOf('toolsets', index);
      if (skipped.has(pointer)) return;
      const toolsetId = pluginToolsetId(id, toolset.id);
      // The key is also the toolset's MCP server name, so it must pass the daemon's own rule for one.
      if (!ToolsetIdSchema.safeParse(toolsetId).success || !GRANTABLE_MCP_SERVER_NAME.test(toolsetId)) {
        add(id, 'manifest_invalid_derived_id', pointer, `${toolsetId} is not a valid toolset ID and MCP server name`);
      } else {
        claim('toolset', toolsetId, { pluginId: id, pointer }, policy.reservedToolsetIds);
      }
    });
    (manifest.operations ?? []).forEach((operation, index) => {
      const pointer = pointerOf('operations', index);
      if (skipped.has(pointer)) return;
      // The daemon declines a Turn whose MCP server reports a tool name outside its grant rule.
      if (!GRANTABLE_TOOL_NAME.test(operation.tool)) add(id, 'manifest_invalid_derived_id', `${pointer}/tool`, `${operation.tool} is not a tool name the daemon can grant`);
      else claim('tool', `${pluginToolsetId(id, operation.toolset)}\0${operation.tool}`, { pluginId: id, pointer: `${pointer}/tool` }, undefined);
      if (operation.effect === 'write') {
        const action = pluginActionId(id, operation.id);
        if (action.length > 128) add(id, 'manifest_invalid_derived_id', pointer, `${action} is longer than 128 characters`);
        else claim('action', action, { pluginId: id, pointer }, undefined);
      }
    });
    (manifest.skills ?? []).forEach((skill, index) => {
      const pointer = pointerOf('skills', index);
      if (skipped.has(pointer)) return;
      const skillId = pluginSkillId(id, skill.id);
      if (!SkillIdSchema.safeParse(skillId).success) {
        add(id, 'manifest_invalid_derived_id', pointer, `${skillId} is not a valid Skill ID`);
        return;
      }
      claim('skill', skillId, { pluginId: id, pointer }, policy.reservedHostSkillIds);
      skillCount += 1;
      if (skillCount > CONFIGURED_SKILLS_MAX_ITEMS) {
        add(id, 'skill_registry_capacity_exceeded', pointer, `the Host can hold at most ${CONFIGURED_SKILLS_MAX_ITEMS} Skills`);
      }
    });
    (manifest.reports ?? []).forEach((report, index) => {
      const pointer = pointerOf('reports', index);
      if (!skipped.has(pointer)) claim('report', pluginReportKind(id, report.kind), { pluginId: id, pointer }, policy.reservedReportKinds);
    });
    (manifest.routines ?? []).forEach((routine, index) => {
      const pointer = pointerOf('routines', index);
      if (skipped.has(pointer)) return;
      const merged = routineSkillIds(manifest, routine);
      if (merged.length > 0 && !RequiredSkillsSchema.safeParse(merged).success) {
        add(id, 'skill_registry_capacity_exceeded', `${pointer}/requiredSkills`, `a routine can require at most 16 Skills; with the plugin's defaults it needs ${merged.length}`);
      }
    });
    const approved = input.approvalGrant?.pluginId === id ? new Set(input.approvalGrant.approvedSlotIds) : undefined;
    (manifest.ui?.slots ?? []).forEach((slot, index) => {
      const pointer = pointerOf('ui', 'slots', index);
      if (skipped.has(pointer) || (approved !== undefined && !approved.has(slot.id))) return;
      const trigger = slotTrigger(manifest, slot);
      if (trigger === undefined) return;
      const key = triggerKey(slot, trigger);
      slotClaims.set(key, [...(slotClaims.get(key) ?? []), { pluginId: id, pointer, priority: input.priority }]);
    });
  }
  // The highest priority wins a trigger; two bindings at that priority conflict, and both are named.
  const winners = new Map<string, Claim>();
  for (const [key, list] of slotClaims) {
    const top = Math.max(...list.map(item => item.priority));
    const [first, ...rest] = list.filter(item => item.priority === top);
    for (const other of rest) {
      add(other.pluginId, 'manifest_cross_plugin_conflict', other.pointer, `opens on the same trigger as ${first!.pluginId} at ${first!.pointer}, with the same priority`);
    }
    winners.set(key, first!);
  }
  if (failures.length === 0) return winners;
  return fail('invalid', failures[0], sinks.get(failures[0]!)!.list());
}

function slotTrigger(manifest: ByokPluginManifest, slot: PluginSlotBinding): CompiledPluginSlot['trigger'] {
  if (slot.mode === 'builtin') return { kind: 'mime', mime: slot.whenArtifactMime };
  if (slot.mode === 'a2ui' && slot.whenOperation !== undefined) {
    const operation = operationIndex(manifest).get(slot.whenOperation)!.operation;
    return { kind: 'operation', toolsetId: pluginToolsetId(manifest.id, operation.toolset), tool: operation.tool };
  }
  return undefined;
}

// --- Stage 5: grants ---------------------------------------------------------

function stageFive(plan: Plan): Failure | undefined {
  const { manifest, input, skipped } = plan;
  const grant = input.approvalGrant;
  if (grant === undefined || grant.pluginId !== manifest.id) {
    return fail('needs_approval', manifest.id, [{ code: 'manifest_approval_required', pointer: '', detail: 'no one has approved this plugin yet' }]);
  }
  const sink = new PluginIssueSink();
  if (grant.authorPublicKeyFingerprint !== manifest.author?.publicKeyFingerprint) {
    sink.add('manifest_reapproval_required', '/author', 'the author key differs from the approved one');
  }
  if (grant.approvedCapabilityDigest !== plan.capabilityDigest) {
    sink.add('manifest_reapproval_required', '', 'the plugin asks for different access than was approved');
  }
  const hosts = new Set(grant.approvedNetworkHosts);
  (manifest.toolsets ?? []).forEach((toolset, index) => {
    const pointer = pointerOf('toolsets', index);
    if (skipped.has(pointer)) return;
    const secrets = new Set(Object.hasOwn(grant.approvedSecretRefsByToolset, toolset.id) ? grant.approvedSecretRefsByToolset[toolset.id] : []);
    if (toolset.transport === 'http') {
      if (!hosts.has(new URL(toolset.url).hostname)) sink.add('manifest_reapproval_required', `${pointer}/url`, 'this address was not approved');
      if (toolset.auth.secretKey !== undefined && !secrets.has(toolset.auth.secretKey)) {
        sink.add('manifest_reapproval_required', `${pointer}/auth/secretKey`, 'this secret was not approved for the toolset');
      }
      return;
    }
    (toolset.permissions?.network?.hosts ?? []).forEach((host, position) => {
      if (!hosts.has(host)) sink.add('manifest_reapproval_required', `${pointer}/permissions/network/hosts/${position}`, 'this host was not approved');
    });
    (toolset.credentials ?? []).forEach((credential, position) => {
      if (!secrets.has(credential.secret)) sink.add('manifest_reapproval_required', `${pointer}/credentials/${position}/secret`, 'this secret was not approved for the toolset');
    });
    for (const area of ['pluginData', 'taskWorkspace'] as const) {
      const asked = toolset.permissions?.filesystem?.[area] ?? 'none';
      if (FILESYSTEM_ORDER[asked] > FILESYSTEM_ORDER[grant.approvedFilesystem[area]]) {
        sink.add('manifest_reapproval_required', `${pointer}/permissions/filesystem/${area}`, `${asked} access was not approved`);
      }
    }
  });
  return sink.empty ? undefined : fail('needs_reapproval', manifest.id, sink.list());
}

// --- Output ------------------------------------------------------------------

function emit(plans: readonly Plan[], policy: HostPluginPolicy, winners: SlotWinners): CompiledPluginProfile {
  const previewOperations: Operation[] = [];
  const snapshotSources: SnapshotSource[] = [];
  const mcpToolRules: HostMcpToolRule[] = [];
  const readOperations: HostReadOperationDeclaration[] = [];
  const reportDeclarations: HostReportDeclaration[] = [];
  const confirmableActions: HostConfirmableActionDeclaration[] = [];
  const connectedToolsets: CompiledUserPluginToolset[] = [];
  const writeBindings: CompiledPluginWriteBinding[] = [];
  const daemonSkills: Record<string, SkillSource> = {};
  const routines: CompiledPluginRoutine[] = [];
  const activeUiSlots: CompiledPluginSlot[] = [];
  const plugins: CompiledPluginSummary[] = [];

  for (const plan of plans) {
    const { manifest, snapshot, skipped, input } = plan;
    const grant = input.approvalGrant!;
    const id = manifest.id;
    const snapshotDir = path.join(policy.snapshotStoreRoot, snapshot.contentDigest);
    plugins.push(Object.freeze({
      pluginId: id, version: manifest.version, trustDomain: snapshot.trustDomain,
      contentDigest: snapshot.contentDigest, capabilityDigest: plan.capabilityDigest, priority: input.priority,
    }));
    const operations = manifest.operations ?? [];
    const liveOperations = operations.filter((_, index) => !skipped.has(pointerOf('operations', index)));
    const connections = new Map<string, string>();

    (manifest.toolsets ?? []).forEach((toolset, index) => {
      if (skipped.has(pointerOf('toolsets', index))) return;
      const toolsetId = pluginToolsetId(id, toolset.id);
      const connectionId = connectionIdOf(policy, manifest, snapshot.contentDigest, toolset, grant);
      connections.set(toolset.id, connectionId);
      const tools: CompiledPluginTool[] = liveOperations.filter(operation => operation.toolset === toolset.id).map(operation => Object.freeze({
        operationId: operation.id, tool: operation.tool, description: operation.description, inputSchema: operation.inputSchema,
        effect: operation.effect, reviewKey: pluginOperationReviewKey(snapshot, operation),
        ...(operation.effect === 'read' && operation.requests !== undefined ? { requests: operation.requests } : {}),
      }));
      connectedToolsets.push(Object.freeze({
        connectionId, toolsetId, serverName: toolsetId, pluginId: id, localToolsetId: toolset.id,
        contentDigest: snapshot.contentDigest, attachment: 'selectable' as const,
        bots: Object.freeze(Object.hasOwn(grant.approvedBotsByToolset, toolset.id) ? [...grant.approvedBotsByToolset[toolset.id]!] : []),
        tools: Object.freeze(tools),
        launchSpec: Object.freeze(toolset.transport === 'stdio'
          ? {
              transport: 'stdio' as const, runtime: toolset.runtime, immutableSnapshotId: snapshot.contentDigest,
              entryRelativePath: toolset.entry.slice(2), sandboxPermissions: toolset.permissions ?? {},
              credentialBindings: toolset.credentials ?? [],
            }
          : { transport: 'http' as const, url: toolset.url, auth: toolset.auth }),
      }));
    });

    const toolsets = new Map((manifest.toolsets ?? []).map(toolset => [toolset.id, toolset]));
    for (const operation of liveOperations) {
      const toolset = toolsets.get(operation.toolset)!;
      const server = pluginToolsetId(id, operation.toolset);
      const location = toolset.transport === 'stdio' || loopbackUrl(toolset.url) ? 'device' : 'service';
      const custody = needsSecret(toolset) ? (policy.hostKind === 'personal-desktop' ? 'device' : 'host') : 'none';
      previewOperations.push(readOperation({
        extensionId: id, id: operation.id, location, protocol: 'mcp', custody, effect: operation.effect,
        needs: toolset.transport === 'stdio' ? ['runtime'] as const : [] as const,
        recovery: operation.effect === 'read' ? 'retry' : operation.confirmable.recovery,
      }));
      if (operation.effect === 'read') {
        const reviewed = plan.reviewed.has(operation.id);
        mcpToolRules.push(Object.freeze(reviewed
          ? { server, tool: operation.tool, access: 'read' as const }
          : { server, tool: operation.tool, access: 'write' as const, decision: 'ask' as const }));
        if (reviewed) {
          readOperations.push(Object.freeze({
            extensionId: id, operationId: operation.id, server, tool: operation.tool, effect: 'read' as const,
            ...(operation.label === undefined ? {} : { label: operation.label }),
            ...(operation.scopeSummary === undefined ? {} : { scopeSummary: operation.scopeSummary }),
          }));
          if (operation.snapshotSource === true && snapshot.trustDomain === 'official-index'
            && policy.reviewedSnapshotBindings.has(pluginOperationReviewKey(snapshot, operation))) {
            snapshotSources.push(Object.freeze({ toolsetId: server, server, tool: operation.tool }));
          }
        }
        continue;
      }
      const { confirmable } = operation;
      const action = pluginActionId(id, operation.id);
      mcpToolRules.push(Object.freeze({ server, tool: operation.tool, access: confirmable.risk === 'high' ? 'high-risk' as const : 'write' as const, decision: 'ask' as const }));
      confirmableActions.push(Object.freeze({
        extensionId: id, id: operation.id, action, title: confirmable.title, risk: confirmable.risk,
        effect: 'write' as const, recovery: confirmable.recovery,
      }));
      const readback = confirmable.readbackOperationId === undefined ? undefined : operations.find(item => item.id === confirmable.readbackOperationId)!;
      writeBindings.push(Object.freeze({
        action, pluginId: id, connectionId: connections.get(operation.toolset)!, toolsetId: server, tool: operation.tool,
        recovery: confirmable.recovery,
        ...(confirmable.idempotencyKeyField === undefined ? {} : { idempotencyKeyField: confirmable.idempotencyKeyField }),
        ...(readback === undefined ? {} : { readback: Object.freeze({ operationId: readback.id, tool: readback.tool }) }),
      }));
    }

    (manifest.skills ?? []).forEach((skill, index) => {
      if (skipped.has(pointerOf('skills', index))) return;
      daemonSkills[pluginSkillId(id, skill.id)] = Object.freeze({ path: path.join(snapshotDir, ...skill.path.slice(2).split('/')) });
    });
    (manifest.reports ?? []).forEach((report, index) => {
      if (skipped.has(pointerOf('reports', index))) return;
      reportDeclarations.push(Object.freeze({
        extensionId: id, kind: pluginReportKind(id, report.kind), catalogId: report.catalogId, component: report.component,
        ...(report.label === undefined ? {} : { label: report.label }),
      }));
    });
    const enabled = new Set(grant.enabledRoutineIds);
    (manifest.routines ?? []).forEach((routine, index) => {
      if (skipped.has(pointerOf('routines', index)) || !enabled.has(routine.id)) return;
      const required = routineSkillIds(manifest, routine);
      routines.push(Object.freeze({
        routineId: pluginRoutineId(id, routine.id), pluginId: id, title: routine.title, schedule: routine.schedule,
        prompt: routine.prompt, ...(required.length === 0 ? {} : { requiredSkills: Object.freeze(required) }),
      }));
    });
    const approvedSlots = new Set(grant.approvedSlotIds);
    (manifest.ui?.slots ?? []).forEach((slot, index) => {
      const pointer = pointerOf('ui', 'slots', index);
      if (skipped.has(pointer) || !approvedSlots.has(slot.id)) return;
      const trigger = slotTrigger(manifest, slot);
      const winner = trigger === undefined ? undefined : winners.get(triggerKey(slot, trigger));
      if (winner !== undefined && (winner.pluginId !== id || winner.pointer !== pointer)) return;
      activeUiSlots.push(Object.freeze({
        slotBindingId: pluginSlotBindingId(id, slot.id), pluginId: id, priority: input.priority, binding: slot,
        ...(trigger === undefined ? {} : { trigger: Object.freeze(trigger) }),
      }));
    });
  }

  const hostDeclarations = Object.freeze({
    snapshotSources: Object.freeze(snapshotSources),
    mcpToolRules: Object.freeze(mcpToolRules),
    readOperations: Object.freeze(readOperations),
    reportDeclarations: Object.freeze(reportDeclarations),
    confirmableActions: Object.freeze(confirmableActions),
  });
  validateHostCompositionExtensions(hostDeclarations);
  return Object.freeze({
    plugins: Object.freeze(plugins),
    snapshots: Object.freeze(plans.map(plan => plan.snapshot)),
    snapshotStoreRoot: policy.snapshotStoreRoot,
    previewOperations: Object.freeze(previewOperations),
    hostDeclarations,
    connectedToolsets: Object.freeze(connectedToolsets),
    writeBindings: Object.freeze(writeBindings),
    daemonSkills: Object.freeze(daemonSkills),
    routines: Object.freeze(routines),
    activeUiSlots: Object.freeze(activeUiSlots),
    degradedNotices: Object.freeze(plans.flatMap(plan => plan.notices.map(notice => Object.freeze(notice)))),
  });
}

function checkPolicy(policy: HostPluginPolicy): void {
  if (policy.availableCapabilities.has('genUi') && policy.genUi === undefined) {
    throw new TypeError('HostPluginPolicy.genUi is required when genUi is an available capability');
  }
  if (!path.isAbsolute(policy.snapshotStoreRoot)) throw new TypeError('HostPluginPolicy.snapshotStoreRoot must be absolute');
}

/** One plugin after Stages 1–4: its parsed manifest, the bytes behind it and what the Host leaves out. */
export interface CheckedPluginBundle {
  readonly snapshot: PluginBundleSnapshot;
  readonly manifest: Readonly<ByokPluginManifest>;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly capabilityDigest: string;
  /** JSON Pointers of contributions this Host leaves out. */
  readonly skipped: ReadonlySet<string>;
  readonly notices: readonly PluginDegradedNotice[];
}

/** Stages 1–4 over every bundle, in order; the first stage that finds a problem decides the result. */
function checkStages(bundles: readonly PluginBundleInput[], policy: HostPluginPolicy): { readonly plans: readonly Plan[]; readonly winners: SlotWinners } | Failure {
  checkPolicy(policy);
  const plans: Plan[] = [];
  for (const bundle of bundles) {
    const plan = stageOne(bundle);
    if ('ok' in plan) return plan;
    plans.push(plan);
  }
  for (const plan of plans) {
    const failure = stageTwo(plan, policy);
    if (failure !== undefined) return failure;
  }
  for (const plan of plans) {
    const failure = stageThree(plan, policy);
    if (failure !== undefined) return failure;
  }
  const winners = stageFour(plans, policy);
  if ('ok' in winners) return winners;
  return { plans, winners };
}

/**
 * Stages 1–4 of {@link compilePluginProfile} for one plugin on its own, without its approval: a session preview
 * (`compileSessionPreview`) checks a draft exactly as the loader would, and never reads a persistent grant.
 */
export function checkPluginBundle(bundle: PluginBundleInput, policy: HostPluginPolicy): CheckedPluginBundle | Failure {
  const checked = checkStages([{ snapshot: bundle.snapshot, priority: bundle.priority }], policy);
  if ('ok' in checked) return checked;
  const [plan] = checked.plans;
  if (plan === undefined) throw new Error('Stages 1–4 lost the plugin');
  return plan;
}

/**
 * Compile a Profile's plugins, in priority order, into Host declarations,
 * connected toolsets, daemon Skills, routines and slot bindings. Pure: no
 * file, network or secret is touched, and nothing is registered or started.
 *
 * Stages run in order over every plugin, and the first stage that finds a
 * problem decides the result:
 * 1. snapshot integrity and the manifest (`invalid`);
 * 2. trust domain (`invalid`), engines (`incompatible`), Phase gate, hard and
 *    implied dependencies and runtime proof (`blocked`); a missing optional
 *    capability leaves out what needs it and is reported in `degradedNotices`;
 * 3. snapshot content: tool fixtures against each `inputSchema`, A2UI surfaces
 *    and leaf props through the Host's GenUI checks, and each Skill's files
 *    and `SKILL.md` frontmatter (`invalid`);
 * 4. derived keys, Host reserved names, Skill quota, slot triggers (`invalid`);
 * 5. the person's approval (`needs_approval`, `needs_reapproval`).
 *
 * `validateHostCompositionExtensions` then runs on the declarations as a final
 * assertion; it throws only if this compiler has a bug.
 */
export function compilePluginProfile(bundles: readonly PluginBundleInput[], policy: HostPluginPolicy): CompilePluginProfileResult {
  const checked = checkStages(bundles, policy);
  if ('ok' in checked) return checked;
  for (const plan of checked.plans) {
    const failure = stageFive(plan);
    if (failure !== undefined) return failure;
  }
  const profile = emit(checked.plans, policy, checked.winners);
  return { ok: true, status: profile.degradedNotices.length === 0 ? 'ready' : 'degraded', profile };
}
