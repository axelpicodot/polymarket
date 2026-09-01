/**
 * Log decoding: what actually moved, and what was allowed to move later.
 *
 * Everything here works on the receipt of the *simulated* execution. Nothing
 * is inferred from the calldata.
 */
import { decodeEventLog, parseAbi, toEventSelector, type Address, type Log } from 'viem';
import type { ApprovalChange, AssetMovement } from '@agent-guard/core';

// Selectors are computed, not pasted: a wrong constant here would silently
// hide a whole class of movement.
export const TRANSFER_TOPIC = toEventSelector('Transfer(address,address,uint256)');
export const APPROVAL_TOPIC = toEventSelector('Approval(address,address,uint256)');
export const APPROVAL_FOR_ALL_TOPIC = toEventSelector('ApprovalForAll(address,address,bool)');
export const TRANSFER_SINGLE_TOPIC = toEventSelector('TransferSingle(address,address,address,uint256,uint256)');
export const TRANSFER_BATCH_TOPIC = toEventSelector('TransferBatch(address,address,address,uint256[],uint256[])');
/** Permit2 Approval(address owner, address token, address spender, uint160 amount, uint48 expiration) */
export const PERMIT2_APPROVAL_TOPIC = toEventSelector('Approval(address,address,address,uint160,uint48)');
/** Permit2 Permit(address owner, address token, address spender, uint160 amount, uint48 expiration, uint48 nonce) */
export const PERMIT2_PERMIT_TOPIC = toEventSelector('Permit(address,address,address,uint160,uint48,uint48)');

export const PERMIT2_ADDRESS: Address = '0x000000000022d473030f116ddee9f6b43ac78ba3';

const erc20Abi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event Approval(address indexed owner, address indexed spender, uint256 value)',
]);

const erc721Abi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
  'event Approval(address indexed owner, address indexed approved, uint256 indexed tokenId)',
  'event ApprovalForAll(address indexed owner, address indexed operator, bool approved)',
]);

const erc1155Abi = parseAbi([
  'event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)',
  'event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)',
]);

const permit2Abi = parseAbi([
  'event Approval(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration)',
  'event Permit(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration, uint48 nonce)',
]);

const UINT256_MAX = 2n ** 256n - 1n;
const UINT160_MAX = 2n ** 160n - 1n;

/**
 * "Unlimited" is not only `uint256 max`. Anything above half the type range is
 * unspendable in practice and is used by every drainer variant.
 */
export function isUnlimitedAmount(amount: bigint, kind: 'erc20' | 'permit2' | 'erc721-all'): boolean {
  if (kind === 'erc721-all') return true;
  if (kind === 'permit2') return amount >= UINT160_MAX;
  return amount >= UINT256_MAX / 2n;
}

export interface RawMovement {
  asset: Address | 'native';
  from: Address;
  to: Address;
  amount: string;
  tokenId?: string;
  standard: 'native' | 'erc20' | 'erc721' | 'erc1155';
}

export type RawApproval = Omit<ApprovalChange, 'usdValue'>;

export interface DecodedLogs {
  movements: RawMovement[];
  approvals: RawApproval[];
  /** every contract that emitted an event */
  emitters: Address[];
}

function lower(a: string): Address {
  return a.toLowerCase() as Address;
}

/** Decode one receipt's logs into movements and allowance changes. */
export function decodeLogs(logs: readonly Log[]): DecodedLogs {
  const movements: RawMovement[] = [];
  const approvals: RawApproval[] = [];
  const emitters = new Set<Address>();

  for (const log of logs) {
    const address = lower(log.address);
    emitters.add(address);
    const topic0 = log.topics[0];
    if (!topic0) continue;

    try {
      if (topic0 === TRANSFER_TOPIC) {
        // Three indexed topics means the third field is a tokenId: ERC-721.
        const isErc721 = log.topics.length === 4;
        if (isErc721) {
          const { args } = decodeEventLog({ abi: erc721Abi, eventName: 'Transfer', topics: log.topics as never, data: log.data });
          movements.push({
            asset: address,
            from: lower(args.from),
            to: lower(args.to),
            amount: '1',
            tokenId: args.tokenId.toString(),
            standard: 'erc721',
          });
        } else {
          const { args } = decodeEventLog({ abi: erc20Abi, eventName: 'Transfer', topics: log.topics as never, data: log.data });
          movements.push({
            asset: address,
            from: lower(args.from),
            to: lower(args.to),
            amount: args.value.toString(),
            standard: 'erc20',
          });
        }
        continue;
      }

      if (topic0 === APPROVAL_TOPIC) {
        // ERC-20 and ERC-721 share this signature; four topics means the third
        // field is an indexed tokenId, i.e. an allowance over a single NFT.
        if (log.topics.length === 4) {
          const { args } = decodeEventLog({ abi: erc721Abi, eventName: 'Approval', topics: log.topics as never, data: log.data });
          approvals.push({
            token: address,
            owner: lower(args.owner),
            spender: lower(args.approved),
            amount: '1',
            isUnlimited: false,
            kind: 'erc721-all',
          });
          continue;
        }
        const { args } = decodeEventLog({ abi: erc20Abi, eventName: 'Approval', topics: log.topics as never, data: log.data });
        approvals.push({
          token: address,
          owner: lower(args.owner),
          spender: lower(args.spender),
          amount: args.value.toString(),
          isUnlimited: isUnlimitedAmount(args.value, 'erc20'),
          kind: 'erc20',
        });
        continue;
      }

      if (topic0 === PERMIT2_APPROVAL_TOPIC || topic0 === PERMIT2_PERMIT_TOPIC) {
        const eventName = topic0 === PERMIT2_APPROVAL_TOPIC ? 'Approval' : 'Permit';
        const { args } = decodeEventLog({ abi: permit2Abi, eventName, topics: log.topics as never, data: log.data }) as {
          args: { owner: Address; token: Address; spender: Address; amount: bigint; expiration: number };
        };
        approvals.push({
          token: lower(args.token),
          owner: lower(args.owner),
          spender: lower(args.spender),
          amount: args.amount.toString(),
          isUnlimited: isUnlimitedAmount(args.amount, 'permit2'),
          kind: 'permit2',
          expiration: args.expiration.toString(),
        });
        continue;
      }

      if (topic0 === APPROVAL_FOR_ALL_TOPIC) {
        const { args } = decodeEventLog({ abi: erc721Abi, eventName: 'ApprovalForAll', topics: log.topics as never, data: log.data });
        if (!args.approved) continue; // a revocation is not an exposure
        approvals.push({
          token: address,
          owner: lower(args.owner),
          spender: lower(args.operator),
          amount: 'all',
          isUnlimited: true,
          kind: 'erc721-all',
        });
        continue;
      }

      if (topic0 === TRANSFER_SINGLE_TOPIC) {
        const { args } = decodeEventLog({ abi: erc1155Abi, eventName: 'TransferSingle', topics: log.topics as never, data: log.data });
        movements.push({
          asset: address,
          from: lower(args.from),
          to: lower(args.to),
          amount: args.value.toString(),
          tokenId: args.id.toString(),
          standard: 'erc1155',
        });
        continue;
      }

      if (topic0 === TRANSFER_BATCH_TOPIC) {
        const { args } = decodeEventLog({ abi: erc1155Abi, eventName: 'TransferBatch', topics: log.topics as never, data: log.data });
        args.ids.forEach((id, i) => {
          movements.push({
            asset: address,
            from: lower(args.from),
            to: lower(args.to),
            amount: (args.values[i] ?? 0n).toString(),
            tokenId: id.toString(),
            standard: 'erc1155',
          });
        });
        continue;
      }
    } catch {
      // A log that looks like a Transfer but does not decode is a log we do not
      // understand. Skipping it silently would understate the movement set, so
      // it is surfaced through the emitter list and the caller marks the result
      // incomplete when it cannot account for everything.
      emitters.add(address);
    }
  }

  return { movements, approvals, emitters: [...emitters] };
}

/** Placeholder type used by AssetMovement before pricing runs. */
export type UnpricedMovement = Omit<AssetMovement, 'usdValue' | 'symbol' | 'decimals'>;
