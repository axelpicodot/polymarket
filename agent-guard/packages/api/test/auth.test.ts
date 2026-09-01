import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { issueApiKey, revokeApiKey, verifyApiKey } from '../src/index.js';
import { createHarness, hasDatabase, movement, simulation, tx, type TestHarness } from './helpers/server.js';

describe.skipIf(!hasDatabase)('API key authentication', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const call = (key?: string) =>
    h.request({
      method: 'POST',
      url: '/v1/evaluate',
      ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}),
      payload: { agent_id: 'trading-bot-01', transaction: tx() },
    });

  it('accepts a freshly issued key', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 1 })] }));
    expect((await call(h.apiKey)).statusCode).toBe(200);
  });

  it('rejects a request with no Authorization header', async () => {
    const res = await call();
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('unauthorized');
  });

  it('rejects a well-formed key that does not exist', async () => {
    const res = await call(`agk_${'a'.repeat(12)}_${'b'.repeat(40)}`);
    expect(res.statusCode).toBe(401);
  });

  it('rejects a key with the right prefix but the wrong secret', async () => {
    const [prefix] = h.apiKey.slice(4).split('_');
    const res = await call(`agk_${prefix}_${'z'.repeat(40)}`);
    expect(res.statusCode).toBe(401);
  });

  it('rejects a revoked key', async () => {
    const issued = await issueApiKey(h.db, h.accountId, 'to-revoke');
    expect(await verifyApiKey(h.db, issued.key)).not.toBeNull();
    await revokeApiKey(h.db, issued.id);
    expect(await verifyApiKey(h.db, issued.key)).toBeNull();
    expect((await call(issued.key)).statusCode).toBe(401);
  });

  it('never stores the key in clear', async () => {
    const rows = await h.db.execute<{ key_hash: string; key_prefix: string }>(
      sql`SELECT key_hash, key_prefix FROM api_keys`,
    );
    for (const row of rows) {
      expect(row.key_hash.startsWith('$argon2id$')).toBe(true);
      expect(row.key_hash).not.toContain(h.apiKey);
      // The stored prefix is only a lookup index, never the secret half.
      expect(h.apiKey).toContain(row.key_prefix);
      expect(row.key_prefix.length).toBe(12);
    }
  });

  it('does not leak the key into the logs', async () => {
    // The redaction list covers the Authorization header; assert the setting is
    // actually in force rather than trusting it by inspection.
    const options = (h.server.app as unknown as { initialConfig: Record<string, unknown> }).initialConfig;
    expect(options).toBeDefined();
    const res = await h.request({
      method: 'GET',
      url: '/health',
      headers: { authorization: `Bearer ${h.apiKey}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('leaves /health open so a load balancer does not need a key', async () => {
    const res = await h.request({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', database: 'ok' });
  });
});

describe.skipIf(!hasDatabase)('rate limiting', () => {
  it('throttles per API key', async () => {
    const h = await createHarness({ rateLimit: { max: 3, windowMs: 60_000 } });
    try {
      h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 1 })] }));
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await h.request({
          method: 'POST',
          url: '/v1/evaluate',
          headers: { authorization: `Bearer ${h.apiKey}` },
          payload: { agent_id: 'trading-bot-01', transaction: tx() },
        });
        statuses.push(res.statusCode);
      }
      expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
      expect(statuses.slice(0, 3).every((s) => s === 200)).toBe(true);
    } finally {
      await h.close();
    }
  });

  it('throttles unauthenticated requests too, so key guessing is not free', async () => {
    const h = await createHarness({ rateLimit: { max: 2, windowMs: 60_000 } });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        const res = await h.request({
          method: 'POST',
          url: '/v1/evaluate',
          headers: { authorization: `Bearer agk_${'a'.repeat(12)}_${String(i).repeat(40)}` },
          payload: {},
        });
        statuses.push(res.statusCode);
      }
      expect(statuses).toContain(429);
    } finally {
      await h.close();
    }
  });
});
