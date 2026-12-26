import { stateOf } from '@byok-sdk/bot-collaboration';
import {
  NO_ACCOUNT_TARGET,
  PROPOSE_RULE_ACTION,
  type StandingRuleScope,
  type StandingRuleTarget,
  type StoredStandingRule,
  activeStandingRules,
  allowStoredStandingRule,
  defaultActionDigest,
  matchStoredStandingRule,
  revokeStoredStandingRule,
} from '@byok-sdk/bot-collaboration/host-kit';
import type { HostLedger } from '@byok-sdk/host/node';
import { z } from 'zod';
import type { AddStandingRuleParams, RemoveStandingRuleParams } from '../../bridge/domains/rules.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { CREATE_BOT_ACTION } from '../conversation/create-bot-guidance.ts';
import type { HostStore } from '../store/store.ts';
import type { StandingRule } from '../store/types.ts';

const ACTION_MAX_LENGTH = 128;

/**
 * Core allowlist of built-in actions that may be stored or matched as standing auto-confirm rules without plugins.
 * Composable plugins (such as the optional watch plugin) register their additional actions via `StandingRulesService`
 * composition (`F4`). Extension actions, wildcards, `remote_setup`, and `propose_rule` are never allowlisted (#3214, #3217).
 */
export const STANDING_RULE_ALLOWED_ACTIONS: ReadonlySet<string> = new Set([
  CREATE_BOT_ACTION,
]);

export function isStandingRuleAllowedAction(action: string, extraAllowedActions?: ReadonlySet<string>): boolean {
  return STANDING_RULE_ALLOWED_ACTIONS.has(action) || (extraAllowedActions?.has(action) ?? false);
}

const removeRuleSchema = z.strictObject({ id: z.string().min(1) });

export function addRuleParams(
  raw: unknown,
  isAllowed: (action: string) => boolean = isStandingRuleAllowedAction,
): AddStandingRuleParams {
  const schema = z.strictObject({
    botId: z.string().refine(value => value.trim() !== '').nullable(),
    action: z.string().min(1).max(ACTION_MAX_LENGTH).refine(
      value => !/\s/.test(value) && value !== PROPOSE_RULE_ACTION && isAllowed(value),
    ),
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new BridgeError('invalid_params', 'rules.add takes { botId: string | null, action: string }');
  return parsed.data;
}

export function removeRuleParams(raw: unknown): RemoveStandingRuleParams {
  const parsed = removeRuleSchema.safeParse(raw);
  if (!parsed.success) throw new BridgeError('invalid_params', 'rules.remove takes { id }');
  return parsed.data;
}

/** Narrow Bot row-store port backing `StandingRulesService` (`k8.rule` in `extension_rows`, ADR-0084 D2). */
export interface StandingRuleBotPort {
  standingRules(owner?: string): StoredStandingRule[];
  allowRule(input: {
    readonly scope: StandingRuleScope;
    readonly action: string;
    readonly actionDigest?: string;
    readonly target?: StandingRuleTarget;
  }): Promise<StoredStandingRule>;
  revokeRule(ruleId: string): Promise<boolean>;
}

/** Builds a `StandingRuleBotPort` directly over a `HostLedger` (`k8.rule` rows) for isolated tests. */
export function standingRulePortFromLedger(ledger: HostLedger, now: () => number = Date.now, owner = 'owner'): StandingRuleBotPort {
  return {
    standingRules: (forOwner = owner) => activeStandingRules(stateOf(ledger.snapshot().application), forOwner),
    allowRule: async input => ledger.transaction(s => allowStoredStandingRule(
      stateOf(s.application),
      {
        owner,
        scope: input.scope,
        action: input.action,
        actionDigest: input.actionDigest === undefined ? defaultActionDigest(input.action) : input.actionDigest,
        target: input.target === undefined ? NO_ACCOUNT_TARGET : input.target,
        now: now(),
      },
    )),
    revokeRule: async ruleId => ledger.transaction(s => revokeStoredStandingRule(stateOf(s.application), ruleId, now())),
  };
}

function projectStandingRule(rule: StoredStandingRule): StandingRule {
  return {
    id: rule.id,
    botId: rule.scope.scope === 'bot' ? rule.scope.botId : null,
    action: rule.action,
    createdAt: rule.createdAt,
  };
}

/**
 * Single owner-side service for standing auto-confirm rules (ADR-0084, #3524 Step 4b).
 * Backed directly by K8's Bot row store (`k8.rule` in `extension_rows`); never exposed to Bots as a tool.
 * `propose_rule` and `ApproveAlways` commit their rule rows atomically inside `BotCollaboration.decide()`.
 */
export class StandingRulesService {
  readonly #store: HostStore;
  readonly #changed: () => void;
  readonly #extraAllowedActions: ReadonlySet<string>;
  #bot: StandingRuleBotPort | undefined;

  constructor(
    store: HostStore,
    changed: () => void,
    extraAllowedActions?: Iterable<string>,
    bot?: StandingRuleBotPort,
  ) {
    this.#store = store;
    this.#changed = changed;
    this.#extraAllowedActions = extraAllowedActions ? new Set(extraAllowedActions) : new Set();
    this.#bot = bot;
  }

  /** Binds K8's Bot row store once the K8 domain opens. */
  bindBot(bot: StandingRuleBotPort): void {
    this.#bot = bot;
  }

  get hasBot(): boolean {
    return this.#bot !== undefined;
  }

  #requireBot(): StandingRuleBotPort {
    if (!this.#bot) throw new Error('StandingRulesService is not bound to BotCollaboration yet');
    return this.#bot;
  }

  isAllowed(action: string): boolean {
    return isStandingRuleAllowedAction(action, this.#extraAllowedActions);
  }

  list(): StandingRule[] {
    return this.#requireBot()
      .standingRules()
      .filter(rule => this.isAllowed(rule.action))
      .map(projectStandingRule)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async add(input: AddStandingRuleParams): Promise<StandingRule> {
    if (!this.isAllowed(input.action)) {
      throw new BridgeError('invalid_params', `standing_rule_action_not_allowed: Standing rules are not allowed for ${input.action}`);
    }
    if (input.botId !== null) {
      const bot = this.#store.bots().find(candidate => candidate.id === input.botId);
      if (!bot) throw new BridgeError('invalid_params', `Bot ${input.botId} not found`);
      if (bot.archived) throw new BridgeError('invalid_params', `Bot ${input.botId} is archived`);
    }
    const stored = await this.#requireBot().allowRule({
      scope: input.botId === null ? { scope: 'all' } : { scope: 'bot', botId: input.botId },
      action: input.action,
    });
    this.#changed();
    return projectStandingRule(stored);
  }

  async remove(id: string): Promise<boolean> {
    const removed = await this.#requireBot().revokeRule(id);
    if (removed) this.#changed();
    return removed;
  }

  /** Synchronous lookup called by K8 when staging a `confirmable_action` card. Enforces the unified allowlist fail-closed. */
  match(
    botId: string,
    action: string,
    actionDigest?: string,
    target?: StandingRuleTarget,
    storedRules?: Readonly<Record<string, StoredStandingRule>>,
  ): string | undefined {
    if (!this.isAllowed(action)) return undefined;
    let record: Record<string, StoredStandingRule>;
    if (storedRules !== undefined) {
      record = { ...storedRules };
    } else {
      const rules = this.#requireBot().standingRules();
      record = {};
      for (const rule of rules) record[rule.id] = rule;
    }
    return matchStoredStandingRule(
      { standingRules: record },
      'owner',
      botId,
      action,
      actionDigest === undefined ? defaultActionDigest(action) : actionDigest,
      target === undefined ? NO_ACCOUNT_TARGET : target,
    )?.id;
  }
}
