import type { HostLayout } from './daemon/host-layout.js';
import type { SdkHelperHostConfig } from './platform/sdk-reserved-helper-host.js';
import type { HostMcpToolRule } from './tool-authorization.js';
import type { HostReservedToolsetConfig } from './types.js';

export interface ProductReservedToolsetSpec {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly config: HostReservedToolsetConfig;
  readonly attachment: 'all_bots' | 'selectable';
  readonly defaultSelected?: boolean;
  readonly allowWithoutAsking?: boolean;
}

/** Declared by the embedding Host, independently of the permission to invoke a tool. */
export interface SnapshotSource {
  readonly toolsetId: string;
  readonly server: string;
  readonly tool: string;
}

/** Minimal read-only operation declaration linking an extension operation key to its Host MCP server/tool identity. */
export interface HostReadOperationDeclaration {
  readonly extensionId: string;
  readonly operationId: string;
  readonly server: string;
  readonly tool: string;
  readonly effect: 'read';
  readonly label?: string;
  readonly scopeSummary?: string;
}

/** Minimal pure-data declaration of a report block/source kind supplied by a product extension. */
export interface HostReportDeclaration {
  readonly extensionId: string;
  readonly kind: string;
  readonly catalogId: string;
  readonly component: string;
  readonly label?: string;
}

/** Risk level displayed by a Host confirmation card. */
export type HostConfirmableRisk = 'low' | 'medium' | 'high';

/** Minimal pure-data declaration of a confirmable action. Carries no account, executor, or approval authority. */
export interface HostConfirmableActionDeclaration {
  readonly extensionId: string;
  readonly id: string;
  /** Canonical namespaced action key (`<extensionId>/<id>`). */
  readonly action: string;
  readonly title: string;
  readonly risk: HostConfirmableRisk;
  readonly effect: 'write';
  readonly recovery: 'confirm' | 'read-back';
}

/** SDK-owned Host composition extension fields that a standalone product extension can supply. */
export interface HostCompositionExtensions {
  readonly productToolsets?: readonly ProductReservedToolsetSpec[];
  readonly snapshotSources?: readonly SnapshotSource[];
  readonly mcpToolRules?: readonly HostMcpToolRule[];
  readonly readOperations?: readonly HostReadOperationDeclaration[];
  readonly reportDeclarations?: readonly HostReportDeclaration[];
  readonly confirmableActions?: readonly HostConfirmableActionDeclaration[];
}

/** Canonical keys of {@link HostCompositionExtensions} owned by `@byok-sdk/client`. */
export const SDK_HOST_COMPOSITION_EXTENSION_KEYS = Object.freeze([
  'productToolsets',
  'snapshotSources',
  'mcpToolRules',
  'readOperations',
  'reportDeclarations',
  'confirmableActions',
] as const satisfies readonly (keyof HostCompositionExtensions)[]);

export interface HostExtensionContext {
  readonly productId: string;
  readonly productName: string;
  readonly releaseVersion: string;
  readonly layout: HostLayout;
  readonly helperHost: SdkHelperHostConfig & { readonly executable: string };
  readonly assetRoot: string;
  readonly nativeAssetRoot: string | undefined;
}

export interface HostArgvRoleContext extends HostExtensionContext {
  readonly args: readonly string[];
}

export type DesktopHostExtensions<
  TComposition extends HostCompositionExtensions = HostCompositionExtensions,
> = TComposition & {
  /** Handles custom re-entered argv commands after built-in Host roles; return an exit code to claim the command, or `undefined` to decline. */
  readonly runArgvRole?: (context: HostArgvRoleContext) => number | undefined | Promise<number | undefined>;
  /** Builds Host composition extensions from the resolved runtime context; mutually exclusive with static composition fields. */
  readonly createExtensions?: (context: HostExtensionContext) => TComposition | Promise<TComposition>;
};

const LOGICAL_ID = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/u;
const REPORT_KIND = /^[a-z][a-z0-9_.-]{0,63}$/u;
const RESERVED_EXTENSION_PREFIXES = new Set(['byok', 'host', 'system', 'watch', 'k8', 'rule', 'bot', 'remote']);
const CONFIRMABLE_RISKS = new Set<HostConfirmableRisk>(['low', 'medium', 'high']);
const CONFIRMABLE_RECOVERIES = new Set<HostConfirmableActionDeclaration['recovery']>(['confirm', 'read-back']);
const READ_OP_KEYS = new Set(['extensionId', 'operationId', 'server', 'tool', 'effect', 'label', 'scopeSummary']);
const REPORT_DECL_KEYS = new Set(['extensionId', 'kind', 'catalogId', 'component', 'label']);
const CONFIRMABLE_ACTION_KEYS = new Set(['extensionId', 'id', 'action', 'title', 'risk', 'effect', 'recovery']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyAllowedDataKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  if (Object.getOwnPropertySymbols(record).length > 0) return false;
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowed.has(key)) return false;
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc || 'get' in desc && desc.get !== undefined || 'set' in desc && desc.set !== undefined) return false;
  }
  return true;
}

function isLogicalId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && LOGICAL_ID.test(value);
}

function isNonEmptyTrimmed(value: unknown, maxLength = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && value === value.trim();
}

function hasReservedExtensionPrefix(extensionId: string): boolean {
  const head = extensionId.split(/[._-]/u)[0] ?? '';
  return RESERVED_EXTENSION_PREFIXES.has(head);
}

/** Validates the SDK-owned pure-data declaration arrays on a resolved {@link HostCompositionExtensions}. */
export function validateHostCompositionExtensions(extensions: HostCompositionExtensions): void {
  if (!isPlainRecord(extensions)) {
    throw new TypeError('HostCompositionExtensions must be a plain object');
  }
  if (extensions.readOperations !== undefined) {
    if (!Array.isArray(extensions.readOperations)) {
      throw new TypeError('HostCompositionExtensions.readOperations must be an array');
    }
    const seenOps = new Set<string>();
    const seenTools = new Set<string>();
    for (const op of extensions.readOperations) {
      if (!isPlainRecord(op)
        || !hasOnlyAllowedDataKeys(op, READ_OP_KEYS)
        || !isLogicalId(op.extensionId)
        || !isLogicalId(op.operationId)
        || !isNonEmptyTrimmed(op.server, 128)
        || !isNonEmptyTrimmed(op.tool, 128)
        || op.effect !== 'read'
        || (op.label !== undefined && !isNonEmptyTrimmed(op.label, 128))
        || (op.scopeSummary !== undefined && (typeof op.scopeSummary !== 'string' || op.scopeSummary.length > 512))) {
        throw new TypeError('Invalid HostReadOperationDeclaration in HostCompositionExtensions.readOperations');
      }
      const opKey = `${op.extensionId}/${op.operationId}`;
      if (seenOps.has(opKey)) {
        throw new Error(`Duplicate read operation declaration ${opKey}`);
      }
      seenOps.add(opKey);
      const toolKey = `${op.server}\0${op.tool}`;
      if (seenTools.has(toolKey)) {
        throw new Error(`Duplicate read operation tool binding ${op.server}/${op.tool}`);
      }
      seenTools.add(toolKey);
    }
  }
  if (extensions.reportDeclarations !== undefined) {
    if (!Array.isArray(extensions.reportDeclarations)) {
      throw new TypeError('HostCompositionExtensions.reportDeclarations must be an array');
    }
    const seenKinds = new Set<string>();
    for (const report of extensions.reportDeclarations) {
      if (!isPlainRecord(report)
        || !hasOnlyAllowedDataKeys(report, REPORT_DECL_KEYS)
        || !isLogicalId(report.extensionId)
        || typeof report.kind !== 'string' || !REPORT_KIND.test(report.kind)
        || !isNonEmptyTrimmed(report.catalogId, 128)
        || !isNonEmptyTrimmed(report.component, 128)
        || (report.label !== undefined && !isNonEmptyTrimmed(report.label, 128))) {
        throw new TypeError('Invalid HostReportDeclaration in HostCompositionExtensions.reportDeclarations');
      }
      if (seenKinds.has(report.kind)) {
        throw new Error(`Duplicate report declaration kind ${report.kind}`);
      }
      seenKinds.add(report.kind);
    }
  }
  if (extensions.confirmableActions !== undefined) {
    if (!Array.isArray(extensions.confirmableActions)) {
      throw new TypeError('HostCompositionExtensions.confirmableActions must be an array');
    }
    const seenActions = new Set<string>();
    for (const action of extensions.confirmableActions) {
      if (!isPlainRecord(action)
        || !hasOnlyAllowedDataKeys(action, CONFIRMABLE_ACTION_KEYS)
        || !isLogicalId(action.extensionId)
        || hasReservedExtensionPrefix(action.extensionId)
        || !isLogicalId(action.id)
        || typeof action.action !== 'string'
        || action.action.length > 128
        || action.action !== `${action.extensionId}/${action.id}`
        || !isNonEmptyTrimmed(action.title, 128)
        || !CONFIRMABLE_RISKS.has(action.risk as HostConfirmableRisk)
        || action.effect !== 'write'
        || !CONFIRMABLE_RECOVERIES.has(action.recovery as HostConfirmableActionDeclaration['recovery'])) {
        throw new TypeError('Invalid HostConfirmableActionDeclaration in HostCompositionExtensions.confirmableActions');
      }
      if (seenActions.has(action.action)) {
        throw new Error(`Duplicate confirmable action declaration ${action.action}`);
      }
      seenActions.add(action.action);
    }
  }
}

/**
 * Validates that {@link DesktopHostExtensions} does not combine `createExtensions` with static composition fields,
 * and validates any static SDK pure-data declarations.
 */
export function validateDesktopHostExtensions<TComposition extends HostCompositionExtensions>(
  extensions: DesktopHostExtensions<TComposition>,
  extraStaticKeys: readonly string[] = [],
): void {
  if (!isPlainRecord(extensions)) {
    throw new TypeError('DesktopHostExtensions must be a plain object');
  }
  const staticKeys = new Set<string>([...SDK_HOST_COMPOSITION_EXTENSION_KEYS, ...extraStaticKeys]);
  const hasStatic = [...staticKeys].some(key => (extensions as Record<string, unknown>)[key] !== undefined);
  if (extensions.createExtensions !== undefined) {
    if (typeof extensions.createExtensions !== 'function') {
      throw new TypeError('DesktopHostExtensions.createExtensions must be a function');
    }
    if (hasStatic) {
      throw new Error('DesktopHostExtensions cannot set both createExtensions and static composition fields');
    }
    return;
  }
  validateHostCompositionExtensions(extensions);
}
