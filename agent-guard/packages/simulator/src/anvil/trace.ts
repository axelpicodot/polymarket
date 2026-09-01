import type { Address, Hex } from '@agent-guard/core';
import type { RawMovement } from './decode.js';

/** Shape returned by Anvil / Geth `debug_traceTransaction` with `callTracer`. */
export interface CallFrame {
  type: string;
  from: Address;
  to?: Address;
  value?: Hex;
  gas?: Hex;
  gasUsed?: Hex;
  input?: Hex;
  output?: Hex;
  error?: string;
  revertReason?: string;
  calls?: CallFrame[];
}

const CODE_CALL_TYPES = new Set(['DELEGATECALL', 'STATICCALL', 'CALLCODE', 'CREATE', 'CREATE2']);

function lower(a: string): Address {
  return a.toLowerCase() as Address;
}

export interface TraceFacts {
  /** every address whose code ran, delegatecall targets included */
  contracts: Address[];
  /** native value transfers, internal ones included */
  nativeMovements: RawMovement[];
  /** deepest revert reason found, if any */
  revertReason: string | null;
}

/**
 * Walk the call tree.
 *
 * The point of doing this rather than reading the calldata: a delegatecall
 * target and an internal ETH forward appear nowhere in the transaction the
 * agent handed us.
 */
export function walkTrace(root: CallFrame): TraceFacts {
  const contracts = new Set<Address>();
  const nativeMovements: RawMovement[] = [];
  let revertReason: string | null = null;

  // Iterative pre-order walk. A hostile contract can nest calls up to the EVM
  // depth limit; recursing that deep would put the guard's own stack at risk,
  // and stopping early would silently hide whatever is below.
  const stack: CallFrame[] = [root];
  while (stack.length > 0) {
    const frame = stack.pop() as CallFrame;
    const to = frame.to ? lower(frame.to) : undefined;
    const type = frame.type?.toUpperCase() ?? 'CALL';
    const value = frame.value ? BigInt(frame.value) : 0n;
    const input = frame.input ?? '0x';

    if (to) {
      // A plain value transfer to an EOA has no calldata and is not a contract
      // touch; everything else is code running on the agent's behalf.
      if (CODE_CALL_TYPES.has(type) || input.length > 2) contracts.add(to);
    }

    if (value > 0n && to && type !== 'DELEGATECALL' && type !== 'STATICCALL') {
      nativeMovements.push({
        asset: 'native',
        from: lower(frame.from),
        to,
        amount: value.toString(),
        standard: 'native',
      });
    }

    if (revertReason === null && (frame.revertReason || frame.error)) {
      revertReason = frame.revertReason ?? frame.error ?? null;
    }

    const children = frame.calls ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i] as CallFrame);
  }

  return { contracts: [...contracts], nativeMovements, revertReason };
}
