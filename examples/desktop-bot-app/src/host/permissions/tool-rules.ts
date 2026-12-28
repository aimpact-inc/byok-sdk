import { mcpToolApprovalSummary } from '@byok-sdk/device';
import type { HostMcpToolRule } from '@byok-sdk/runtime';
import {
  BROWSER_TOOLSET_ID, BROWSER_TOOL_SPECS, DESKTOP_TOOLSET_ID, DESKTOP_TOOL_SPECS, type EffectToolSpec,
} from '../../effects/protocol.ts';
import type { ProductToolsetPolicy } from './product-toolsets.ts';
import type { HostToolView, ToolDecision } from './types.ts';

export type { HostToolView, ToolDecision } from './types.ts';

export const TOOL_DECISIONS = ['allow', 'ask', 'deny'] as const satisfies readonly ToolDecision[];

/**
 * The owner's overrides keyed by `${server}/${tool}`; a tool without one keeps its classified default. A connected
 * tool's key starts with its toolset's definition revision, so a decision ends when that name means another server.
 */
export type ToolDecisionOverrides = Readonly<Record<string, ToolDecision>>;

export const toolKey = (server: string, tool: string): string => `${server}/${tool}`;

/** One server of a toolset in the Tools library, with the tools it last listed. */
export interface ConnectedServer {
  readonly toolsetId: string;
  readonly server: string;
  readonly definitionRevision: string;
  readonly tools: readonly string[];
}

const connectedPrefix = ({ definitionRevision, server }: ConnectedServer): string => `${definitionRevision}/${server}/`;

/** The key `row`'s decision is stored under. */
export function decisionKey(row: Pick<HostToolView, 'family' | 'server' | 'tool'>, connected: readonly ConnectedServer[]): string {
  const server = row.family === 'connected' ? connected.find(entry => entry.server === row.server) : undefined;
  return server === undefined ? toolKey(row.server, row.tool) : connectedPrefix(server) + row.tool;
}

/**
 * `overrides` without the decisions on the tools of the library toolsets `ids`, at any address they ever had. Their
 * servers are found by name: a toolset of a plugin that is off is not in `connected`, but its only server has its id.
 * No name holds a `/`, so only a connected key has three parts. A `connected` server of another toolset that uses the
 * same server name keeps its decisions.
 */
export function withoutToolsets(
  overrides: ToolDecisionOverrides, ids: readonly string[], connected: readonly ConnectedServer[],
): ToolDecisionOverrides {
  const leaves = ({ toolsetId }: ConnectedServer) => ids.includes(toolsetId);
  const names = new Set([...ids, ...connected.filter(leaves).map(({ server }) => server)]);
  const kept = connected.filter(entry => !leaves(entry)).map(connectedPrefix);
  return Object.fromEntries(Object.entries(overrides).filter(([key]) => {
    const [, server, tool] = key.split('/');
    return tool === undefined || !names.has(server!) || kept.some(prefix => key.startsWith(prefix));
  }));
}

/** The single holder of the owner's overrides, read by every offer's rule list and replaced by `permissions.setToolDecision`. */
export interface ToolDecisionStore {
  current(): ToolDecisionOverrides;
  replace(next: ToolDecisionOverrides): void;
}

export function toolDecisionStore(initial: ToolDecisionOverrides): ToolDecisionStore {
  let overrides = Object.freeze({ ...initial });
  return { current: () => overrides, replace: next => { overrides = Object.freeze({ ...next }); } };
}

/** Effects tools always run unless the owner says otherwise; their runner asks per site/app and for high-risk steps. */
const EFFECTS_DEFAULT: ToolDecision = 'allow';

/** Every Host-known MCP tool the owner can set a decision for, in display order. */
export function hostToolCatalog(
  product: Pick<ProductToolsetPolicy, 'rows' | 'mcpToolRules'>, connected: readonly ConnectedServer[], overrides: ToolDecisionOverrides,
): HostToolView[] {
  const effects = (family: 'browser' | 'desktop', server: string, specs: Readonly<Record<string, EffectToolSpec>>): HostToolView[] =>
    Object.values(specs).map(spec => ({
      server, tool: spec.name, family, toolsetId: server, access: spec.access, defaultDecision: EFFECTS_DEFAULT,
      decision: overrides[toolKey(server, spec.name)] ?? EFFECTS_DEFAULT,
    }));
  const productRules = new Map(product.mcpToolRules
    .map(rule => [toolKey(rule.server, rule.tool), rule]));
  const products = product.rows.flatMap(row => row.servers.flatMap(server => server.approveTools.flatMap(tool => {
    const rule = productRules.get(toolKey(server.name, tool));
    if (!rule) return [];
    const defaultDecision = rule.decision ?? 'ask';
    return [{
      server: server.name, tool, family: 'product' as const, toolsetId: row.id, access: rule.access ?? 'write',
      defaultDecision, decision: overrides[toolKey(server.name, tool)] ?? defaultDecision,
    }];
  })));
  return [
    ...effects('browser', BROWSER_TOOLSET_ID, BROWSER_TOOL_SPECS),
    ...effects('desktop', DESKTOP_TOOLSET_ID, DESKTOP_TOOL_SPECS),
    ...products,
    ...connectedTools(connected, overrides),
  ];
}

/** A connected tool asks unless the owner decided otherwise. A decided tool is listed before a task lists its server's tools again. */
function connectedTools(connected: readonly ConnectedServer[], overrides: ToolDecisionOverrides): HostToolView[] {
  return connected.flatMap(server => {
    const prefix = connectedPrefix(server);
    const decided = Object.keys(overrides).filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
    return [...new Set([...server.tools, ...decided])].sort().map(tool => ({
      server: server.server, tool, family: 'connected' as const, toolsetId: server.toolsetId,
      defaultDecision: 'ask' as const, decision: overrides[prefix + tool] ?? 'ask',
    }));
  });
}

/** The owner's decisions on connected tools; the gateway asks for every other one. */
export function connectedToolRules(connected: readonly ConnectedServer[], overrides: ToolDecisionOverrides): HostMcpToolRule[] {
  return connectedTools(connected, overrides).filter(row => row.decision !== row.defaultDecision)
    .map(({ server, tool, decision }) => Object.freeze({ server, tool, decision }));
}

/** Applies the owner's decisions to the declared product tool rules. */
export function productToolRules(rules: readonly HostMcpToolRule[], overrides: ToolDecisionOverrides): HostMcpToolRule[] {
  return rules.map(rule => {
    const decision = overrides[toolKey(rule.server, rule.tool)];
    return Object.freeze(decision === undefined ? rule : { ...rule, decision });
  });
}

/** Identifies a normal-risk Host MCP tool approval that an owner per-tool `allow` rule governs. */
export interface ApprovalToolTarget {
  readonly server: string;
  readonly tool: string;
}

/**
 * Matches an approval summary emitted by the Host MCP gateway against the Host's known tool catalog,
 * excluding `high-risk` tools that per-tool `allow` never auto-approves.
 */
export function approvalToolTarget(
  summary: string,
  product: Pick<ProductToolsetPolicy, 'rows' | 'mcpToolRules'>,
  connected: readonly ConnectedServer[],
): ApprovalToolTarget | undefined {
  const match = hostToolCatalog(product, connected, {}).find(row =>
    row.access !== 'high-risk' && mcpToolApprovalSummary(row.server, row.tool) === summary);
  return match ? { server: match.server, tool: match.tool } : undefined;
}
