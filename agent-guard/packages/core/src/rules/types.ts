import type { RuleContext } from '../context.js';
import type { RuleViolation } from '../types.js';

/** A rule sees only its context. It knows nothing about the other rules. */
export type Rule = (ctx: RuleContext) => RuleViolation | null;

export interface NamedRule {
  name: string;
  run: Rule;
}

export function defineRule(name: string, run: Rule): NamedRule {
  return { name, run };
}

export function usd(n: number): string {
  return `$${n.toFixed(2)}`;
}
