/**
 * The client an agent talks to.
 *
 * Surface on purpose small: build one, check a transaction, or wrap a wallet
 * client and forget the guard is there.
 */
import type { UnsignedTx, Verdict } from '@agent-guard/core';
import {
  GuardBlockedError,
  GuardConfigurationError,
  GuardEscalationDeniedError,
  GuardUnavailableError,
} from './errors.js';
import type { CheckContext, EscalationState, GuardOptions, GuardResult } from './types.js';
import { wrapWalletClient, type WalletClientLike } from './wallet.js';

const DEFAULTS = {
  baseUrl: 'http://127.0.0.1:3000',
  timeoutMs: 5_000,
  retries: 2,
  escalationTimeoutMs: 300_000,
  escalationPollIntervalMs: 2_000,
};

export interface Guard {
  check(tx: UnsignedTx, context?: CheckContext): Promise<GuardResult>;
  /** Ask, then wait for a human if the answer was `escalate`. Throws unless allowed. */
  assertAllowed(tx: UnsignedTx, context?: CheckContext): Promise<GuardResult>;
  getEscalation(escalationId: string): Promise<EscalationState>;
  waitForEscalation(escalationId: string, timeoutMs?: number): Promise<EscalationState>;
  wrapWalletClient<T extends WalletClientLike>(client: T): T;
  readonly agentId: string;
  readonly failMode: GuardOptions['failMode'];
}

export function createGuard(options: GuardOptions): Guard {
  // The one configuration mistake this SDK refuses to paper over. An implicit
  // default here would silently pick, on the caller's behalf, whether their
  // agent keeps trading while the guard is down.
  if (options.failMode !== 'closed' && options.failMode !== 'open') {
    throw new GuardConfigurationError(
      'failMode must be set explicitly to "closed" (block when the guard is unreachable) or "open" (let transactions through and log the incident)',
    );
  }
  if (!options.apiKey) throw new GuardConfigurationError('apiKey is required');
  if (!options.agentId) throw new GuardConfigurationError('agentId is required');

  const baseUrl = (options.baseUrl ?? DEFAULTS.baseUrl).replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const retries = options.retries ?? DEFAULTS.retries;
  const escalationTimeoutMs = options.escalationTimeoutMs ?? DEFAULTS.escalationTimeoutMs;
  const pollIntervalMs = options.escalationPollIntervalMs ?? DEFAULTS.escalationPollIntervalMs;

  async function request<T>(path: string, init: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.apiKey}`,
          ...(init.headers ?? {}),
        },
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`agent-guard responded ${res.status}: ${text.slice(0, 300)}`);
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error('agent-guard returned a body that is not JSON');
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function check(tx: UnsignedTx, context: CheckContext = {}): Promise<GuardResult> {
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const body = await request<{
          decision_id: string;
          verdict: Verdict;
          violations: GuardResult['violations'];
          simulation: GuardResult['simulation'];
          evaluated_at: string;
          policy_version: number;
          escalation_id: string | null;
        }>('/v1/evaluate', {
          method: 'POST',
          body: JSON.stringify({
            agent_id: options.agentId,
            transaction: tx,
            context: {
              ...(context.intent ? { intent: context.intent } : {}),
              ...(context.traceId ? { trace_id: context.traceId } : {}),
            },
          }),
        });

        return {
          decisionId: body.decision_id,
          verdict: body.verdict,
          violations: body.violations ?? [],
          simulation: body.simulation ?? null,
          escalationId: body.escalation_id ?? null,
          evaluatedAt: body.evaluated_at ?? null,
          policyVersion: body.policy_version ?? null,
          degraded: false,
        };
      } catch (err) {
        lastError = err as Error;
        options.onIncident?.({
          kind: /responded \d/.test(lastError.message) ? 'http_error' : 'unreachable',
          error: lastError,
          attempt,
          transaction: tx,
        });
        if (attempt < retries) await sleep(2 ** attempt * 200);
      }
    }

    const error = lastError ?? new Error('unknown transport failure');
    if (options.failMode === 'closed') throw new GuardUnavailableError(error);

    // failMode: 'open' — the caller chose to keep going. Say so loudly in the
    // result rather than returning something indistinguishable from a real
    // allow.
    return {
      decisionId: null,
      verdict: 'allow',
      violations: [],
      simulation: null,
      escalationId: null,
      evaluatedAt: null,
      policyVersion: null,
      degraded: true,
    };
  }

  async function getEscalation(escalationId: string): Promise<EscalationState> {
    const body = await request<{
      escalation_id: string;
      status: EscalationState['status'];
      verdict: EscalationState['verdict'];
      expires_at: string;
    }>(`/v1/escalations/${escalationId}`, { method: 'GET' });
    return {
      escalationId: body.escalation_id,
      status: body.status,
      verdict: body.verdict,
      expiresAt: body.expires_at,
    };
  }

  async function waitForEscalation(
    escalationId: string,
    waitMs = escalationTimeoutMs,
  ): Promise<EscalationState> {
    const deadline = Date.now() + waitMs;
    let last = await getEscalation(escalationId);
    while (last.status === 'pending' && Date.now() < deadline) {
      await sleep(pollIntervalMs);
      last = await getEscalation(escalationId);
    }
    return last;
  }

  async function assertAllowed(tx: UnsignedTx, context: CheckContext = {}): Promise<GuardResult> {
    const result = await check(tx, context);

    if (result.verdict === 'block') throw new GuardBlockedError(result, tx);
    if (result.verdict === 'allow') return result;

    // escalate: ask the caller's handler first, then fall back to waiting for
    // whoever answers the escalation.
    const handled = await options.onEscalation?.(result);
    if (handled === 'allow') return { ...result, verdict: 'allow' };
    if (handled === 'block') throw new GuardEscalationDeniedError(result, 'rejected');

    if (!result.escalationId) throw new GuardEscalationDeniedError(result, 'timeout');

    const final = await waitForEscalation(result.escalationId);
    if (final.verdict === 'allow') return { ...result, verdict: 'allow' };
    throw new GuardEscalationDeniedError(
      result,
      final.status === 'expired' ? 'expired' : final.status === 'rejected' ? 'rejected' : 'timeout',
    );
  }

  const guard: Guard = {
    agentId: options.agentId,
    failMode: options.failMode,
    check,
    assertAllowed,
    getEscalation,
    waitForEscalation,
    wrapWalletClient: (client) => wrapWalletClient(client, guard, options.chainId),
  };

  return guard;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
