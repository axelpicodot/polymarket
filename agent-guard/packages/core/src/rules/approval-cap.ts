import { defineRule, usd } from './types.js';

/**
 * Rule 8 — the USD exposure an allowance creates.
 *
 * An allowance we cannot price is an allowance we cannot bound: escalate.
 */
export const approvalCap = defineRule('approval-cap', (ctx) => {
  const cap = ctx.policy.approvals.max_approval_usd;
  if (cap === undefined) return null;

  const approvals = ctx.derived.grantedApprovals;
  if (approvals.length === 0) return null;

  const unpriced = approvals.filter((a) => !a.isUnlimited && a.usdValue === null);
  if (unpriced.length > 0) {
    return {
      rule: 'approval-cap',
      severity: 'escalate',
      message: 'allowance exposure cannot be valued — no price available for the token',
      detail: {
        cap,
        approvals: unpriced.map((a) => ({ token: a.token, spender: a.spender, amount: a.amount })),
      },
    };
  }

  const over = approvals.filter((a) => a.isUnlimited || (a.usdValue ?? 0) > cap);
  if (over.length === 0) return null;

  return {
    rule: 'approval-cap',
    severity: 'block',
    message: `transaction grants allowance(s) above the ${usd(cap)} cap: ${over
      .map((a) => `${a.token} -> ${a.spender} (${a.isUnlimited ? 'unlimited' : usd(a.usdValue ?? 0)})`)
      .join(', ')}`,
    detail: {
      cap,
      approvals: over.map((a) => ({
        token: a.token,
        spender: a.spender,
        amount: a.amount,
        usdValue: a.isUnlimited ? null : a.usdValue,
        isUnlimited: a.isUnlimited,
      })),
    },
  };
});
