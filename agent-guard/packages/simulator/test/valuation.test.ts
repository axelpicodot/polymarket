import { describe, expect, it } from 'vitest';
import {
  StaticPriceOracle,
  StaticTokenMetadataResolver,
  NullPriceOracle,
  usdOf,
  valueApprovals,
  valueMovements,
} from '../src/index.js';
import { AGENT, ALICE, MALLORY, NFT, USDC } from './helpers.js';

const deps = {
  metadata: new StaticTokenMetadataResolver({ [USDC]: { symbol: 'USDC', decimals: 6 } }),
  prices: new StaticPriceOracle({ [USDC]: 1, native: 3000 }),
};

describe('usdOf', () => {
  it('converts raw units with the token decimals', () => {
    expect(usdOf('1500000', 6, 1)).toBeCloseTo(1.5);
  });

  it('keeps precision on 18-decimal amounts far above 2^53', () => {
    expect(usdOf('1234500000000000000', 18, 2)).toBeCloseTo(2.469);
  });

  it('returns null when the price is unknown — never zero', () => {
    expect(usdOf('1000000', 6, null)).toBeNull();
  });

  it('returns null on a non-numeric amount instead of throwing', () => {
    expect(usdOf('all', 0, 1)).toBeNull();
  });
});

describe('valueMovements', () => {
  it('prices a known ERC-20', async () => {
    const [m] = await valueMovements(
      [{ asset: USDC, from: AGENT, to: ALICE, amount: '2500000', standard: 'erc20' }],
      deps,
    );
    expect(m).toMatchObject({ symbol: 'USDC', decimals: 6, usdValue: 2.5 });
  });

  it('prices native value', async () => {
    const [m] = await valueMovements(
      [{ asset: 'native', from: AGENT, to: ALICE, amount: '1000000000000000000', standard: 'native' }],
      deps,
    );
    expect(m).toMatchObject({ symbol: 'ETH', decimals: 18, usdValue: 3000 });
  });

  it('leaves an unknown token unpriced rather than guessing decimals', async () => {
    const [m] = await valueMovements(
      [{ asset: MALLORY, from: AGENT, to: ALICE, amount: '1000000', standard: 'erc20' }],
      deps,
    );
    expect(m).toMatchObject({ symbol: 'UNKNOWN', usdValue: null });
  });

  it('never puts a per-unit price on a non-fungible', async () => {
    const [m] = await valueMovements(
      [{ asset: NFT, from: AGENT, to: ALICE, amount: '1', tokenId: '7', standard: 'erc721' }],
      deps,
    );
    expect(m?.usdValue).toBeNull();
    expect(m?.tokenId).toBe('7');
  });

  it('leaves everything unpriced when the oracle is down', async () => {
    const movements = await valueMovements(
      [{ asset: USDC, from: AGENT, to: ALICE, amount: '2500000', standard: 'erc20' }],
      { ...deps, prices: new NullPriceOracle() },
    );
    expect(movements[0]?.usdValue).toBeNull();
  });
});

describe('valueApprovals', () => {
  it('prices a bounded allowance', async () => {
    const [a] = await valueApprovals(
      [{ token: USDC, owner: AGENT, spender: MALLORY, amount: '50000000', isUnlimited: false, kind: 'erc20' }],
      deps,
    );
    expect(a?.usdValue).toBeCloseTo(50);
  });

  it('leaves an unlimited allowance unpriced — the exposure has no ceiling', async () => {
    const [a] = await valueApprovals(
      [{ token: USDC, owner: AGENT, spender: MALLORY, amount: '1', isUnlimited: true, kind: 'erc20' }],
      deps,
    );
    expect(a?.usdValue).toBeNull();
  });
});
