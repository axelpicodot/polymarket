import type { SimulationResult, UnsignedTx } from '@agent-guard/core';
import { incompleteResult, type Simulator } from './types.js';

/**
 * Hard deadline around a simulator.
 *
 * A simulation that runs long is not a simulation that succeeded: the wrapper
 * returns an explicitly incomplete result rather than letting the caller wait
 * or, worse, treat silence as success.
 */
export function withTimeout(inner: Simulator, timeoutMs: number): Simulator {
  return {
    async simulate(tx: UnsignedTx): Promise<SimulationResult> {
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<SimulationResult>((resolve) => {
        timer = setTimeout(() => resolve(incompleteResult(`simulation exceeded ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      });
      try {
        return await Promise.race([
          inner.simulate(tx).catch((err: unknown) => incompleteResult(`simulator error: ${(err as Error).message}`)),
          deadline,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
