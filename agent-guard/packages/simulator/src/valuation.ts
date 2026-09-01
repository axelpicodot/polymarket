/**
 * Turning raw on-chain movements into something a policy can be applied to:
 * a symbol, a decimals count, and a USD value — or an explicit `null`.
 */
import type { ApprovalChange, AssetMovement, AssetRef } from '@agent-guard/core';
import type { RawApproval, RawMovement } from './anvil/decode.js';
import type { PriceOracle } from './pricing/index.js';

export interface TokenMetadata {
  symbol: string;
  decimals: number;
}

export interface TokenMetadataResolver {
  resolve(asset: AssetRef): Promise<TokenMetadata | null>;
}

export class StaticTokenMetadataResolver implements TokenMetadataResolver {
  private readonly entries: Map<string, TokenMetadata>;

  constructor(entries: Record<string, TokenMetadata>) {
    this.entries = new Map(Object.entries(entries).map(([k, v]) => [k.toLowerCase(), v]));
  }

  async resolve(asset: AssetRef): Promise<TokenMetadata | null> {
    return this.entries.get(String(asset).toLowerCase()) ?? null;
  }
}

const UNKNOWN: TokenMetadata = { symbol: 'UNKNOWN', decimals: 0 };

/** amount (raw units) * price, or null if either half is unknown. */
export function usdOf(amount: string, decimals: number, price: number | null): number | null {
  if (price === null) return null;
  let raw: bigint;
  try {
    raw = BigInt(amount);
  } catch {
    return null;
  }
  // Keep full precision through the division; only the final ratio is a float.
  const scale = 10n ** BigInt(decimals);
  const whole = Number(raw / scale);
  const remainder = Number(raw % scale) / Number(scale);
  const value = (whole + remainder) * price;
  return Number.isFinite(value) ? value : null;
}

export interface ValuationDeps {
  metadata: TokenMetadataResolver;
  prices: PriceOracle;
  nativeSymbol?: string;
}

async function describe(asset: AssetRef, deps: ValuationDeps): Promise<TokenMetadata> {
  if (asset === 'native') return { symbol: deps.nativeSymbol ?? 'ETH', decimals: 18 };
  return (await deps.metadata.resolve(asset)) ?? UNKNOWN;
}

export async function valueMovements(
  raw: readonly RawMovement[],
  deps: ValuationDeps,
): Promise<AssetMovement[]> {
  return Promise.all(
    raw.map(async (m): Promise<AssetMovement> => {
      const meta = await describe(m.asset, deps);
      const fungible = m.standard === 'native' || m.standard === 'erc20';
      // A non-fungible has no per-unit price; it stays unpriced on purpose.
      const price = fungible && meta !== UNKNOWN ? await deps.prices.getPrice(m.asset) : null;
      return {
        asset: m.asset,
        symbol: meta.symbol,
        decimals: meta.decimals,
        from: m.from,
        to: m.to,
        amount: m.amount,
        usdValue: usdOf(m.amount, meta.decimals, price),
        standard: m.standard,
        ...(m.tokenId !== undefined ? { tokenId: m.tokenId } : {}),
      };
    }),
  );
}

export async function valueApprovals(
  raw: readonly RawApproval[],
  deps: ValuationDeps,
): Promise<ApprovalChange[]> {
  return Promise.all(
    raw.map(async (a): Promise<ApprovalChange> => {
      if (a.isUnlimited) return { ...a, usdValue: null };
      const meta = await describe(a.token, deps);
      const price = meta === UNKNOWN ? null : await deps.prices.getPrice(a.token);
      return { ...a, usdValue: usdOf(a.amount, meta.decimals, price) };
    }),
  );
}
