import type { HostMcpToolRule, HostReservedToolsetConfig } from '@byok-sdk/runtime';
import {
  BROWSER_TOOLSET_ID, BROWSER_TOOL_SPECS, DESKTOP_TOOLSET_ID, DESKTOP_TOOL_SPECS,
  EFFECTS_MCP_SUBCOMMAND, type EffectKind, type EffectToolSpec,
} from '../../effects/protocol.ts';
import type { RunnerCommand } from './runner-process.ts';

/** Per-tool user override map keyed by `${server}/${tool}` (Settings › Permissions, `permissions.setToolDecision`). */
export type EffectsToolDecisionOverrides = Readonly<Record<string, 'allow' | 'ask' | 'deny'>>;

/** Host-reserved toolsets attached to reader offers via `DeviceEngineOptions.readerToolsetDefaults` (ADR-058 D1 & D3). */
export function effectsReservedToolsets(runner: RunnerCommand, serverUrl: string): Record<string, HostReservedToolsetConfig> {
  const entry = (kind: EffectKind): HostReservedToolsetConfig => {
    const serverName = kind === 'browser' ? BROWSER_TOOLSET_ID : DESKTOP_TOOLSET_ID;
    return {
      mcpServers: {
        [serverName]: {
          command: runner.command,
          args: [...runner.args, EFFECTS_MCP_SUBCOMMAND, kind, serverUrl],
          taskContext: true,
        },
      },
    };
  };
  return {
    [BROWSER_TOOLSET_ID]: entry('browser'),
    [DESKTOP_TOOLSET_ID]: entry('desktop'),
  };
}

/**
 * The gateway enforces the owner's per-tool decisions (allow by default, ask or deny when set). The effects runner owns
 * first-use grants and high-risk prompts (ADR-058 D1).
 */
export function effectsMcpToolRules(overrides: EffectsToolDecisionOverrides = {}): readonly HostMcpToolRule[] {
  const build = (server: string, specs: Readonly<Record<string, EffectToolSpec>>): HostMcpToolRule[] =>
    Object.values(specs).map(spec => Object.freeze({
      server,
      tool: spec.name,
      access: spec.access === 'read' ? 'read' : 'write',
      decision: overrides[`${server}/${spec.name}`] ?? 'allow',
    }));
  return Object.freeze([
    ...build(BROWSER_TOOLSET_ID, BROWSER_TOOL_SPECS),
    ...build(DESKTOP_TOOLSET_ID, DESKTOP_TOOL_SPECS),
  ]);
}
