import { describe, expect, it } from 'vitest';
import { MockSimulator, withTimeout } from '../src/index.js';
import type { SimulationResult, UnsignedTx } from '@agent-guard/core';
import { AGENT, ROUTER } from './helpers.js';

const tx: UnsignedTx = { chainId: 8453, from: AGENT, to: ROUTER, value: '0', data: '0x' };

describe('withTimeout', () => {
  it('passes a fast result through untouched', async () => {
    const guarded = withTimeout(new MockSimulator(), 1_000);
    const result = await guarded.simulate(tx);
    expect(result.success).toBe(true);
    expect(result.incomplete).toBeUndefined();
  });

  it('returns an explicitly incomplete result when the simulator runs long', async () => {
    const slow = new MockSimulator(
      () => new Promise<SimulationResult>((resolve) => setTimeout(() => resolve(MockSimulator.emptySuccess()), 500)),
    );
    const result = await withTimeout(slow, 50).simulate(tx);
    expect(result.incomplete).toBe(true);
    expect(result.success).toBe(false);
    expect(result.revertReason).toContain('50ms');
  });

  it('turns a thrown simulator error into an incomplete result, not an exception', async () => {
    const broken = new MockSimulator(() => {
      throw new Error('RPC unreachable');
    });
    const result = await withTimeout(broken, 1_000).simulate(tx);
    expect(result.incomplete).toBe(true);
    expect(result.revertReason).toContain('RPC unreachable');
  });
});
