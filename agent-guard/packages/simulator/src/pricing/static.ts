import type { AssetRef } from '@agent-guard/core';
import type { PriceOracle } from './types.js';

/** Fixed prices. Used by tests and as a last-resort local override. */
export class StaticPriceOracle implements PriceOracle {
  private readonly prices: Map<string, number>;

  constructor(prices: Record<string, number>) {
    this.prices = new Map(Object.entries(prices).map(([k, v]) => [k.toLowerCase(), v]));
  }

  async getPrice(asset: AssetRef): Promise<number | null> {
    return this.prices.get(String(asset).toLowerCase()) ?? null;
  }
}

/** Prices nothing. Every movement ends up unpriced, so everything escalates. */
export class NullPriceOracle implements PriceOracle {
  async getPrice(): Promise<number | null> {
    return null;
  }
}
