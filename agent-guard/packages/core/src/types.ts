/**
 * Shared domain types for Agent Guard.
 *
 * This module is intentionally dependency-free: it is imported by the rules
 * engine (pure), the simulator, the API and the published SDK.
 */

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

/** A transaction an agent wants to send, before it is signed. */
export interface UnsignedTx {
  chainId: number;
  from: Address;
  to: Address;
  /** wei, decimal string */
  value: string;
  data: Hex;
  gas?: string;
}

/** Native asset sentinel used in place of a token address. */
export const NATIVE = 'native' as const;
export type AssetRef = Address | typeof NATIVE;

/** One asset transfer observed while simulating the transaction. */
export interface AssetMovement {
  asset: AssetRef;
  symbol: string;
  decimals: number;
  from: Address;
  to: Address;
  /** raw units (wei / token base units / tokenId for ERC-721) */
  amount: string;
  /** null when no price could be resolved — never treat null as zero */
  usdValue: number | null;
  /** present for ERC-721 / ERC-1155 movements */
  tokenId?: string;
  standard?: 'native' | 'erc20' | 'erc721' | 'erc1155';
}

/** One allowance change observed while simulating the transaction. */
export interface ApprovalChange {
  token: Address;
  owner: Address;
  spender: Address;
  /** raw units; for setApprovalForAll(true) this is the unlimited sentinel */
  amount: string;
  isUnlimited: boolean;
  /**
   * Addition to the spec type, mirroring `AssetMovement.usdValue`: the rules
   * engine is pure and cannot price anything itself, so the exposure an
   * allowance represents has to reach it through the simulation result.
   * null when no price could be resolved.
   */
  usdValue: number | null;
  /** 'erc20' | 'permit2' | 'erc721-all' — how the allowance was expressed */
  kind?: 'erc20' | 'permit2' | 'erc721-all';
  /** Permit2 allowances carry their own expiry */
  expiration?: string;
}

export interface SimulationResult {
  success: boolean;
  revertReason: string | null;
  movements: AssetMovement[];
  approvals: ApprovalChange[];
  contractsTouched: Address[];
  gasUsed: string;
  /** true when the simulator gave up (timeout, RPC failure). Never `allow`. */
  incomplete?: boolean;
}

export type Verdict = 'allow' | 'block' | 'escalate';
export type Severity = 'block' | 'escalate';

export interface RuleViolation {
  rule: string;
  severity: Severity;
  message: string;
  detail: Record<string, unknown>;
}

export interface Decision {
  verdict: Verdict;
  violations: RuleViolation[];
  simulation: SimulationResult;
  /** ISO-8601; taken from the injected state, never from a hidden clock */
  evaluatedAt: string;
}

/**
 * Externally sourced threat intelligence. Deliberately *not* part of the
 * customer policy: it is fed from a separate feed and always blocks.
 */
export interface ThreatEntry {
  address: Address;
  category: string;
  source: string;
  notes?: string;
}

/**
 * Everything the engine needs to know about the world that is not the
 * transaction, the simulation or the policy. Injected so that `evaluate`
 * stays pure and any past decision can be replayed byte-for-byte.
 */
export interface SpendState {
  /** ISO-8601 evaluation instant */
  now: string;
  /** USD already spent by this agent over the trailing hour (allowed txs) */
  spentLastHourUsd: number;
  /** USD already spent by this agent over the trailing 24h (allowed txs) */
  spentLastDayUsd: number;
  /** addresses this agent has already interacted with in an allowed tx */
  knownCounterparties: Address[];
  /** threat feed entries relevant to this transaction */
  threatAddresses?: ThreatEntry[];
}

export const EMPTY_SPEND_STATE: Omit<SpendState, 'now'> = {
  spentLastHourUsd: 0,
  spentLastDayUsd: 0,
  knownCounterparties: [],
  threatAddresses: [],
};
