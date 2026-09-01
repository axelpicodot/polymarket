import { lower } from '../context.js';
import { defineRule } from './types.js';

/**
 * Rule 6 — which contracts this execution is allowed to touch.
 *
 * Three checks share this rule because they answer the same question ("is this
 * code allowed to run on the agent's behalf?"):
 *
 *  - a contract on `denylists.contracts` always blocks;
 *  - with `block_unknown_contracts`, any contract reached during execution —
 *    including through delegatecall, and including approval spenders — must be
 *    on `allowlists.contracts` or `allowlists.tokens`;
 *  - a token moved must be on `allowlists.tokens` when that list is defined.
 */
export const contractAllowlist = defineRule('contract-allowlist', (ctx) => {
  const { policy, derived } = ctx;

  const touched = new Set<`0x${string}`>([
    ...derived.contracts,
    ...derived.grantedApprovals.map((a) => lower(a.spender)),
  ]);

  const deniedList = new Set(policy.denylists.contracts.map(lower));
  const denied = [...touched].filter((c) => deniedList.has(c));
  if (denied.length > 0) {
    return {
      rule: 'contract-allowlist',
      severity: 'block',
      message: `execution touches denylisted contract(s): ${denied.join(', ')}`,
      detail: { reason: 'denylisted-contract', contracts: denied },
    };
  }

  const tokenList = policy.allowlists.tokens;
  if (tokenList !== undefined) {
    const allowedTokens = new Set(tokenList.map(lower));
    const unknownTokens = [
      ...new Set(
        [
          ...derived.outflows.map((m) => m.asset),
          ...derived.inflows.map((m) => m.asset),
          ...derived.grantedApprovals.map((a) => lower(a.token)),
        ].filter((a): a is `0x${string}` => a !== 'native'),
      ),
    ].filter((t) => !allowedTokens.has(lower(t)));

    if (unknownTokens.length > 0) {
      return {
        rule: 'contract-allowlist',
        severity: 'block',
        message: `transaction moves token(s) outside the token allowlist: ${unknownTokens.join(', ')}`,
        detail: { reason: 'unknown-token', tokens: unknownTokens },
      };
    }
  }

  if (!policy.behaviour.block_unknown_contracts) return null;
  const contractList = policy.allowlists.contracts;
  if (contractList === undefined) return null;

  const allowed = new Set([...contractList.map(lower), ...(tokenList ?? []).map(lower)]);
  const unknown = [...touched].filter((c) => !allowed.has(c));
  if (unknown.length === 0) return null;

  return {
    rule: 'contract-allowlist',
    severity: 'block',
    message: `execution touches ${unknown.length} contract(s) outside the allowlist: ${unknown.join(', ')}`,
    detail: { reason: 'unknown-contract', contracts: unknown },
  };
});
