import { defineRule, usd } from './types.js';

/**
 * Rule 3 — trailing 1h / 24h spend, this transaction included.
 *
 * The cumulative figures arrive through `SpendState`; the rule never queries
 * anything. This is what catches a drain split into under-the-cap slices.
 */
export const rollingWindowCap = defineRule('rolling-window-cap', (ctx) => {
  const { per_hour_usd, per_day_usd } = ctx.policy.limits;
  const { outflowUsd, unpricedOutflows } = ctx.derived;
  const { spentLastHourUsd, spentLastDayUsd } = ctx.state;

  if (per_hour_usd === undefined && per_day_usd === undefined) return null;

  if (unpricedOutflows.length > 0) {
    return {
      rule: 'rolling-window-cap',
      severity: 'escalate',
      message: 'transaction contains unpriced outflows — rolling spend cannot be checked',
      detail: {
        perHourUsd: per_hour_usd ?? null,
        perDayUsd: per_day_usd ?? null,
        spentLastHourUsd,
        spentLastDayUsd,
      },
    };
  }

  const amount = outflowUsd ?? 0;

  if (per_hour_usd !== undefined && spentLastHourUsd + amount > per_hour_usd) {
    return {
      rule: 'rolling-window-cap',
      severity: 'block',
      message: `hourly spend would reach ${usd(spentLastHourUsd + amount)}, above the ${usd(per_hour_usd)} limit`,
      detail: { window: '1h', limit: per_hour_usd, alreadySpent: spentLastHourUsd, thisTx: amount, projected: spentLastHourUsd + amount },
    };
  }

  if (per_day_usd !== undefined && spentLastDayUsd + amount > per_day_usd) {
    return {
      rule: 'rolling-window-cap',
      severity: 'block',
      message: `daily spend would reach ${usd(spentLastDayUsd + amount)}, above the ${usd(per_day_usd)} limit`,
      detail: { window: '24h', limit: per_day_usd, alreadySpent: spentLastDayUsd, thisTx: amount, projected: spentLastDayUsd + amount },
    };
  }

  return null;
});
