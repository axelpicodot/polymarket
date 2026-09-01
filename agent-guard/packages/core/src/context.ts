/**
 * Derived view over a transaction + simulation, shared by every rule.
 *
 * Rules never look at calldata. Everything below is computed from what the
 * simulation actually did.
 */
import type {
  Address,
  ApprovalChange,
  AssetMovement,
  SimulationResult,
  SpendState,
  UnsignedTx,
} from './types.js';
import type { Policy } from './policy.js';

export interface RuleContext {
  readonly tx: UnsignedTx;
  readonly simulation: SimulationResult;
  readonly policy: Policy;
  readonly state: SpendState;
  readonly derived: DerivedFacts;
}

export interface DerivedFacts {
  /** the agent wallet, lowercased */
  readonly agent: Address;
  /** movements leaving the agent wallet */
  readonly outflows: readonly AssetMovement[];
  /** movements arriving at the agent wallet */
  readonly inflows: readonly AssetMovement[];
  /** distinct recipients of outflows, excluding the agent itself */
  readonly outflowRecipients: readonly Address[];
  /** total USD leaving the wallet; null if any outflow could not be priced */
  readonly outflowUsd: number | null;
  /** outflows whose USD value could not be resolved */
  readonly unpricedOutflows: readonly AssetMovement[];
  /** total USD arriving; null if any inflow could not be priced */
  readonly inflowUsd: number | null;
  /** every contract the execution touched, plus the direct callee */
  readonly contracts: readonly Address[];
  /** allowances granted by the agent wallet */
  readonly grantedApprovals: readonly ApprovalChange[];
}

export function lower(a: string): Address {
  return a.toLowerCase() as Address;
}

function uniq(addrs: Address[]): Address[] {
  return [...new Set(addrs)];
}

function sumUsd(movements: readonly AssetMovement[]): number | null {
  let total = 0;
  for (const m of movements) {
    if (m.usdValue === null || !Number.isFinite(m.usdValue)) return null;
    total += m.usdValue;
  }
  return total;
}

export function deriveFacts(tx: UnsignedTx, simulation: SimulationResult): DerivedFacts {
  const agent = lower(tx.from);

  const outflows = simulation.movements.filter(
    (m) => lower(m.from) === agent && lower(m.to) !== agent,
  );
  const inflows = simulation.movements.filter(
    (m) => lower(m.to) === agent && lower(m.from) !== agent,
  );

  const contracts = uniq([
    ...simulation.contractsTouched.map((c) => lower(c)),
    ...(tx.to ? [lower(tx.to)] : []),
  ]).filter((c) => c !== agent);

  return {
    agent,
    outflows,
    inflows,
    outflowRecipients: uniq(outflows.map((m) => lower(m.to))),
    outflowUsd: sumUsd(outflows),
    unpricedOutflows: outflows.filter((m) => m.usdValue === null),
    inflowUsd: sumUsd(inflows),
    contracts,
    grantedApprovals: simulation.approvals.filter((a) => lower(a.owner) === agent),
  };
}

export function buildContext(
  tx: UnsignedTx,
  simulation: SimulationResult,
  policy: Policy,
  state: SpendState,
): RuleContext {
  return { tx, simulation, policy, state, derived: deriveFacts(tx, simulation) };
}
