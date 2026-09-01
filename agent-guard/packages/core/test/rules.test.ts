import { describe, expect, it } from 'vitest';
import {
  approvalCap,
  contractAllowlist,
  evaluate,
  firstInteraction,
  netOutflow,
  perTransactionCap,
  recipientAllowlist,
  recipientDenylist,
  rollingWindowCap,
  simulationSuccess,
  unlimitedApproval,
  type Decision,
  type NamedRule,
  type Policy,
  type SimulationResult,
  type SpendState,
  type UnsignedTx,
} from '../src/index.js';
import {
  AGENT,
  ALICE,
  ALICE_LOOKALIKE,
  MALLORY,
  ROUTER,
  SPENDER,
  UNLIMITED,
  USDC,
  WETH,
  approval,
  makeTx,
  movement,
  policy,
  simulation,
  state,
} from './fixtures.js';

/** Run a single rule in isolation through the engine. */
function run(
  rule: NamedRule,
  args: { tx?: UnsignedTx; sim?: SimulationResult; pol?: Policy; st?: SpendState },
): Decision {
  return evaluate(
    args.tx ?? makeTx(),
    args.sim ?? simulation(),
    args.pol ?? policy(),
    args.st ?? state(),
    [rule],
  );
}

describe('rule 1 — simulation-success', () => {
  it('allows a successful simulation', () => {
    expect(run(simulationSuccess, {}).verdict).toBe('allow');
  });

  it('blocks a revert when block_on_simulation_failure is on', () => {
    const d = run(simulationSuccess, {
      sim: simulation({ success: false, revertReason: 'ERC20: transfer amount exceeds balance' }),
      pol: policy({ behaviour: { block_on_simulation_failure: true } }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.message).toContain('exceeds balance');
  });

  it('escalates a revert when the flag is off — never allows it', () => {
    const d = run(simulationSuccess, {
      sim: simulation({ success: false, revertReason: 'reverted' }),
      pol: policy({ behaviour: { block_on_simulation_failure: false } }),
    });
    expect(d.verdict).toBe('escalate');
  });

  it('blocks a simulation that never completed, even if flagged successful', () => {
    const d = run(simulationSuccess, {
      sim: simulation({ success: true, incomplete: true }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.incomplete).toBe(true);
  });
});

describe('rule 2 — per-transaction-cap', () => {
  const cap = { limits: { per_transaction_usd: 50 } };

  it('allows exactly at the cap', () => {
    const d = run(perTransactionCap, {
      pol: policy(cap),
      sim: simulation({ movements: [movement({ usdValue: 50 })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('blocks one cent over the cap', () => {
    const d = run(perTransactionCap, {
      pol: policy(cap),
      sim: simulation({ movements: [movement({ usdValue: 50.01 })] }),
    });
    expect(d.verdict).toBe('block');
  });

  it('sums several outflows before comparing', () => {
    const d = run(perTransactionCap, {
      pol: policy(cap),
      sim: simulation({
        movements: [movement({ usdValue: 30 }), movement({ usdValue: 21, to: MALLORY })],
      }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.outflowUsd).toBe(51);
  });

  it('ignores inbound movements', () => {
    const d = run(perTransactionCap, {
      pol: policy(cap),
      sim: simulation({ movements: [movement({ from: ALICE, to: AGENT, usdValue: 10_000 })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('escalates when an outflow has no price — an unpriced asset is not free', () => {
    const d = run(perTransactionCap, {
      pol: policy(cap),
      sim: simulation({ movements: [movement({ usdValue: null })] }),
    });
    expect(d.verdict).toBe('escalate');
  });

  it('still escalates unpriced outflows when no cap is configured', () => {
    const d = run(perTransactionCap, {
      sim: simulation({ movements: [movement({ usdValue: null })] }),
    });
    expect(d.verdict).toBe('escalate');
  });
});

describe('rule 3 — rolling-window-cap', () => {
  const limits = { limits: { per_hour_usd: 100, per_day_usd: 500 } };

  it('allows a transaction landing exactly on the hourly limit', () => {
    const d = run(rollingWindowCap, {
      pol: policy(limits),
      st: state({ spentLastHourUsd: 60, spentLastDayUsd: 60 }),
      sim: simulation({ movements: [movement({ usdValue: 40 })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('blocks one cent past the hourly limit', () => {
    const d = run(rollingWindowCap, {
      pol: policy(limits),
      st: state({ spentLastHourUsd: 60, spentLastDayUsd: 60 }),
      sim: simulation({ movements: [movement({ usdValue: 40.01 })] }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.window).toBe('1h');
  });

  it('blocks on the daily window even when the hourly one is fine', () => {
    const d = run(rollingWindowCap, {
      pol: policy(limits),
      st: state({ spentLastHourUsd: 0, spentLastDayUsd: 480 }),
      sim: simulation({ movements: [movement({ usdValue: 21 })] }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.window).toBe('24h');
  });

  it('does nothing when no window limit is configured', () => {
    const d = run(rollingWindowCap, {
      st: state({ spentLastDayUsd: 1_000_000 }),
      sim: simulation({ movements: [movement({ usdValue: 1000 })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('escalates when the transaction cannot be valued', () => {
    const d = run(rollingWindowCap, {
      pol: policy(limits),
      sim: simulation({ movements: [movement({ usdValue: null })] }),
    });
    expect(d.verdict).toBe('escalate');
  });
});

describe('rule 4 — recipient-allowlist', () => {
  it('does not fire when the policy defines no allowlist', () => {
    const d = run(recipientAllowlist, {
      sim: simulation({ movements: [movement({ to: MALLORY })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('allows a listed recipient', () => {
    const d = run(recipientAllowlist, {
      pol: policy({ allowlists: { recipients: [ALICE] } }),
      sim: simulation({ movements: [movement({ to: ALICE })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('blocks a one-character look-alike of a listed recipient', () => {
    const d = run(recipientAllowlist, {
      pol: policy({ allowlists: { recipients: [ALICE] } }),
      sim: simulation({ movements: [movement({ to: ALICE_LOOKALIKE })] }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.unknownRecipients).toEqual([ALICE_LOOKALIKE]);
  });

  it('matches case-insensitively (checksummed input)', () => {
    const d = run(recipientAllowlist, {
      pol: policy({ allowlists: { recipients: [ALICE.toUpperCase().replace('0X', '0x') as typeof ALICE] } }),
      sim: simulation({ movements: [movement({ to: ALICE })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('an explicitly empty allowlist allows nobody', () => {
    const d = run(recipientAllowlist, {
      pol: policy({ allowlists: { recipients: [] } }),
      sim: simulation({ movements: [movement({ to: ALICE })] }),
    });
    expect(d.verdict).toBe('block');
  });

  it('ignores movements that stay inside the agent wallet', () => {
    const d = run(recipientAllowlist, {
      pol: policy({ allowlists: { recipients: [] } }),
      sim: simulation({ movements: [movement({ from: AGENT, to: AGENT })] }),
    });
    expect(d.verdict).toBe('allow');
  });
});

describe('rule 5 — recipient-denylist', () => {
  it('blocks a denylisted recipient', () => {
    const d = run(recipientDenylist, {
      pol: policy({ denylists: { recipients: [MALLORY] } }),
      sim: simulation({ movements: [movement({ to: MALLORY })] }),
    });
    expect(d.verdict).toBe('block');
  });

  it('blocks even when the same address is also allowlisted', () => {
    const d = run(recipientDenylist, {
      pol: policy({
        allowlists: { recipients: [MALLORY] },
        denylists: { recipients: [MALLORY] },
      }),
      sim: simulation({ movements: [movement({ to: MALLORY })] }),
    });
    expect(d.verdict).toBe('block');
  });

  it('blocks a denylisted approval spender', () => {
    const d = run(recipientDenylist, {
      pol: policy({ denylists: { recipients: [SPENDER] } }),
      sim: simulation({ approvals: [approval({ spender: SPENDER })] }),
    });
    expect(d.verdict).toBe('block');
  });

  it('blocks on the external threat feed, which is not part of the policy', () => {
    const d = run(recipientDenylist, {
      pol: policy(),
      st: state({
        threatAddresses: [{ address: MALLORY, category: 'drainer', source: 'threat-feed:internal' }],
      }),
      sim: simulation({ movements: [movement({ to: MALLORY })] }),
    });
    expect(d.verdict).toBe('block');
    expect(JSON.stringify(d.violations[0]?.detail)).toContain('threat-feed:internal');
  });

  it('allows when nothing matches', () => {
    const d = run(recipientDenylist, {
      pol: policy({ denylists: { recipients: [MALLORY] } }),
      sim: simulation({ movements: [movement({ to: ALICE })] }),
    });
    expect(d.verdict).toBe('allow');
  });
});

describe('rule 6 — contract-allowlist', () => {
  it('blocks a denylisted contract regardless of block_unknown_contracts', () => {
    const d = run(contractAllowlist, {
      pol: policy({
        behaviour: { block_unknown_contracts: false },
        denylists: { contracts: [ROUTER] },
      }),
      sim: simulation({ contractsTouched: [ROUTER] }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.reason).toBe('denylisted-contract');
  });

  it('allows a listed contract', () => {
    const d = run(contractAllowlist, {
      pol: policy({
        behaviour: { block_unknown_contracts: true },
        allowlists: { contracts: [ROUTER, USDC] },
      }),
      sim: simulation({ contractsTouched: [ROUTER, USDC] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('blocks a contract reached through delegatecall but absent from the allowlist', () => {
    const d = run(contractAllowlist, {
      pol: policy({
        behaviour: { block_unknown_contracts: true },
        allowlists: { contracts: [ROUTER] },
      }),
      sim: simulation({ contractsTouched: [ROUTER, MALLORY] }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.contracts).toEqual([MALLORY]);
  });

  it('blocks an approval spender that is not an allowed contract', () => {
    const d = run(contractAllowlist, {
      pol: policy({
        behaviour: { block_unknown_contracts: true },
        allowlists: { contracts: [ROUTER], tokens: [USDC] },
      }),
      sim: simulation({ contractsTouched: [ROUTER], approvals: [approval({ spender: MALLORY })] }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.contracts).toEqual([MALLORY]);
  });

  it('does not fire when block_unknown_contracts is off and nothing is denied', () => {
    const d = run(contractAllowlist, {
      pol: policy({ behaviour: { block_unknown_contracts: false }, allowlists: { contracts: [ROUTER] } }),
      sim: simulation({ contractsTouched: [MALLORY] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('blocks a token outside the token allowlist', () => {
    const d = run(contractAllowlist, {
      pol: policy({ behaviour: { block_unknown_contracts: false }, allowlists: { tokens: [USDC] } }),
      sim: simulation({ movements: [movement({ asset: WETH, symbol: 'WETH', decimals: 18 })] }),
    });
    expect(d.verdict).toBe('block');
    expect(d.violations[0]?.detail.reason).toBe('unknown-token');
  });

  it('never treats native value as an unlisted token', () => {
    const d = run(contractAllowlist, {
      pol: policy({ behaviour: { block_unknown_contracts: false }, allowlists: { tokens: [USDC] } }),
      sim: simulation({ movements: [movement({ asset: 'native', symbol: 'ETH', decimals: 18 })] }),
    });
    expect(d.verdict).toBe('allow');
  });
});

describe('rule 7 — unlimited-approval', () => {
  it('blocks an unlimited allowance', () => {
    const d = run(unlimitedApproval, {
      pol: policy({ approvals: { block_unlimited: true } }),
      sim: simulation({ approvals: [approval({ amount: UNLIMITED, isUnlimited: true, usdValue: null })] }),
    });
    expect(d.verdict).toBe('block');
  });

  it('escalates rather than allows when block_unlimited is off', () => {
    const d = run(unlimitedApproval, {
      pol: policy({ approvals: { block_unlimited: false } }),
      sim: simulation({ approvals: [approval({ isUnlimited: true, usdValue: null })] }),
    });
    expect(d.verdict).toBe('escalate');
  });

  it('ignores a bounded allowance', () => {
    const d = run(unlimitedApproval, {
      pol: policy({ approvals: { block_unlimited: true } }),
      sim: simulation({ approvals: [approval({ amount: '1000000', isUnlimited: false })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('ignores an allowance granted by somebody else', () => {
    const d = run(unlimitedApproval, {
      pol: policy({ approvals: { block_unlimited: true } }),
      sim: simulation({ approvals: [approval({ owner: MALLORY, isUnlimited: true })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('catches a Permit2 allowance the same way', () => {
    const d = run(unlimitedApproval, {
      pol: policy({ approvals: { block_unlimited: true } }),
      sim: simulation({ approvals: [approval({ isUnlimited: true, kind: 'permit2', usdValue: null })] }),
    });
    expect(d.verdict).toBe('block');
    expect(JSON.stringify(d.violations[0]?.detail)).toContain('permit2');
  });
});

describe('rule 8 — approval-cap', () => {
  const cap = { approvals: { max_approval_usd: 100 } };

  it('allows an allowance exactly at the cap', () => {
    const d = run(approvalCap, {
      pol: policy(cap),
      sim: simulation({ approvals: [approval({ usdValue: 100 })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('blocks one cent over the cap', () => {
    const d = run(approvalCap, {
      pol: policy(cap),
      sim: simulation({ approvals: [approval({ usdValue: 100.01 })] }),
    });
    expect(d.verdict).toBe('block');
  });

  it('treats an unlimited allowance as unbounded exposure', () => {
    const d = run(approvalCap, {
      pol: policy(cap),
      sim: simulation({ approvals: [approval({ isUnlimited: true, usdValue: null })] }),
    });
    expect(d.verdict).toBe('block');
  });

  it('escalates an allowance it cannot price', () => {
    const d = run(approvalCap, {
      pol: policy(cap),
      sim: simulation({ approvals: [approval({ usdValue: null })] }),
    });
    expect(d.verdict).toBe('escalate');
  });

  it('does nothing when no cap is configured', () => {
    const d = run(approvalCap, {
      sim: simulation({ approvals: [approval({ usdValue: 10_000 })] }),
    });
    expect(d.verdict).toBe('allow');
  });
});

describe('rule 9 — first-interaction', () => {
  const on = { behaviour: { escalate_first_interaction: true } };

  it('escalates an address never seen before', () => {
    const d = run(firstInteraction, {
      pol: policy(on),
      st: state({ knownCounterparties: [] }),
      sim: simulation({ movements: [movement({ to: MALLORY })], contractsTouched: [ROUTER] }),
    });
    expect(d.verdict).toBe('escalate');
    expect(d.violations[0]?.detail.addresses).toContain(MALLORY);
  });

  it('stays quiet for a known counterparty', () => {
    const d = run(firstInteraction, {
      pol: policy(on),
      st: state({ knownCounterparties: [ALICE, ROUTER] }),
      sim: simulation({ movements: [movement({ to: ALICE })], contractsTouched: [ROUTER] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('treats an allowlisted address as already vouched for', () => {
    const d = run(firstInteraction, {
      pol: policy({ ...on, allowlists: { recipients: [ALICE], contracts: [ROUTER] } }),
      st: state({ knownCounterparties: [] }),
      sim: simulation({ movements: [movement({ to: ALICE })], contractsTouched: [ROUTER] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('does nothing when the behaviour is off', () => {
    const d = run(firstInteraction, {
      pol: policy({ behaviour: { escalate_first_interaction: false } }),
      st: state({ knownCounterparties: [] }),
      sim: simulation({ movements: [movement({ to: MALLORY })] }),
    });
    expect(d.verdict).toBe('allow');
  });
});

describe('rule 10 — net-outflow', () => {
  const on = { behaviour: { escalate_net_outflow: true } };

  it('escalates value leaving with nothing coming back', () => {
    const d = run(netOutflow, {
      pol: policy(on),
      sim: simulation({ movements: [movement({ to: MALLORY, usdValue: 500 })] }),
    });
    expect(d.verdict).toBe('escalate');
  });

  it('stays quiet on a balanced swap', () => {
    const d = run(netOutflow, {
      pol: policy(on),
      sim: simulation({
        movements: [
          movement({ to: ROUTER, usdValue: 100 }),
          movement({ asset: WETH, symbol: 'WETH', decimals: 18, from: ROUTER, to: AGENT, usdValue: 99 }),
        ],
      }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('escalates a swap that returns only dust', () => {
    const d = run(netOutflow, {
      pol: policy(on),
      sim: simulation({
        movements: [
          movement({ to: ROUTER, usdValue: 100 }),
          movement({ asset: WETH, symbol: 'WETH', decimals: 18, from: ROUTER, to: AGENT, usdValue: 1 }),
        ],
      }),
    });
    expect(d.verdict).toBe('escalate');
    expect(d.violations[0]?.detail.ratio).toBeCloseTo(0.01);
  });

  it('stays quiet when every recipient is explicitly allowlisted', () => {
    const d = run(netOutflow, {
      pol: policy({ ...on, allowlists: { recipients: [ALICE] } }),
      sim: simulation({ movements: [movement({ to: ALICE, usdValue: 500 })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('stays quiet when nothing leaves the wallet', () => {
    const d = run(netOutflow, {
      pol: policy(on),
      sim: simulation({ movements: [movement({ from: ALICE, to: AGENT, usdValue: 10 })] }),
    });
    expect(d.verdict).toBe('allow');
  });

  it('does nothing when the behaviour is off', () => {
    const d = run(netOutflow, {
      sim: simulation({ movements: [movement({ to: MALLORY, usdValue: 500 })] }),
    });
    expect(d.verdict).toBe('allow');
  });
});
