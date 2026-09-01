import { lower } from '../context.js';
import { defineRule } from './types.js';

/**
 * Rule 5 — a denied address is involved. Always `block`, never overridable.
 *
 * Two independent sources are checked: the customer policy denylist, and the
 * externally-fed threat intelligence carried on the evaluation state. The
 * second is deliberately not part of the policy document.
 */
export const recipientDenylist = defineRule('recipient-denylist', (ctx) => {
  const denied = new Set(ctx.policy.denylists.recipients.map(lower));
  const threats = new Map(
    (ctx.state.threatAddresses ?? []).map((t) => [lower(t.address), t] as const),
  );

  const involved = new Set<string>([
    ...ctx.derived.outflowRecipients,
    ...ctx.derived.grantedApprovals.map((a) => lower(a.spender)),
    lower(ctx.tx.to),
  ]);

  const hits: Array<{ address: string; source: string; category?: string }> = [];
  for (const address of involved) {
    if (denied.has(address as `0x${string}`)) {
      hits.push({ address, source: 'policy-denylist' });
    }
    const threat = threats.get(address as `0x${string}`);
    if (threat) {
      hits.push({ address, source: threat.source, category: threat.category });
    }
  }

  if (hits.length === 0) return null;

  return {
    rule: 'recipient-denylist',
    severity: 'block',
    message: `transaction involves denied address(es): ${hits.map((h) => `${h.address} (${h.source})`).join(', ')}`,
    detail: { hits },
  };
});
