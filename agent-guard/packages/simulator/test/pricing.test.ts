import { describe, expect, it, vi } from 'vitest';
import { CachedPriceOracle, HttpPriceOracle, StaticPriceOracle, type PriceOracle } from '../src/index.js';
import { MALLORY, USDC } from './helpers.js';

class CountingOracle implements PriceOracle {
  calls = 0;
  constructor(private readonly value: number | null) {}
  async getPrice(): Promise<number | null> {
    this.calls++;
    return this.value;
  }
}

describe('CachedPriceOracle', () => {
  it('serves a hit from cache until the TTL expires', async () => {
    let now = 0;
    const inner = new CountingOracle(1);
    const cache = new CachedPriceOracle(inner, 30_000, 5_000, () => now);

    expect(await cache.getPrice(USDC)).toBe(1);
    expect(await cache.getPrice(USDC)).toBe(1);
    expect(inner.calls).toBe(1);

    now = 30_001;
    expect(await cache.getPrice(USDC)).toBe(1);
    expect(inner.calls).toBe(2);
  });

  it('expires a miss faster than a hit — an outage must not freeze the guard', async () => {
    let now = 0;
    const inner = new CountingOracle(null);
    const cache = new CachedPriceOracle(inner, 30_000, 5_000, () => now);

    expect(await cache.getPrice(USDC)).toBeNull();
    now = 5_001;
    await cache.getPrice(USDC);
    expect(inner.calls).toBe(2);
  });

  it('collapses concurrent lookups of the same asset into one call', async () => {
    const inner = new CountingOracle(1);
    const cache = new CachedPriceOracle(inner, 30_000);
    await Promise.all([cache.getPrice(USDC), cache.getPrice(USDC), cache.getPrice(USDC)]);
    expect(inner.calls).toBe(1);
  });

  it('keys per asset', async () => {
    const cache = new CachedPriceOracle(new StaticPriceOracle({ [USDC]: 1 }), 30_000);
    expect(await cache.getPrice(USDC)).toBe(1);
    expect(await cache.getPrice(MALLORY)).toBeNull();
  });
});

describe('HttpPriceOracle', () => {
  const okBody = (key: string, price: number) =>
    ({ ok: true, json: async () => ({ coins: { [key]: { price } } }) }) as unknown as Response;

  it('reads the price for a token on the configured chain', async () => {
    const fetchImpl = vi.fn(async () => okBody(`base:${USDC}`, 0.999)) as unknown as typeof fetch;
    const oracle = new HttpPriceOracle({ fetchImpl });
    expect(await oracle.getPrice(USDC)).toBeCloseTo(0.999);
  });

  it('uses the native key for native value', async () => {
    const fetchImpl = vi.fn(async () => okBody('coingecko:ethereum', 3000)) as unknown as typeof fetch;
    const oracle = new HttpPriceOracle({ fetchImpl });
    expect(await oracle.getPrice('native')).toBe(3000);
  });

  it('returns null on a non-200 rather than throwing', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false }) as Response) as unknown as typeof fetch;
    expect(await new HttpPriceOracle({ fetchImpl }).getPrice(USDC)).toBeNull();
  });

  it('returns null when the network is down', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    expect(await new HttpPriceOracle({ fetchImpl }).getPrice(USDC)).toBeNull();
  });

  it('returns null on a body that does not carry a numeric price', async () => {
    const fetchImpl = vi.fn(
      async () => ({ ok: true, json: async () => ({ coins: {} }) }) as unknown as Response,
    ) as unknown as typeof fetch;
    expect(await new HttpPriceOracle({ fetchImpl }).getPrice(USDC)).toBeNull();
  });
});
