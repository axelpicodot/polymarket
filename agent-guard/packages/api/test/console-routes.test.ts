import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyApiKey } from '../src/index.js';
import { createHarness, hasDatabase, movement, simulation, tx, type TestHarness } from './helpers/server.js';

describe.skipIf(!hasDatabase)('operator console routes', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  const auth = () => ({ authorization: `Bearer ${h.apiKey}` });

  describe('GET /v1/agents', () => {
    it('lists the agents on the account with their active policy version', async () => {
      const res = await h.request({ method: 'GET', url: '/v1/agents', headers: auth() });
      expect(res.statusCode).toBe(200);
      expect(res.json().items).toEqual([
        {
          agent_id: 'trading-bot-01',
          wallet_address: '0x1111111111111111111111111111111111111111',
          chain_id: 8453,
          active_policy_version: 1,
          decision_count: 0,
          last_decision_at: null,
        },
      ]);
    });

    it('counts decisions as they land', async () => {
      h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 1 })] }));
      await h.request({
        method: 'POST',
        url: '/v1/evaluate',
        headers: auth(),
        payload: { agent_id: 'trading-bot-01', transaction: tx() },
      });

      const res = await h.request({ method: 'GET', url: '/v1/agents', headers: auth() });
      expect(res.json().items[0].decision_count).toBe(1);
      expect(res.json().items[0].last_decision_at).toBe(h.now().toISOString());
    });

    it('does not leak another account\'s agents', async () => {
      const other = await h.addAccount();
      const res = await h.request({
        method: 'GET',
        url: '/v1/agents',
        headers: { authorization: `Bearer ${other.apiKey}` },
      });
      // trading-bot-01 exists in this very database, on the other account.
      expect(res.json().items).toEqual([]);
    });
  });

  describe('GET /v1/escalations', () => {
    it('returns the queue a reviewer works from', async () => {
      h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: null })] }));
      const decision = (
        await h.request({
          method: 'POST',
          url: '/v1/evaluate',
          headers: auth(),
          payload: { agent_id: 'trading-bot-01', transaction: tx(), context: { intent: 'pay someone' } },
        })
      ).json();

      const res = await h.request({ method: 'GET', url: '/v1/escalations', headers: auth() });
      expect(res.statusCode).toBe(200);
      const item = res.json().items[0];
      expect(item).toMatchObject({
        decision_id: decision.decision_id,
        agent_id: 'trading-bot-01',
        status: 'pending',
        verdict: 'pending',
        declared_intent: 'pay someone',
        on_timeout: 'block',
      });
      // Enough of the decision to answer without a second round trip.
      expect(item.violations.length).toBeGreaterThan(0);
    });

    it('filters by status', async () => {
      h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: null })] }));
      await h.request({
        method: 'POST',
        url: '/v1/evaluate',
        headers: auth(),
        payload: { agent_id: 'trading-bot-01', transaction: tx() },
      });

      const approved = await h.request({
        method: 'GET',
        url: '/v1/escalations?status=approved',
        headers: auth(),
      });
      expect(approved.json().items).toEqual([]);

      const all = await h.request({ method: 'GET', url: '/v1/escalations?status=all', headers: auth() });
      expect(all.json().items).toHaveLength(1);
    });

    it('does not expose escalations from another account', async () => {
      h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: null })] }));
      await h.request({
        method: 'POST',
        url: '/v1/evaluate',
        headers: auth(),
        payload: { agent_id: 'trading-bot-01', transaction: tx() },
      });

      const other = await h.addAccount();
      const res = await h.request({
        method: 'GET',
        url: '/v1/escalations?status=all',
        headers: { authorization: `Bearer ${other.apiKey}` },
      });
      expect(res.json().items).toEqual([]);
    });
  });

  describe('API key management', () => {
    it('lists keys without ever returning anything usable to authenticate', async () => {
      const res = await h.request({ method: 'GET', url: '/v1/keys', headers: auth() });
      const item = res.json().items[0];

      expect(item.label).toBe('test');
      expect(item.current).toBe(true);
      expect(item.revoked_at).toBeNull();
      expect(h.apiKey).toContain(item.key_prefix);
      // The response must not contain the key, nor its hash.
      expect(res.body).not.toContain(h.apiKey);
      expect(res.body).not.toContain('argon2');
      expect(Object.keys(item)).not.toContain('key_hash');
    });

    it('issues a key that works, and shows the secret exactly once', async () => {
      const created = await h.request({
        method: 'POST',
        url: '/v1/keys',
        headers: auth(),
        payload: { label: 'dashboard' },
      });
      expect(created.statusCode).toBe(201);
      const issued = created.json();
      expect(await verifyApiKey(h.db, issued.key)).not.toBeNull();

      const listed = await h.request({ method: 'GET', url: '/v1/keys', headers: auth() });
      expect(listed.body).not.toContain(issued.key);
      expect(listed.json().items).toHaveLength(2);
    });

    it('revokes a key, and the revoked key stops working', async () => {
      const issued = (
        await h.request({ method: 'POST', url: '/v1/keys', headers: auth(), payload: { label: 'temp' } })
      ).json();

      const revoked = await h.request({
        method: 'POST',
        url: `/v1/keys/${issued.id}/revoke`,
        headers: auth(),
      });
      expect(revoked.statusCode).toBe(200);

      const denied = await h.request({
        method: 'GET',
        url: '/v1/agents',
        headers: { authorization: `Bearer ${issued.key}` },
      });
      expect(denied.statusCode).toBe(401);
    });

    it('refuses to revoke a key belonging to another account', async () => {
      const other = await h.addAccount();
      const theirs = (
        await h.request({
          method: 'POST',
          url: '/v1/keys',
          headers: { authorization: `Bearer ${other.apiKey}` },
          payload: { label: 'theirs' },
        })
      ).json();

      const res = await h.request({ method: 'POST', url: `/v1/keys/${theirs.id}/revoke`, headers: auth() });
      expect(res.statusCode).toBe(404);
      // Still usable: the wrong account asking must change nothing.
      expect(await verifyApiKey(h.db, theirs.key)).not.toBeNull();
    });

    it('refuses to revoke the same key twice', async () => {
      const issued = (
        await h.request({ method: 'POST', url: '/v1/keys', headers: auth(), payload: { label: 'temp' } })
      ).json();
      await h.request({ method: 'POST', url: `/v1/keys/${issued.id}/revoke`, headers: auth() });

      const second = await h.request({
        method: 'POST',
        url: `/v1/keys/${issued.id}/revoke`,
        headers: auth(),
      });
      expect(second.statusCode).toBe(404);
    });
  });
});
