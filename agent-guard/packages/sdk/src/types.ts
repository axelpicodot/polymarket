import type { Address, Decision, RuleViolation, SimulationResult, UnsignedTx, Verdict } from '@agent-guard/core';

export type { Address, Decision, RuleViolation, SimulationResult, UnsignedTx, Verdict };

/**
 * What happens when the guard cannot be reached.
 *
 * There is deliberately no default: whether an unreachable guard should stop
 * an agent or let it through is a decision about the caller's money, and it
 * belongs to the caller.
 */
export type FailMode = 'closed' | 'open';

export interface GuardResult {
  decisionId: string | null;
  verdict: Verdict;
  violations: RuleViolation[];
  simulation: SimulationResult | null;
  escalationId: string | null;
  evaluatedAt: string | null;
  policyVersion: number | null;
  /**
   * true when this verdict did not come from the guard: the API was
   * unreachable and `failMode: 'open'` let the transaction through.
   */
  degraded: boolean;
}

export interface CheckContext {
  intent?: string;
  traceId?: string;
}

export interface EscalationState {
  escalationId: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  verdict: 'allow' | 'block' | 'pending';
  expiresAt: string;
}

export interface GuardIncident {
  kind: 'unreachable' | 'http_error' | 'malformed_response';
  error: Error;
  attempt: number;
  transaction: UnsignedTx;
}

export interface GuardOptions {
  apiKey: string;
  agentId: string;
  baseUrl?: string;
  /** Required. See FailMode. */
  failMode: FailMode;
  /**
   * Called when a check comes back `escalate`. Return a verdict to decide on
   * the spot; return nothing to let the SDK wait for a human to answer.
   */
  onEscalation?: (result: GuardResult) => Promise<Verdict | void> | Verdict | void;
  /** Called whenever the guard could not be reached. */
  onIncident?: (incident: GuardIncident) => void;
  /** per-request timeout */
  timeoutMs?: number;
  /** how many times a transport failure is retried before failMode applies */
  retries?: number;
  /** how long to wait for a human to answer an escalation */
  escalationTimeoutMs?: number;
  escalationPollIntervalMs?: number;
  fetchImpl?: typeof fetch;
  /** chain id used when a transaction does not carry one */
  chainId?: number;
}
