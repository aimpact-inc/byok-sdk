import { createHash } from 'node:crypto';
import type { BotRoutine, RoutineSummary } from '@byok-sdk/bot-collaboration';
import { stateOf } from '@byok-sdk/bot-collaboration';
import { turnForIntent } from '@byok-sdk/bot-collaboration/host-kit';
import type {
  HostConfirmableActionDeclaration,
  HostMcpToolCallContext,
  HostReadOperationDeclaration,
} from '@byok-sdk/device';
import type {
  HostMcpToolRule,
  HostReservedToolsetServerConfig,
  McpToolsetConfig,
  ToolAuthorizationVerdict,
} from '@byok-sdk/runtime';
import {
  type HostEvidence,
  type Operation,
  type OperationInspection,
  type OperationSource,
  inspectOperation,
  logicalId,
} from '@byok-sdk/host';
import { type LedgerState, occurrenceOfIntentKey } from '@byok-sdk/host';
import { hash } from '@byok-sdk/kernel';
import { canonical } from '@byok-sdk/kernel';
import { BridgeError } from '../../bridge/protocol.ts';
import type { ProductToolsetPolicy } from '../permissions/product-toolsets.ts';
import { productToolRules, toolKey, type ToolDecision, type ToolDecisionStore } from '../permissions/tool-rules.ts';
import type { ProductReservedToolsetSpec } from '../permissions/types.ts';
import { HostStore, RoutineGrantRevisionConflictError, StoreConflictError } from '../store/store.ts';
import type { RoutineGrantRecord } from '../store/types.ts';
import { PAGE_TOOLSET_ID } from '../pages/protocol.ts';
import { WIDGET_TOOLSET_ID } from '../widgets/protocol.ts';
import type {
  ExtensionAuthDenialCode,
  ExtensionDryRunParams,
  ExtensionDryRunResult,
  ReadOperationRuntimeEvidence,
  RoutineDryRunParams,
  RoutineDryRunResult,
  RoutineGrantDenialCode,
  RoutineGrantResolver,
  RoutineGrantStatus,
  RoutineGrantsParams,
  RoutineGrantView,
  SetRoutineGrantParams,
} from './types.ts';

/** Host-internal conversation surface servers that do not access external data or connectors. */
const INTERNAL_ROUTINE_SURFACE_SERVERS = new Set<string>([WIDGET_TOOLSET_ID, PAGE_TOOLSET_ID]);

const GRANT_STATUSES = new Set<RoutineGrantStatus>(['granted', 'revoked']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, label: string, method: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BridgeError('invalid_params', `${method} requires non-empty ${label}`);
  }
  return value;
}

function requireLogicalId(value: unknown, label: string, method: string): string {
  if (!logicalId(value)) {
    throw new BridgeError('invalid_params', `${method} requires valid logical ${label}`);
  }
  return value;
}

function requireInteger(value: unknown, min: number, label: string, method: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw new BridgeError('invalid_params', `${method} requires integer ${label} >= ${min}`);
  }
  return value;
}

function checkAllowedKeys(value: Record<string, unknown>, allowed: readonly string[], method: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new BridgeError('invalid_params', `${method} received unknown field ${JSON.stringify(key)}`);
    }
  }
}

export function extensionDryRunParams(raw: unknown): ExtensionDryRunParams {
  if (!isPlainRecord(raw)) throw new BridgeError('invalid_params', 'extension.dryRun requires an object');
  checkAllowedKeys(raw, ['extensionId', 'operationId', 'botId', 'routineId'], 'extension.dryRun');
  const extensionId = requireLogicalId(raw.extensionId, 'extensionId', 'extension.dryRun');
  const operationId = requireLogicalId(raw.operationId, 'operationId', 'extension.dryRun');
  const botId = raw.botId === undefined ? undefined : requireNonEmptyString(raw.botId, 'botId', 'extension.dryRun');
  const routineId = raw.routineId === undefined ? undefined : requireNonEmptyString(raw.routineId, 'routineId', 'extension.dryRun');
  if (routineId !== undefined && botId === undefined) {
    throw new BridgeError('invalid_params', 'extension.dryRun requires botId when routineId is provided');
  }
  return {
    extensionId,
    operationId,
    ...(botId === undefined ? {} : { botId }),
    ...(routineId === undefined ? {} : { routineId }),
  };
}

export function routineDryRunParams(raw: unknown): RoutineDryRunParams {
  if (!isPlainRecord(raw)) throw new BridgeError('invalid_params', 'routine.dryRun requires an object');
  checkAllowedKeys(raw, ['botId', 'routineId', 'extensionId', 'operationId'], 'routine.dryRun');
  return {
    botId: requireNonEmptyString(raw.botId, 'botId', 'routine.dryRun'),
    routineId: requireNonEmptyString(raw.routineId, 'routineId', 'routine.dryRun'),
    extensionId: requireLogicalId(raw.extensionId, 'extensionId', 'routine.dryRun'),
    operationId: requireLogicalId(raw.operationId, 'operationId', 'routine.dryRun'),
  };
}

export function routineGrantsParams(raw: unknown): RoutineGrantsParams {
  if (!isPlainRecord(raw)) throw new BridgeError('invalid_params', 'routine.grants requires an object');
  checkAllowedKeys(raw, ['botId', 'routineId'], 'routine.grants');
  const botId = requireNonEmptyString(raw.botId, 'botId', 'routine.grants');
  const routineId = raw.routineId === undefined ? undefined : requireNonEmptyString(raw.routineId, 'routineId', 'routine.grants');
  return { botId, ...(routineId === undefined ? {} : { routineId }) };
}

export function setRoutineGrantParams(raw: unknown): SetRoutineGrantParams {
  if (!isPlainRecord(raw)) throw new BridgeError('invalid_params', 'routine.setGrant requires an object');
  checkAllowedKeys(
    raw,
    ['botId', 'routineId', 'extensionId', 'operationId', 'status', 'expectedDefinitionVersion', 'expectedBindingDigest', 'expectedGrantRevision'],
    'routine.setGrant',
  );
  const botId = requireNonEmptyString(raw.botId, 'botId', 'routine.setGrant');
  const routineId = requireNonEmptyString(raw.routineId, 'routineId', 'routine.setGrant');
  const extensionId = requireLogicalId(raw.extensionId, 'extensionId', 'routine.setGrant');
  const operationId = requireLogicalId(raw.operationId, 'operationId', 'routine.setGrant');
  const status = raw.status;
  if (typeof status !== 'string' || !GRANT_STATUSES.has(status as RoutineGrantStatus)) {
    throw new BridgeError('invalid_params', 'routine.setGrant requires status: granted | revoked');
  }
  const expectedDefinitionVersion = requireInteger(raw.expectedDefinitionVersion, 1, 'expectedDefinitionVersion', 'routine.setGrant');
  const expectedBindingDigest = requireNonEmptyString(raw.expectedBindingDigest, 'expectedBindingDigest', 'routine.setGrant');
  const expectedGrantRevision = requireInteger(raw.expectedGrantRevision, 0, 'expectedGrantRevision', 'routine.setGrant');
  return {
    botId,
    routineId,
    extensionId,
    operationId,
    status: status as RoutineGrantStatus,
    expectedDefinitionVersion,
    expectedBindingDigest,
    expectedGrantRevision,
  };
}

function sha256Canonical(value: unknown): string {
  return `sha256:${createHash('sha256').update(canonical(value as never)).digest('hex')}`;
}

type ToolsetServerEntry = McpToolsetConfig['mcpServers'][string] | HostReservedToolsetServerConfig;

function sanitizeServerConfigFingerprint(config: ToolsetServerEntry | undefined): unknown {
  if (config === undefined) return { kind: 'missing' };
  if ('connectionId' in config) {
    return { kind: 'connection', connectionId: config.connectionId };
  }
  if ('url' in config) {
    return {
      kind: 'http',
      url: config.url,
      headersDigest: config.headers === undefined ? null : sha256Canonical(config.headers),
      approveTools: [...(config.approveTools ?? [])].sort(),
    };
  }
  return {
    kind: 'stdio',
    command: config.command,
    args: [...(config.args ?? [])],
    envDigest: config.env === undefined ? null : sha256Canonical(config.env),
    approveTools: [...(config.approveTools ?? [])].sort(),
  };
}

function defaultScopeSummary(op: { readonly extensionId: string; readonly operationId: string; readonly server: string; readonly tool: string; readonly scopeSummary?: string; readonly label?: string }): string {
  if (op.scopeSummary !== undefined && op.scopeSummary.length > 0) return op.scopeSummary;
  if (op.label !== undefined && op.label.length > 0) return `${op.label} (${op.server}/${op.tool})`;
  return `${op.extensionId}/${op.operationId} (${op.server}/${op.tool})`;
}

function validateRuntimeEvidence(raw: unknown): { ok: true; value: ReadOperationRuntimeEvidence | undefined } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!isPlainRecord(raw) || typeof raw.available !== 'boolean') {
    return { ok: false, reason: 'Runtime operation evidence must be an object with boolean available' };
  }
  for (const key of ['accountId', 'source', 'target', 'queryBounds', 'toolVersion', 'scopeSummary', 'reason'] as const) {
    const val = raw[key];
    if (val !== undefined && typeof val !== 'string') {
      return { ok: false, reason: `Runtime operation evidence field ${key} must be a string` };
    }
  }
  if (raw.resolver !== undefined && raw.resolver !== 'owner' && raw.resolver !== 'operator') {
    return { ok: false, reason: 'Runtime operation evidence resolver must be owner or operator' };
  }
  return { ok: true, value: raw as unknown as ReadOperationRuntimeEvidence };
}

function effectiveRoutineVersion(routine: Pick<BotRoutine, 'current' | 'pending'>): number {
  return routine.pending ?? routine.current;
}

type CatalogEntry =
  | {
    readonly effect: 'read';
    readonly extensionId: string;
    readonly operationId: string;
    readonly server: string;
    readonly tool: string;
    readonly label?: string;
    readonly scopeSummary?: string;
    readonly productSpec?: ProductReservedToolsetSpec;
  }
  | {
    readonly effect: 'write';
    readonly extensionId: string;
    readonly operationId: string;
    readonly action: string;
    readonly title: string;
    readonly recovery: 'confirm' | 'read-back';
  };

export interface RoutineAuthorizationDeps {
  readonly store: HostStore;
  readonly productToolsetSpecs: readonly ProductReservedToolsetSpec[];
  readonly productToolsets: Pick<ProductToolsetPolicy, 'configs' | 'rows' | 'mcpToolRules' | 'requiredIds'>;
  readonly toolDecisions: ToolDecisionStore;
  readonly extraMcpToolRules?: readonly HostMcpToolRule[];
  readonly readOperations?: readonly HostReadOperationDeclaration[];
  readonly confirmableActions?: readonly HostConfirmableActionDeclaration[];
  readonly userToolsets?: () => Readonly<Record<string, McpToolsetConfig>>;
  readonly isConnectionAvailable?: (toolsetId: string, serverName: string, connectionId: string) => boolean;
  readonly resolveReadOperationEvidence?: (op: HostReadOperationDeclaration) => ReadOperationRuntimeEvidence | undefined;
  readonly routines: (botId: string) => readonly RoutineSummary[];
  readonly ledgerSnapshot: () => LedgerState;
}

interface ResolvedReadState {
  readonly ok: true;
  readonly source: OperationSource;
  readonly toolsetId: string | undefined;
  readonly attached: boolean;
  readonly available: boolean;
  readonly bindingDigest: string;
  readonly scopeSummary: string;
  readonly globalDecision: ToolDecision;
  readonly globalAccess: 'read' | 'write' | 'high-risk';
  readonly unavailabilityReason?: string;
  readonly unavailabilityResolver?: RoutineGrantResolver;
}

interface MissingEvidenceState {
  readonly ok: false;
  readonly reason: string;
}

export type RoutineTurnIdentity =
  | { readonly kind: 'non_routine' }
  | { readonly kind: 'routine_invalid'; readonly reason: string }
  | {
    readonly kind: 'routine';
    readonly botId: string;
    readonly routineId: string;
    readonly occurrenceDefinitionVersion: number;
    readonly currentDefinitionVersion: number;
    readonly routineLifecycle: 'active' | 'paused' | 'completed';
  };

/**
 * Identifies whether an active task belongs to a K8 routine Turn strictly via `Turn.source === 'routine'`
 * plus K4 `occurrence.{routineId, definitionVersion}` — NEVER by `threadId` alone, so owner manual messages
 * posted inside a routine thread (`Turn.source === 'user'`) stay unaffected.
 */
export function resolveRoutineTurnIdentity(
  ledger: LedgerState,
  taskId: string,
  agentRef: { readonly agentId: string; readonly profileRevision: string },
): RoutineTurnIdentity {
  const intent = Object.values(ledger.intents).find(row => row.taskId === taskId);
  if (!intent || intent.conclusion !== undefined || intent.cancelReason !== undefined) {
    return { kind: 'routine_invalid', reason: 'Active intent evidence is missing for this task' };
  }
  if (canonical(intent.execution.payload.agentRef) !== canonical(agentRef)) {
    return { kind: 'routine_invalid', reason: 'Task agentRef does not match the active K8 intent' };
  }
  const state = stateOf(ledger.application);
  const turn = turnForIntent(state.turns, intent.key);
  if (!turn) {
    const dreamOccurrence = occurrenceOfIntentKey(intent.key);
    if (dreamOccurrence !== undefined && state.dreams?.open && Object.hasOwn(state.dreams.open, dreamOccurrence)) {
      return { kind: 'non_routine' };
    }
    if (state.hostIntents && Object.hasOwn(state.hostIntents, intent.key)) {
      return { kind: 'non_routine' };
    }
    return { kind: 'routine_invalid', reason: 'Active Turn evidence is missing for this task' };
  }
  if (turn.conclusion !== undefined) {
    return { kind: 'routine_invalid', reason: 'Active Turn evidence is missing for this task' };
  }
  if (turn.source !== 'routine') {
    return { kind: 'non_routine' };
  }
  const occurrenceKey = occurrenceOfIntentKey(turn.id);
  if (occurrenceKey === undefined) {
    return { kind: 'routine_invalid', reason: `Routine Turn ${turn.id} has no K4 occurrence key` };
  }
  const occurrence = ledger.occurrences[occurrenceKey];
  if (!occurrence || typeof occurrence.routineId !== 'string' || occurrence.routineId.length === 0
    || !Number.isInteger(occurrence.definitionVersion) || occurrence.definitionVersion < 1) {
    return { kind: 'routine_invalid', reason: `Routine Turn ${turn.id} has no K4 occurrence binding` };
  }
  const routine = ledger.routines[hash(occurrence.routineId)];
  if (!routine) {
    return { kind: 'routine_invalid', reason: `Routine ${occurrence.routineId} does not exist in K4 ledger` };
  }
  const input = routine.definition.hostOccurrence?.type === 'bot-routine'
    ? (routine.definition.hostOccurrence.input as { owner?: unknown } | undefined)
    : undefined;
  if (input?.owner !== turn.botId) {
    return { kind: 'routine_invalid', reason: `Routine ${occurrence.routineId} does not belong to Bot ${turn.botId}` };
  }
  const currentDefinitionVersion = routine.pending?.version ?? routine.definition.version;
  return {
    kind: 'routine',
    botId: turn.botId,
    routineId: occurrence.routineId,
    occurrenceDefinitionVersion: occurrence.definitionVersion,
    currentDefinitionVersion,
    routineLifecycle: routine.lifecycle,
  };
}

function unknownOperationInspection(extensionId: string, operationId: string): OperationInspection {
  const operation: Operation = {
    extensionId,
    id: operationId,
    location: 'device',
    protocol: 'mcp',
    custody: 'none',
    effect: 'read',
    needs: ['runtime'],
    recovery: 'retry',
  };
  const host: HostEvidence = {
    extensionId,
    id: operationId,
    location: 'device',
    protocol: 'internal',
    custody: 'none',
    effect: 'read',
    source: 'product',
    available: false,
    enabled: false,
    environment: [],
    grants: { person: false, bot: false, routine: false },
  };
  return inspectOperation(operation, host);
}

/**
 * Single source of truth for desktop per-routine read grants, `extension.dryRun`, `routine.dryRun`,
 * `routine.grants`, `routine.setGrant`, and live per-call MCP authorization on routine Turns.
 */
export class RoutineAuthorizationService {
  readonly #deps: RoutineAuthorizationDeps;
  readonly #byKey = new Map<string, CatalogEntry>();
  readonly #readByTool = new Map<string, Extract<CatalogEntry, { effect: 'read' }>>();

  constructor(deps: RoutineAuthorizationDeps) {
    this.#deps = deps;
    const productByServer = new Map<string, ProductReservedToolsetSpec>();
    for (const spec of deps.productToolsetSpecs) {
      for (const server of Object.keys(spec.config.mcpServers)) {
        productByServer.set(server, spec);
      }
    }
    const explicitToolKeys = new Set<string>();
    for (const op of deps.readOperations ?? []) {
      const entry: Extract<CatalogEntry, { effect: 'read' }> = {
        effect: 'read',
        extensionId: op.extensionId,
        operationId: op.operationId,
        server: op.server,
        tool: op.tool,
        ...(op.label === undefined ? {} : { label: op.label }),
        ...(op.scopeSummary === undefined ? {} : { scopeSummary: op.scopeSummary }),
        ...(productByServer.has(op.server) ? { productSpec: productByServer.get(op.server)! } : {}),
      };
      this.#byKey.set(`${op.extensionId}/${op.operationId}`, entry);
      const tKey = toolKey(op.server, op.tool);
      explicitToolKeys.add(tKey);
      this.#readByTool.set(tKey, entry);
    }
    // #3214 §1.1: unlisted ProductReservedToolsetSpec approveTools map deterministically to { extensionId: spec.id, operationId: tool }.
    for (const spec of deps.productToolsetSpecs) {
      if (!logicalId(spec.id)) continue;
      for (const [server, serverConfig] of Object.entries(spec.config.mcpServers)) {
        for (const tool of serverConfig.approveTools ?? []) {
          if (!logicalId(tool)) continue;
          const tKey = toolKey(server, tool);
          if (explicitToolKeys.has(tKey)) continue;
          const opKey = `${spec.id}/${tool}`;
          if (this.#byKey.has(opKey)) continue;
          const entry: Extract<CatalogEntry, { effect: 'read' }> = {
            effect: 'read',
            extensionId: spec.id,
            operationId: tool,
            server,
            tool,
            label: spec.label,
            ...(spec.description === undefined ? {} : { scopeSummary: spec.description }),
            productSpec: spec,
          };
          this.#byKey.set(opKey, entry);
          this.#readByTool.set(tKey, entry);
        }
      }
    }
    for (const action of deps.confirmableActions ?? []) {
      const opKey = `${action.extensionId}/${action.id}`;
      if (!this.#byKey.has(opKey)) {
        this.#byKey.set(opKey, {
          effect: 'write',
          extensionId: action.extensionId,
          operationId: action.id,
          action: action.action,
          title: action.title,
          recovery: action.recovery,
        });
      }
    }
  }

  #lookup(extensionId: string, operationId: string): CatalogEntry | undefined {
    return this.#byKey.get(`${extensionId}/${operationId}`);
  }

  #findRoutine(botId: string, routineId: string): RoutineSummary | undefined {
    return this.#deps.routines(botId).find(row => row.id === routineId);
  }

  #effectiveToolRule(server: string, tool: string): { readonly access: 'read' | 'write' | 'high-risk'; readonly decision: ToolDecision } {
    const overrides = this.#deps.toolDecisions.current();
    const productRules = productToolRules(this.#deps.productToolsets.mcpToolRules, overrides);
    const matchedProduct = productRules.find(rule => rule.server === server && rule.tool === tool);
    if (matchedProduct !== undefined) {
      return {
        access: matchedProduct.access ?? 'write',
        decision: matchedProduct.decision ?? 'ask',
      };
    }
    const extra = this.#deps.extraMcpToolRules?.find(rule => rule.server === server && rule.tool === tool);
    const override = overrides[toolKey(server, tool)];
    if (extra !== undefined) {
      return {
        access: extra.access ?? 'write',
        decision: override ?? extra.decision ?? 'ask',
      };
    }
    return {
      access: 'read',
      decision: override ?? 'ask',
    };
  }

  #resolveReadState(
    entry: Extract<CatalogEntry, { effect: 'read' }>,
    botId?: string,
  ): ResolvedReadState | MissingEvidenceState {
    const userToolsets = this.#deps.userToolsets?.() ?? {};
    let source: OperationSource = 'product';
    let toolsetId: string | undefined;
    let serverConfig: ToolsetServerEntry | undefined;
    let allBots = false;

    if (entry.productSpec !== undefined) {
      source = 'product';
      toolsetId = entry.productSpec.id;
      allBots = entry.productSpec.attachment === 'all_bots';
      serverConfig = entry.productSpec.config.mcpServers[entry.server];
    } else {
      for (const [id, config] of Object.entries(userToolsets)) {
        if (Object.hasOwn(config.mcpServers, entry.server)) {
          source = 'user';
          toolsetId = id;
          serverConfig = config.mcpServers[entry.server];
          break;
        }
      }
    }

    let evidence: ReadOperationRuntimeEvidence | undefined;
    if (this.#deps.resolveReadOperationEvidence !== undefined) {
      let raw: unknown;
      try {
        raw = this.#deps.resolveReadOperationEvidence({
          extensionId: entry.extensionId,
          operationId: entry.operationId,
          server: entry.server,
          tool: entry.tool,
          effect: 'read',
          ...(entry.label === undefined ? {} : { label: entry.label }),
          ...(entry.scopeSummary === undefined ? {} : { scopeSummary: entry.scopeSummary }),
        });
      } catch (error) {
        return {
          ok: false,
          reason: `Read operation evidence check failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      const checked = validateRuntimeEvidence(raw);
      if (!checked.ok) return checked;
      evidence = checked.value;
    }

    const scopeSummary = evidence?.scopeSummary !== undefined && evidence.scopeSummary.length > 0
      ? evidence.scopeSummary
      : defaultScopeSummary(entry);
    const serverPresent = serverConfig !== undefined;
    const connectionAvailable = serverConfig !== undefined && 'connectionId' in serverConfig && toolsetId !== undefined
      ? (this.#deps.isConnectionAvailable?.(toolsetId, entry.server, serverConfig.connectionId) ?? true)
      : true;
    const available = serverPresent && connectionAvailable && (evidence === undefined ? true : evidence.available);
    const unavailabilityReason = !serverPresent
      ? `MCP server ${entry.server} is not mounted on this Host`
      : !connectionAvailable
        ? `Connected account for ${entry.server} is disconnected or unavailable`
        : (evidence !== undefined && !evidence.available
          ? (evidence.reason ?? `Account or data source for ${entry.extensionId}/${entry.operationId} is unavailable`)
          : undefined);
    const unavailabilityResolver: RoutineGrantResolver | undefined = !serverPresent
      ? 'operator'
      : !connectionAvailable
        ? 'owner'
        : (evidence !== undefined && !evidence.available ? (evidence.resolver ?? 'owner') : undefined);

    let attached = true;
    if (botId !== undefined) {
      const bot = this.#deps.store.bots().find(row => row.id === botId && !row.archived);
      if (!bot) {
        attached = false;
      } else if (!serverPresent || toolsetId === undefined) {
        attached = false;
      } else {
        attached = allBots || (bot.toolsets?.includes(toolsetId) ?? false);
      }
    }

    const rule = this.#effectiveToolRule(entry.server, entry.tool);
    const bindingDigest = sha256Canonical({
      schema: 'routine-grant-binding.v1',
      extensionId: entry.extensionId,
      operationId: entry.operationId,
      effect: 'read',
      toolsetId: toolsetId ?? null,
      server: entry.server,
      tool: entry.tool,
      sourceKind: source,
      transport: sanitizeServerConfigFingerprint(serverConfig),
      scopeSummary,
      ...(evidence?.accountId === undefined ? {} : { accountId: evidence.accountId }),
      ...(evidence?.source === undefined ? {} : { source: evidence.source }),
      ...(evidence?.target === undefined ? {} : { target: evidence.target }),
      ...(evidence?.queryBounds === undefined ? {} : { queryBounds: evidence.queryBounds }),
      ...(evidence?.toolVersion === undefined ? {} : { toolVersion: evidence.toolVersion }),
    });

    return {
      ok: true,
      source,
      toolsetId,
      attached,
      available,
      bindingDigest,
      scopeSummary,
      globalDecision: rule.decision,
      globalAccess: rule.access,
      ...(unavailabilityReason === undefined ? {} : { unavailabilityReason }),
      ...(unavailabilityResolver === undefined ? {} : { unavailabilityResolver }),
    };
  }

  /**
   * Core unified routine authorization verdict shared by `routine.dryRun`, `extension.dryRun`,
   * `routine.grants`, and live per-call MCP re-verification. Never mutates state or invokes tools.
   */
  evaluateRoutineOperation(input: {
    readonly botId: string;
    readonly routineId: string;
    readonly extensionId: string;
    readonly operationId: string;
    readonly occurrenceDefinitionVersion?: number;
  }): RoutineDryRunResult {
    const { botId, routineId, extensionId, operationId, occurrenceDefinitionVersion } = input;
    const bot = this.#deps.store.bots().find(row => row.id === botId && !row.archived);
    const routine = bot ? this.#findRoutine(botId, routineId) : undefined;
    const storedGrant = bot ? this.#deps.store.routineGrant(botId, routineId, extensionId, operationId) : undefined;
    const grantRevision = storedGrant?.revision ?? 0;

    const entry = this.#lookup(extensionId, operationId);
    const baseRoutineVersion = routine ? effectiveRoutineVersion(routine) : 0;
    const baseLifecycle = routine?.lifecycle ?? 'completed';

    if (!bot || !routine) {
      return {
        dryRun: true,
        botId,
        routineId,
        definitionVersion: 0,
        routineLifecycle: 'completed',
        extensionId,
        operationId,
        effect: entry?.effect ?? 'read',
        available: false,
        allowed: false,
        denialCode: 'routine_not_found',
        reason: `Routine ${routineId} was not found for Bot ${botId}`,
        resolver: 'owner',
        bindingDigest: '',
        scopeSummary: '',
        grantRevision,
        grantStatus: storedGrant === undefined ? 'none' : storedGrant.status === 'revoked' ? 'revoked' : 'stale',
      };
    }

    if (entry === undefined) {
      return {
        dryRun: true,
        botId,
        routineId,
        definitionVersion: baseRoutineVersion,
        routineLifecycle: baseLifecycle,
        extensionId,
        operationId,
        effect: 'read',
        available: false,
        allowed: false,
        denialCode: 'operation_unknown',
        reason: `Operation ${extensionId}/${operationId} is not registered on this Host`,
        resolver: 'operator',
        bindingDigest: '',
        scopeSummary: '',
        grantRevision,
        grantStatus: storedGrant === undefined ? 'none' : storedGrant.status === 'revoked' ? 'revoked' : 'stale',
      };
    }

    if (entry.effect !== 'read') {
      return {
        dryRun: true,
        botId,
        routineId,
        definitionVersion: baseRoutineVersion,
        routineLifecycle: baseLifecycle,
        extensionId,
        operationId,
        effect: 'write',
        available: false,
        allowed: false,
        denialCode: 'operation_not_read_only',
        reason: `Operation ${extensionId}/${operationId} is a write action; routines may only run read operations`,
        resolver: 'owner',
        bindingDigest: '',
        scopeSummary: entry.title,
        grantRevision,
        grantStatus: storedGrant === undefined ? 'none' : storedGrant.status === 'revoked' ? 'revoked' : 'stale',
      };
    }

    const live = this.#resolveReadState(entry, botId);
    if (!live.ok) {
      return {
        dryRun: true,
        botId,
        routineId,
        definitionVersion: baseRoutineVersion,
        routineLifecycle: baseLifecycle,
        extensionId,
        operationId,
        effect: 'read',
        available: false,
        allowed: false,
        denialCode: 'evidence_missing',
        reason: live.reason,
        resolver: 'operator',
        bindingDigest: '',
        scopeSummary: defaultScopeSummary(entry),
        grantRevision,
        grantStatus: storedGrant === undefined ? 'none' : storedGrant.status === 'revoked' ? 'revoked' : 'stale',
      };
    }

    const grantStatus: RoutineDryRunResult['grantStatus'] = storedGrant === undefined
      ? 'none'
      : storedGrant.status === 'revoked'
        ? 'revoked'
        : storedGrant.definitionVersion !== baseRoutineVersion
          || (occurrenceDefinitionVersion !== undefined && storedGrant.definitionVersion !== occurrenceDefinitionVersion)
          || storedGrant.bindingDigest !== live.bindingDigest
          ? 'stale'
          : 'granted';

    const deny = (
      denialCode: RoutineGrantDenialCode,
      reason: string,
      resolver: RoutineGrantResolver,
      effect: 'read' | 'write' = 'read',
    ): RoutineDryRunResult => ({
      dryRun: true,
      botId,
      routineId,
      definitionVersion: baseRoutineVersion,
      routineLifecycle: baseLifecycle,
      extensionId,
      operationId,
      effect,
      available: live.available,
      allowed: false,
      denialCode,
      reason,
      resolver,
      bindingDigest: live.bindingDigest,
      scopeSummary: live.scopeSummary,
      grantRevision,
      grantStatus,
    });

    if (live.globalAccess !== 'read') {
      return deny('operation_not_read_only', `Tool ${entry.server}/${entry.tool} is classified as ${live.globalAccess}, not read-only`, 'owner', 'write');
    }
    if (routine.lifecycle !== 'active') {
      return deny('routine_inactive', `Routine ${routineId} is ${routine.lifecycle}`, 'owner');
    }
    if (occurrenceDefinitionVersion !== undefined && occurrenceDefinitionVersion !== baseRoutineVersion) {
      return deny('grant_version_mismatch', `Routine ${routineId} changed from version ${occurrenceDefinitionVersion} to ${baseRoutineVersion}`, 'owner');
    }
    if (!live.attached) {
      return deny('toolset_not_attached', `Bot ${botId} does not have toolset ${live.toolsetId ?? entry.server} attached`, 'owner');
    }
    if (!live.available) {
      return deny('account_unavailable', live.unavailabilityReason ?? 'Operation account or source is unavailable', live.unavailabilityResolver ?? 'owner');
    }
    if (live.globalDecision === 'deny') {
      return deny('global_policy_denied', `Global tool policy denies ${entry.server}/${entry.tool}`, 'owner');
    }
    if (live.globalDecision === 'ask') {
      return deny('global_policy_requires_ask', `Global tool policy for ${entry.server}/${entry.tool} requires approval (ask) and cannot run unattended in a routine`, 'owner');
    }
    if (storedGrant === undefined) {
      return deny('grant_missing', `Routine ${routineId} has no grant for ${extensionId}/${operationId}`, 'owner');
    }
    if (storedGrant.status === 'revoked') {
      return deny('grant_revoked', `Routine ${routineId} grant for ${extensionId}/${operationId} was revoked`, 'owner');
    }
    if (storedGrant.definitionVersion !== baseRoutineVersion) {
      return deny('grant_version_mismatch', `Grant was approved for routine version ${storedGrant.definitionVersion}, but routine is at version ${baseRoutineVersion}`, 'owner');
    }
    if (storedGrant.bindingDigest !== live.bindingDigest) {
      return deny('grant_binding_mismatch', `Grant binding changed since approval for ${extensionId}/${operationId}; review and re-grant`, 'owner');
    }

    return {
      dryRun: true,
      botId,
      routineId,
      definitionVersion: baseRoutineVersion,
      routineLifecycle: baseLifecycle,
      extensionId,
      operationId,
      effect: 'read',
      available: true,
      allowed: true,
      bindingDigest: live.bindingDigest,
      scopeSummary: live.scopeSummary,
      grantRevision,
      grantStatus: 'granted',
    };
  }

  /** Bridge `routine.dryRun` handler. Zero tool calls, zero writes, zero dispatches, zero state mutations. */
  routineDryRun(params: RoutineDryRunParams): RoutineDryRunResult {
    return this.evaluateRoutineOperation(params);
  }

  /** Bridge `extension.dryRun` handler. Shares the exact same evaluator and `inspectOperation` contract. */
  extensionDryRun(params: ExtensionDryRunParams): ExtensionDryRunResult {
    const { extensionId, operationId, botId, routineId } = params;
    const entry = this.#lookup(extensionId, operationId);
    if (entry === undefined) {
      return {
        dryRun: true,
        extensionId,
        operationId,
        effect: 'read',
        available: false,
        allowed: false,
        denialCode: 'operation_unknown',
        reason: `Operation ${extensionId}/${operationId} is not registered on this Host`,
        resolver: 'operator',
        scopeSummary: '',
        inspection: unknownOperationInspection(extensionId, operationId),
      };
    }

    if (entry.effect === 'write') {
      const op: Operation = {
        extensionId,
        id: operationId,
        location: 'host',
        protocol: 'internal',
        custody: 'host',
        effect: 'write',
        needs: ['filesystem'],
        recovery: entry.recovery,
      };
      const botExists = botId === undefined ? true : this.#deps.store.bots().some(row => row.id === botId && !row.archived);
      const routineExists = botId !== undefined && routineId !== undefined ? this.#findRoutine(botId, routineId) !== undefined : false;
      const inspection = inspectOperation(op, {
        extensionId,
        id: operationId,
        location: 'host',
        protocol: 'internal',
        custody: 'host',
        effect: 'write',
        source: 'product',
        available: true,
        enabled: true,
        environment: ['filesystem'],
        grants: { person: true, bot: false, routine: false },
      });
      if (routineId !== undefined) {
        return {
          dryRun: true,
          extensionId,
          operationId,
          effect: 'write',
          available: true,
          allowed: false,
          denialCode: !botExists || !routineExists ? 'routine_not_found' : 'operation_not_read_only',
          reason: !botExists || !routineExists
            ? `Routine ${routineId} was not found for Bot ${botId}`
            : `Operation ${extensionId}/${operationId} is a write action; routines may only run read operations`,
          resolver: 'owner',
          scopeSummary: entry.title,
          inspection,
        };
      }
      if (!botExists) {
        return {
          dryRun: true,
          extensionId,
          operationId,
          effect: 'write',
          available: true,
          allowed: false,
          denialCode: 'bot_not_found',
          reason: `Unknown Bot ${botId}`,
          resolver: 'owner',
          scopeSummary: entry.title,
          inspection,
        };
      }
      return {
        dryRun: true,
        extensionId,
        operationId,
        effect: 'write',
        available: true,
        allowed: false,
        denialCode: 'requires_desktop_confirmation',
        reason: `Write action ${entry.action} requires per-action desktop Owner confirmation`,
        resolver: 'owner',
        scopeSummary: entry.title,
        inspection,
      };
    }

    const op: Operation = {
      extensionId,
      id: operationId,
      location: 'device',
      protocol: 'mcp',
      custody: 'none',
      effect: 'read',
      needs: ['runtime'],
      recovery: 'retry',
    };

    const live = this.#resolveReadState(entry, botId);

    if (botId !== undefined && routineId !== undefined) {
      const verdict = this.evaluateRoutineOperation({ botId, routineId, extensionId, operationId });
      const personAllowed = live.ok && live.globalAccess === 'read' && live.globalDecision !== 'deny';
      const botExists = this.#deps.store.bots().some(row => row.id === botId && !row.archived);
      const botAllowed = live.ok && botExists && live.attached && live.globalAccess === 'read' && live.globalDecision === 'allow';
      const inspection = inspectOperation(op, {
        extensionId,
        id: operationId,
        location: 'device',
        protocol: 'mcp',
        custody: 'none',
        effect: 'read',
        source: live.ok ? live.source : 'product',
        available: verdict.available,
        enabled: live.ok ? live.globalDecision !== 'deny' : true,
        environment: ['runtime'],
        grants: { person: personAllowed, bot: botAllowed, routine: verdict.allowed },
      });
      return {
        dryRun: true,
        extensionId,
        operationId,
        effect: verdict.effect,
        available: verdict.available,
        allowed: verdict.allowed,
        ...(verdict.denialCode === undefined ? {} : { denialCode: verdict.denialCode }),
        ...(verdict.reason === undefined ? {} : { reason: verdict.reason }),
        ...(verdict.resolver === undefined ? {} : { resolver: verdict.resolver }),
        ...(verdict.bindingDigest ? { bindingDigest: verdict.bindingDigest } : {}),
        scopeSummary: verdict.scopeSummary,
        inspection,
      };
    }

    if (!live.ok) {
      const inspection = inspectOperation(op, {
        extensionId,
        id: operationId,
        location: 'device',
        protocol: 'mcp',
        custody: 'none',
        effect: 'read',
        source: 'product',
        available: false,
        enabled: true,
        environment: ['runtime'],
        grants: { person: false, bot: false, routine: false },
      });
      return {
        dryRun: true,
        extensionId,
        operationId,
        effect: 'read',
        available: false,
        allowed: false,
        denialCode: 'evidence_missing',
        reason: live.reason,
        resolver: 'operator',
        scopeSummary: defaultScopeSummary(entry),
        inspection,
      };
    }

    const personAllowed = live.globalAccess === 'read' && live.globalDecision !== 'deny';
    const botExists = botId === undefined ? undefined : this.#deps.store.bots().some(row => row.id === botId && !row.archived);
    const botAllowed = botExists === true && live.attached && live.globalAccess === 'read' && live.globalDecision === 'allow';

    const inspection = inspectOperation(op, {
      extensionId,
      id: operationId,
      location: 'device',
      protocol: 'mcp',
      custody: 'none',
      effect: 'read',
      source: live.source,
      available: live.available,
      enabled: live.globalDecision !== 'deny',
      environment: ['runtime'],
      grants: { person: personAllowed, bot: botAllowed, routine: false },
    });

    if (botId !== undefined) {
      let denialCode: ExtensionAuthDenialCode | undefined;
      let reason: string | undefined;
      let resolver: RoutineGrantResolver | undefined;
      if (!botExists) {
        denialCode = 'bot_not_found';
        reason = `Unknown Bot ${botId}`;
        resolver = 'owner';
      } else if (live.globalAccess !== 'read') {
        denialCode = 'operation_not_read_only';
        reason = `Tool ${entry.server}/${entry.tool} is classified as ${live.globalAccess}, not read-only`;
        resolver = 'owner';
      } else if (!live.attached) {
        denialCode = 'toolset_not_attached';
        reason = `Bot ${botId} does not have toolset ${live.toolsetId ?? entry.server} attached`;
        resolver = 'owner';
      } else if (!live.available) {
        denialCode = 'account_unavailable';
        reason = live.unavailabilityReason ?? 'Operation account or source is unavailable';
        resolver = live.unavailabilityResolver ?? 'owner';
      } else if (live.globalDecision === 'deny') {
        denialCode = 'global_policy_denied';
        reason = `Global tool policy denies ${entry.server}/${entry.tool}`;
        resolver = 'owner';
      } else if (live.globalDecision === 'ask') {
        denialCode = 'global_policy_requires_ask';
        reason = `Global tool policy for ${entry.server}/${entry.tool} requires approval (ask)`;
        resolver = 'owner';
      }
      return {
        dryRun: true,
        extensionId,
        operationId,
        effect: 'read',
        available: live.available,
        allowed: denialCode === undefined,
        ...(denialCode === undefined ? {} : { denialCode, reason, resolver }),
        bindingDigest: live.bindingDigest,
        scopeSummary: live.scopeSummary,
        inspection,
      };
    }

    let denialCode: ExtensionAuthDenialCode | undefined;
    let reason: string | undefined;
    let resolver: RoutineGrantResolver | undefined;
    if (live.globalAccess !== 'read') {
      denialCode = 'operation_not_read_only';
      reason = `Tool ${entry.server}/${entry.tool} is classified as ${live.globalAccess}, not read-only`;
      resolver = 'owner';
    } else if (!live.available) {
      denialCode = 'account_unavailable';
      reason = live.unavailabilityReason ?? 'Operation account or source is unavailable';
      resolver = live.unavailabilityResolver ?? 'owner';
    } else if (live.globalDecision === 'deny') {
      denialCode = 'global_policy_denied';
      reason = `Global tool policy denies ${entry.server}/${entry.tool}`;
      resolver = 'owner';
    }
    return {
      dryRun: true,
      extensionId,
      operationId,
      effect: 'read',
      available: live.available,
      allowed: denialCode === undefined,
      ...(denialCode === undefined ? {} : { denialCode, reason, resolver }),
      bindingDigest: live.bindingDigest,
      scopeSummary: live.scopeSummary,
      inspection,
    };
  }

  #toView(record: RoutineGrantRecord): RoutineGrantView {
    const verdict = this.evaluateRoutineOperation({
      botId: record.botId,
      routineId: record.routineId,
      extensionId: record.extensionId,
      operationId: record.operationId,
    });
    return {
      botId: record.botId,
      routineId: record.routineId,
      extensionId: record.extensionId,
      operationId: record.operationId,
      definitionVersion: record.definitionVersion,
      currentDefinitionVersion: verdict.definitionVersion,
      bindingDigest: record.bindingDigest,
      currentBindingDigest: verdict.bindingDigest,
      scopeSummary: record.scopeSummary,
      effect: record.effect,
      status: record.status,
      effective: verdict.allowed,
      revision: record.revision,
      updatedAt: record.updatedAt,
    };
  }

  /** Bridge `routine.grants` handler. */
  routineGrants(params: RoutineGrantsParams): RoutineGrantView[] {
    if (!this.#deps.store.bots().some(bot => bot.id === params.botId)) {
      throw new StoreConflictError(`Unknown Bot ${params.botId}`);
    }
    return this.#deps.store.routineGrants(params.botId, params.routineId).map(record => this.#toView(record));
  }

  /** Bridge `routine.setGrant` handler. Enforces optimistic concurrency on version, binding digest, and grant revision. */
  setRoutineGrant(params: SetRoutineGrantParams): RoutineGrantView {
    const bot = this.#deps.store.bots().find(row => row.id === params.botId && !row.archived);
    const routine = bot ? this.#findRoutine(params.botId, params.routineId) : undefined;
    if (!bot || !routine) {
      throw new BridgeError('invalid_params', `routine_not_found: Routine ${params.routineId} was not found for Bot ${params.botId}`);
    }
    if (routine.lifecycle === 'completed') {
      throw new BridgeError('invalid_params', `routine_completed: Routine ${params.routineId} is completed and cannot change grants`);
    }
    const entry = this.#lookup(params.extensionId, params.operationId);
    if (entry === undefined) {
      throw new BridgeError('invalid_params', `operation_unknown: Operation ${params.extensionId}/${params.operationId} is not registered on this Host`);
    }
    if (entry.effect !== 'read') {
      throw new BridgeError('invalid_params', `operation_not_read_only: Operation ${params.extensionId}/${params.operationId} is not read-only`);
    }
    const currentVersion = effectiveRoutineVersion(routine);
    if (params.expectedDefinitionVersion !== currentVersion) {
      throw new BridgeError(
        'invalid_params',
        `definition_version_conflict: Expected routine version ${params.expectedDefinitionVersion}, current version is ${currentVersion}`,
      );
    }
    const live = this.#resolveReadState(entry, params.botId);
    if (!live.ok) {
      throw new BridgeError('invalid_params', `binding_digest_conflict: ${live.reason}`);
    }
    if (live.globalAccess !== 'read') {
      throw new BridgeError('invalid_params', `operation_not_read_only: Tool ${entry.server}/${entry.tool} is not read-only`);
    }
    if (params.expectedBindingDigest !== live.bindingDigest) {
      throw new BridgeError(
        'invalid_params',
        `binding_digest_conflict: Expected binding digest ${params.expectedBindingDigest}, current digest is ${live.bindingDigest}`,
      );
    }
    let stored: RoutineGrantRecord;
    try {
      stored = this.#deps.store.setRoutineGrant({
        botId: params.botId,
        routineId: params.routineId,
        extensionId: params.extensionId,
        operationId: params.operationId,
        definitionVersion: currentVersion,
        bindingDigest: live.bindingDigest,
        scopeSummary: live.scopeSummary,
        effect: 'read',
        status: params.status,
        expectedRevision: params.expectedGrantRevision,
      });
    } catch (error) {
      if (error instanceof RoutineGrantRevisionConflictError) {
        throw new BridgeError('invalid_params', `grant_revision_conflict: ${error.message}`);
      }
      throw error;
    }
    return this.#toView(stored);
  }

  /**
   * Live per-call MCP tool authorization hook wired into `@byok-sdk/device` `DaemonOfferOptions.authorizeMcpToolCall`.
   * Re-checks K8 `Turn.source === 'routine'` + K4 `occurrence.{routineId, definitionVersion}`, live `routine_grants`,
   * routine lifecycle/version, global policy, toolset attachment, and account/binding state before every MCP call.
   * Never downgrades a routine Turn to plain Bot grants and never elevates global `deny`/`ask` policy.
   */
  authorizeMcpToolCall(call: HostMcpToolCallContext): ToolAuthorizationVerdict | undefined {
    if (call.signal.aborted) {
      return { decision: 'deny', code: 'tool_authorization_unavailable', reason: 'Tool call was cancelled' };
    }
    const identity = resolveRoutineTurnIdentity(this.#deps.ledgerSnapshot(), call.taskId, call.agentRef);
    if (identity.kind === 'non_routine') {
      return undefined;
    }
    if (identity.kind === 'routine_invalid') {
      return {
        decision: 'deny',
        code: 'tool_authorization_denied',
        reason: `evidence_missing: ${identity.reason}`,
      };
    }

    // Even internal Host UI surface tools fail closed if the routine was paused, completed, or version-bumped mid-Turn.
    if (identity.routineLifecycle !== 'active') {
      return {
        decision: 'deny',
        code: 'tool_authorization_denied',
        reason: `routine_inactive: Routine ${identity.routineId} is ${identity.routineLifecycle}`,
      };
    }
    if (identity.occurrenceDefinitionVersion !== identity.currentDefinitionVersion) {
      return {
        decision: 'deny',
        code: 'tool_authorization_denied',
        reason: `grant_version_mismatch: Routine ${identity.routineId} changed from version ${identity.occurrenceDefinitionVersion} to ${identity.currentDefinitionVersion}`,
      };
    }
    if (INTERNAL_ROUTINE_SURFACE_SERVERS.has(call.server)) {
      return undefined;
    }

    const op = this.#readByTool.get(toolKey(call.server, call.tool));
    if (op === undefined) {
      const rule = this.#effectiveToolRule(call.server, call.tool);
      const code = rule.access !== 'read' ? 'operation_not_read_only' : 'operation_unknown';
      return {
        decision: 'deny',
        code: 'tool_authorization_denied',
        reason: `${code}: Routine ${identity.routineId} is not permitted to invoke ${call.server}/${call.tool}`,
      };
    }

    const verdict = this.evaluateRoutineOperation({
      botId: identity.botId,
      routineId: identity.routineId,
      extensionId: op.extensionId,
      operationId: op.operationId,
      occurrenceDefinitionVersion: identity.occurrenceDefinitionVersion,
    });
    if (!verdict.allowed) {
      return {
        decision: 'deny',
        code: 'tool_authorization_denied',
        reason: `${verdict.denialCode ?? 'evidence_missing'}: ${verdict.reason ?? 'Routine tool call denied'}`,
      };
    }
    // Returning allow/undefined proceeds into hostMcpPermissions so global deny/ask/readOnly/high-risk checks remain enforced.
    return { decision: 'allow' };
  }
}
