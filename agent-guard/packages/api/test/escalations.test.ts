import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { startEscalationSweeper } from '../src/index.js';
import { AGENT_WALLET, createHarness, hasDatabase, movement, simulation, tx, type TestHarness } from './helpers/server.js';

const ESCALATING_POLICY = `
version: 1
agent_id: trading-bot-01
chain_id: 8453
wallet_address: "${AGENT_WALLET}"
behaviour:
  block_unknown_contracts: false
  escalate_first_interaction: false
  escalate_net_outflow: true
escalation:
  webhook: "https://hooks.example.test/escalations"
  timeout_seconds: 300
  on_timeout: block
`;

describe.skipIf(!hasDatabase)('escalations', () => {
  let h: TestHarness;
  const calls: Array<{ url: string; init: RequestInit }> = [];

  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => 'ok' } as unknown as Response;
  }) as unknown as typeof fetch;

  beforeEach(async () => {
    calls.length = 0;
    h = await createHarness({
      policyYaml: ESCALATING_POLICY,
      fetchImpl,
      webhookSecret: 'top-secret',
    });
    // A payment with nothing coming back: escalate, do not block.
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 5 })] }));
  });
  afterEach(async () => {
    await h.close();
  });

  const auth = () => ({ authorization: `Bearer ${h.apiKey}` });

  const escalate = async () =>
    (
      await h.request({
        method: 'POST',
        url: '/v1/evaluate',
        headers: auth(),
        payload: { agent_id: 'trading-bot-01', transaction: tx(), context: { intent: 'pay someone new' } },
      })
    ).json();

  it('opens an escalation with a deadline taken from the policy', async () => {
    const result = await escalate();
    expect(result.verdict).toBe('escalate');

    const view = (await h.request({ method: 'GET', url: `/v1/escalations/${result.escalation_id}`, headers: auth() })).json();
    expect(view.status).toBe('pending');
    expect(view.verdict).toBe('pending');
    expect(view.on_timeout).toBe('block');
    expect(new Date(view.expires_at).getTime() - h.now().getTime()).toBe(300_000);
  });

  it('notifies the webhook, signed so the receiver can tell it is genuine', async () => {
    const result = await escalate();
    await h.server.drain();

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('https://hooks.example.test/escalations');

    const headers = call.init.headers as Record<string, string>;
    const body = call.init.body as string;
    const expected = createHmac('sha256', 'top-secret')
      .update(`${headers['x-guard-timestamp']}.${body}`)
      .digest('hex');
    expect(headers['x-guard-signature']).toBe(`sha256=${expected}`);

    const payload = JSON.parse(body);
    expect(payload.decision_id).toBe(result.decision_id);
    expect(payload.declared_intent).toBe('pay someone new');
    expect(payload.violations.map((v: { rule: string }) => v.rule)).toContain('net-outflow');
  });

  it('does not put anything secret in the webhook payload', async () => {
    await escalate();
    await h.server.drain();
    const body = calls[0]!.init.body as string;
    expect(body).not.toContain(h.apiKey);
    expect(body).not.toContain('top-secret');
  });

  it('approving turns the escalation into an allow', async () => {
    const result = await escalate();
    const res = await h.request({
      method: 'POST',
      url: `/v1/escalations/${result.escalation_id}/approve`,
      headers: auth(),
      payload: { resolved_by: 'operator@example.com' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'approved', verdict: 'allow', resolved_by: 'operator@example.com' });
  });

  it('rejecting turns it into a block', async () => {
    const result = await escalate();
    const res = await h.request({
      method: 'POST',
      url: `/v1/escalations/${result.escalation_id}/reject`,
      headers: auth(),
      payload: { resolved_by: 'operator@example.com' },
    });
    expect(res.json()).toMatchObject({ status: 'rejected', verdict: 'block' });
  });

  it('refuses a second answer — the first reviewer wins', async () => {
    const result = await escalate();
    const payload = { resolved_by: 'first@example.com' };
    await h.request({ method: 'POST', url: `/v1/escalations/${result.escalation_id}/approve`, headers: auth(), payload });

    const second = await h.request({
      method: 'POST',
      url: `/v1/escalations/${result.escalation_id}/reject`,
      headers: auth(),
      payload: { resolved_by: 'second@example.com' },
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toBe('escalation_already_resolved');
  });

  it('an unanswered escalation expires to the policy default, not to allow', async () => {
    const result = await escalate();

    h.setNow(new Date(h.now().getTime() + 301_000));
    const sweeper = startEscalationSweeper(h.db, 3_600_000);
    try {
      expect(await sweeper.runOnce()).toBe(1);
    } finally {
      sweeper.stop();
    }

    const view = (await h.request({ method: 'GET', url: `/v1/escalations/${result.escalation_id}`, headers: auth() })).json();
    expect(view.status).toBe('expired');
    expect(view.verdict).toBe('block');
    expect(view.resolved_by).toBe('timeout');
  });

  it('refuses an answer that arrives after the deadline', async () => {
    const result = await escalate();
    h.setNow(new Date(h.now().getTime() + 301_000));

    const late = await h.request({
      method: 'POST',
      url: `/v1/escalations/${result.escalation_id}/approve`,
      headers: auth(),
      payload: { resolved_by: 'late@example.com' },
    });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('escalation_expired');
  });

  it('does not expose an escalation to another account', async () => {
    const result = await escalate();
    const other = await h.addAccount();

    const res = await h.request({
      method: 'GET',
      url: `/v1/escalations/${result.escalation_id}`,
      headers: { authorization: `Bearer ${other.apiKey}` },
    });
    expect(res.statusCode).toBe(404);

    // And it cannot be answered from the wrong account either.
    const answered = await h.request({
      method: 'POST',
      url: `/v1/escalations/${result.escalation_id}/approve`,
      headers: { authorization: `Bearer ${other.apiKey}` },
      payload: { resolved_by: 'intruder@example.com' },
    });
    expect(answered.statusCode).toBe(404);
  });

  it('an escalated transaction does not count toward the rolling spend', async () => {
    await escalate();
    await escalate();

    const rows = await h.db.execute<{ count: string }>(
      sql`SELECT count(*) AS count FROM decisions WHERE verdict = 'allow'`,
    );
    expect(Number(rows[0]?.count)).toBe(0);
  });
});
