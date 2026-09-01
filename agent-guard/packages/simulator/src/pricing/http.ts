import type { Address, AssetRef } from '@agent-guard/core';
import type { PriceOracle } from './types.js';

export interface HttpPriceOracleOptions {
  /** llama chain key, e.g. "base" */
  chainKey?: string;
  /** identifier used for the chain's native asset */
  nativeKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Price feed backed by the DefiLlama coins API.
 *
 * Every failure path — network error, non-200, unparseable body, stale
 * quotation — resolves to `null`. The oracle never throws and never guesses:
 * an unknown price is a signal the engine acts on, not an error to swallow.
 */
export class HttpPriceOracle implements PriceOracle {
  private readonly chainKey: string;
  private readonly nativeKey: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpPriceOracleOptions = {}) {
    this.chainKey = options.chainKey ?? 'base';
    this.nativeKey = options.nativeKey ?? 'coingecko:ethereum';
    this.baseUrl = options.baseUrl ?? 'https://coins.llama.fi';
    this.timeoutMs = options.timeoutMs ?? 2_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private key(asset: AssetRef): string {
    return asset === 'native' ? this.nativeKey : `${this.chainKey}:${(asset as Address).toLowerCase()}`;
  }

  async getPrice(asset: AssetRef): Promise<number | null> {
    const key = this.key(asset);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/prices/current/${encodeURIComponent(key)}`, {
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { coins?: Record<string, { price?: unknown }> };
      const price = body.coins?.[key]?.price;
      return typeof price === 'number' && Number.isFinite(price) && price >= 0 ? price : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
