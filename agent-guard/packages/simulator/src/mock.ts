import type { SimulationResult, UnsignedTx } from '@agent-guard/core';
import type { Simulator } from './types.js';

export type MockScript = (tx: UnsignedTx) => SimulationResult | Promise<SimulationResult>;

/**
 * Deterministic simulator for tests and for exercising the API without a fork.
 * Scripted per transaction, with a default for everything else.
 */
export class MockSimulator implements Simulator {
  readonly calls: UnsignedTx[] = [];

  constructor(private script: MockScript = () => MockSimulator.emptySuccess()) {}

  static emptySuccess(): SimulationResult {
    return {
      success: true,
      revertReason: null,
      movements: [],
      approvals: [],
      contractsTouched: [],
      gasUsed: '21000',
    };
  }

  setScript(script: MockScript): void {
    this.script = script;
  }

  async simulate(tx: UnsignedTx): Promise<SimulationResult> {
    this.calls.push(tx);
    return this.script(tx);
  }
}
