import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { fetchThreatFeed, importThreatFeed, pruneThreatSource } from '../src/index.js';
import {
  AGENT_WALLET,
  ALICE,
  createHarness,
  hasDatabase,
  movement,
  simulation,
  tx,
  type TestHarness,
} from './helpers/server.js';

const PERMISSIVE_POLICY = `
version: 1
agent_id: trading-bot-01
chain_id: 8453
wallet_address: "${AGENT_WALLET}"
allowlists:
  recipients:
    - "${ALICE}"
behaviour:
  block_unknown_contracts: false
  escalate_first_interaction: false
  escalate_net_outflow: false
`;

describe.skipIf(!hasDatabase)('threat intelligence', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createHarness({ policyYaml: PERMISSIVE_POLICY });
  });
  afterEach(async () => {
    await h.close();
  });

  const evaluateTo = async (to: string) => {
    h.simulator.setScript(() =>
      simulation({ movements: [movement({ to: to as `0x${string}`, usdValue: 1 })] }),
    );
    return (
      await h.request({
        method: 'POST',
        url: '/v1/evaluate',
        headers: { authorization: `Bearer ${h.apiKey}` },
        payload: { agent_id: 'trading-bot-01', transaction: tx() },
      })
    ).json();
  };

  it('blocks an address from the feed even when the policy allowlists it', async () => {
    // The customer explicitly allows Alice. The feed says Alice is a drainer.
    expect((await evaluateTo(ALICE)).verdict).toBe('allow');

    await importThreatFeed(h.db, {
      source: 'threat-feed:internal',
      chain_id: 8453,
      entries: [{ address: ALICE, category: 'drainer', notes: 'reported 2026-01-01' }],
    });

    const blocked = await evaluateTo(ALICE);
    expect(blocked.verdict).toBe('block');
    expect(blocked.violations.map((v: { rule: string }) => v.rule)).toContain('recipient-denylist');
    expect(JSON.stringify(blocked.violations)).toContain('threat-feed:internal');
  });

  it('records the hit in the decision, so the reason survives the feed changing', async () => {
    await importThreatFeed(h.db, {
      source: 'threat-feed:internal',
      chain_id: 8453,
      entries: [{ address: ALICE, category: 'drainer' }],
    });
    const decision = await evaluateTo(ALICE);

    const stored = (
      await h.request({
        method: 'GET',
        url: `/v1/decisions/${decision.decision_id}`,
        headers: { authorization: `Bearer ${h.apiKey}` },
      })
    ).json();

    expect(stored.spend_state.threatAddresses).toEqual([
      { address: ALICE, category: 'drainer', source: 'threat-feed:internal' },
    ]);
  });

  it('scopes the feed by chain', async () => {
    await importThreatFeed(h.db, {
      source: 'threat-feed:internal',
      chain_id: 1,
      entries: [{ address: ALICE, category: 'drainer' }],
    });
    expect((await evaluateTo(ALICE)).verdict).toBe('allow');
  });

  it('re-importing updates rather than duplicating', async () => {
    const feed = {
      source: 'threat-feed:internal',
      chain_id: 8453,
      entries: [{ address: ALICE, category: 'drainer' }],
    };
    await importThreatFeed(h.db, feed);
    await importThreatFeed(h.db, { ...feed, entries: [{ address: ALICE, category: 'sanctioned' }] });

    const rows = await h.db.execute<{ category: string; count: string }>(
      sql`SELECT category, count(*) AS count FROM threat_addresses GROUP BY category`,
    );
    expect(rows).toEqual([{ category: 'sanctioned', count: '1' }]);
  });

  it('lets two sources flag the same address independently', async () => {
    await importThreatFeed(h.db, {
      source: 'feed-a',
      chain_id: 8453,
      entries: [{ address: ALICE, category: 'drainer' }],
    });
    await importThreatFeed(h.db, {
      source: 'feed-b',
      chain_id: 8453,
      entries: [{ address: ALICE, category: 'mixer' }],
    });

    const removed = await pruneThreatSource(h.db, 'feed-a', 8453, []);
    expect(removed).toBe(1);
    // feed-b still flags it, so the address is still blocked.
    expect((await evaluateTo(ALICE)).verdict).toBe('block');
  });

  it('rejects a malformed feed instead of importing half of it', async () => {
    await expect(
      importThreatFeed(h.db, {
        source: 'feed-a',
        chain_id: 8453,
        entries: [{ address: '0xnope', category: 'drainer' }],
      } as never),
    ).rejects.toThrow();

    const rows = await h.db.execute<{ count: string }>(sql`SELECT count(*) AS count FROM threat_addresses`);
    expect(Number(rows[0]?.count)).toBe(0);
  });

  it('refuses a remote feed that does not answer 200', async () => {
    const fetchImpl = (async () => ({ ok: false, status: 503 }) as Response) as unknown as typeof fetch;
    await expect(fetchThreatFeed('https://feed.example.test/base.json', fetchImpl)).rejects.toThrow(/503/);
  });

  it('parses a well-formed remote feed', async () => {
    const fetchImpl = (async () =>
      ({
        ok: true,
        json: async () => ({
          source: 'feed-remote',
          chain_id: 8453,
          entries: [{ address: ALICE.toUpperCase().replace('0X', '0x'), category: 'drainer' }],
        }),
      }) as unknown as Response) as unknown as typeof fetch;

    const feed = await fetchThreatFeed('https://feed.example.test/base.json', fetchImpl);
    expect(feed.entries[0]?.address).toBe(ALICE);
  });
});
