/**
 * Threat intelligence ingestion.
 *
 * Deliberately separate from customer policy: these addresses are fed from an
 * external source, apply to every account, and cannot be edited — or waived —
 * through the policy routes. A customer can allowlist an address; they cannot
 * allowlist their way past the feed.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/client.js';

export const threatEntrySchema = z.object({
  address: z
    .string()
    .regex(/^0x[0-9a-fA-F]{40}$/)
    .transform((v) => v.toLowerCase()),
  category: z.string().min(1).max(100),
  notes: z.string().max(1_000).optional(),
});

export const threatFeedSchema = z.object({
  source: z.string().min(1).max(200),
  chain_id: z.number().int().positive(),
  entries: z.array(threatEntrySchema),
});

export type ThreatFeed = z.infer<typeof threatFeedSchema>;

export async function importThreatFeed(db: Database, feed: ThreatFeed): Promise<number> {
  const parsed = threatFeedSchema.parse(feed);
  if (parsed.entries.length === 0) return 0;

  for (const entry of parsed.entries) {
    await db.execute(sql`
      INSERT INTO threat_addresses (address, chain_id, category, source, notes)
      VALUES (${entry.address}, ${parsed.chain_id}, ${entry.category}, ${parsed.source}, ${entry.notes ?? null})
      ON CONFLICT (address, chain_id, source)
      DO UPDATE SET category = EXCLUDED.category, notes = EXCLUDED.notes, updated_at = now()
    `);
  }

  return parsed.entries.length;
}

/** Remove entries a source no longer publishes. */
export async function pruneThreatSource(
  db: Database,
  source: string,
  chainId: number,
  keep: readonly string[],
): Promise<number> {
  const list = keep.map((a) => a.toLowerCase()).join(',');
  const rows = await db.execute<{ address: string }>(sql`
    DELETE FROM threat_addresses
     WHERE source = ${source}
       AND chain_id = ${chainId}
       AND NOT (address = ANY(string_to_array(${list}, ',')))
    RETURNING address
  `);
  return rows.length;
}

export async function fetchThreatFeed(url: string, fetchImpl: typeof fetch = fetch): Promise<ThreatFeed> {
  const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`threat feed ${url} responded ${res.status}`);
  // A malformed feed is rejected outright: half-importing a blocklist leaves
  // the guard quietly less protective than its operator believes.
  return threatFeedSchema.parse(await res.json());
}
