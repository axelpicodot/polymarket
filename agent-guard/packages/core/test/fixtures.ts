import type {
  Address,
  ApprovalChange,
  AssetMovement,
  SimulationResult,
  SpendState,
  UnsignedTx,
} from '../src/index.js';
import { parsePolicyObject, type Policy, type PolicyInput } from '../src/index.js';

export const AGENT: Address = '0x1111111111111111111111111111111111111111';
export const ALICE: Address = '0x2222222222222222222222222222222222222222';
/** one character away from ALICE — the address-poisoning look-alike */
export const ALICE_LOOKALIKE: Address = '0x2222222222222222222222222222222222222223';
export const MALLORY: Address = '0x3333333333333333333333333333333333333333';
export const ROUTER: Address = '0x4444444444444444444444444444444444444444';
export const USDC: Address = '0x5555555555555555555555555555555555555555';
export const WETH: Address = '0x6666666666666666666666666666666666666666';
export const SPENDER: Address = '0x7777777777777777777777777777777777777777';
export const UNLIMITED = (2n ** 256n - 1n).toString();

export const NOW = '2026-01-01T12:00:00.000Z';

export function makeTx(overrides: Partial<UnsignedTx> = {}): UnsignedTx {
  return {
    chainId: 8453,
    from: AGENT,
    to: ROUTER,
    value: '0',
    data: '0x',
    ...overrides,
  };
}

export function movement(overrides: Partial<AssetMovement> = {}): AssetMovement {
  return {
    asset: USDC,
    symbol: 'USDC',
    decimals: 6,
    from: AGENT,
    to: ALICE,
    amount: '1000000',
    usdValue: 1,
    standard: 'erc20',
    ...overrides,
  };
}

export function approval(overrides: Partial<ApprovalChange> = {}): ApprovalChange {
  return {
    token: USDC,
    owner: AGENT,
    spender: SPENDER,
    amount: '1000000',
    isUnlimited: false,
    usdValue: 1,
    kind: 'erc20',
    ...overrides,
  };
}

export function simulation(overrides: Partial<SimulationResult> = {}): SimulationResult {
  return {
    success: true,
    revertReason: null,
    movements: [],
    approvals: [],
    contractsTouched: [],
    gasUsed: '21000',
    ...overrides,
  };
}

export function state(overrides: Partial<SpendState> = {}): SpendState {
  return {
    now: NOW,
    spentLastHourUsd: 0,
    spentLastDayUsd: 0,
    knownCounterparties: [ALICE, ROUTER, USDC, WETH, SPENDER, MALLORY, ALICE_LOOKALIKE],
    threatAddresses: [],
    ...overrides,
  };
}

/**
 * A permissive baseline: every optional guard is off, so a rule under test is
 * the only thing that can fire. Individual tests switch on what they need.
 */
export function policy(overrides: Partial<PolicyInput> = {}): Policy {
  const base: PolicyInput = {
    version: 1,
    agent_id: 'test-agent',
    chain_id: 8453,
    behaviour: {
      block_on_simulation_failure: true,
      block_unknown_contracts: false,
      escalate_first_interaction: false,
      escalate_net_outflow: false,
    },
    approvals: { block_unlimited: false },
  };
  // Section-wise merge so a test can flip one knob without silently falling
  // back to the schema defaults for its siblings.
  return parsePolicyObject({
    ...base,
    ...overrides,
    behaviour: { ...base.behaviour, ...(overrides.behaviour ?? {}) },
    approvals: { ...base.approvals, ...(overrides.approvals ?? {}) },
    limits: { ...(overrides.limits ?? {}) },
    allowlists: { ...(overrides.allowlists ?? {}) },
    denylists: { ...(overrides.denylists ?? {}) },
    escalation: { ...(overrides.escalation ?? {}) },
  });
}
