import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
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
