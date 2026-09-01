import type { SimulationResult, UnsignedTx } from '@agent-guard/core';

/**
 * The only thing the API knows about simulation. Swapping Anvil for anything
 * else is a matter of providing another implementation of this interface.
 */
export interface Simulator {
  simulate(tx: UnsignedTx): Promise<SimulationResult>;
}

export class SimulationTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`simulation exceeded ${timeoutMs}ms`);
    this.name = 'SimulationTimeoutError';
  }
}

/**
 * A result that says "we do not know". The engine turns this into a block or
 * an escalation — never an allow.
 */
export function incompleteResult(reason: string): SimulationResult {
  return {
    success: false,
    revertReason: reason,
    movements: [],
    approvals: [],
    contractsTouched: [],
    gasUsed: '0',
    incomplete: true,
  };
}
