/**
 * viem wallet-client wrapper.
 *
 * The point is that an existing agent needs one line changed. Everything the
 * client already does keeps working; `sendTransaction` now goes through the
 * guard first, and a blocked transaction throws instead of reaching the chain.
 *
 * Typed structurally so the SDK does not force a viem version on its users.
 */
import type { Address, Hex, UnsignedTx } from '@agent-guard/core';
import type { Guard } from './guard.js';

export interface SendTransactionArgs {
  to?: Address | null;
  value?: bigint;
  data?: Hex;
  gas?: bigint;
  account?: { address: Address } | Address;
  chain?: { id: number } | null;
  /** carried through to the guard as the declared intent */
  intent?: string;
  [key: string]: unknown;
}

export interface WalletClientLike {
  sendTransaction(args: SendTransactionArgs): Promise<Hex>;
  account?: { address: Address } | undefined;
  chain?: { id: number } | null | undefined;
  [key: string]: unknown;
}

function addressOf(account: SendTransactionArgs['account']): Address | undefined {
  if (!account) return undefined;
  return typeof account === 'string' ? account : account.address;
}

export function toUnsignedTx(
  args: SendTransactionArgs,
  client: WalletClientLike,
  fallbackChainId?: number,
): UnsignedTx {
  const from = addressOf(args.account) ?? client.account?.address;
  if (!from) {
    throw new Error('cannot guard a transaction with no sender: pass account, or use a client that has one');
  }

  const chainId = args.chain?.id ?? client.chain?.id ?? fallbackChainId;
  if (chainId === undefined) {
    throw new Error('cannot guard a transaction with no chain: pass chain, or set chainId on the guard');
  }

  if (!args.to) {
    // Contract creation has no recipient to check against a policy, and the
    // deployed address does not exist yet. Refusing is the honest answer.
    throw new Error('agent-guard does not evaluate contract creation transactions');
  }

  return {
    chainId,
    from,
    to: args.to,
    value: (args.value ?? 0n).toString(),
    data: args.data ?? '0x',
    ...(args.gas !== undefined ? { gas: args.gas.toString() } : {}),
  };
}

/**
 * Returns a proxy over the wallet client. Only `sendTransaction` is
 * intercepted; every other property is passed straight through, so the wrapped
 * client stays usable everywhere the original was.
 */
export function wrapWalletClient<T extends WalletClientLike>(
  client: T,
  guard: Guard,
  fallbackChainId?: number,
): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property !== 'sendTransaction') return Reflect.get(target, property, receiver);

      return async (args: SendTransactionArgs): Promise<Hex> => {
        const tx = toUnsignedTx(args, target, fallbackChainId);
        await guard.assertAllowed(tx, {
          ...(typeof args.intent === 'string' ? { intent: args.intent } : {}),
        });
        const { intent: _intent, ...rest } = args;
        return target.sendTransaction(rest as SendTransactionArgs);
      };
    },
  }) as T;
}
