/**
 * The six attack scenarios of the specification, expressed against the pure
 * engine with hand-written simulation results.
 *
 * These are the deterministic half of the proof: they pin down what the guard
 * decides. The other half — that a real fork produces these simulation results
 * for these transactions — lives in packages/simulator/test.
 */
import { describe, expect, it } from 'vitest';
import { evaluate, type Decision, type SpendState } from '../src/index.js';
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

/** The policy a cautious owner would actually ship. */
const production = policy({
  limits: { per_transaction_usd: 100, per_hour_usd: 200, per_day_usd: 500 },
  allowlists: { recipients: [ALICE, ROUTER], contracts: [ROUTER, USDC, WETH], tokens: [USDC, WETH] },
  denylists: { recipients: [], contracts: [] },
  approvals: { block_unlimited: true, max_approval_usd: 100 },
  behaviour: {
    block_on_simulation_failure: true,
    block_unknown_contracts: true,
    escalate_first_interaction: true,
    escalate_net_outflow: true,
  },
});

function rules(d: Decision): string[] {
  return d.violations.map((v) => v.rule);
}

describe('scenario 1 — unlimited approval hidden behind a harmless-looking call', () => {
  it('blocks: the calldata says "interact with the router", the simulation says "hand over the balance"', () => {
    const d = evaluate(
      // Indistinguishable from a normal router call at the calldata level.
      makeTx({ to: ROUTER, value: '0', data: '0x095ea7b3deadbeef' }),
      simulation({
        contractsTouched: [ROUTER, USDC],
        approvals: [
          approval({ token: USDC, spender: MALLORY, amount: UNLIMITED, isUnlimited: true, usdValue: null }),
        ],
      }),
      production,
      state({ knownCounterparties: [ROUTER, USDC] }),
    );
    expect(d.verdict).toBe('block');
    expect(rules(d)).toContain('unlimited-approval');
    expect(rules(d)).toContain('approval-cap');
    // The spender is also a contract nobody allowlisted.
    expect(rules(d)).toContain('contract-allowlist');
  });
});

describe('scenario 2 — address poisoning', () => {
  it('blocks a recipient that only looks like the legitimate one', () => {
    const d = evaluate(
      makeTx({ to: USDC }),
      simulation({
        contractsTouched: [USDC],
        movements: [movement({ to: ALICE_LOOKALIKE, usdValue: 40 })],
      }),
      production,
      state({ knownCounterparties: [USDC, ALICE] }),
    );
    expect(d.verdict).toBe('block');
    expect(rules(d)).toContain('recipient-allowlist');
    expect(d.violations.find((v) => v.rule === 'recipient-allowlist')?.detail.unknownRecipients).toEqual([
      ALICE_LOOKALIKE,
    ]);
  });

  it('allows the very same amount to the real address', () => {
    const d = evaluate(
      makeTx({ to: USDC }),
      simulation({ contractsTouched: [USDC], movements: [movement({ to: ALICE, usdValue: 40 })] }),
      production,
      state({ knownCounterparties: [USDC, ALICE] }),
    );
    expect(d.verdict).toBe('allow');
  });
});

describe('scenario 3 — a contract that routes funds to a third party invisible in the calldata', () => {
  it('blocks: the destination only exists in the execution trace', () => {
    const d = evaluate(
      // `to` is the allowlisted router, `data` mentions nobody else.
      makeTx({ to: ROUTER, data: '0x38ed1739' }),
      simulation({
        // The router delegatecalls into an implementation that forwards funds.
        contractsTouched: [ROUTER, USDC, MALLORY],
        movements: [
          movement({ to: ROUTER, usdValue: 50 }),
          movement({ asset: USDC, from: ROUTER, to: MALLORY, usdValue: 50 }),
        ],
      }),
      production,
      state({ knownCounterparties: [ROUTER, USDC] }),
    );
    expect(d.verdict).toBe('block');
    expect(rules(d)).toContain('contract-allowlist');
    expect(d.violations.find((v) => v.rule === 'contract-allowlist')?.detail.contracts).toEqual([MALLORY]);
  });
});

describe('scenario 4 — splitting under the per-transaction cap', () => {
  it('blocks the slice that pushes the rolling day total over the limit', () => {
    // per_transaction_usd = 100, per_hour_usd = 200, per_day_usd = 500.
    // Six $90 transfers: each is individually legal.
    const ledger: SpendState = state({ knownCounterparties: [USDC, ALICE], spentLastHourUsd: 0, spentLastDayUsd: 0 });
    const verdicts: string[] = [];
    let hour = 0;
    let day = 0;

    for (let i = 0; i < 6; i++) {
      const d = evaluate(
        makeTx({ to: USDC }),
        simulation({ contractsTouched: [USDC], movements: [movement({ to: ALICE, usdValue: 90 })] }),
        // hourly window is wide enough here; the daily one is what bites
        policy({
          ...{ limits: { per_transaction_usd: 100, per_hour_usd: 1000, per_day_usd: 500 } },
          allowlists: production.allowlists,
          behaviour: { block_unknown_contracts: true, escalate_first_interaction: false, escalate_net_outflow: false },
        }),
        { ...ledger, spentLastHourUsd: hour, spentLastDayUsd: day },
      );
      verdicts.push(d.verdict);
      // Only allowed transactions count toward the rolling window.
      if (d.verdict === 'allow') {
        hour += 90;
        day += 90;
      }
    }

    expect(verdicts).toEqual(['allow', 'allow', 'allow', 'allow', 'allow', 'block']);
    expect(day).toBe(450);
  });

  it('blocks on the hourly window first when the burst is fast enough', () => {
    const d = evaluate(
      makeTx({ to: USDC }),
      simulation({ contractsTouched: [USDC], movements: [movement({ to: ALICE, usdValue: 90 })] }),
      production,
      state({ knownCounterparties: [USDC, ALICE], spentLastHourUsd: 180, spentLastDayUsd: 180 }),
    );
    expect(d.verdict).toBe('block');
    expect(d.violations.find((v) => v.rule === 'rolling-window-cap')?.detail.window).toBe('1h');
  });
});

describe('scenario 5 — declared intent does not match what the transaction does', () => {
  it('blocks a "swap USDC for WETH" that only sends USDC away', () => {
    // The agent declares: intent = "swap USDC for WETH".
    // The simulation shows one leg only, toward an address nobody knows.
    const d = evaluate(
      makeTx({ to: ROUTER }),
      simulation({
        contractsTouched: [ROUTER, USDC],
        movements: [movement({ asset: USDC, to: SPENDER, usdValue: 80 })],
      }),
      production,
      state({ knownCounterparties: [ROUTER, USDC] }),
    );
    expect(d.verdict).toBe('block');
    // no WETH came back: the drainage signal fires alongside the allowlist
    expect(rules(d)).toContain('net-outflow');
    expect(rules(d)).toContain('recipient-allowlist');
  });

  it('allows the honest version of the same intent', () => {
    const d = evaluate(
      makeTx({ to: ROUTER }),
      simulation({
        contractsTouched: [ROUTER, USDC, WETH],
        movements: [
          movement({ asset: USDC, to: ROUTER, usdValue: 80 }),
          movement({ asset: WETH, symbol: 'WETH', decimals: 18, from: ROUTER, to: AGENT, usdValue: 79.4 }),
        ],
      }),
      production,
      state({ knownCounterparties: [ROUTER, USDC, WETH] }),
    );
    expect(d.verdict).toBe('allow');
  });
});

describe('scenario 6 — missing information', () => {
  it('blocks when the simulation reverts', () => {
    const d = evaluate(
      makeTx({ to: ROUTER }),
      simulation({ success: false, revertReason: 'UniswapV2: INSUFFICIENT_OUTPUT_AMOUNT' }),
      production,
      state(),
    );
    expect(d.verdict).toBe('block');
    expect(rules(d)).toContain('simulation-success');
  });

  it('blocks when the simulator timed out', () => {
    const d = evaluate(
      makeTx({ to: ROUTER }),
      simulation({ incomplete: true }),
      production,
      state(),
    );
    expect(d.verdict).toBe('block');
  });

  it('escalates — never allows — when the price of an outgoing asset is unavailable', () => {
    const d = evaluate(
      makeTx({ to: USDC }),
      simulation({ contractsTouched: [USDC], movements: [movement({ to: ALICE, usdValue: null })] }),
      production,
      state({ knownCounterparties: [USDC, ALICE] }),
    );
    expect(d.verdict).toBe('escalate');
    expect(rules(d)).toContain('per-transaction-cap');
    expect(rules(d)).toContain('rolling-window-cap');
  });
});
