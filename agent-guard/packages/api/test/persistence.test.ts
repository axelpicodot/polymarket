import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createHarness, hasDatabase, movement, simulation, tx, type TestHarness } from './helpers/server.js';

describe.skipIf(!hasDatabase)('persistence invariants', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createHarness();
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 1 })] }));
  });
  afterEach(async () => {
    await h.close();
  });

  const evaluateOnce = async () =>
    (
      await h.request({
        method: 'POST',
        url: '/v1/evaluate',
        headers: { authorization: `Bearer ${h.apiKey}` },
        payload: { agent_id: 'trading-bot-01', transaction: tx() },
      })
    ).json();

  it('refuses an UPDATE on decisions — the journal is append-only', async () => {
    const created = await evaluateOnce();
    await expect(
      h.db.execute(sql`UPDATE decisions SET verdict = 'allow' WHERE id = ${created.decision_id}::uuid`),
    ).rejects.toThrow(/append-only/);
  });

  it('refuses a DELETE on decisions', async () => {
    const created = await evaluateOnce();
    await expect(
      h.db.execute(sql`DELETE FROM decisions WHERE id = ${created.decision_id}::uuid`),
    ).rejects.toThrow(/append-only/);
  });

  it('every decision names the policy version that produced it', async () => {
    const created = await evaluateOnce();
    const rows = await h.db.execute<{ version: number }>(sql`
      SELECT p.version FROM decisions d JOIN policies p ON p.id = d.policy_id
       WHERE d.id = ${created.decision_id}::uuid
    `);
    expect(rows[0]?.version).toBe(1);
  });

  it('a decision keeps pointing at its own version after the policy changes', async () => {
    const before = await evaluateOnce();

    await h.request({
      method: 'PUT',
      url: '/v1/policies/trading-bot-01',
      headers: { authorization: `Bearer ${h.apiKey}` },
      payload: {
        document: {
          version: 1,
          agent_id: 'trading-bot-01',
          chain_id: 8453,
          limits: { per_transaction_usd: 1 },
        },
      },
    });

    const after = await evaluateOnce();

    const rows = await h.db.execute<{ id: string; version: number }>(sql`
      SELECT d.id, p.version FROM decisions d JOIN policies p ON p.id = d.policy_id
       WHERE d.id IN (${before.decision_id}::uuid, ${after.decision_id}::uuid)
    `);
    const byId = new Map(rows.map((r) => [r.id, r.version]));
    expect(byId.get(before.decision_id)).toBe(1);
    expect(byId.get(after.decision_id)).toBe(2);
  });

  it('keeps exactly one active policy version per agent', async () => {
    for (let i = 0; i < 3; i++) {
      await h.request({
        method: 'PUT',
        url: '/v1/policies/trading-bot-01',
        headers: { authorization: `Bearer ${h.apiKey}` },
        payload: {
          document: {
            version: 1,
            agent_id: 'trading-bot-01',
            chain_id: 8453,
            limits: { per_transaction_usd: 10 + i },
          },
        },
      });
    }

    const rows = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM policies WHERE active`,
    );
    expect(Number(rows[0]?.count)).toBe(1);

    const all = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM policies`);
    expect(Number(all[0]?.count)).toBe(4); // bootstrap + three publications
  });
});
