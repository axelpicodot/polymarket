/**
 * Everything the engine needs to know about history, read once per evaluation.
 *
 * Rolling spend is an aggregate over `decisions` filtered on allowed verdicts —
 * no denormalised counter, so a decision made today can be recomputed from the
 * same rows tomorrow.
 */
import { sql } from 'drizzle-orm';
import type { Address, SpendState, ThreatEntry } from '@agent-guard/core';
import type { Database } from '../db/client.js';

export interface SpendStateQuery {
  agentUuid: string;
  chainId: number;
  now: Date;
  /** addresses this transaction touches, to be checked for prior contact */
  candidates: readonly Address[];
}

export async function loadSpendState(db: Database, query: SpendStateQuery): Promise<SpendState> {
  const { agentUuid, now, candidates, chainId } = query;
  const lowered = [...new Set(candidates.map((a) => a.toLowerCase()))];

  const [totals, known, threats] = await Promise.all([
    rollingTotals(db, agentUuid, now),
    lowered.length > 0 ? knownCounterparties(db, agentUuid, lowered) : Promise.resolve([]),
    lowered.length > 0 ? threatHits(db, chainId, lowered) : Promise.resolve([]),
  ]);

  return {
    now: now.toISOString(),
    spentLastHourUsd: totals.hour,
    spentLastDayUsd: totals.day,
    knownCounterparties: known,
    threatAddresses: threats,
  };
}

async function rollingTotals(
  db: Database,
  agentUuid: string,
  now: Date,
): Promise<{ hour: number; day: number }> {
  const rows = await db.execute<{ hour: string | null; day: string | null }>(sql`
    SELECT
      COALESCE(SUM(usd_value) FILTER (WHERE created_at > ${now.toISOString()}::timestamptz - interval '1 hour'), 0) AS hour,
      COALESCE(SUM(usd_value) FILTER (WHERE created_at > ${now.toISOString()}::timestamptz - interval '24 hours'), 0) AS day
    FROM decisions
    WHERE agent_id = ${agentUuid}::uuid
      AND verdict = 'allow'
      AND created_at > ${now.toISOString()}::timestamptz - interval '24 hours'
  `);
  const row = rows[0];
  return { hour: Number(row?.hour ?? 0), day: Number(row?.day ?? 0) };
}

/**
 * Which of these addresses has the agent already dealt with in an allowed
 * transaction? Counterparties are read back out of the stored simulations, so
 * an address that only ever appeared deep in an execution trace still counts.
 */
async function knownCounterparties(
  db: Database,
  agentUuid: string,
  candidates: string[],
): Promise<Address[]> {
  // Addresses are hex, so a comma-joined list is unambiguous — and it keeps the
  // candidate set a single bound parameter rather than an interpolated array.
  const list = candidates.join(',');
  const rows = await db.execute<{ addr: string }>(sql`
    SELECT DISTINCT addr FROM (
      SELECT lower(d.transaction->>'to') AS addr
        FROM decisions d
       WHERE d.agent_id = ${agentUuid}::uuid AND d.verdict = 'allow'
      UNION ALL
      SELECT lower(m->>'to')
        FROM decisions d
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(d.simulation->'movements', '[]'::jsonb)) m
       WHERE d.agent_id = ${agentUuid}::uuid AND d.verdict = 'allow'
      UNION ALL
      SELECT lower(c)
        FROM decisions d
        CROSS JOIN LATERAL jsonb_array_elements_text(COALESCE(d.simulation->'contractsTouched', '[]'::jsonb)) c
       WHERE d.agent_id = ${agentUuid}::uuid AND d.verdict = 'allow'
    ) seen
    WHERE addr = ANY(string_to_array(${list}, ','))
  `);
  return rows.map((r) => r.addr as Address);
}

async function threatHits(db: Database, chainId: number, candidates: string[]): Promise<ThreatEntry[]> {
  const list = candidates.join(',');
  const rows = await db.execute<{ address: string; category: string; source: string; notes: string | null }>(sql`
    SELECT address, category, source, notes
      FROM threat_addresses
     WHERE chain_id = ${chainId}
       AND lower(address) = ANY(string_to_array(${list}, ','))
  `);
  return rows.map((r) => ({
    address: r.address.toLowerCase() as Address,
    category: r.category,
    source: r.source,
    ...(r.notes ? { notes: r.notes } : {}),
  }));
}
