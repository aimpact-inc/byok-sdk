import type { DeviceEngineOptions } from '@byok-sdk/device';
import type { HostMcpToolRule } from '@byok-sdk/runtime';
import type { LockedToolsetView, ProductReservedToolsetSpec } from './types.ts';

/** Resolve immutable product rows and the daemon's registry from the same declarations. */
export function productToolsetPolicy(specs: readonly ProductReservedToolsetSpec[],
  reservedNames: readonly string[]) {
  const configs: NonNullable<DeviceEngineOptions['hostReservedToolsets']> = Object.create(null);
  const names = new Set(reservedNames);
  const requiredIds: string[] = [];
  const defaults: string[] = [];
  const mcpToolRules: HostMcpToolRule[] = [];
  const rows = specs.map((spec): LockedToolsetView => {
    const config = structuredClone(spec.config);
    const servers = Object.entries(config.mcpServers);
    const own = new Set([spec.id, ...servers.map(([name]) => name)]);
    if ([...own].some(name => names.has(name))) throw new Error('Product MCP toolsets use a reserved or duplicate id or server name');
    for (const name of own) names.add(name);

    configs[spec.id] = config;
    if (spec.attachment === 'all_bots') requiredIds.push(spec.id);
    else if (spec.defaultSelected) defaults.push(spec.id);
    // ADR-058 D1: only the product's declared tools are classified as reads.
    for (const [name, server] of servers) {
      for (const tool of server.approveTools ?? []) {
        mcpToolRules.push({ server: name, tool, access: 'read', decision: spec.allowWithoutAsking ? 'allow' : 'ask' });
      }
    }
    return {
      id: spec.id, label: spec.label, ...(spec.description === undefined ? {} : { description: spec.description }),
      source: 'product', locked: true, readOnly: true, attachment: spec.attachment,
      servers: servers.map(([name, server]) => ({ name, transport: 'url' in server ? 'http' : 'stdio', approveTools: server.approveTools ?? [] })),
    };
  });
  return { configs, names: [...names], requiredIds, defaults, rows, mcpToolRules };
}

export type ProductToolsetPolicy = ReturnType<typeof productToolsetPolicy>;
