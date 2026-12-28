import type { BridgeDomain } from '../domain.ts';
import type { AgentAccountChange, AgentsView, SignInChange } from '../../host/agents/types.ts';

export type { AgentAccountChange, AgentAccountView, AgentRuntimeAccounts, AgentsView, SignInChange, SignInError, SignInPhase, SignInView } from '../../host/agents/types.ts';

/**
 * One-button AI sign-in (plain-app redesign, owner 2026-12-07): the Host runs the AI's own login program, reads its
 * link and one-time code, and reports each phase; the person never types a command. The daemon owns the sign-ins
 * (ADR-066 D3); managed accounts come behind the same calls.
 */
export interface AgentsMethods {
  'agents.view': { params: undefined; result: AgentsView };
  /** No account: the AI's own sign-in; `accountId`: a managed account again; `add`: another account (#2885). */
  'agents.signInStart': { params: { runtime: string } | { runtime: string; accountId: string } | { runtime: string; add: true }; result: SignInChange };
  'agents.signInCancel': { params: { sessionId: string }; result: SignInChange };
  'agents.signInSubmitCode': { params: { sessionId: string; code: string }; result: SignInChange };
  'agents.rename': { params: { runtime: string; accountId: string; label: string }; result: AgentAccountChange };
  'agents.setPaused': { params: { runtime: string; accountId: string; paused: boolean }; result: AgentAccountChange };
  /** Signs the account out for good: its folder and, on macOS, its keychain items are deleted. */
  'agents.remove': { params: { runtime: string; accountId: string }; result: AgentAccountChange };
}

/**
 * The sign-in pages each AI's login program may send the person to: the renderer opens only such a link. A copy of the
 * daemon's `SIGN_IN_ORIGINS` (`@byok-sdk/device` does not load in the renderer); the Host test keeps them equal.
 */
export const AGENT_SIGN_IN_ORIGINS: Readonly<Record<string, readonly string[]>> = {
  claude: ['https://claude.ai', 'https://console.anthropic.com', 'https://platform.claude.com'],
  codex: ['https://auth.openai.com'],
  agy: ['https://accounts.google.com'],
};

export const AGENTS_DOMAIN = {
  renderer: ['agents.view', 'agents.signInStart', 'agents.signInCancel', 'agents.signInSubmitCode', 'agents.rename', 'agents.setPaused', 'agents.remove'],
  main: [],
  shellToHost: [],
} as const satisfies BridgeDomain<AgentsMethods>;
