import type { SignInView } from '@byok-sdk/device';

export type { SignInChange, SignInError, SignInPhase, SignInView } from '@byok-sdk/device';

/**
 * One account of an AI: `accountId` null is the AI's own default sign-in (the one its app uses), a string a managed
 * account the daemon keeps in its own folder (ADR-066).
 */
export interface AgentAccountView {
  readonly accountId: string | null;
  /** The person's name for a managed account; empty until they give one (the app shows "Account N"). */
  readonly label: string;
  /** The email the account signed in with, so the person can tell accounts apart; absent for the default sign-in. */
  readonly email?: string;
  /** A paused account takes no new work. The default sign-in is never paused. */
  readonly paused: boolean;
  /** The latest sign-in of this account this Host run, until another starts. */
  readonly signIn: SignInView | null;
}

export interface AgentRuntimeAccounts {
  readonly runtime: string;
  /** Whether this AI runs several accounts side by side, so the page offers "add another account". */
  readonly multiple: boolean;
  /** The default sign-in first, then managed accounts in the person's order. */
  readonly accounts: readonly AgentAccountView[];
  /** The latest "add another account" sign-in; the account appears in `accounts` once it succeeded. */
  readonly adding: SignInView | null;
}

/** The result of renaming, pausing or removing a managed account. */
export type AgentAccountChange =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'account_not_found'; readonly message: string };

/** Every AI the app can sign in to by itself, with its accounts. */
export interface AgentsView {
  readonly runtimes: readonly AgentRuntimeAccounts[];
}
