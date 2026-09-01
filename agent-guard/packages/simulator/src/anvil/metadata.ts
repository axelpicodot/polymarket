import { createPublicClient, hexToString, http, parseAbi, type Address, type PublicClient } from 'viem';
import type { AssetRef } from '@agent-guard/core';
import type { TokenMetadata, TokenMetadataResolver } from '../valuation.js';

const metadataAbi = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
]);

/**
 * Reads `symbol()` / `decimals()` from the fork, with an unbounded process
 * cache: token metadata does not change.
 *
 * Tokens that predate the string ABI return a bytes32 symbol; those are read
 * back raw. A token that answers neither is left unresolved, which downstream
 * means "unpriced", which means "escalate".
 */
export class OnChainTokenMetadataResolver implements TokenMetadataResolver {
  private readonly cache = new Map<string, TokenMetadata | null>();

  constructor(
    private readonly client: PublicClient,
    private readonly nativeSymbol = 'ETH',
  ) {}

  async resolve(asset: AssetRef): Promise<TokenMetadata | null> {
    if (asset === 'native') return { symbol: this.nativeSymbol, decimals: 18 };
    const key = asset.toLowerCase();
    if (this.cache.has(key)) return this.cache.get(key) ?? null;

    const address = key as Address;
    const [symbol, decimals] = await Promise.all([this.readSymbol(address), this.readDecimals(address)]);

    const resolved = decimals === null ? null : { symbol: symbol ?? 'UNKNOWN', decimals };
    this.cache.set(key, resolved);
    return resolved;
  }

  private async readSymbol(address: Address): Promise<string | null> {
    try {
      return await this.client.readContract({ address, abi: metadataAbi, functionName: 'symbol' });
    } catch {
      // bytes32 symbol (MKR and friends)
      try {
        const raw = await this.client.call({ to: address, data: '0x95d89b41' });
        if (!raw.data || raw.data === '0x') return null;
        return hexToString(raw.data, { size: 32 }).replace(/\0+$/, '') || null;
      } catch {
        return null;
      }
    }
  }

  private async readDecimals(address: Address): Promise<number | null> {
    try {
      return Number(await this.client.readContract({ address, abi: metadataAbi, functionName: 'decimals' }));
    } catch {
      return null;
    }
  }
}

/**
 * Convenience factory for callers that have an RPC URL and no viem client of
 * their own — it keeps viem an implementation detail of this package.
 */
export function createRpcTokenMetadataResolver(
  rpcUrl: string,
  nativeSymbol = 'ETH',
): OnChainTokenMetadataResolver {
  const client = createPublicClient({ transport: http(rpcUrl) }) as PublicClient;
  return new OnChainTokenMetadataResolver(client, nativeSymbol);
}
