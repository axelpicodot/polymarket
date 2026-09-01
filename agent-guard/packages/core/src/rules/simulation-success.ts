import { defineRule } from './types.js';

/**
 * Rule 1 — the simulation did not succeed.
 *
 * `block_on_simulation_failure` chooses the severity, not whether we care: a
 * transaction whose effect we could not observe is never allowed.
 */
export const simulationSuccess = defineRule('simulation-success', (ctx) => {
  const { simulation, policy } = ctx;
  if (simulation.success && !simulation.incomplete) return null;

  const blocking = policy.behaviour.block_on_simulation_failure;
  const reason = simulation.incomplete
    ? 'simulation did not complete (timeout or simulator failure)'
    : `simulation reverted: ${simulation.revertReason ?? 'unknown reason'}`;

  return {
    rule: 'simulation-success',
    severity: blocking ? 'block' : 'escalate',
    message: `effect of the transaction could not be established — ${reason}`,
    detail: {
      success: simulation.success,
      incomplete: simulation.incomplete ?? false,
      revertReason: simulation.revertReason,
      blockOnSimulationFailure: blocking,
    },
  };
});
