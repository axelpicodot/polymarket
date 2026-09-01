/**
 * Decoding checked against transactions that really happened on Base.
 *
 * The receipts in `fixtures/base-transactions.json` were captured verbatim from
 * a Base RPC node (block 33,554,432). The assertions below restate what those
 * transactions did on chain; the decoder has to reproduce exactly that.
 *
 * Set GUARD_BASE_RPC_URL to additionally re-fetch the receipts and prove the
 * fixture still matches the chain.
 */
import { describe, expect, it } from 'vitest';
import type { Address, Log } from 'viem';
import { decodeLogs } from '../src/index.js';
import fixtures from './fixtures/base-transactions.json' with { type: 'json' };

type Fixture = (typeof fixtures)['transactions'][keyof (typeof fixtures)['transactions']];

const logsOf = (f: Fixture): Log[] => f.receipt.logs as unknown as Log[];

const USDC_BASE: Address = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const PERMIT2: Address = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const UNIVERSAL_ROUTER: Address = '0x01c518560b0e50e1d7e2877587e71e6f37cec6fd';

describe('real Base transaction — plain USDC transfer', () => {
  const fixture = fixtures.transactions.usdcTransfer;

  it('extracts exactly the transfer that happened', () => {
    const { movements, approvals } = decodeLogs(logsOf(fixture));
    expect(approvals).toEqual([]);
    expect(movements).toEqual([
      {
        asset: USDC_BASE,
        from: '0x570ccd76231afb7368399211bf4c900cc0130903',
        to: '0x280e72d331424a8584ffc41abbd3d6aad6ba83fb',
        amount: '614034382', // 614.034382 USDC
        standard: 'erc20',
      },
    ]);
  });
});

describe('real Base transaction — unlimited approval to Permit2', () => {
  const fixture = fixtures.transactions.unlimitedApproval;

  it('flags the allowance as unlimited and nothing as moved', () => {
    const { movements, approvals } = decodeLogs(logsOf(fixture));
    expect(movements).toEqual([]);
    expect(approvals).toEqual([
      {
        token: '0xe18a5a0e6a632fa80fdec2861c9fc810a12b0df2',
        owner: '0x6da07683966e0137db30673a4ea7b5ecc92d8cd1',
        spender: PERMIT2,
        amount: (2n ** 256n - 1n).toString(),
        isUnlimited: true,
        kind: 'erc20',
      },
    ]);
  });

  it('is the shape rule 7 exists for: no value moves, yet the wallet is fully exposed', () => {
    const { approvals } = decodeLogs(logsOf(fixture));
    expect(fixture.transaction.value).toBe('0x0');
    expect(approvals[0]?.isUnlimited).toBe(true);
  });
});

describe('real Base transaction — Universal Router swap', () => {
  const fixture = fixtures.transactions.swap;
  const agent: Address = '0xeb2bdbd8921adb04bc5ceb070918732d8f3a8799';

  it('extracts every hop of the route, not just the leg the caller signed', () => {
    const { movements } = decodeLogs(logsOf(fixture));
    // Seven ERC-20 Transfer events across four pools.
    expect(movements).toHaveLength(7);
    expect(new Set(movements.map((m) => m.asset)).size).toBe(4);
  });

  it('identifies what left the agent wallet', () => {
    const { movements } = decodeLogs(logsOf(fixture));
    const outgoing = movements.filter((m) => m.from === agent);
    expect(outgoing).toEqual([
      {
        asset: '0x983e4054bc1ab141cf74dd53a927aa93d08320f6',
        from: agent,
        to: UNIVERSAL_ROUTER,
        amount: '857394774590054745711884',
        standard: 'erc20',
      },
    ]);
  });

  it('shows why logs alone are not enough: the return leg is native and logs nothing', () => {
    const { movements } = decodeLogs(logsOf(fixture));
    // The route ends by unwrapping WETH; the ETH that reaches the agent leaves
    // no event. From the logs this looks like a one-way outflow, which is
    // exactly why the simulator refuses to report a result without the call
    // trace (see AnvilSimulator: no trace => incomplete => never `allow`).
    expect(movements.filter((m) => m.to === agent)).toEqual([]);
  });

  it('records the intermediate pools as touched contracts', () => {
    const { emitters } = decodeLogs(logsOf(fixture));
    expect(emitters).toContain(USDC_BASE);
    expect(emitters).toContain('0x4200000000000000000000000000000000000006'); // WETH on Base
    expect(emitters.length).toBeGreaterThanOrEqual(6);
  });
});

const liveRpc = process.env.GUARD_BASE_RPC_URL;

describe.skipIf(!liveRpc)('fixtures still match the chain', () => {
  it('re-fetches each receipt and compares it to the committed fixture', async () => {
    for (const [name, fixture] of Object.entries(fixtures.transactions)) {
      const res = await fetch(liveRpc as string, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_getTransactionReceipt',
          params: [fixture.hash],
        }),
      });
      const body = (await res.json()) as { result: { logs: Array<Record<string, unknown>> } };
      const live = body.result.logs.map((l) => ({
        address: l.address,
        topics: l.topics,
        data: l.data,
        logIndex: l.logIndex,
      }));
      expect(live, name).toEqual(fixture.receipt.logs);
    }
  });
});
