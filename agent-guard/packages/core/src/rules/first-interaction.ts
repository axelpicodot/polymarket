import { lower } from '../context.js';
import { defineRule } from './types.js';

/**
 * Rule 9 — first time this agent deals with this address.
 *
 * Never a block on its own: new counterparties are normal. It is a request for
 * a human look, and it composes with the other signals.
 */
export const firstInteraction = defineRule('first-interaction', (ctx) => {
  if (!ctx.policy.behaviour.escalate_first_interaction) return null;

  const known = new Set(ctx.state.knownCounterparties.map(lower));
  const candidates = new Set<`0x${string}`>([
    ...ctx.derived.outflowRecipients,
    ...ctx.derived.contracts,
    ...ctx.derived.grantedApprovals.map((a) => lower(a.spender)),
  ]);

  // Addresses the policy already vouches for are not "first contact".
  const vouched = new Set([
    ...(ctx.policy.allowlists.recipients ?? []).map(lower),
    ...(ctx.policy.allowlists.contracts ?? []).map(lower),
    ...(ctx.policy.allowlists.tokens ?? []).map(lower),
  ]);

  const fresh = [...candidates].filter((a) => !known.has(a) && !vouched.has(a));
  if (fresh.length === 0) return null;

  return {
    rule: 'first-interaction',
    severity: 'escalate',
    message: `first interaction with ${fresh.join(', ')}`,
    detail: { addresses: fresh, knownCount: known.size },
  };
});
