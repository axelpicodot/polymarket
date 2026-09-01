import { randomUUID } from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { parsePolicyObject, type Policy } from '@agent-guard/core';
import type { Database } from '../db/client.js';
import { policies } from '../db/schema.js';

export interface PolicyRow {
  id: string;
  agentId: string;
  version: number;
  document: Policy;
  active: boolean;
  createdAt: Date;
}

export async function getActivePolicy(db: Database, agentUuid: string): Promise<PolicyRow | null> {
  const [row] = await db
    .select()
    .from(policies)
    .where(and(eq(policies.agentId, agentUuid), eq(policies.active, true)))
    .limit(1);
  return row ?? null;
}

export async function listPolicyVersions(db: Database, agentUuid: string): Promise<PolicyRow[]> {
  return db.select().from(policies).where(eq(policies.agentId, agentUuid)).orderBy(desc(policies.version));
}

/**
 * Publish a new version.
 *
 * Policies are never overwritten: a change is a new row plus a flip of the
 * active flag, so every stored decision can still name the exact document that
 * produced it. The partial unique index keeps "exactly one active version"
 * true even under concurrent publishes.
 */
export async function publishPolicy(db: Database, agentUuid: string, document: Policy): Promise<PolicyRow> {
  const validated = parsePolicyObject(document);

  return db.transaction(async (tx) => {
    const [latest] = await tx
      .select({ version: policies.version })
      .from(policies)
      .where(eq(policies.agentId, agentUuid))
      .orderBy(desc(policies.version))
      .limit(1);

    await tx.update(policies).set({ active: false }).where(eq(policies.agentId, agentUuid));

    const row = {
      id: randomUUID(),
      agentId: agentUuid,
      version: (latest?.version ?? 0) + 1,
      document: validated,
      active: true,
    };
    await tx.insert(policies).values(row);
    const [inserted] = await tx.select().from(policies).where(eq(policies.id, row.id)).limit(1);
    return inserted as PolicyRow;
  });
}
