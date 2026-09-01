import 'server-only';

/**
 * The guard's HTTP client, server side only.
 *
 * The API key lives in this process and never reaches the browser: every page
 * is a server component and every mutation is a server action. That is the
 * whole reason the dashboard is a server, not a static bundle.
 */
const BASE_URL = process.env.GUARD_API_URL ?? 'http://127.0.0.1:3000';
const API_KEY = process.env.GUARD_API_KEY ?? '';

export class GuardApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`guard API responded ${status}: ${body.slice(0, 300)}`);
    this.name = 'GuardApiError';
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    cache: 'no-store',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new GuardApiError(res.status, text);
  return (text ? JSON.parse(text) : null) as T;
}

// ------------------------------------------------------------------ types

export type Verdict = 'allow' | 'block' | 'escalate';

export interface Violation {
  rule: string;
  severity: 'block' | 'escalate';
  message: string;
  detail: Record<string, unknown>;
}

export interface Movement {
  asset: string;
  symbol: string;
  decimals: number;
  from: string;
  to: string;
  amount: string;
  usdValue: number | null;
  standard?: string;
  tokenId?: string;
}

export interface Approval {
  token: string;
  owner: string;
  spender: string;
  amount: string;
  isUnlimited: boolean;
  usdValue: number | null;
  kind?: string;
}

export interface Simulation {
  success: boolean;
  revertReason: string | null;
  movements: Movement[];
  approvals: Approval[];
  contractsTouched: string[];
  gasUsed: string;
  incomplete?: boolean;
}

export interface DecisionSummary {
  decision_id: string;
  verdict: Verdict;
  violations: Violation[];
  simulation: Simulation;
  transaction: { chainId: number; from: string; to: string; value: string; data: string };
  declared_intent: string | null;
  trace_id: string | null;
  usd_value: number | null;
  policy_id: string;
  spend_state: {
    now: string;
    spentLastHourUsd: number;
    spentLastDayUsd: number;
    knownCounterparties: string[];
    threatAddresses?: Array<{ address: string; category: string; source: string }>;
  };
  created_at: string;
}

export interface Agent {
  agent_id: string;
  wallet_address: string;
  chain_id: number;
  active_policy_version: number | null;
  decision_count: number;
  last_decision_at: string | null;
}

export interface Escalation {
  escalation_id: string;
  decision_id: string;
  agent_id: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  verdict: 'allow' | 'block' | 'pending';
  declared_intent: string | null;
  usd_value: number | null;
  violations: Violation[];
  expires_at: string;
  on_timeout: 'block' | 'allow';
  created_at: string;
  resolved_by: string | null;
  resolved_at: string | null;
}

export interface PolicyView {
  agent_id: string;
  wallet_address: string;
  chain_id: number;
  version: number;
  document: Record<string, unknown>;
  created_at: string;
  versions: Array<{ version: number; active: boolean; created_at: string }>;
}

export interface ApiKey {
  id: string;
  key_prefix: string;
  label: string | null;
  revoked_at: string | null;
  created_at: string;
  current: boolean;
}

// ------------------------------------------------------------------ calls

export const api = {
  health: () => call<{ status: string; database: string }>('/health'),

  agents: () => call<{ items: Agent[] }>('/v1/agents'),

  decisions: (agentId: string, limit = 50, cursor?: string) =>
    call<{ items: DecisionSummary[]; next_cursor: string | null }>(
      `/v1/decisions?agent_id=${encodeURIComponent(agentId)}&limit=${limit}` +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),
    ),

  decision: (id: string) => call<DecisionSummary>(`/v1/decisions/${id}`),

  escalations: (status = 'pending') =>
    call<{ items: Escalation[] }>(`/v1/escalations?status=${status}`),

  resolveEscalation: (id: string, action: 'approve' | 'reject', resolvedBy: string) =>
    call<{ status: string; verdict: string }>(`/v1/escalations/${id}/${action}`, {
      method: 'POST',
      body: JSON.stringify({ resolved_by: resolvedBy }),
    }),

  policy: (agentId: string) => call<PolicyView>(`/v1/policies/${encodeURIComponent(agentId)}`),

  publishPolicy: (agentId: string, yaml: string) =>
    call<{ version: number }>(`/v1/policies/${encodeURIComponent(agentId)}`, {
      method: 'PUT',
      body: JSON.stringify({ yaml }),
    }),

  keys: () => call<{ items: ApiKey[] }>('/v1/keys'),

  createKey: (label: string) =>
    call<{ id: string; key_prefix: string; key: string }>('/v1/keys', {
      method: 'POST',
      body: JSON.stringify({ label }),
    }),

  revokeKey: (id: string) => call<{ id: string }>(`/v1/keys/${id}/revoke`, { method: 'POST' }),
};
