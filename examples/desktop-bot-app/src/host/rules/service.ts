/** What the owner allows for good, as Settings shows it. The rules themselves are rows of the Host. */
import { type Cursor, BotError, Ear, botId } from '@byok-sdk/bot-collaboration/next';
import { type Rule, connectionOf } from '@byok-sdk/bot-collaboration/next/rules';
import { ExtensionError, type Offered } from '@byok-sdk/host/extensions';
import { z } from 'zod';
import type { MethodHandlers } from '../../bridge/domain.ts';
import type { AddStandingRuleParams, RemoveStandingRuleParams, RulesMethods } from '../../bridge/domains/rules.ts';
import { BridgeError } from '../../bridge/protocol.ts';
import { type BotsHost, OWNER, mainThread } from '../bots/contract.ts';
import type { StandingRule } from '../store/types.ts';

const addSchema = z.strictObject({ botId: z.string().min(1).nullable(), action: z.string().min(1) });
const removeSchema = z.strictObject({ id: z.string().min(1) });

function addParams(raw: unknown): AddStandingRuleParams {
  const parsed = addSchema.safeParse(raw);
  if (!parsed.success) throw new BridgeError('invalid_params', 'rules.add takes { botId: string | null, action: string }');
  return parsed.data;
}

function removeParams(raw: unknown): RemoveStandingRuleParams {
  const parsed = removeSchema.safeParse(raw);
  if (!parsed.success) throw new BridgeError('invalid_params', 'rules.remove takes { id }');
  return parsed.data;
}

export interface StandingRulesOptions {
  readonly host: Pick<BotsHost, 'tenant' | 'runs' | 'turns' | 'views' | 'command'>;
  /** The names of the actions that the owner may allow for good. */
  readonly repeatable: readonly string[];
}

/**
 * The owner allows an action for one Bot or for all, and takes it back. A Bot has no tool for this: it can only propose
 * a rule on a card.
 */
export class StandingRulesService {
  readonly #host: StandingRulesOptions['host'];
  readonly #repeatable: ReadonlySet<string>;

  constructor({ host, repeatable }: StandingRulesOptions) {
    this.#host = host;
    this.#repeatable = new Set(repeatable);
  }

  readonly handlers: MethodHandlers<RulesMethods> = {
    'rules.list': () => this.#list(),
    'rules.add': raw => this.#add(addParams(raw)),
    'rules.remove': async raw => ({ removed: await this.#remove(removeParams(raw).id) }),
  };

  /** Those that hold now, the oldest first. A rule for an action that has changed since then is not one of them. */
  async #list(): Promise<StandingRule[]> {
    return (await this.#rules())
      .filter(rule => {
        const offered = this.#offered(rule.action);
        return offered !== null && offered.definition.repeatable && offered.contract === rule.allowed;
      })
      .map(viewOf)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  async #add({ botId: bot, action: name }: AddStandingRuleParams): Promise<StandingRule> {
    const offered = this.#repeatable.has(name) ? this.#offered(name) : null;
    // Nobody says here which account the owner means.
    if (offered === null || !offered.definition.repeatable || offered.definition.connector !== null) {
      throw new BridgeError('invalid_params', `standing_rule_action_not_allowed: ${name} cannot be allowed for good`);
    }
    const action = { name, contract: offered.contract, repeatable: true };
    if (bot !== null) await this.#checkBot(bot);
    const scope = bot === null ? { kind: 'all' } as const : { kind: 'bot', bot: botId(bot) } as const;
    const target = { kind: 'no_account' } as const;
    await this.#host.command({ intent: { kind: 'allow', by: OWNER, scope, action, target } });
    const id = idOf({ scope, action: name, target });
    const added = (await this.#rules()).find(rule => idOf(rule) === id);
    if (added === undefined) throw new Error(`The rule for ${name} was taken back at once`);
    return viewOf(added);
  }

  async #remove(id: string): Promise<boolean> {
    const rule = (await this.#rules()).find(other => idOf(other) === id);
    if (rule === undefined) return false;
    const { scope, action, target } = rule;
    await this.#host.command({ intent: { kind: 'revoke', by: OWNER, scope, action, connection: connectionOf(target) } });
    return true;
  }

  /** `null` for an action that this Host does not have, for example without the watches. */
  #offered(name: string): Offered | null {
    const { follower } = this.#host.runs;
    if (!(follower instanceof Ear)) throw new Error('The runs of this Host do not belong to Bots');
    try {
      return follower.registry.action(name);
    } catch (error) {
      if (error instanceof ExtensionError) return null;
      throw error;
    }
  }

  async #checkBot(id: string): Promise<void> {
    const { tenant, turns, views } = this.#host;
    const bot = botId(id);
    try {
      await views.thread(tenant, OWNER, mainThread(bot));
    } catch (error) {
      if (!(error instanceof BotError)) throw error;
      throw new BridgeError('invalid_params', `Bot ${id} not found`);
    }
    if ((await turns.bots.bot(tenant, bot))?.standing === 'archived') throw new BridgeError('invalid_params', `Bot ${id} is archived`);
  }

  async #rules(): Promise<readonly Rule[]> {
    const rules: Rule[] = [];
    let after: Cursor | null = null;
    do {
      const page = await this.#host.views.rules(this.#host.tenant, OWNER, after === null ? {} : { after });
      rules.push(...page.items);
      after = page.next;
    } while (after !== null);
    return rules;
  }
}

/** The key of a rule: the owner has one for each scope, action and account. The window gives it back as it is. */
function idOf({ scope, action, target }: Pick<Rule, 'scope' | 'action' | 'target'>): string {
  return JSON.stringify([scope.kind === 'bot' ? scope.bot : null, action, connectionOf(target)]);
}

function viewOf(rule: Rule): StandingRule {
  return { id: idOf(rule), botId: rule.scope.kind === 'bot' ? rule.scope.bot : null, action: rule.action, createdAt: rule.changedAt };
}
