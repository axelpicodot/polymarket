import { lower } from '../context.js';
import { defineRule, usd } from './types.js';

/**
 * Rule 10 — value leaves without anything meaningful coming back.
 *
 * A swap brings the other leg back. A drain does not. Dust returned by a
 * hostile contract does not count as a counterpart either, hence the ratio.
 */
export const COUNTERPART_RATIO = 0.5;

export const netOutflow = defineRule('net-outflow', (ctx) => {
  if (!ctx.policy.behaviour.escalate_net_outflow) return null;

  const { outflows, inflows, outflowUsd, inflowUsd, outflowRecipients } = ctx.derived;
  if (outflows.length === 0) return null;

  // A payment to an address the owner explicitly allowlisted is the intended
  // shape of "money goes out"; it is not a drainage signal.
  const allowed = new Set((ctx.policy.allowlists.recipients ?? []).map(lower));
  if (allowed.size > 0 && outflowRecipients.every((r) => allowed.has(r))) return null;

  if (inflows.length > 0) {
    if (outflowUsd === null || inflowUsd === null) return null; // rule 2 escalates on unpriced
    if (outflowUsd === 0) return null;
    if (inflowUsd >= outflowUsd * COUNTERPART_RATIO) return null;

    return {
      rule: 'net-outflow',
      severity: 'escalate',
      message: `wallet sends ${usd(outflowUsd)} and receives only ${usd(inflowUsd)} back`,
      detail: { outflowUsd, inflowUsd, ratio: inflowUsd / outflowUsd, threshold: COUNTERPART_RATIO, recipients: outflowRecipients },
    };
  }

  return {
    rule: 'net-outflow',
    severity: 'escalate',
    message: `wallet sends value to ${outflowRecipients.join(', ')} with nothing coming back`,
    detail: {
      outflowUsd,
      inflowUsd: 0,
      recipients: outflowRecipients,
      assets: outflows.map((m) => ({ asset: m.asset, symbol: m.symbol, amount: m.amount })),
    },
  };
});
