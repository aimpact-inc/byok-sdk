/**
 * What a routine may read when nobody is there to ask. The owner grants one read operation to one routine, for the text
 * and the times that he saw and for the account and the scope that he saw. Every tool call asks again.
 */
import { createHash } from 'node:crypto';
import { type Cursor, type RoutineView as RoutineRow, BotError, botId as toBotId, threadId } from '@byok-sdk/bot-collaboration';
import type { Routine } from '@byok-sdk/bot-collaboration/rules';
import type { HostConfirmableActionDeclaration, HostReadOperationDeclaration, McpToolAuthorizer as HostMcpToolAuthorizer } from '@byok-sdk/device';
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
import { ByokCoreError, canonical } from '@byok-sdk/kernel';
import type { MethodHandlers } from '../../bridge/domain.ts';
import type { ExtensionMethods } from '../../bridge/domains/extension.ts';
import type { RoutineMethods } from '../../bridge/domains/routine.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { type Board, type BotsHost, OWNER, type TaskCallers } from '../bots/contract.ts';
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
import { lifecycleParams, routineViews } from './view.ts';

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

function extensionDryRunParams(raw: unknown): ExtensionDryRunParams {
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

function routineDryRunParams(raw: unknown): RoutineDryRunParams {
  if (!isPlainRecord(raw)) throw new BridgeError('invalid_params', 'routine.dryRun requires an object');
  checkAllowedKeys(raw, ['botId', 'routineId', 'extensionId', 'operationId'], 'routine.dryRun');
  return {
    botId: requireNonEmptyString(raw.botId, 'botId', 'routine.dryRun'),
    routineId: requireNonEmptyString(raw.routineId, 'routineId', 'routine.dryRun'),
    extensionId: requireLogicalId(raw.extensionId, 'extensionId', 'routine.dryRun'),
    operationId: requireLogicalId(raw.operationId, 'operationId', 'routine.dryRun'),
  };
}

function routineGrantsParams(raw: unknown): RoutineGrantsParams {
  if (!isPlainRecord(raw)) throw new BridgeError('invalid_params', 'routine.grants requires an object');
  checkAllowedKeys(raw, ['botId', 'routineId'], 'routine.grants');
  const botId = requireNonEmptyString(raw.botId, 'botId', 'routine.grants');
  const routineId = raw.routineId === undefined ? undefined : requireNonEmptyString(raw.routineId, 'routineId', 'routine.grants');
  return { botId, ...(routineId === undefined ? {} : { routineId }) };
}

function setRoutineGrantParams(raw: unknown): SetRoutineGrantParams {
  if (!isPlainRecord(raw)) throw new BridgeError('invalid_params', 'routine.setGrant requires an object');
  checkAllowedKeys(
    raw,
    ['botId', 'routineId', 'extensionId', 'operationId', 'status', 'expectedDefinitionDigest', 'expectedBindingDigest', 'expectedGrantRevision'],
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
  const expectedDefinitionDigest = requireNonEmptyString(raw.expectedDefinitionDigest, 'expectedDefinitionDigest', 'routine.setGrant');
  const expectedBindingDigest = requireNonEmptyString(raw.expectedBindingDigest, 'expectedBindingDigest', 'routine.setGrant');
  const expectedGrantRevision = requireInteger(raw.expectedGrantRevision, 0, 'expectedGrantRevision', 'routine.setGrant');
  return {
    botId,
    routineId,
    extensionId,
    operationId,
    status: status as RoutineGrantStatus,
    expectedDefinitionDigest,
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

/** What the owner grants a permission for: the text and the times. Whoever changes one of them ends every permission of the routine. */
function definitionDigestOf({ prompt, schedule }: Pick<Routine, 'prompt' | 'schedule'>): string {
  return sha256Canonical({ schema: 'routine-definition.v1', prompt, schedule });
}

/**
 * Whether a start of the routine was asked with the text that the routine has now. The Host adds a line to a start that
 * comes late. A change of the times alone does not show here, and it changes nothing for a turn that runs.
 */
function isAskedWith(request: string, { prompt }: Pick<Routine, 'prompt'>): boolean {
  return request === prompt || request.startsWith(`${prompt}\n\n(Planned for `);
}

const lifecycleOf = ({ lifecycle }: Pick<Routine, 'lifecycle'>): RoutineDryRunResult['routineLifecycle'] => lifecycle === 'ended' ? 'completed' : lifecycle;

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

export interface RoutineGrantsOptions {
  readonly store: Pick<HostStore, 'bots' | 'routineGrant' | 'routineGrants' | 'setRoutineGrant'>;
  readonly host: Pick<BotsHost, 'tenant' | 'turns' | 'routines' | 'views'>;
  readonly callers: Pick<TaskCallers, 'running'>;
  readonly productToolsetSpecs: readonly ProductReservedToolsetSpec[];
  readonly productToolsets: Pick<ProductToolsetPolicy, 'configs' | 'rows' | 'mcpToolRules' | 'requiredIds'>;
  readonly toolDecisions: ToolDecisionStore;
  readonly extraMcpToolRules?: readonly HostMcpToolRule[];
  readonly readOperations?: readonly HostReadOperationDeclaration[];
  readonly confirmableActions?: readonly HostConfirmableActionDeclaration[];
  readonly userToolsets?: () => Readonly<Record<string, McpToolsetConfig>>;
  readonly isConnectionAvailable?: (toolsetId: string, serverName: string, connectionId: string) => boolean;
  readonly resolveReadOperationEvidence?: (op: HostReadOperationDeclaration) => ReadOperationRuntimeEvidence | undefined;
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

type RoutineOfTask =
  /** The owner or something else asked for the work, so the rules of the Bot hold. */
  | { readonly kind: 'no_routine' }
  | { readonly kind: 'unknown'; readonly reason: string }
  | { readonly kind: 'routine'; readonly routine: Routine; readonly isAskedWithOldText: boolean };

const denied = (code: RoutineGrantDenialCode, reason: string): ToolAuthorizationVerdict =>
  ({ decision: 'deny', code: 'tool_authorization_denied', reason: `${code}: ${reason}` });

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

/** Decides about the permissions of routines: for a tool call, for what the window shows, and when the owner changes one. */
export class RoutineGrants {
  readonly #deps: RoutineGrantsOptions;
  readonly #byKey = new Map<string, CatalogEntry>();
  readonly #readByTool = new Map<string, Extract<CatalogEntry, { effect: 'read' }>>();

  constructor(deps: RoutineGrantsOptions) {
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
    // A tool that no operation names is the operation `<toolset>/<tool>`.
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

  /** A routine of an active Bot of the owner. The ids come from the window, so the owner check comes first. */
  async routineOf(botId: string, id: string): Promise<Routine | null> {
    const { store, host: { tenant, routines, views } } = this.#deps;
    if (!store.bots().some(bot => bot.id === botId && !bot.archived)) return null;
    try {
      const thread = threadId(id);
      await views.thread(tenant, OWNER, thread);
      const routine = await routines.get(tenant, thread);
      return routine?.bot === botId ? routine : null;
    } catch (error) {
      if (error instanceof ByokCoreError || (error instanceof BotError && error.code === 'not_found')) return null;
      throw error;
    }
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
   * Whether the routine may use the operation now. It only reads, and nothing waits in it. `routine` is `null` when the
   * Bot has no such routine.
   */
  #evaluate({ botId, routineId, extensionId, operationId }: RoutineDryRunParams, routine: Routine | null): RoutineDryRunResult {
    const storedGrant = this.#deps.store.routineGrant(botId, routineId, extensionId, operationId);
    const entry = this.#lookup(extensionId, operationId);
    const base = {
      dryRun: true,
      botId,
      routineId,
      definitionDigest: routine === null ? '' : definitionDigestOf(routine),
      routineLifecycle: routine === null ? 'completed' : lifecycleOf(routine),
      extensionId,
      operationId,
      grantRevision: storedGrant?.revision ?? 0,
    } as const;
    const refuse = (
      denialCode: RoutineGrantDenialCode, reason: string, resolver: RoutineGrantResolver, scopeSummary = '', effect: 'read' | 'write' = 'read',
    ): RoutineDryRunResult => ({
      ...base, effect, available: false, allowed: false, denialCode, reason, resolver, bindingDigest: '', scopeSummary,
      grantStatus: storedGrant === undefined ? 'none' : storedGrant.status === 'revoked' ? 'revoked' : 'stale',
    });
    if (routine === null) return refuse('routine_not_found', `Routine ${routineId} was not found for Bot ${botId}`, 'owner', '', entry?.effect);
    if (entry === undefined) return refuse('operation_unknown', `Operation ${extensionId}/${operationId} is not registered on this Host`, 'operator');
    if (entry.effect !== 'read') {
      return refuse('operation_not_read_only',
        `Operation ${extensionId}/${operationId} is a write action; routines may only run read operations`, 'owner', entry.title, 'write');
    }
    const live = this.#resolveReadState(entry, botId);
    if (!live.ok) return refuse('evidence_missing', live.reason, 'operator', defaultScopeSummary(entry));

    const grantStatus: RoutineDryRunResult['grantStatus'] = storedGrant === undefined
      ? 'none'
      : storedGrant.status === 'revoked'
        ? 'revoked'
        : storedGrant.definitionDigest !== base.definitionDigest || storedGrant.bindingDigest !== live.bindingDigest ? 'stale' : 'granted';
    const deny = (denialCode: RoutineGrantDenialCode, reason: string, resolver: RoutineGrantResolver, effect: 'read' | 'write' = 'read'): RoutineDryRunResult => ({
      ...base, effect, available: live.available, allowed: false, denialCode, reason, resolver,
      bindingDigest: live.bindingDigest, scopeSummary: live.scopeSummary, grantStatus,
    });

    if (live.globalAccess !== 'read') {
      return deny('operation_not_read_only', `Tool ${entry.server}/${entry.tool} is classified as ${live.globalAccess}, not read-only`, 'owner', 'write');
    }
    if (routine.lifecycle !== 'active') {
      return deny('routine_inactive', `Routine ${routineId} is ${base.routineLifecycle}`, 'owner');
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
    if (storedGrant.definitionDigest !== base.definitionDigest) {
      return deny('grant_version_mismatch', `The text or the times of routine ${routineId} changed since the owner granted it`, 'owner');
    }
    if (storedGrant.bindingDigest !== live.bindingDigest) {
      return deny('grant_binding_mismatch', `Grant binding changed since approval for ${extensionId}/${operationId}; review and re-grant`, 'owner');
    }

    return {
      ...base, effect: 'read', available: true, allowed: true,
      bindingDigest: live.bindingDigest, scopeSummary: live.scopeSummary, grantStatus: 'granted',
    };
  }

  /** It starts nothing, writes nothing and calls no tool. */
  async dryRun(params: RoutineDryRunParams): Promise<RoutineDryRunResult> {
    return this.#evaluate(params, await this.routineOf(params.botId, params.routineId));
  }

  /** The same for an operation of an extension, for a Bot or without one. */
  async extensionDryRun(params: ExtensionDryRunParams): Promise<ExtensionDryRunResult> {
    const { extensionId, operationId, botId, routineId } = params;
    const routine = botId === undefined || routineId === undefined ? null : await this.routineOf(botId, routineId);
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
          denialCode: routine === null ? 'routine_not_found' : 'operation_not_read_only',
          reason: routine === null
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
      const verdict = this.#evaluate({ botId, routineId, extensionId, operationId }, routine);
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

  #viewOf(record: RoutineGrantRecord, routine: Routine | null): RoutineGrantView {
    const verdict = this.#evaluate(record, routine);
    return {
      ...record,
      currentDefinitionDigest: verdict.definitionDigest,
      currentBindingDigest: verdict.bindingDigest,
      effective: verdict.allowed,
    };
  }

  async grants({ botId, routineId }: RoutineGrantsParams): Promise<RoutineGrantView[]> {
    const { store } = this.#deps;
    if (!store.bots().some(bot => bot.id === botId)) throw new StoreConflictError(`Unknown Bot ${botId}`);
    const views: RoutineGrantView[] = [];
    for (const record of store.routineGrants(botId, routineId)) views.push(this.#viewOf(record, await this.routineOf(botId, record.routineId)));
    return views;
  }

  /** It refuses when the owner saw another text, other times, another account or another decision than those of now. */
  async setGrant(params: SetRoutineGrantParams): Promise<RoutineGrantView> {
    const routine = await this.routineOf(params.botId, params.routineId);
    if (routine === null) throw routineNotFound(params);
    if (routine.lifecycle === 'ended') {
      throw new BridgeError('invalid_params', `routine_completed: Routine ${params.routineId} is completed and cannot change grants`);
    }
    const entry = this.#lookup(params.extensionId, params.operationId);
    if (entry === undefined) {
      throw new BridgeError('invalid_params', `operation_unknown: Operation ${params.extensionId}/${params.operationId} is not registered on this Host`);
    }
    if (entry.effect !== 'read') {
      throw new BridgeError('invalid_params', `operation_not_read_only: Operation ${params.extensionId}/${params.operationId} is not read-only`);
    }
    const definitionDigest = definitionDigestOf(routine);
    if (params.expectedDefinitionDigest !== definitionDigest) {
      throw new BridgeError('invalid_params', `definition_version_conflict: The text or the times of routine ${params.routineId} changed`);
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
        definitionDigest,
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
    return this.#viewOf(stored, routine);
  }

  /**
   * Asked before each call of an MCP tool. `undefined` lets the rules of the tools decide, and so does `allow`: a grant
   * never does more than they do.
   */
  readonly authorize: HostMcpToolAuthorizer = async call => {
    const task = await this.#routineOfTask(call.attempt, call.agentRef);
    if (call.signal.aborted) return { decision: 'deny', code: 'tool_authorization_unavailable', reason: 'Tool call was cancelled' };
    if (task.kind === 'no_routine') return undefined;
    if (task.kind === 'unknown') return denied('evidence_missing', task.reason);
    const { routine, isAskedWithOldText } = task;
    if (routine.lifecycle !== 'active') return denied('routine_inactive', `Routine ${routine.id} is ${lifecycleOf(routine)}`);
    if (isAskedWithOldText) return denied('grant_version_mismatch', `Routine ${routine.id} has another text since this turn started`);
    if (INTERNAL_ROUTINE_SURFACE_SERVERS.has(call.server)) return undefined;

    const operation = this.#readByTool.get(toolKey(call.server, call.tool));
    if (operation === undefined) {
      const { access } = this.#effectiveToolRule(call.server, call.tool);
      return denied(access === 'read' ? 'operation_unknown' : 'operation_not_read_only',
        `Routine ${routine.id} is not permitted to invoke ${call.server}/${call.tool}`);
    }
    const { extensionId, operationId } = operation;
    const verdict = this.#evaluate({ botId: routine.bot, routineId: routine.id, extensionId, operationId }, routine);
    return verdict.allowed ? { decision: 'allow' } : denied(verdict.denialCode ?? 'evidence_missing', verdict.reason ?? 'Routine tool call denied');
  };

  /**
   * The routine that caused the work of a task: the first turn of the request says so, not the thread. So what the owner
   * writes into the thread of a routine is his own work, and what follows from a start by itself is still work of the
   * routine, also the turn in which the main thread hears of it.
   *
   * A caller that runs now is proven, so its rows are read without an owner check.
   */
  async #routineOfTask(taskId: string, agent: Parameters<TaskCallers['running']>[1]): Promise<RoutineOfTask> {
    const { callers, host: { tenant, turns: { bots }, routines } } = this.#deps;
    const caller = await callers.running(taskId, agent);
    const turn = caller && await bots.turn(tenant, caller.turn);
    if (!turn) return { kind: 'unknown', reason: 'No running turn belongs to this task' };
    const root = turn.root === turn.id ? turn : await bots.turn(tenant, turn.root);
    if (!root) return { kind: 'unknown', reason: `The first turn of the request of turn ${turn.id} is gone` };
    if (root.source.kind !== 'event') return { kind: 'no_routine' };
    // A routine has a thread of its own with the same id. Other events come into other threads.
    const routine = await routines.get(tenant, root.thread);
    if (!routine) return { kind: 'no_routine' };
    return { kind: 'routine', routine, isAskedWithOldText: !isAskedWith(root.source.request, routine) };
  }
}

const routineNotFound = ({ botId, routineId }: { readonly botId: string; readonly routineId: string }): BridgeError =>
  new BridgeError('invalid_params', `routine_not_found: Routine ${routineId} was not found for Bot ${botId}`);

/** The handlers of `routine.*` and of `extension.dryRun`, which asks the same rules. */
export function routineHandlers({ host, store, grants, board }: {
  readonly host: Pick<BotsHost, 'tenant' | 'views' | 'routines' | 'now'>;
  readonly store: Pick<HostStore, 'bot'>;
  readonly grants: RoutineGrants;
  readonly board: Pick<Board, 'nudge'>;
}): MethodHandlers<RoutineMethods & ExtensionMethods> {
  const list = async (botId: string): Promise<readonly RoutineRow[]> => {
    if (store.bot(botId) === undefined) throw new StoreConflictError(`Unknown Bot ${botId}`);
    const rows: RoutineRow[] = [];
    let after: Cursor | null = null;
    do {
      const page = await host.views.routines(host.tenant, OWNER, toBotId(botId), after === null ? {} : { after });
      rows.push(...page.items);
      after = page.next;
    } while (after !== null);
    return rows;
  };
  return {
    'routine.list': async params => {
      const botId = isPlainRecord(params) ? params.botId : undefined;
      if (typeof botId !== 'string' || botId === '') throw new BridgeError('invalid_params', 'routine.list needs { botId }');
      return routineViews(await list(botId));
    },
    'routine.setLifecycle': async params => {
      const { botId, routineId, lifecycle } = lifecycleParams(params);
      const routine = await grants.routineOf(botId, routineId);
      if (routine === null) throw routineNotFound({ botId, routineId });
      try {
        await host.routines.edit(host.tenant, OWNER, routine.id, { lifecycle: lifecycle === 'completed' ? 'ended' : lifecycle }, host.now());
      } catch (error) {
        if (!(error instanceof BotError) || error.refusal !== 'routine_ended') throw error;
        throw new BridgeError('invalid_params', `routine_completed: Routine ${routineId} is completed`);
      }
      return null;
    },
    'routine.dryRun': params => grants.dryRun(routineDryRunParams(params)),
    'routine.grants': params => grants.grants(routineGrantsParams(params)),
    'routine.setGrant': async params => {
      const view = await grants.setGrant(setRoutineGrantParams(params));
      board.nudge();
      return view;
    },
    'extension.dryRun': params => grants.extensionDryRun(extensionDryRunParams(params)),
  };
}
