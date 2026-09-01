import { defineRule, usd } from './types.js';

/**
 * Rule 2 — total value leaving the wallet in this single transaction.
 *
 * An outflow we cannot price is not a zero-dollar outflow: it escalates.
 */
export const perTransactionCap = defineRule('per-transaction-cap', (ctx) => {
  const cap = ctx.policy.limits.per_transaction_usd;
  const { outflowUsd, unpricedOutflows, outflows } = ctx.derived;

  if (unpricedOutflows.length > 0) {
    return {
      rule: 'per-transaction-cap',
      severity: 'escalate',
      message: `transaction moves ${unpricedOutflows.length} asset(s) with no available price — value cannot be checked against the cap`,
      detail: {
        cap: cap ?? null,
        unpricedAssets: unpricedOutflows.map((m) => ({
          asset: m.asset,
          symbol: m.symbol,
          amount: m.amount,
        })),
      },
    };
  }

  if (cap === undefined || outflowUsd === null) return null;
  if (outflowUsd <= cap) return null;

  return {
    rule: 'per-transaction-cap',
    severity: 'block',
    message: `transaction moves ${usd(outflowUsd)} out of the wallet, above the ${usd(cap)} per-transaction cap`,
    detail: {
      cap,
      outflowUsd,
      movements: outflows.map((m) => ({ asset: m.asset, symbol: m.symbol, amount: m.amount, usdValue: m.usdValue })),
    },
  };
});
