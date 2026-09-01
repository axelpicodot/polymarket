import { describe, expect, it } from 'vitest';
import { RULES, aggregate, evaluate, replay } from '../src/index.js';
import { AGENT, ALICE, MALLORY, NOW, ROUTER, USDC, makeTx, movement, policy, simulation, state } from './fixtures.js';

describe('verdict aggregation', () => {
  it('allows when nothing fired', () => {
    expect(aggregate([])).toBe('allow');
  });

  it('escalates when only escalations fired', () => {
    expect(
      aggregate([
        { rule: 'a', severity: 'escalate', message: '', detail: {} },
        { rule: 'b', severity: 'escalate', message: '', detail: {} },
      ]),
    ).toBe('escalate');
  });

  it('blocks as soon as one block fired, whatever else is present', () => {
    expect(
      aggregate([
        { rule: 'a', severity: 'escalate', message: '', detail: {} },
        { rule: 'b', severity: 'block', message: '', detail: {} },
      ]),
    ).toBe('block');
  });
});

describe('evaluate', () => {
  it('runs the full rule set and allows a clean transaction', () => {
    const d = evaluate(
      makeTx({ to: USDC }),
      simulation({
        movements: [movement({ to: ALICE, usdValue: 10 })],
        contractsTouched: [USDC],
      }),
      policy({
        limits: { per_transaction_usd: 50, per_hour_usd: 100, per_day_usd: 500 },
        allowlists: { recipients: [ALICE], contracts: [USDC], tokens: [USDC] },
        behaviour: {
          block_unknown_contracts: true,
          escalate_first_interaction: true,
          escalate_net_outflow: true,
        },
        approvals: { block_unlimited: true, max_approval_usd: 100 },
      }),
      state({ knownCounterparties: [ALICE, USDC] }),
    );
    expect(d.violations).toEqual([]);
    expect(d.verdict).toBe('allow');
  });

  it('reports every rule that fired, not just the first', () => {
    const d = evaluate(
      makeTx({ to: MALLORY }),
      simulation({ movements: [movement({ to: MALLORY, usdValue: 5000 })], contractsTouched: [MALLORY] }),
      policy({
        limits: { per_transaction_usd: 50 },
        allowlists: { recipients: [ALICE] },
        denylists: { recipients: [MALLORY] },
        behaviour: { escalate_first_interaction: true, escalate_net_outflow: true },
      }),
      state({ knownCounterparties: [] }),
    );
    expect(d.verdict).toBe('block');
    const fired = d.violations.map((v) => v.rule);
    expect(fired).toContain('per-transaction-cap');
    expect(fired).toContain('recipient-allowlist');
    expect(fired).toContain('recipient-denylist');
    expect(fired).toContain('first-interaction');
  });

  it('takes its timestamp from the injected state, never from a hidden clock', () => {
    const d = evaluate(makeTx(), simulation(), policy(), state());
    expect(d.evaluatedAt).toBe(NOW);
  });

  it('is pure: the same inputs replay to a byte-identical decision', () => {
    const args = {
      tx: makeTx({ from: AGENT, to: ROUTER }),
      simulation: simulation({ movements: [movement({ to: MALLORY, usdValue: 75 })] }),
      policy: policy({ limits: { per_transaction_usd: 50 }, behaviour: { escalate_net_outflow: true } }),
      spendState: state(),
    };
    const a = replay(args);
    const b = replay(args);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.verdict).toBe('block');
  });

  it('exposes exactly the ten rules of the specification', () => {
    expect(RULES.map((r) => r.name)).toEqual([
      'simulation-success',
      'per-transaction-cap',
      'rolling-window-cap',
      'recipient-allowlist',
      'recipient-denylist',
      'contract-allowlist',
      'unlimited-approval',
      'approval-cap',
      'first-interaction',
      'net-outflow',
    ]);
  });

  it('never allows when the simulation is missing information', () => {
    const d = evaluate(
      makeTx(),
      simulation({ success: false, revertReason: 'out of gas' }),
      policy(),
      state(),
    );
    expect(d.verdict).toBe('block');
  });
});
