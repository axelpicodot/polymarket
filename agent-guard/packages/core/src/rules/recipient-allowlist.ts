import { lower } from '../context.js';
import { defineRule } from './types.js';

/**
 * Rule 4 — every address receiving funds must be on the allowlist.
 *
 * The allowlist is enforced as soon as the key exists in the policy. An empty
 * list therefore means "nobody", which is an explicit choice, not a mistake.
 *
 * This is the rule that catches address poisoning: a look-alike address is a
 * different address.
 */
export const recipientAllowlist = defineRule('recipient-allowlist', (ctx) => {
  const allowed = ctx.policy.allowlists.recipients;
  if (allowed === undefined) return null;

  const set = new Set(allowed.map(lower));
  // A recipient that is a contract the policy explicitly allows calling is
  // still a recipient; it must be listed as such to receive value.
  const unknown = ctx.derived.outflowRecipients.filter((r) => !set.has(r));
  if (unknown.length === 0) return null;

  return {
    rule: 'recipient-allowlist',
    severity: 'block',
    message: `funds leave the wallet toward ${unknown.length} address(es) that are not on the recipient allowlist: ${unknown.join(', ')}`,
    detail: { unknownRecipients: unknown, allowlistSize: set.size },
  };
});
