import { describe, expect, it, vi } from 'vitest';
import { GuardBlockedError, createGuard, toUnsignedTx, type WalletClientLike } from '../src/index.js';

const AGENT = '0x1111111111111111111111111111111111111111' as const;
const USDC = '0x5555555555555555555555555555555555555555' as const;
const HASH = '0xabc' as const;

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status < 300, status, text: async () => JSON.stringify(body) } as unknown as Response;
}

const evaluateBody = (overrides: Record<string, unknown> = {}) => ({
  decision_id: '11111111-1111-1111-1111-111111111111',
  verdict: 'allow',
  violations: [],
  simulation: null,
  evaluated_at: '2026-01-01T12:00:00.000Z',
  policy_version: 1,
  escalation_id: null,
  ...overrides,
});

function makeClient(): WalletClientLike & { sent: unknown[] } {
  const sent: unknown[] = [];
  return {
    sent,
    account: { address: AGENT },
    chain: { id: 8453 },
    async sendTransaction(args) {
      sent.push(args);
      return HASH;
    },
    someOtherHelper: () => 'still here',
  } as WalletClientLike & { sent: unknown[] };
}

function guardWith(fetchImpl: typeof fetch) {
  return createGuard({
    apiKey: 'agk_test',
    agentId: 'trading-bot-01',
    baseUrl: 'http://guard.test',
    failMode: 'closed',
    fetchImpl,
    retries: 0,
  });
}

describe('toUnsignedTx', () => {
  it('maps viem arguments onto the guard transaction shape', () => {
    const client = makeClient();
    expect(toUnsignedTx({ to: USDC, value: 1_000n, data: '0xdead', gas: 21_000n }, client)).toEqual({
      chainId: 8453,
      from: AGENT,
      to: USDC,
      value: '1000',
      data: '0xdead',
      gas: '21000',
    });
  });

  it('defaults value and data the way viem does', () => {
    expect(toUnsignedTx({ to: USDC }, makeClient())).toMatchObject({ value: '0', data: '0x' });
  });

  it('prefers the per-call account and chain over the client defaults', () => {
    const other = '0x9999999999999999999999999999999999999999' as const;
    expect(
      toUnsignedTx({ to: USDC, account: other, chain: { id: 10 } }, makeClient()),
    ).toMatchObject({ from: other, chainId: 10 });
  });

  it('refuses a contract creation instead of guessing a recipient', () => {
    expect(() => toUnsignedTx({ value: 1n }, makeClient())).toThrow(/contract creation/);
  });

  it('refuses a transaction with no sender', () => {
    const client = { async sendTransaction() { return HASH; } } as WalletClientLike;
    expect(() => toUnsignedTx({ to: USDC, chain: { id: 1 } }, client)).toThrow(/no sender/);
  });

  it('refuses a transaction with no chain', () => {
    const client = { account: { address: AGENT }, async sendTransaction() { return HASH; } } as WalletClientLike;
    expect(() => toUnsignedTx({ to: USDC }, client)).toThrow(/no chain/);
  });
});

describe('wrapWalletClient', () => {
  it('forwards an allowed transaction to the underlying client', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(evaluateBody())) as unknown as typeof fetch;
    const client = makeClient();
    const guarded = guardWith(fetchImpl).wrapWalletClient(client);

    const hash = await guarded.sendTransaction({ to: USDC, value: 5n });
    expect(hash).toBe(HASH);
    expect(client.sent).toEqual([{ to: USDC, value: 5n }]);
  });

  it('blocks on its own — the underlying client is never called', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        evaluateBody({
          verdict: 'block',
          violations: [{ rule: 'recipient-denylist', severity: 'block', message: 'denied', detail: {} }],
        }),
      ),
    ) as unknown as typeof fetch;

    const client = makeClient();
    const guarded = guardWith(fetchImpl).wrapWalletClient(client);

    await expect(guarded.sendTransaction({ to: USDC, value: 5n })).rejects.toThrow(GuardBlockedError);
    expect(client.sent).toEqual([]);
  });

  it('passes an intent through to the guard without leaking it to the chain', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(evaluateBody())) as unknown as typeof fetch;
    const client = makeClient();
    const guarded = guardWith(fetchImpl).wrapWalletClient(client);

    await guarded.sendTransaction({ to: USDC, intent: 'swap USDC for WETH' });

    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).context.intent).toBe('swap USDC for WETH');
    expect(client.sent).toEqual([{ to: USDC }]);
  });

  it('leaves every other property of the client alone', async () => {
    const client = makeClient();
    const guarded = guardWith((async () => jsonResponse(evaluateBody())) as unknown as typeof fetch).wrapWalletClient(
      client,
    );
    expect((guarded as unknown as { someOtherHelper: () => string }).someOtherHelper()).toBe('still here');
    expect(guarded.account?.address).toBe(AGENT);
  });
});
