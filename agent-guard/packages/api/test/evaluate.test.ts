import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGENT_WALLET,
  ALICE,
  MALLORY,
  ROUTER,
  USDC,
  createHarness,
  hasDatabase,
  movement,
  simulation,
  tx,
  type TestHarness,
} from './helpers/server.js';

describe.skipIf(!hasDatabase)('POST /v1/evaluate', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const post = (body: Record<string, unknown>, key = h.apiKey) =>
    h.request({
      method: 'POST',
      url: '/v1/evaluate',
      headers: { authorization: `Bearer ${key}` },
      payload: body,
    });

  it('allows a transaction that satisfies the policy', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 10 })] }));

    const res = await post({
      agent_id: 'trading-bot-01',
      transaction: tx(),
      context: { intent: 'pay Alice', trace_id: 'trace-1' },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.verdict).toBe('allow');
    expect(body.violations).toEqual([]);
    expect(body.decision_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.policy_version).toBe(1);
    expect(body.escalation_id).toBeNull();
  });

  it('blocks a transaction over the per-transaction cap', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 150 })] }));

    const body = (await post({ agent_id: 'trading-bot-01', transaction: tx() })).json();
    expect(body.verdict).toBe('block');
    expect(body.violations.map((v: { rule: string }) => v.rule)).toContain('per-transaction-cap');
  });

  it('blocks a denylisted recipient', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ to: MALLORY, usdValue: 1 })] }));

    const body = (await post({ agent_id: 'trading-bot-01', transaction: tx() })).json();
    expect(body.verdict).toBe('block');
    expect(body.violations.map((v: { rule: string }) => v.rule)).toContain('recipient-denylist');
  });

  it('escalates and opens an escalation when a movement cannot be priced', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: null })] }));

    const body = (await post({ agent_id: 'trading-bot-01', transaction: tx() })).json();
    expect(body.verdict).toBe('escalate');
    expect(body.escalation_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('blocks — never allows — when the simulator times out', async () => {
    h.simulator.setScript(() => ({
      ...simulation(),
      success: false,
      incomplete: true,
      revertReason: 'simulation exceeded 3000ms',
    }));

    const body = (await post({ agent_id: 'trading-bot-01', transaction: tx() })).json();
    expect(body.verdict).toBe('block');
    expect(body.violations[0].rule).toBe('simulation-success');
  });

  it('applies the policy to the simulation, not to the calldata', async () => {
    // Calldata says "call the allowlisted router with no value". The simulation
    // says the funds end up at an address nobody allowlisted.
    h.simulator.setScript(() =>
      simulation({
        contractsTouched: [ROUTER as `0x${string}`, USDC as `0x${string}`],
        movements: [movement({ to: '0x9999999999999999999999999999999999999999', usdValue: 20 })],
      }),
    );

    const body = (
      await post({
        agent_id: 'trading-bot-01',
        transaction: tx({ to: ROUTER as `0x${string}`, value: '0', data: '0x38ed1739' }),
        context: { intent: 'swap USDC for WETH' },
      })
    ).json();

    expect(body.verdict).toBe('block');
    expect(body.violations.map((v: { rule: string }) => v.rule)).toContain('recipient-allowlist');
  });

  it('stores the declared intent alongside the decision', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 1 })] }));
    const created = (
      await post({
        agent_id: 'trading-bot-01',
        transaction: tx(),
        context: { intent: 'swap USDC for WETH', trace_id: 'abc-123' },
      })
    ).json();

    const stored = await h.request({
      method: 'GET',
      url: `/v1/decisions/${created.decision_id}`,
      headers: { authorization: `Bearer ${h.apiKey}` },
    });
    expect(stored.json().declared_intent).toBe('swap USDC for WETH');
    expect(stored.json().trace_id).toBe('abc-123');
  });

  it('rejects an unknown agent', async () => {
    const res = await post({ agent_id: 'nope', transaction: tx() });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('unknown_agent');
  });

  it('rejects a transaction from another wallet', async () => {
    const res = await post({
      agent_id: 'trading-bot-01',
      transaction: tx({ from: MALLORY as `0x${string}` }),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('wallet_mismatch');
  });

  it('rejects a transaction for another chain', async () => {
    const res = await post({ agent_id: 'trading-bot-01', transaction: tx({ chainId: 1 }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('chain_mismatch');
  });

  it('rejects a malformed body before touching the simulator', async () => {
    const res = await post({ agent_id: 'trading-bot-01', transaction: { ...tx(), value: 12 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_request');
    expect(h.simulator.calls).toHaveLength(0);
  });

  it('rejects a non-address "from"', async () => {
    const res = await post({ agent_id: 'trading-bot-01', transaction: { ...tx(), from: '0xnothex' } });
    expect(res.statusCode).toBe(400);
  });

  it('records the state the verdict was computed against, so it can be replayed', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 10 })] }));
    const created = (await post({ agent_id: 'trading-bot-01', transaction: tx() })).json();

    const stored = (
      await h.request({
        method: 'GET',
        url: `/v1/decisions/${created.decision_id}`,
        headers: { authorization: `Bearer ${h.apiKey}` },
      })
    ).json();

    expect(stored.spend_state.now).toBe(h.now().toISOString());
    expect(stored.spend_state).toHaveProperty('spentLastHourUsd');
    expect(stored.spend_state).toHaveProperty('knownCounterparties');
    expect(stored.usd_value).toBe(10);
  });

  it('counts only allowed transactions toward the rolling window', async () => {
    // Four $90 payments are each under the $100 per-transaction cap; the
    // hourly limit is $200, so the third one is the one that must fail.
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 90 })] }));

    const verdicts: string[] = [];
    for (let i = 0; i < 4; i++) {
      const body = (await post({ agent_id: 'trading-bot-01', transaction: tx() })).json();
      verdicts.push(body.verdict);
    }

    expect(verdicts).toEqual(['allow', 'allow', 'block', 'block']);
  });

  it('lets the window slide: the same payment is allowed again an hour later', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 90 })] }));

    expect((await post({ agent_id: 'trading-bot-01', transaction: tx() })).json().verdict).toBe('allow');
    expect((await post({ agent_id: 'trading-bot-01', transaction: tx() })).json().verdict).toBe('allow');
    expect((await post({ agent_id: 'trading-bot-01', transaction: tx() })).json().verdict).toBe('block');

    h.setNow(new Date('2026-01-01T13:30:00.000Z'));
    expect((await post({ agent_id: 'trading-bot-01', transaction: tx() })).json().verdict).toBe('allow');
  });

  it('remembers counterparties from allowed transactions only', async () => {
    const strict = await createHarness({
      policyYaml: `
version: 1
agent_id: trading-bot-01
chain_id: 8453
wallet_address: "${AGENT_WALLET}"
behaviour:
  block_unknown_contracts: false
  escalate_first_interaction: true
  escalate_net_outflow: false
`,
    });
    try {
      strict.simulator.setScript(() => simulation({ movements: [movement({ to: ALICE, usdValue: 1 })] }));
      const send = () =>
        strict.request({
          method: 'POST',
          url: '/v1/evaluate',
          headers: { authorization: `Bearer ${strict.apiKey}` },
          payload: { agent_id: 'trading-bot-01', transaction: tx() },
        });

      // First contact with USDC and Alice: escalate.
      expect((await send()).json().verdict).toBe('escalate');
      // Still first contact — the previous transaction was not allowed.
      expect((await send()).json().verdict).toBe('escalate');
    } finally {
      await strict.close();
    }
  });
});
