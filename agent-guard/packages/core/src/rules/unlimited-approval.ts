import { defineRule } from './types.js';

/**
 * Rule 7 — an unlimited allowance was granted.
 *
 * The classic drain primitive: one anodyne-looking call that hands a spender
 * the whole balance, for ever.
 */
export const unlimitedApproval = defineRule('unlimited-approval', (ctx) => {
  const unlimited = ctx.derived.grantedApprovals.filter((a) => a.isUnlimited);
  if (unlimited.length === 0) return null;

  const blocking = ctx.policy.approvals.block_unlimited;
  return {
    rule: 'unlimited-approval',
    severity: blocking ? 'block' : 'escalate',
    message: `transaction grants ${unlimited.length} unlimited allowance(s): ${unlimited
      .map((a) => `${a.token} -> ${a.spender}`)
      .join(', ')}`,
    detail: {
      blockUnlimited: blocking,
      approvals: unlimited.map((a) => ({
        token: a.token,
        spender: a.spender,
        amount: a.amount,
        kind: a.kind ?? 'erc20',
      })),
    },
  };
});
