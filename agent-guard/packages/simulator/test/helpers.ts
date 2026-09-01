import type { Address, Hex, Log } from 'viem';

export const AGENT: Address = '0x1111111111111111111111111111111111111111';
export const ALICE: Address = '0x2222222222222222222222222222222222222222';
export const MALLORY: Address = '0x3333333333333333333333333333333333333333';
export const ROUTER: Address = '0x4444444444444444444444444444444444444444';
export const USDC: Address = '0x5555555555555555555555555555555555555555';
export const NFT: Address = '0x6666666666666666666666666666666666666666';

export function topicAddress(a: Address): Hex {
  return `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}` as Hex;
}

export function word(value: bigint | number | boolean): Hex {
  const n = typeof value === 'boolean' ? (value ? 1n : 0n) : BigInt(value);
  return `0x${n.toString(16).padStart(64, '0')}` as Hex;
}

export function log(address: Address, topics: Hex[], data: Hex = '0x'): Log {
  return { address, topics, data, blockNumber: 1n, logIndex: 0, transactionIndex: 0 } as unknown as Log;
}
