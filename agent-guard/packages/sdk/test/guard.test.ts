import { describe, expect, it, vi } from 'vitest';
import {
  GuardBlockedError,
  GuardConfigurationError,
  GuardEscalationDeniedError,
  GuardUnavailableError,
  createGuard,
  type GuardOptions,
  type UnsignedTx,
} from '../src/index.js';

const tx: UnsignedTx = {
  chainId: 8453,
  from: '0x1111111111111111111111111111111111111111',
  to: '0x5555555555555555555555555555555555555555',
  value: '0',
  data: '0x',
};

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

const evaluateBody = (overrides: Record<string, unknown> = {}) => ({
  decision_id: '11111111-1111-1111-1111-111111111111',
  verdict: 'allow',
  violations: [],
  simulation: { success: true, movements: [], approvals: [] },
  evaluated_at: '2026-01-01T12:00:00.000Z',
  policy_version: 1,
  escalation_id: null,
  ...overrides,
});

function guardWith(fetchImpl: typeof fetch, options: Partial<GuardOptions> = {}) {
  return createGuard({
    apiKey: 'agk_test',
    agentId: 'trading-bot-01',
    baseUrl: 'http://guard.test',
    failMode: 'closed',
    fetchImpl,
    retries: 0,
    escalationPollIntervalMs: 1,
    ...options,
  });
}

describe('createGuard configuration', () => {
  it('refuses to start without an explicit failMode', () => {
    expect(() =>
      createGuard({ apiKey: 'k', agentId: 'a' } as unknown as GuardOptions),
    ).toThrow(GuardConfigurationError);
  });

  it('refuses a failMode that is not one of the two choices', () => {
    expect(() =>
      createGuard({ apiKey: 'k', agentId: 'a', failMode: 'maybe' as never }),
    ).toThrow(/failMode must be set explicitly/);
  });

  it('requires an api key and an agent id', () => {
    expect(() => createGuard({ apiKey: '', agentId: 'a', failMode: 'closed' })).toThrow(GuardConfigurationError);
    expect(() => createGuard({ apiKey: 'k', agentId: '', failMode: 'closed' })).toThrow(GuardConfigurationError);
  });

  it('accepts both explicit modes', () => {
    expect(createGuard({ apiKey: 'k', agentId: 'a', failMode: 'closed' }).failMode).toBe('closed');
    expect(createGuard({ apiKey: 'k', agentId: 'a', failMode: 'open' }).failMode).toBe('open');
  });
});

describe('check', () => {
  it('sends the transaction, the agent id and the declared intent', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(evaluateBody())) as unknown as typeof fetch;
    const guard = guardWith(fetchImpl);

    await guard.check(tx, { intent: 'swap USDC for WETH', traceId: 'trace-9' });

    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://guard.test/v1/evaluate');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer agk_test');
    const body = JSON.parse(init.body as string);
    expect(body.agent_id).toBe('trading-bot-01');
    expect(body.transaction).toEqual(tx);
    expect(body.context).toEqual({ intent: 'swap USDC for WETH', trace_id: 'trace-9' });
  });

  it('returns the verdict without throwing, whatever it is', async () => {
    const guard = guardWith((async () =>
      jsonResponse(evaluateBody({ verdict: 'block', violations: [{ rule: 'r', severity: 'block', message: 'no', detail: {} }] }))) as unknown as typeof fetch);

    const result = await guard.check(tx);
    expect(result.verdict).toBe('block');
    expect(result.violations).toHaveLength(1);
    expect(result.degraded).toBe(false);
  });
});

describe('failMode', () => {
  const unreachable = (async () => {
    throw new Error('ECONNREFUSED');
  }) as unknown as typeof fetch;

  it('closed: an unreachable guard stops the transaction', async () => {
    const guard = guardWith(unreachable, { failMode: 'closed' });
    await expect(guard.check(tx)).rejects.toThrow(GuardUnavailableError);
  });

  it('open: an unreachable guard lets it through, and says the result is degraded', async () => {
    const incidents: string[] = [];
    const guard = guardWith(unreachable, {
      failMode: 'open',
      onIncident: (i) => incidents.push(i.kind),
    });

    const result = await guard.check(tx);
    expect(result.verdict).toBe('allow');
    expect(result.degraded).toBe(true);
    expect(result.decisionId).toBeNull();
    expect(incidents).toEqual(['unreachable']);
  });

  it('treats an HTTP error as an incident too', async () => {
    const incidents: string[] = [];
    const guard = guardWith((async () => jsonResponse({ error: 'boom' }, 500)) as unknown as typeof fetch, {
      failMode: 'closed',
      onIncident: (i) => incidents.push(i.kind),
    });

    await expect(guard.check(tx)).rejects.toThrow(GuardUnavailableError);
    expect(incidents).toEqual(['http_error']);
  });

  it('retries a transport failure before giving up', async () => {
    let calls = 0;
    const flaky = (async () => {
      calls++;
      if (calls < 3) throw new Error('ECONNRESET');
      return jsonResponse(evaluateBody());
    }) as unknown as typeof fetch;

    const guard = guardWith(flaky, { retries: 3 });
    const result = await guard.check(tx);
    expect(result.verdict).toBe('allow');
    expect(calls).toBe(3);
  });
});

describe('assertAllowed', () => {
  it('passes an allowed transaction through', async () => {
    const guard = guardWith((async () => jsonResponse(evaluateBody())) as unknown as typeof fetch);
    await expect(guard.assertAllowed(tx)).resolves.toMatchObject({ verdict: 'allow' });
  });

  it('throws on a block, carrying the reasons', async () => {
    const guard = guardWith((async () =>
      jsonResponse(
        evaluateBody({
          verdict: 'block',
          violations: [{ rule: 'per-transaction-cap', severity: 'block', message: 'over the cap', detail: {} }],
        }),
      )) as unknown as typeof fetch);

    await expect(guard.assertAllowed(tx)).rejects.toThrow(GuardBlockedError);
    await expect(guard.assertAllowed(tx)).rejects.toThrow(/per-transaction-cap/);
  });

  it('lets onEscalation decide on the spot', async () => {
    const guard = guardWith(
      (async () => jsonResponse(evaluateBody({ verdict: 'escalate', escalation_id: 'esc-1' }))) as unknown as typeof fetch,
      { onEscalation: () => 'allow' },
    );
    await expect(guard.assertAllowed(tx)).resolves.toMatchObject({ verdict: 'allow' });
  });

  it('throws when onEscalation refuses', async () => {
    const guard = guardWith(
      (async () => jsonResponse(evaluateBody({ verdict: 'escalate', escalation_id: 'esc-1' }))) as unknown as typeof fetch,
      { onEscalation: async (): Promise<'block'> => 'block' },
    );
    await expect(guard.assertAllowed(tx)).rejects.toThrow(GuardEscalationDeniedError);
  });

  it('waits for a human when onEscalation returns nothing', async () => {
    let polls = 0;
    const fetchImpl = (async (url: string) => {
      if (url.includes('/evaluate')) {
        return jsonResponse(evaluateBody({ verdict: 'escalate', escalation_id: 'esc-1' }));
      }
      polls++;
      return jsonResponse({
        escalation_id: 'esc-1',
        status: polls < 3 ? 'pending' : 'approved',
        verdict: polls < 3 ? 'pending' : 'allow',
        expires_at: '2026-01-01T12:05:00.000Z',
      });
    }) as unknown as typeof fetch;

    const guard = guardWith(fetchImpl, { onEscalation: () => undefined });
    await expect(guard.assertAllowed(tx)).resolves.toMatchObject({ verdict: 'allow' });
    expect(polls).toBe(3);
  });

  it('throws when the escalation expires unanswered', async () => {
    const fetchImpl = (async (url: string) =>
      url.includes('/evaluate')
        ? jsonResponse(evaluateBody({ verdict: 'escalate', escalation_id: 'esc-1' }))
        : jsonResponse({
            escalation_id: 'esc-1',
            status: 'expired',
            verdict: 'block',
            expires_at: '2026-01-01T12:05:00.000Z',
          })) as unknown as typeof fetch;

    const guard = guardWith(fetchImpl);
    await expect(guard.assertAllowed(tx)).rejects.toThrow(/expired/);
  });
});
