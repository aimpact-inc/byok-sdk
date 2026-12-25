/** The Host side of the standing-rules bridge domain (`src/bridge/domains/rules.ts`, ADR-0084). */
import type { RulesMethods } from '../../bridge/domains/rules.ts';
import type { HostContext, HostDomain } from '../domains.ts';
import { addRuleParams, removeRuleParams } from './service.ts';

export async function createRulesDomain(context: HostContext): Promise<HostDomain<RulesMethods>> {
  return {
    handlers: {
      'rules.list': () => context.standingRules.list(),
      'rules.add': raw => context.standingRules.add(addRuleParams(raw, action => context.standingRules.isAllowed(action))),
      'rules.remove': raw => ({ removed: context.standingRules.remove(removeRuleParams(raw).id) }),
    },
  };
}
