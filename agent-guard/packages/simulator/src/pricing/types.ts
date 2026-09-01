import type { AssetRef } from '@agent-guard/core';

/**
 * USD price per whole unit of an asset.
 *
 * `null` means "unknown", and unknown is never zero: the rules engine turns an
 * unpriced movement into an escalation.
 */
export interface PriceOracle {
  getPrice(asset: AssetRef): Promise<number | null>;
}
