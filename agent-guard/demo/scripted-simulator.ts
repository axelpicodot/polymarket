import type { SimulationResult, UnsignedTx } from '../packages/core/src/index.js';
import type { Simulator } from '../packages/simulator/src/index.js';

/**
 * A simulator the demo drives by hand.
 *
 * The API only ever sees the `Simulator` interface, so swapping the Anvil fork
 * for this changes nothing about how the server behaves — which is the point of
 * the interface existing.
 */
export class ScriptedSimulator implements Simulator {
  private next: SimulationResult | null = null;

  setNext(result: SimulationResult): void {
    this.next = result;
  }

  async simulate(_tx: UnsignedTx): Promise<SimulationResult> {
    if (!this.next) throw new Error('demo error: no simulation queued');
    const result = this.next;
    this.next = null;
    return result;
  }
}
