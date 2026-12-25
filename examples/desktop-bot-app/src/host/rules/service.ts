import { PROPOSE_RULE_ACTION, type CardStart, type ProposeRuleDraft } from '@byok-sdk/bot-collaboration/host-kit';
import { WATCH_ACTIONS } from '@byok-sdk/watch-worker/contract';
import type { Json } from '@byok-sdk/server/execution-core';
import { z } from 'zod';
import type { AddStandingRuleParams, RemoveStandingRuleParams } from '../../bridge/domains/rules.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { CREATE_BOT_ACTION } from '../conversation/create-bot-guidance.ts';
import type { CardPort } from '../k8/conversation.ts';
import { StoreConflictError, type HostStore } from '../store/store.ts';
import type { StandingRule } from '../store/types.ts';
import { CLOUDFLARE_PUT_SECRET } from '../watch/service.ts';

const ACTION_MAX_LENGTH = 128;

/**
 * Single authoritative allowlist of actions that may ever be stored or matched as standing auto-confirm rules.
 * Extension actions, wildcards, `remote_setup`, and `propose_rule` are never allowlisted in 0.54 (#3214, #3217).
 */
export const STANDING_RULE_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  CREATE_BOT_ACTION,
  CLOUDFLARE_PUT_SECRET,
  ...WATCH_ACTIONS,
]);

export function isStandingRuleAllowedAction(action: string): boolean {
  return STANDING_RULE_ALLOWED_ACTIONS.has(action);
}

const addRuleSchema = z.strictObject({
  botId: z.string().refine(value => value.trim() !== '').nullable(),
  action: z.string().min(1).max(ACTION_MAX_LENGTH).refine(
    value => !/\s/.test(value) && value !== PROPOSE_RULE_ACTION && isStandingRuleAllowedAction(value),
  ),
});
const removeRuleSchema = z.strictObject({ id: z.string().min(1) });

export function addRuleParams(raw: unknown): AddStandingRuleParams {
  const parsed = addRuleSchema.safeParse(raw);
  if (!parsed.success) throw new BridgeError('invalid_params', 'rules.add takes { botId: string | null, action: string }');
  return parsed.data;
}

export function removeRuleParams(raw: unknown): RemoveStandingRuleParams {
  const parsed = removeRuleSchema.safeParse(raw);
  if (!parsed.success) throw new BridgeError('invalid_params', 'rules.remove takes { id }');
  return parsed.data;
}

/**
 * Single owner-side service for standing auto-confirm rules (ADR-0084).
 * Backed directly by `HostStore`'s `standing_rules` table (schema 17); never exposed to Bots as a tool.
 */
export class StandingRulesService {
  readonly #store: HostStore;
  readonly #changed: () => void;

  constructor(store: HostStore, changed: () => void) {
    this.#store = store;
    this.#changed = changed;
  }

  list(): StandingRule[] {
    return this.#store.standingRules();
  }

  add(input: AddStandingRuleParams): StandingRule {
    if (!isStandingRuleAllowedAction(input.action)) {
      throw new BridgeError('invalid_params', `standing_rule_action_not_allowed: Standing rules are not allowed for ${input.action}`);
    }
    let rule: StandingRule;
    try {
      rule = this.#store.addStandingRule(input);
    } catch (error) {
      if (error instanceof StoreConflictError) throw new BridgeError('invalid_params', error.message);
      throw error;
    }
    this.#changed();
    return rule;
  }

  remove(id: string): boolean {
    const removed = this.#store.removeStandingRule(id);
    if (removed) this.#changed();
    return removed;
  }

  /** Synchronous lookup called by K8 when staging a `confirmable_action` card. Enforces the unified allowlist fail-closed. */
  match(botId: string, action: string): string | undefined {
    if (!isStandingRuleAllowedAction(action)) return undefined;
    return this.#store.matchingStandingRule(botId, action)?.id;
  }
}

export interface StandingRuleConnectorDeps {
  readonly rules: StandingRulesService;
  readonly changed: () => void;
  readonly closed: () => boolean;
}

/**
 * Card connector for owner-confirmed `propose_rule` cards (ADR-0084).
 * Runs only after K8's owner-only `decide(cardId, 'confirmed')`, binds the rule to K8's authoritative card owner
 * `botId` (never a wildcard), and settles with `{ rule }`.
 */
export function standingRuleConnector(
  deps: StandingRuleConnectorDeps,
  port: CardPort,
): (card: CardStart, signal: AbortSignal) => boolean {
  return (card, signal) => {
    if (card.action !== PROPOSE_RULE_ACTION) return false;
    const run = async (): Promise<{ result: Json } | { error: string }> => {
      if (deps.closed() || signal.aborted) return { error: 'cancelled: Card was cancelled before rule creation' };
      const owner = port.owner(card.id);
      if (!owner) return { error: 'bot_archived: Cannot add standing rule for an archived or unknown Bot' };
      const draft = card.draft as unknown as ProposeRuleDraft;
      if (!isStandingRuleAllowedAction(draft.action)) {
        return { error: `standing_rule_action_not_allowed: Standing rules are not allowed for ${draft.action}` };
      }
      const rule = deps.rules.add({ botId: owner.botId, action: draft.action });
      return { result: { rule } as unknown as Json };
    };
    void run()
      .catch((error: unknown): { error: string } => ({
        error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
      }))
      .then(async outcome => {
        if (deps.closed() || signal.aborted) return;
        await port.settle(card.id, outcome);
        deps.changed();
      })
      .catch((error: unknown) => {
        console.error(`Standing rule proposal card ${card.id} could not settle:`, error);
      });
    return true;
  };
}
