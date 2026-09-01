import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Address } from '@agent-guard/core';
import type { Database } from '../db/client.js';
import { accounts, agents } from '../db/schema.js';

export async function ensureAccount(db: Database, email: string): Promise<string> {
  const [existing] = await db.select().from(accounts).where(eq(accounts.email, email)).limit(1);
  if (existing) return existing.id;

  const id = randomUUID();
  await db.insert(accounts).values({ id, email }).onConflictDoNothing();
  const [row] = await db.select().from(accounts).where(eq(accounts.email, email)).limit(1);
  return row?.id ?? id;
}

export interface AgentRow {
  id: string;
  accountId: string;
  agentId: string;
  walletAddress: string;
  chainId: number;
}

export async function findAgent(
  db: Database,
  accountId: string,
  agentId: string,
): Promise<AgentRow | null> {
  const [row] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.accountId, accountId), eq(agents.agentId, agentId)))
    .limit(1);
  return row ?? null;
}

export async function ensureAgent(
  db: Database,
  accountId: string,
  agentId: string,
  walletAddress: Address,
  chainId: number,
): Promise<AgentRow> {
  const existing = await findAgent(db, accountId, agentId);
  if (existing) return existing;

  const row: AgentRow = {
    id: randomUUID(),
    accountId,
    agentId,
    walletAddress: walletAddress.toLowerCase(),
    chainId,
  };
  await db.insert(agents).values(row).onConflictDoNothing();
  return (await findAgent(db, accountId, agentId)) ?? row;
}

/** Fetch an agent by its primary key, scoped to the owning account. */
export async function findAgentById(
  db: Database,
  agentUuid: string,
  accountId: string,
): Promise<AgentRow | null> {
  const [row] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.id, agentUuid), eq(agents.accountId, accountId)))
    .limit(1);
  return row ?? null;
}

export interface AgentSummary extends AgentRow {
  activePolicyVersion: number | null;
  decisionCount: number;
  lastDecisionAt: Date | null;
}

/** Everything an operator console needs to list the agents on an account. */
export async function listAgents(db: Database, accountId: string): Promise<AgentSummary[]> {
  const rows = await db.execute<{
    id: string;
    account_id: string;
    agent_id: string;
    wallet_address: string;
    chain_id: number;
    active_policy_version: number | null;
    decision_count: string;
    last_decision_at: string | null;
  }>(sql`
    SELECT a.id,
           a.account_id,
           a.agent_id,
           a.wallet_address,
           a.chain_id,
           p.version                       AS active_policy_version,
           count(d.id)                     AS decision_count,
           max(d.created_at)               AS last_decision_at
      FROM agents a
      LEFT JOIN policies p ON p.agent_id = a.id AND p.active
      LEFT JOIN decisions d ON d.agent_id = a.id
     WHERE a.account_id = ${accountId}::uuid
     GROUP BY a.id, a.account_id, a.agent_id, a.wallet_address, a.chain_id, p.version
     ORDER BY a.agent_id
  `);

  return rows.map((r) => ({
    id: r.id,
    accountId: r.account_id,
    agentId: r.agent_id,
    walletAddress: r.wallet_address,
    chainId: r.chain_id,
    activePolicyVersion: r.active_policy_version,
    decisionCount: Number(r.decision_count),
    lastDecisionAt: r.last_decision_at ? new Date(r.last_decision_at) : null,
  }));
}
