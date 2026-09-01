import type { AssetRef } from '@agent-guard/core';
import type { PriceOracle } from './types.js';

interface Entry {
  value: number | null;
  expiresAt: number;
}

/**
 * Short-TTL in-memory cache in front of any oracle.
 *
 * Failures are cached for a shorter time than successes: a price outage should
 * clear quickly, because while it lasts every transaction escalates.
 */
export class CachedPriceOracle implements PriceOracle {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<number | null>>();

  constructor(
    private readonly inner: PriceOracle,
    private readonly ttlMs = 30_000,
    private readonly negativeTtlMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  async getPrice(asset: AssetRef): Promise<number | null> {
    const key = String(asset).toLowerCase();
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > this.now()) return hit.value;

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const promise = this.inner
      .getPrice(asset)
      .then((value) => {
        this.entries.set(key, {
          value,
          expiresAt: this.now() + (value === null ? this.negativeTtlMs : this.ttlMs),
        });
        return value;
      })
      .finally(() => {
        this.inflight.delete(key);
      });

    this.inflight.set(key, promise);
    return promise;
  }
}
