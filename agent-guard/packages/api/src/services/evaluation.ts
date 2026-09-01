/**
 * The one place where the pieces meet: simulate, read history, evaluate,
 * persist, and — if the verdict is `escalate` — open a request for a human.
 *
 * Note the order. Nothing about the policy is applied before the simulation has
 * said what the transaction actually does.
 */
import { deriveFacts, evaluate, type Address, type Decision, type UnsignedTx } from '@agent-guard/core';
import type { Simulator } from '@agent-guard/simulator';
import type { Database } from '../db/client.js';
import { findAgent } from './agents.js';
import { getActivePolicy } from './policies.js';
import { loadSpendState } from './spend-state.js';
import { recordDecision } from './decisions.js';
import { createEscalation, dispatchWebhook } from './escalations.js';

export interface EvaluationDeps {
  db: Database;
  simulator: Simulator;
  clock?: () => Date;
  webhookSecret?: string | undefined;
  /** hands a background promise to the server so shutdown and tests can await it */
  track?: (promise: Promise<unknown>) => void;
  fetchImpl?: typeof fetch;
}

export interface EvaluateRequest {
  accountId: string;
  agentId: string;
  transaction: UnsignedTx;
  intent?: string | undefined;
  traceId?: string | undefined;
}

export type EvaluateOutcome =
  | {
      ok: true;
      decisionId: string;
      decision: Decision;
      policyVersion: number;
      escalationId: string | null;
    }
  | { ok: false; status: number; code: string; message: string };

/** Every address this transaction puts the wallet in contact with. */
export function candidateAddresses(tx: UnsignedTx, decision: Decision): Address[] {
  const facts = deriveFacts(tx, decision.simulation);
  return [
    ...new Set<Address>([
      tx.to.toLowerCase() as Address,
      ...facts.outflowRecipients,
      ...facts.contracts,
      ...facts.grantedApprovals.map((a) => a.spender.toLowerCase() as Address),
    ]),
  ];
}

export async function evaluateTransaction(
  deps: EvaluationDeps,
  request: EvaluateRequest,
): Promise<EvaluateOutcome> {
  const { db, simulator } = deps;
  const now = (deps.clock ?? (() => new Date()))();

  const agent = await findAgent(db, request.accountId, request.agentId);
  if (!agent) {
    return { ok: false, status: 404, code: 'unknown_agent', message: `no agent "${request.agentId}" on this account` };
  }

  const policyRow = await getActivePolicy(db, agent.id);
  if (!policyRow) {
    return {
      ok: false,
      status: 409,
      code: 'no_active_policy',
      message: `agent "${request.agentId}" has no active policy`,
    };
  }
  const policy = policyRow.document;

  const tx = request.transaction;
  if (tx.chainId !== policy.chain_id) {
    return {
      ok: false,
      status: 400,
      code: 'chain_mismatch',
      message: `policy covers chain ${policy.chain_id}, transaction targets ${tx.chainId}`,
    };
  }

  // The wallet an agent may spend from is pinned. A transaction from anywhere
  // else is not this agent's to submit, whatever the policy would have said.
  if (tx.from.toLowerCase() !== agent.walletAddress.toLowerCase()) {
    return {
      ok: false,
      status: 403,
      code: 'wallet_mismatch',
      message: `agent "${request.agentId}" is bound to ${agent.walletAddress}`,
    };
  }

  const simulation = await simulator.simulate(tx);
  const facts = deriveFacts(tx, simulation);

  const spendState = await loadSpendState(db, {
    agentUuid: agent.id,
    chainId: agent.chainId,
    now,
    candidates: [
      tx.to.toLowerCase() as Address,
      ...facts.outflowRecipients,
      ...facts.contracts,
      ...facts.grantedApprovals.map((a) => a.spender.toLowerCase() as Address),
    ],
  });

  const decision = evaluate(tx, simulation, policy, spendState);

  const stored = await recordDecision(db, {
    agentUuid: agent.id,
    policyId: policyRow.id,
    decision,
    transaction: tx,
    spendState,
    declaredIntent: request.intent,
    traceId: request.traceId,
    usdValue: facts.outflowUsd,
  });

  let escalationId: string | null = null;
  if (decision.verdict === 'escalate') {
    const escalation = await createEscalation(db, { decisionId: stored.id, policy, now });
    escalationId = escalation.id;

    if (policy.escalation.webhook) {
      const promise = dispatchWebhook({
        url: policy.escalation.webhook,
        secret: deps.webhookSecret,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        payload: {
          escalation_id: escalation.id,
          decision_id: stored.id,
          agent_id: request.agentId,
          verdict: decision.verdict,
          violations: decision.violations,
          declared_intent: request.intent ?? null,
          expires_at: escalation.expiresAt.toISOString(),
        },
      });
      deps.track?.(promise);
    }
  }

  return {
    ok: true,
    decisionId: stored.id,
    decision,
    policyVersion: policyRow.version,
    escalationId,
  };
}
