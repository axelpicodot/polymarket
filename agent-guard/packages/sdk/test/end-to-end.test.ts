/**
 * The whole path, for real: SDK -> HTTP -> Fastify -> rules engine ->
 * PostgreSQL. Only the simulator is scripted.
 */
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createHarness,
  hasDatabase,
  movement,
  simulation,
  tx as makeTx,
  type TestHarness,
} from '../../api/test/helpers/server.js';
import { GuardBlockedError, GuardUnavailableError, createGuard, type Guard } from '../src/index.js';

describe.skipIf(!hasDatabase)('SDK against a running API', () => {
  let h: TestHarness;
  let guard: Guard;
  let baseUrl: string;

  beforeEach(async () => {
    h = await createHarness();
    await h.server.app.listen({ host: '127.0.0.1', port: 0 });
    const address = h.server.app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    guard = createGuard({
      apiKey: h.apiKey,
      agentId: 'trading-bot-01',
      baseUrl,
      failMode: 'closed',
      retries: 0,
      escalationPollIntervalMs: 10,
    });
  });

  afterEach(async () => {
    await h.close();
  });

  it('allows a transaction the policy permits', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: 10 })] }));
    const result = await guard.check(makeTx(), { intent: 'pay Alice' });

    expect(result.verdict).toBe('allow');
    expect(result.degraded).toBe(false);
    expect(result.decisionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.policyVersion).toBe(1);
  });

  it('blocks an unlimited approval end to end', async () => {
    h.simulator.setScript(() =>
      simulation({
        approvals: [
          {
            token: '0x5555555555555555555555555555555555555555',
            owner: '0x1111111111111111111111111111111111111111',
            spender: '0x3333333333333333333333333333333333333333',
            amount: (2n ** 256n - 1n).toString(),
            isUnlimited: true,
            usdValue: null,
            kind: 'erc20',
          },
        ],
      }),
    );

    await expect(guard.assertAllowed(makeTx())).rejects.toThrow(GuardBlockedError);
  });

  it('opens an escalation the SDK can watch, and proceeds once it is approved', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: null })] }));

    const escalated = await guard.check(makeTx(), { intent: 'pay an unpriced token' });
    expect(escalated.verdict).toBe('escalate');
    expect(escalated.escalationId).toBeTruthy();

    const pending = await guard.getEscalation(escalated.escalationId as string);
    expect(pending.status).toBe('pending');
    expect(pending.verdict).toBe('pending');

    // A reviewer answers, as they would from a dashboard.
    const approved = await h.request({
      method: 'POST',
      url: `/v1/escalations/${escalated.escalationId}/approve`,
      headers: { authorization: `Bearer ${h.apiKey}` },
      payload: { resolved_by: 'operator@example.com' },
    });
    expect(approved.statusCode).toBe(200);

    const final = await guard.waitForEscalation(escalated.escalationId as string, 1_000);
    expect(final.status).toBe('approved');
    expect(final.verdict).toBe('allow');
  });

  it('stops the agent when a reviewer rejects', async () => {
    h.simulator.setScript(() => simulation({ movements: [movement({ usdValue: null })] }));

    const pending = guard.assertAllowed(makeTx());
    // Give the evaluation time to land, then reject it.
    await new Promise((r) => setTimeout(r, 50));
    const list = await h.request({
      method: 'GET',
      url: '/v1/decisions?agent_id=trading-bot-01&limit=1',
      headers: { authorization: `Bearer ${h.apiKey}` },
    });
    const decisionId = list.json().items[0].decision_id;
    const escalationId = await h.escalationIdFor(decisionId);
    await h.request({
      method: 'POST',
      url: `/v1/escalations/${escalationId}/reject`,
      headers: { authorization: `Bearer ${h.apiKey}` },
      payload: { resolved_by: 'operator@example.com' },
    });

    await expect(pending).rejects.toThrow(/not approved/);
  });

  it('stops the agent when the guard is unreachable and failMode is closed', async () => {
    await h.server.app.close();
    await expect(guard.check(makeTx())).rejects.toThrow(GuardUnavailableError);
  });

  it('lets the agent through, marked degraded, when failMode is open', async () => {
    await h.server.app.close();
    const open = createGuard({
      apiKey: h.apiKey,
      agentId: 'trading-bot-01',
      baseUrl,
      failMode: 'open',
      retries: 0,
    });

    const result = await open.check(makeTx());
    expect(result.verdict).toBe('allow');
    expect(result.degraded).toBe(true);
  });
});
