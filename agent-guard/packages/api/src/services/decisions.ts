import { randomUUID } from 'node:crypto';
import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import type { Decision, SpendState, UnsignedTx } from '@agent-guard/core';
import type { Database } from '../db/client.js';
import { decisions } from '../db/schema.js';

export interface StoredDecision {
  id: string;
  agentId: string;
  policyId: string;
  verdict: Decision['verdict'];
  transaction: UnsignedTx;
  simulation: Decision['simulation'];
  violations: Decision['violations'];
  spendState: SpendState;
  declaredIntent: string | null;
  traceId: string | null;
  usdValue: string | null;
  createdAt: Date;
}

export interface RecordDecisionInput {
  agentUuid: string;
  policyId: string;
  decision: Decision;
  transaction: UnsignedTx;
  spendState: SpendState;
  declaredIntent?: string | undefined;
  traceId?: string | undefined;
  usdValue: number | null;
}

/**
 * Decisions are inserted and never touched again — the database enforces it
 * with a trigger, this function just never tries.
 */
export async function recordDecision(db: Database, input: RecordDecisionInput): Promise<StoredDecision> {
  const row = {
    id: randomUUID(),
    agentId: input.agentUuid,
    policyId: input.policyId,
    verdict: input.decision.verdict,
    transaction: input.transaction,
    simulation: input.decision.simulation,
    violations: input.decision.violations,
    spendState: input.spendState,
    declaredIntent: input.declaredIntent ?? null,
    traceId: input.traceId ?? null,
    usdValue: input.usdValue === null ? null : String(input.usdValue),
    // The audit timestamp is the instant the engine evaluated against, not a
    // second clock read a few milliseconds later. Two clocks would make the
    // rolling windows disagree with the row they were computed from.
    createdAt: new Date(input.spendState.now),
  };
  await db.insert(decisions).values(row);
  return row as StoredDecision;
}

export async function getDecision(db: Database, id: string): Promise<StoredDecision | null> {
  const [row] = await db.select().from(decisions).where(eq(decisions.id, id)).limit(1);
  return (row as StoredDecision) ?? null;
}

export interface DecisionCursor {
  createdAt: string;
  id: string;
}

export function encodeCursor(cursor: DecisionCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): DecisionCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as DecisionCursor;
    if (typeof parsed.createdAt !== 'string' || typeof parsed.id !== 'string') return null;
    if (Number.isNaN(Date.parse(parsed.createdAt))) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface ListDecisionsQuery {
  agentUuid: string;
  limit: number;
  cursor?: DecisionCursor | undefined;
}

export async function listDecisions(
  db: Database,
  query: ListDecisionsQuery,
): Promise<{ items: StoredDecision[]; nextCursor: string | null }> {
  const { agentUuid, limit, cursor } = query;

  // Keyset pagination on (created_at DESC, id DESC): stable even while new
  // decisions land between two pages.
  const where = cursor
    ? and(
        eq(decisions.agentId, agentUuid),
        or(
          lt(decisions.createdAt, new Date(cursor.createdAt)),
          and(eq(decisions.createdAt, new Date(cursor.createdAt)), lt(decisions.id, sql`${cursor.id}::uuid`)),
        ),
      )
    : eq(decisions.agentId, agentUuid);

  const rows = (await db
    .select()
    .from(decisions)
    .where(where)
    .orderBy(desc(decisions.createdAt), desc(decisions.id))
    .limit(limit + 1)) as StoredDecision[];

  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  const nextCursor =
    rows.length > limit && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) : null;

  return { items, nextCursor };
}
