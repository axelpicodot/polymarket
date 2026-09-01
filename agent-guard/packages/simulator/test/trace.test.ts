import { describe, expect, it } from 'vitest';
import { walkTrace, type CallFrame } from '../src/index.js';
import { AGENT, ALICE, MALLORY, ROUTER, USDC } from './helpers.js';

describe('walkTrace', () => {
  it('finds a delegatecall target that appears nowhere in the calldata', () => {
    const root: CallFrame = {
      type: 'CALL',
      from: AGENT,
      to: ROUTER,
      input: '0x38ed1739',
      calls: [{ type: 'DELEGATECALL', from: ROUTER, to: MALLORY, input: '0x' }],
    };
    expect(walkTrace(root).contracts).toEqual([ROUTER, MALLORY]);
  });

  it('captures internal native transfers, not just the top-level value', () => {
    const root: CallFrame = {
      type: 'CALL',
      from: AGENT,
      to: ROUTER,
      value: '0x1',
      input: '0xabcdef',
      calls: [{ type: 'CALL', from: ROUTER, to: MALLORY, value: '0xde0b6b3a7640000', input: '0x' }],
    };
    const { nativeMovements } = walkTrace(root);
    expect(nativeMovements).toEqual([
      { asset: 'native', from: AGENT, to: ROUTER, amount: '1', standard: 'native' },
      { asset: 'native', from: ROUTER, to: MALLORY, amount: '1000000000000000000', standard: 'native' },
    ]);
  });

  it('does not count a plain transfer to an EOA as a contract touch', () => {
    const root: CallFrame = { type: 'CALL', from: AGENT, to: ALICE, value: '0x1', input: '0x' };
    const facts = walkTrace(root);
    expect(facts.contracts).toEqual([]);
    expect(facts.nativeMovements).toHaveLength(1);
  });

  it('does not treat a delegatecall value as a transfer — the frame keeps its own balance', () => {
    const root: CallFrame = {
      type: 'CALL',
      from: AGENT,
      to: ROUTER,
      input: '0xaa',
      calls: [{ type: 'DELEGATECALL', from: ROUTER, to: USDC, value: '0x64', input: '0xbb' }],
    };
    expect(walkTrace(root).nativeMovements).toEqual([]);
  });

  it('surfaces the deepest revert reason it finds', () => {
    const root: CallFrame = {
      type: 'CALL',
      from: AGENT,
      to: ROUTER,
      input: '0xaa',
      calls: [{ type: 'CALL', from: ROUTER, to: USDC, input: '0xbb', revertReason: 'ERC20: insufficient allowance' }],
    };
    expect(walkTrace(root).revertReason).toBe('ERC20: insufficient allowance');
  });

  it('walks a pathologically deep trace without blowing the stack, and still sees the bottom', () => {
    // The hidden transfer sits below any depth a hand-written recursion would
    // survive; the walker must still find it.
    let frame: CallFrame = { type: 'CALL', from: ROUTER, to: MALLORY, value: '0x1', input: '0x' };
    for (let i = 0; i < 20_000; i++) {
      frame = { type: 'CALL', from: AGENT, to: ROUTER, input: '0xaa', calls: [frame] };
    }
    const facts = walkTrace(frame);
    expect(facts.nativeMovements).toEqual([
      { asset: 'native', from: ROUTER, to: MALLORY, amount: '1', standard: 'native' },
    ]);
  });
});
