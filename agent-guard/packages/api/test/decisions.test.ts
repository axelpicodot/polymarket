import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, hasDatabase, movement, simulation, tx, type TestHarness } from './helpers/server.js';

describe.skipIf(!hasDatabase)('decision journal', () => {
  let h: TestHarness;

  beforeEach(async () => {
    h = await createHarness();
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 1 })] }));
  });
  afterEach(async () => {
    await h.close();
  });

  const auth = () => ({ authorization: `Bearer ${h.apiKey}` });

  const evaluateOnce = async (intent: string) => {
    const res = await h.request({
      method: 'POST',
      url: '/v1/evaluate',
      headers: auth(),
      payload: { agent_id: 'trading-bot-01', transaction: tx(), context: { intent } },
    });
    return res.json();
  };

  it('lists decisions newest first', async () => {
    for (let i = 0; i < 3; i++) {
      h.setNow(new Date(Date.UTC(2026, 0, 1, 12, i)));
      await evaluateOnce(`intent-${i}`);
    }

    const res = await h.request({
      method: 'GET',
      url: '/v1/decisions?agent_id=trading-bot-01',
      headers: auth(),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items).toHaveLength(3);
    expect(body.items.map((d: { declared_intent: string }) => d.declared_intent)).toEqual([
      'intent-2',
      'intent-1',
      'intent-0',
    ]);
    expect(body.next_cursor).toBeNull();
  });

  it('paginates with a stable cursor', async () => {
    for (let i = 0; i < 5; i++) {
      h.setNow(new Date(Date.UTC(2026, 0, 1, 12, i)));
      await evaluateOnce(`intent-${i}`);
    }

    const first = (
      await h.request({
        method: 'GET',
        url: '/v1/decisions?agent_id=trading-bot-01&limit=2',
        headers: auth(),
      })
    ).json();
    expect(first.items).toHaveLength(2);
    expect(first.next_cursor).toBeTruthy();

    const second = (
      await h.request({
        method: 'GET',
        url: `/v1/decisions?agent_id=trading-bot-01&limit=2&cursor=${encodeURIComponent(first.next_cursor)}`,
        headers: auth(),
      })
    ).json();

    const ids = [...first.items, ...second.items].map((d: { decision_id: string }) => d.decision_id);
    expect(new Set(ids).size).toBe(4);
    expect(second.items.map((d: { declared_intent: string }) => d.declared_intent)).toEqual([
      'intent-2',
      'intent-1',
    ]);
  });

  it('rejects a corrupt cursor rather than silently starting over', async () => {
    const res = await h.request({
      method: 'GET',
      url: '/v1/decisions?agent_id=trading-bot-01&cursor=not-a-cursor',
      headers: auth(),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_cursor');
  });

  it('returns a single decision with everything needed to replay it', async () => {
    const created = await evaluateOnce('pay Alice');
    const res = await h.request({
      method: 'GET',
      url: `/v1/decisions/${created.decision_id}`,
      headers: auth(),
    });

    const body = res.json();
    expect(body.decision_id).toBe(created.decision_id);
    expect(body.transaction.from).toBe(tx().from);
    expect(body.simulation.movements).toHaveLength(1);
    expect(body.policy_id).toBeTruthy();
    expect(body.spend_state.now).toBe(h.now().toISOString());
  });

  it('does not serve a decision belonging to another account', async () => {
    const created = await evaluateOnce('pay Alice');
    // Same database, different account: the decision really is there, and the
    // answer must still be 404 rather than a confirmation that it exists.
    const other = await h.addAccount();

    const res = await h.request({
      method: 'GET',
      url: `/v1/decisions/${created.decision_id}`,
      headers: { authorization: `Bearer ${other.apiKey}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it('404s for an agent that is not on this account', async () => {
    const res = await h.request({
      method: 'GET',
      url: '/v1/decisions?agent_id=someone-elses-bot',
      headers: auth(),
    });
    expect(res.statusCode).toBe(404);
  });
});
