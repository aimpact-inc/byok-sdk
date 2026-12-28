import {
  ACCOUNT_LABEL_MAX,
  RuntimeAccountStoreError,
  type RuntimeAccounts,
} from '@byok-sdk/device';
import { z } from 'zod';
import type { AgentsMethods } from '../../bridge/domains/agents.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import type { AgentAccountChange, AgentsView } from './types.ts';

const runtimeId = z.string().min(1).max(64);
const sessionId = z.string().min(1).max(128);
const accountId = z.uuid();
/** A code a browser shows for a login program to finish with: printable, one line. */
const code = z.string().trim().regex(/^[\x21-\x7e]{1,512}$/);

function params<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new BridgeError('invalid_params', 'Invalid sign-in parameters');
  return result.data;
}

/** The daemon's accounts (ADR-066) as Settings › AI accounts shows them: the default sign-in first, then managed ones. */
export function agentsView(accounts: Pick<RuntimeAccounts, 'view'>): AgentsView {
  return {
    runtimes: accounts.view().map(entry => ({
      runtime: entry.runtime,
      multiple: entry.multiple,
      accounts: [
        { accountId: null, label: '', paused: false, signIn: entry.default.signIn },
        ...entry.accounts.map(account => ({
          accountId: account.id, label: account.label, paused: account.paused, signIn: account.signIn,
          ...(account.identity.email === undefined ? {} : { email: account.identity.email }),
        })),
      ],
      adding: entry.adding,
    })),
  };
}

/** Runs a change to a managed account; an account removed meanwhile answers `account_not_found`. */
async function accountChange(change: () => Promise<unknown>): Promise<AgentAccountChange> {
  try {
    await change();
    return { ok: true };
  } catch (error) {
    if (error instanceof RuntimeAccountStoreError && error.code === 'account_not_found') {
      return { ok: false, code: 'account_not_found', message: 'That account is gone' };
    }
    throw error;
  }
}

/**
 * The `agents` domain: one-button sign-in to each AI. The daemon runs the AI's own login program (ADR-066 D3) and
 * reports each phase; the Host only forwards the calls and tells the renderer when a sign-in changed.
 */
export function agentsDomain(context: Pick<HostContext, 'daemon' | 'changed'>): HostDomain<AgentsMethods> {
  const accounts = context.daemon.accounts;
  const unsubscribe = accounts.subscribe(() => context.changed());
  return {
    handlers: {
      'agents.view': () => agentsView(accounts),
      // No account: the AI's own default sign-in. `accountId`: sign a managed account in again. `add`: another account.
      'agents.signInStart': raw => {
        const parsed = params(z.union([
          z.strictObject({ runtime: runtimeId }),
          z.strictObject({ runtime: runtimeId, accountId }),
          z.strictObject({ runtime: runtimeId, add: z.literal(true) }),
        ]), raw);
        return accounts.signIn(parsed.runtime, 'accountId' in parsed ? { kind: 'account', id: parsed.accountId }
          : 'add' in parsed ? { kind: 'new' } : { kind: 'default' });
      },
      'agents.signInCancel': raw => accounts.cancelSignIn(params(z.strictObject({ sessionId }), raw).sessionId),
      'agents.signInSubmitCode': raw => {
        const parsed = params(z.strictObject({ sessionId, code }), raw);
        return accounts.submitSignInCode(parsed.sessionId, parsed.code);
      },
      'agents.rename': raw => {
        const parsed = params(z.strictObject({ runtime: runtimeId, accountId, label: z.string().max(ACCOUNT_LABEL_MAX) }), raw);
        return accountChange(() => accounts.rename(parsed.runtime, parsed.accountId, parsed.label));
      },
      'agents.setPaused': raw => {
        const parsed = params(z.strictObject({ runtime: runtimeId, accountId, paused: z.boolean() }), raw);
        return accountChange(() => accounts.setPaused(parsed.runtime, parsed.accountId, parsed.paused));
      },
      'agents.remove': raw => {
        const parsed = params(z.strictObject({ runtime: runtimeId, accountId }), raw);
        return accountChange(() => accounts.remove(parsed.runtime, parsed.accountId));
      },
    },
    // The daemon stops its login programs when it shuts down.
    close: async () => unsubscribe(),
  };
}

export async function createAgentsDomain(context: HostContext): Promise<HostDomain<AgentsMethods>> {
  return agentsDomain(context);
}
