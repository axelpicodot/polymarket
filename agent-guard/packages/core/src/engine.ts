/**
 * The rules engine.
 *
 * `evaluate` is a pure function: same inputs, same decision, for ever. No
 * database, no network, no implicit clock. That is what makes a past decision
 * replayable and the rule set exhaustively testable.
 */
import { buildContext } from './context.js';
import type { Policy } from './policy.js';
import { RULES } from './rules/index.js';
import type { NamedRule } from './rules/types.js';
import type { Decision, RuleViolation, SimulationResult, SpendState, UnsignedTx, Verdict } from './types.js';

/** Highest severity wins; no rule can cancel another rule's verdict. */
export function aggregate(violations: readonly RuleViolation[]): Verdict {
  if (violations.some((v) => v.severity === 'block')) return 'block';
  if (violations.length > 0) return 'escalate';
  return 'allow';
}

export function evaluate(
  tx: UnsignedTx,
  simulation: SimulationResult,
  policy: Policy,
  spendState: SpendState,
  rules: readonly NamedRule[] = RULES,
): Decision {
  const ctx = buildContext(tx, simulation, policy, spendState);

  const violations: RuleViolation[] = [];
  for (const rule of rules) {
    const violation = rule.run(ctx);
    if (violation) violations.push(violation);
  }

  return {
    verdict: aggregate(violations),
    violations,
    simulation,
    evaluatedAt: spendState.now,
  };
}

/** Convenience for callers that hold a stored decision and want it re-run. */
export interface ReplayInput {
  tx: UnsignedTx;
  simulation: SimulationResult;
  policy: Policy;
  spendState: SpendState;
}

export function replay(input: ReplayInput): Decision {
  return evaluate(input.tx, input.simulation, input.policy, input.spendState);
}

export type { Policy };
