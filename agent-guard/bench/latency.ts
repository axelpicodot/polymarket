/**
 * Latency budget.
 *
 * Three things are measured separately, because they have wildly different
 * costs and only one of them is under our control:
 *
 *   1. the rules engine alone (pure function, no I/O);
 *   2. the full API round trip with a scripted simulator (engine + Postgres);
 *   3. simulation itself, which dominates and is measured against a real fork
 *      when one is configured.
 *
 * Run:  pnpm bench          (add DATABASE_URL for stage 2)
 */
import { performance } from 'node:perf_hooks';
import { evaluate, parsePolicyObject, type SimulationResult, type SpendState, type UnsignedTx } from '../packages/core/src/index.js';

const AGENT = '0x1111111111111111111111111111111111111111';
const ALICE = '0x2222222222222222222222222222222222222222';
const ROUTER = '0x4444444444444444444444444444444444444444';
const USDC = '0x5555555555555555555555555555555555555555';
const WETH = '0x6666666666666666666666666666666666666666';
// Real Base addresses, used only by the fork stage.
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';

function percentiles(samples: number[]): { p50: number; p95: number; p99: number; max: number } {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted[sorted.length - 1] as number };
}

function report(label: string, samples: number[]): void {
  const p = percentiles(samples);
  console.log(
    `${label.padEnd(38)} n=${String(samples.length).padStart(6)}  ` +
      `p50=${p.p50.toFixed(3)}ms  p95=${p.p95.toFixed(3)}ms  p99=${p.p99.toFixed(3)}ms  max=${p.max.toFixed(3)}ms`,
  );
}

// ---------------------------------------------------------------- stage 1
const policy = parsePolicyObject({
  version: 1,
  agent_id: 'bench',
  chain_id: 8453,
  limits: { per_transaction_usd: 100, per_hour_usd: 500, per_day_usd: 2000 },
  allowlists: { recipients: [ALICE, ROUTER], contracts: [ROUTER, USDC, WETH], tokens: [USDC, WETH] },
  approvals: { block_unlimited: true, max_approval_usd: 100 },
  behaviour: {
    block_on_simulation_failure: true,
    block_unknown_contracts: true,
    escalate_first_interaction: true,
    escalate_net_outflow: true,
  },
});

const tx: UnsignedTx = { chainId: 8453, from: AGENT, to: ROUTER, value: '0', data: '0x38ed1739' };

// A realistic multi-hop swap: seven movements, three contracts.
const simulation: SimulationResult = {
  success: true,
  revertReason: null,
  gasUsed: '375000',
  contractsTouched: [ROUTER, USDC, WETH],
  approvals: [
    { token: USDC, owner: AGENT, spender: ROUTER, amount: '50000000', isUnlimited: false, usdValue: 50, kind: 'erc20' },
  ],
  movements: Array.from({ length: 7 }, (_, i) => ({
    asset: i % 2 === 0 ? USDC : WETH,
    symbol: i % 2 === 0 ? 'USDC' : 'WETH',
    decimals: i % 2 === 0 ? 6 : 18,
    from: i === 0 ? AGENT : ROUTER,
    to: i === 6 ? AGENT : ROUTER,
    amount: '50000000',
    usdValue: 50,
    standard: 'erc20' as const,
  })),
};

const state: SpendState = {
  now: '2026-01-01T12:00:00.000Z',
  spentLastHourUsd: 120,
  spentLastDayUsd: 400,
  knownCounterparties: [ALICE, ROUTER, USDC, WETH],
  threatAddresses: [],
};

const ENGINE_ITERATIONS = 50_000;
for (let i = 0; i < 5_000; i++) evaluate(tx, simulation, policy, state); // warm up

const engineSamples: number[] = [];
for (let i = 0; i < ENGINE_ITERATIONS; i++) {
  const start = performance.now();
  evaluate(tx, simulation, policy, state);
  engineSamples.push(performance.now() - start);
}
report('rules engine (pure, 10 rules)', engineSamples);

// ---------------------------------------------------------------- stage 2
const databaseUrl = process.env.DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (!databaseUrl) {
  console.log('\nSet DATABASE_URL to also measure the full API round trip.');
} else {
  const { createHarness } = await import('../packages/api/test/helpers/server.js');
  process.env.TEST_DATABASE_URL = databaseUrl;

  // Rate limiting is what the API is for in production, but here it would
  // just measure how fast a 429 is returned.
  const h = await createHarness({ rateLimit: { max: 10_000_000, windowMs: 60_000 } });
  try {
    const payload = {
      agent_id: 'trading-bot-01',
      transaction: { chainId: 8453, from: AGENT, to: USDC, value: '0', data: '0x' },
      context: { intent: 'bench' },
    };
    h.simulator.setScript(() => ({
      success: true,
      revertReason: null,
      gasUsed: '21000',
      contractsTouched: [USDC as `0x${string}`],
      approvals: [],
      movements: [
        {
          asset: USDC as `0x${string}`,
          symbol: 'USDC',
          decimals: 6,
          from: AGENT as `0x${string}`,
          to: ALICE as `0x${string}`,
          amount: '1000000',
          usdValue: 1,
          standard: 'erc20' as const,
        },
      ],
    }));

    const inject = () =>
      h.request({
        method: 'POST',
        url: '/v1/evaluate',
        headers: { authorization: `Bearer ${h.apiKey}` },
        payload,
      });

    for (let i = 0; i < 50; i++) {
      const warm = await inject();
      if (warm.statusCode !== 200) throw new Error(`benchmark is not measuring a real evaluation: ${warm.statusCode} ${warm.body}`);
    }

    const apiSamples: number[] = [];
    for (let i = 0; i < 500; i++) {
      const start = performance.now();
      const res = await inject();
      apiSamples.push(performance.now() - start);
      if (res.statusCode !== 200) throw new Error(`unexpected status ${res.statusCode}`);
    }
    report('API round trip (mock simulator)', apiSamples);
    console.log('  the difference against stage 1 is Postgres: two reads and one append per decision');
  } finally {
    await h.close();
  }
}

// ---------------------------------------------------------------- stage 3
const anvilRpc = process.env.GUARD_ANVIL_RPC_URL;
if (!anvilRpc) {
  console.log('\nSet GUARD_ANVIL_RPC_URL to a running Anvil fork to measure simulation, the stage that dominates.');
} else {
  const { AnvilSimulator, CachedPriceOracle, StaticPriceOracle } = await import('../packages/simulator/src/index.js');
  const chainId = Number(process.env.CHAIN_ID ?? 8453);

  const simulator = new AnvilSimulator({
    rpcUrl: anvilRpc,
    chainId,
    prices: new CachedPriceOracle(new StaticPriceOracle({ [USDC_BASE]: 1, native: 3000 }), 60_000),
  });

  // An approve: it always succeeds regardless of balance, emits one log, and
  // exercises the whole path — send, mine, receipt, call trace, decode, token
  // metadata, pricing. A probe that reverts would measure the short path only.
  const probe: UnsignedTx = {
    chainId,
    from: AGENT,
    to: USDC_BASE,
    value: '0',
    data: ('0x095ea7b3' +
      ROUTER.slice(2).padStart(64, '0') +
      (10n ** 8n).toString(16).padStart(64, '0')) as `0x${string}`,
  };

  const warm = await simulator.simulate(probe);
  if (!warm.success || warm.approvals.length !== 1) {
    console.log(`\nsimulation probe did not behave as expected: ${JSON.stringify(warm).slice(0, 200)}`);
  } else {
    for (let i = 0; i < 4; i++) await simulator.simulate(probe);

    const simSamples: number[] = [];
    for (let i = 0; i < 40; i++) {
      const start = performance.now();
      const result = await simulator.simulate(probe);
      simSamples.push(performance.now() - start);
      if (!result.success) throw new Error('simulation failed mid-benchmark');
    }
    report('simulation (Anvil fork)', simSamples);
    console.log('  one snapshot, one impersonated send, one mined block, one call trace, one revert');
  }
}
