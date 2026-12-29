/** What the work of one root may use, and what it has used. */
import { runId } from '@byok-sdk/kernel';
import { DEFAULT_LIMITS, type Limits, type Thread, UnfitError, isExhausted, spentBy, toLimits } from '../../rules/index.js';
import { endOfRun, endedWith, mustAsk, theOne, written } from '../support/asked.js';
import {
  type Compare, type Comparison, type NotPorted, type PolicyRow, type Recorded, type Table, rowOf, words,
} from '../support/recorded.js';
import { plainThread, rootOf, rootWords, runningTurn } from '../support/rows.js';

const COST: NotPorted = { notPorted: 'cost limits' };

type RootCase<Rest, Result = unknown> = Recorded<{ readonly root: string; readonly rest: Rest }, Result>;

const NO_LIMITS: Limits = { ms: null, tokens: null };

export function limitsOf(policy: PolicyRow | null | undefined, missing: Limits): Limits {
  return policy ? toLimits({ ms: policy.maxDurationMs ?? null, tokens: policy.maxTokens ?? null }) : missing;
}

function exhausted(
  { args: { root, rest: [policy, now] }, before, result }: RootCase<readonly [PolicyRow | null, number], boolean>,
): Comparison | NotPorted {
  if (policy?.maxCost !== undefined) return COST;
  return {
    recorded: () => words(result),
    here: () => words(isExhausted(rootOf(root, before.budgets?.[root]), limitsOf(policy, NO_LIMITS), now)),
  };
}

function spent({ args: { root, rest: [now] }, before, result }: RootCase<readonly [number], { durationMs: number; tokens: number }>): Comparison {
  return {
    recorded: () => words(result.durationMs, result.tokens),
    here: () => {
      const { ms, tokens } = spentBy(rootOf(root, before.budgets?.[root]), now);
      return words(ms, tokens);
    },
  };
}

function reserve({ args: { root, rest: [run, now] }, before, after }: RootCase<readonly [string, number]>): Comparison | NotPorted {
  if (before.budgets?.[root]?.active?.[run] !== undefined) return { notPorted: 'a run that starts twice' };
  const thread: Thread = { ...plainThread('t', 'owner'), running: { ...runningTurn(run, root), claimedAt: null } };
  return {
    recorded: () => rootWords(rootOf(root, rowOf(after.budgets, root))),
    here: () => rootWords(theOne(mustAsk({ kind: 'claimed', thread, root: rootOf(root, before.budgets?.[root]), run: runId(run) }, now), 'root')),
  };
}

/** The end of a run, with what it used. */
function settle(recorded: RootCase<readonly [string, { readonly durationMs?: number; readonly tokens?: number }?]>): Comparison {
  const { rule, args: { root: id, rest: [run, used] }, before, after } = recorded;
  const root = rootOf(id, before.budgets?.[id]);
  const end = endOfRun({ ...plainThread('t', 'owner'), running: runningTurn(run, id) }, endedWith({ kind: 'cancelled' }, {
    used: rule === 'settleRootBudget' ? { ms: used?.durationMs ?? null, tokens: used?.tokens ?? 0 } : null,
  }), { root });
  return {
    recorded: () => rootWords(rootOf(id, rowOf(after.budgets, id))),
    here: () => {
      if (before.budgets?.[id]?.active?.[run] !== undefined) return rootWords(theOne(mustAsk(end, 0), 'root'));
      // A run that was settled before does not run any more.
      const [changed] = written(mustAsk({ ...end, thread: { ...end.thread, running: null } }, 0), 'root');
      return rootWords(changed ?? root);
    },
  };
}

function policy({ args: [given], result, error }: Recorded<readonly [(PolicyRow | null)?], PolicyRow>): Comparison | NotPorted {
  if (given?.maxCost !== undefined) return COST;
  return {
    recorded: () => error === undefined ? words(result.maxDurationMs, result.maxTokens) : 'out of range',
    here: () => {
      try {
        const { ms, tokens } = limitsOf(given, DEFAULT_LIMITS);
        return words(ms, tokens);
      } catch (unfit) {
        if (unfit instanceof UnfitError) return 'out of range';
        throw unfit;
      }
    },
  };
}

export const BUDGETS: Table<Compare> = {
  rootBudgetExhausted: exhausted,
  rootBudgetSpent: spent,
  reserveRootBudget: reserve,
  releaseRootBudget: settle,
  settleRootBudget: settle,
  rootBudgetPolicy: policy,
};
